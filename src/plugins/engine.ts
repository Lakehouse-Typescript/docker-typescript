import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { type EngineConfig } from '../daemon/config.js';
import { LOG_DRIVERS, NETWORK_DRIVERS } from '../engine/built-in-drivers.js';
import { EngineEventBus } from '../engine/events.js';
import { ImageEngineError } from '../images/errors.js';
import { decodeRegistryAuthHeader } from '../images/registry-auth.js';
import { digestBytes, RegistryClient } from '../images/registry-client.js';
import { assertSupportedFilters } from '../engine/filters.js';
import { getRegistryOrigin, imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference, type ParsedImageReference } from '../images/reference.js';
import { ImageStore } from '../images/store.js';
import { ensureRootfsDestination, prepareContainerRootfs } from '../containers/rootfs.js';
import { type OciDescriptor, type OciManifest, type StoredImage } from '../images/types.js';
import { linuxDeviceNumbers } from '../containers/device-numbers.js';

const PLUGIN_CONFIG_MEDIA_TYPE = 'application/vnd.docker.plugin.v1+json';
const DOCKER_MANIFEST_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.v2+json';
const DOCKER_LAYER_GZIP_MEDIA_TYPE = 'application/vnd.docker.image.rootfs.diff.tar.gzip';
const MAX_PLUGIN_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_PLUGIN_ARCHIVE_BYTES = 32 * 1024 * 1024 * 1024;
const MAX_PLUGIN_ARCHIVE_INDEX_BYTES = 128 * 1024 * 1024;
const MAX_PLUGIN_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PLUGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

type PluginSettings = Readonly<{
  Args: readonly string[];
  Devices: readonly Record<string, unknown>[];
  Env: readonly string[];
  Mounts: readonly Record<string, unknown>[];
}>;
type PluginObject = Readonly<{
  Id: string;
  Name: string;
  Enabled: boolean;
  PluginReference: string;
  Settings: PluginSettings;
  Config: Record<string, unknown>;
}>;
type PluginRecord = Readonly<{
  plugin: PluginObject;
  rootfsGeneration?: string;
  configDigest: string;
  manifestDigest: string;
  layers: readonly OciDescriptor[];
  createdAt: string;
  swarmServiceId?: string;
  swarmTaskIds?: readonly string[];
}>;
type PluginManifest = Readonly<{
  schemaVersion: 2;
  mediaType: string;
  config: OciDescriptor;
  layers: readonly OciDescriptor[];
}>;
type PluginRuntime = Readonly<{
  child: ChildProcess;
  stdout: ReturnType<typeof createWriteStream>;
  stderr: ReturnType<typeof createWriteStream>;
  stopping: { value: boolean };
  exited: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>;
}>;
type PulledPlugin = Readonly<{
  reference: ParsedImageReference;
  pluginReference: string;
  config: Record<string, unknown>;
  configBytes: Buffer;
  configDigest: string;
  manifestDigest: string;
  layers: readonly OciDescriptor[];
  manifest: PluginManifest;
}>;
type PluginUsageChecker = (pluginName: string) => Promise<boolean>;

export class PluginEngine {
  private readonly pluginDirectory: string;
  private readonly recordsDirectory: string;
  private readonly runtimeDirectory: string;
  private readonly socketDirectoryParent: string;
  private execDirectoryRoot = '';
  private readonly bundleDirectory: string;
  private readonly temporaryDirectory: string;
  private readonly records = new Map<string, PluginRecord>();
  private readonly processes = new Map<string, PluginRuntime>();
  private readonly restarting = new Map<string, Promise<void>>();
  private readonly stoppingPlugins = new Set<string>();
  private shuttingDown = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private swarmTaskQueue: Promise<void> = Promise.resolve();
  private usageChecker: PluginUsageChecker | undefined;

  constructor(
    private readonly config: EngineConfig,
    private readonly images: ImageStore,
    private readonly events: EngineEventBus,
  ) {
    this.pluginDirectory = join(config.dataRoot, 'plugins');
    this.recordsDirectory = join(this.pluginDirectory, 'records');
    this.runtimeDirectory = join(this.pluginDirectory, 'runc');
    this.socketDirectoryParent = tmpdir().length <= 48 ? tmpdir() : '/tmp';
    this.bundleDirectory = join(this.pluginDirectory, 'bundles');
    this.temporaryDirectory = join(this.pluginDirectory, 'tmp');
  }

  async initialize(): Promise<void> {
    this.execDirectoryRoot = await mkdtemp(join(this.socketDirectoryParent, 'dts-'));
    await Promise.all([
      mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.runtimeDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.bundleDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.temporaryDirectory, { recursive: true, mode: 0o700 }),
    ]);
    const entries = await readdir(this.recordsDirectory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {continue;}
      const record = await this.readRecord(join(this.recordsDirectory, entry.name));
      await this.recoverUpgrade(record);
      this.records.set(record.plugin.Id, record);
    }
    for (const record of this.records.values()) {
      if (!record.plugin.Enabled) {continue;}
      try {await this.startRuntime(record, 0);}
      catch (error) {
        console.error('Plugin restore failed:', record.plugin.Name, errorMessage(error));
        const disabled = { ...record, plugin: { ...record.plugin, Enabled: false } };
        this.records.set(disabled.plugin.Id, disabled);
        await this.save(disabled);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const record of this.records.values()) {
      if (record.plugin.Enabled) {
        await this.restarting.get(record.plugin.Id)?.catch(() => undefined);
        await this.stopRuntime(record).catch((error: unknown) => {
          console.error('Plugin shutdown failed:', record.plugin.Name, errorMessage(error));
        });
      }
    }
    if (this.execDirectoryRoot) {await rm(this.execDirectoryRoot, { recursive: true, force: true });}
  }

  async list(filters: Readonly<Record<string, readonly string[]>> = {}): Promise<readonly PluginObject[]> {
    assertSupportedFilters(filters, ['capability', 'enable', 'enabled']);
    let plugins = [...this.records.values()];
    const capabilityFilters = filters.capability ?? [];
    if (capabilityFilters.length > 0) {
      plugins = plugins.filter((record) => capabilityFilters.some((capability) =>
        pluginCapabilities(record.plugin.Config).includes(normalizeCapabilityType(capability))));
    }
    const enabledFilter = filters.enable ?? filters.enabled;
    if (enabledFilter?.length) {
      const values = new Set(enabledFilter.map(parseFilterBoolean));
      if (values.has(true) !== values.has(false)) {
        plugins = plugins.filter((record) => record.plugin.Enabled === values.has(true));
      }
    }
    return plugins.sort((left, right) => left.plugin.Name.localeCompare(right.plugin.Name))
      .map((record) => cloneJson(record.plugin));
  }

  async inspect(reference: string): Promise<PluginObject> {
    return cloneJson(this.resolve(reference).plugin);
  }

  setUsageChecker(checker: PluginUsageChecker): void {
    this.usageChecker = checker;
  }

  async prepareSwarmTask(taskId: string, serviceId: string, value: Readonly<Record<string, unknown>>): Promise<PluginObject> {
    if (!taskId || !serviceId) {throw new ImageEngineError(400, 'Swarm plugin task requires task and service identifiers');}
    const remote = typeof value.Remote === 'string' ? value.Remote.trim() : '';
    if (!remote) {throw new ImageEngineError(400, 'Swarm PluginSpec.Remote must be a non-empty string');}
    const name = normalizePluginName(typeof value.Name === 'string' && value.Name.trim() ? value.Name : remote);
    const privileges = value.PluginPrivilege ?? [];
    return this.withSwarmTaskLock(async () => {
      let record = [...this.records.values()].find((item) => item.plugin.Name === name);
      let installedForTask = false;
      if (record && record.swarmServiceId !== serviceId) {
        throw new ImageEngineError(409, 'Plugin is already owned by another Swarm service: ' + name);
      }
      if (record) {
        if (record.plugin.Enabled) {await this.disable(name, true);}
        await this.upgrade(name, remote, privileges);
        record = this.records.get(record.plugin.Id)!;
      } else {
        record = await this.images.withBlobTransaction(async () => {
          const pulled = await this.fetchPlugin(remote, undefined, true);
          validatePrivileges(pluginPrivileges(pulled.config), normalizePrivileges(privileges));
          const rootfs = await this.unpackPulledRootfs(pulled);
          try {
            return await this.createRecord(
              name,
              pulled.pluginReference,
              pulled.config,
              pulled.configDigest,
              pulled.manifestDigest,
              pulled.layers,
              rootfs,
              { swarmServiceId: serviceId },
            );
          } finally {
            await rm(rootfs, { recursive: true, force: true });
          }
        });
      }

      record = this.records.get(record.plugin.Id)!;
      const taskIds = [...new Set([...(record.swarmTaskIds ?? []), taskId])];
      if (taskIds.length !== (record.swarmTaskIds ?? []).length) {
        record = { ...record, swarmServiceId: serviceId, swarmTaskIds: taskIds };
        await this.save(record);
        this.records.set(record.plugin.Id, record);
      }
      installedForTask = true;
      try {
        if (value.Disabled === true) {
          if (record.plugin.Enabled) {await this.disable(name);}
        } else if (!record.plugin.Enabled) {
          await this.enable(name, 30);
        }
        return cloneJson(this.resolve(name).plugin);
      } catch (error) {
        if (installedForTask) {
          await this.releaseSwarmTaskLocked(taskId).catch((cleanupError: unknown) => {
            console.error('Swarm plugin task cleanup failed:', taskId, errorMessage(cleanupError));
          });
        }
        throw error;
      }
    });
  }

  async swarmTaskMatches(taskId: string, serviceId: string, disabled: boolean): Promise<boolean> {
    const record = [...this.records.values()].find((item) => item.swarmTaskIds?.includes(taskId));
    return record !== undefined && record.swarmServiceId === serviceId && record.plugin.Enabled === !disabled;
  }

  async releaseSwarmTask(taskId: string): Promise<void> {
    await this.withSwarmTaskLock(() => this.releaseSwarmTaskLocked(taskId));
  }

  async releaseStaleSwarmTasks(activeTaskIds: readonly string[]): Promise<void> {
    const active = new Set(activeTaskIds);
    await this.withSwarmTaskLock(async () => {
      const stale = [...this.records.values()].flatMap((record) => (record.swarmTaskIds ?? [])
        .filter((taskId) => !active.has(taskId)));
      for (const taskId of stale) {await this.releaseSwarmTaskLocked(taskId);}
      const orphaned = [...this.records.values()].filter((record) => record.swarmServiceId !== undefined
        && (record.swarmTaskIds ?? []).length === 0);
      for (const record of orphaned) {await this.remove(record.plugin.Id, true);}
    });
  }

  canonicalName(reference: string): string {
    return this.resolve(reference).plugin.Name;
  }

  socketPathForCapability(reference: string, capability: string): string {
    const record = this.resolve(reference);
    const required = normalizeCapabilityType(capability);
    if (!pluginCapabilities(record.plugin.Config).includes(required)) {
      throw new ImageEngineError(501, 'Plugin does not provide the required capability: ' + capability);
    }
    if (!record.plugin.Enabled) {throw new ImageEngineError(503, 'Plugin is not enabled: ' + record.plugin.Name);}
    const socketName = stringValue(asRecord(record.plugin.Config.Interface), 'Socket') ?? '';
    if (!socketName || socketName.startsWith('/') || socketName.split(/[\\/]/).includes('..')) {
      throw new ImageEngineError(500, 'Plugin socket path is invalid');
    }
    const socketPath = join(this.execDirectory(record.plugin.Id), socketName);
    assertUnixSocketPath(socketPath);
    return socketPath;
  }

  loggingDirectoryForCapability(reference: string): string {
    this.socketPathForCapability(reference, 'logdriver');
    return join(this.execDirectory(this.resolve(reference).plugin.Id), 'logging');
  }

  referencedBlobDigests(): readonly string[] {
    return [...this.records.values()].flatMap((record) => [
      record.configDigest,
      record.manifestDigest,
      ...record.layers.map((layer) => layer.digest),
    ]);
  }

  async privileges(remote: string, authValue?: string): Promise<readonly Record<string, unknown>[]> {
    const pulled = await this.fetchPlugin(remote, authValue, false);
    return pluginPrivileges(pulled.config);
  }

  async pull(remote: string, localName: string | undefined, privileges: unknown, authValue?: string): Promise<void> {
    return this.images.withBlobTransaction(async () => {
      const pulled = await this.fetchPlugin(remote, authValue, true);
      validatePrivileges(pluginPrivileges(pulled.config), normalizePrivileges(privileges));
      const name = normalizePluginName(localName ?? imageReferenceTag(pulled.reference));
      const rootfs = await this.unpackPulledRootfs(pulled);
      try {
        const record = await this.createRecord(name, pulled.pluginReference, pulled.config, pulled.configDigest, pulled.manifestDigest, pulled.layers, rootfs);
        this.events.emit('plugin', 'install', record.plugin.Id, { name: record.plugin.Name });
      } finally {
        await rm(rootfs, { recursive: true, force: true });
      }
    });
  }

  async createFromArchive(nameValue: string, request: NodeJS.ReadableStream): Promise<void> {
    return this.images.withBlobTransaction(async () => {
      const name = normalizePluginName(nameValue);
      const temp = await mkdtemp(join(this.temporaryDirectory, 'create-'));
      const archivePath = join(temp, 'plugin.tar');
      const unpacked = join(temp, 'unpacked');
      const rootfs = join(temp, 'rootfs');
      await mkdir(unpacked, { recursive: true, mode: 0o700 });
      try {
        const lengthValue = Number((request as NodeJS.ReadableStream & { headers?: Record<string, unknown> }).headers?.['content-length'] ?? 0);
        if (Number.isFinite(lengthValue) && lengthValue > MAX_PLUGIN_ARCHIVE_BYTES) {
          throw new ImageEngineError(413, 'Plugin archive exceeds the 32 GiB limit');
        }
        await pipeline(request, new SizeLimitTransform(MAX_PLUGIN_ARCHIVE_BYTES), createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }));
        const entries = await listTarEntries(archivePath);
        let configMember: string | undefined;
        let hasRootfs = false;
        for (const member of entries) {
          const normalized = normalizeArchiveMember(member);
          if (normalized === 'config.json') {
            if (configMember !== undefined) {throw new ImageEngineError(400, 'Plugin archive contains more than one config.json');}
            configMember = member;
          } else if (normalized === 'rootfs' || normalized.startsWith('rootfs/')) {
            hasRootfs = true;
          } else if (normalized !== '.') {
            throw new ImageEngineError(400, 'Plugin archive contains an unsupported path: ' + member);
          }
        }
        if (!configMember) {throw new ImageEngineError(400, 'Plugin archive does not contain config.json');}
        if (!hasRootfs) {throw new ImageEngineError(400, 'Plugin archive does not contain a rootfs directory');}
        const configBytes = await readTarEntry(archivePath, configMember, MAX_PLUGIN_CONFIG_BYTES);
        const config = normalizePluginConfig(parseJson(configBytes, 'Plugin config.json'));
        await extractPluginArchive(archivePath, unpacked);
        const extractedRoot = join(unpacked, 'rootfs');
        const rootStat = await lstat(extractedRoot).catch((error: unknown) => {
          if (isMissingFile(error)) {throw new ImageEngineError(400, 'Plugin archive does not contain a rootfs directory');}
          throw error;
        });
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
          throw new ImageEngineError(400, 'Plugin rootfs must be a directory');
        }
        await rename(extractedRoot, rootfs);
        await ensurePluginDestination(rootfs, '/run/docker/plugins', true);
        const artifact = await this.createArtifact(config, rootfs);
        const record = await this.createRecord(name, name, artifact.config, artifact.configDigest, artifact.manifestDigest, artifact.layers, rootfs);
        this.events.emit('plugin', 'create', record.plugin.Id, { name: record.plugin.Name });
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  private readonly upgrading = new Set<string>();

  private assertNotUpgrading(id: string): void {
    if (this.upgrading.has(id)) {throw new ImageEngineError(409, 'Plugin upgrade in progress');}
  }

  private async recoverUpgrade(record: PluginRecord): Promise<void> {
    const root = this.pluginRoot(record.plugin.Id);
    const current = join(root, 'rootfs');
    const backup = join(root, 'rootfs-upgrade-backup');
    const journal = join(root, 'rootfs-upgrade-generation');
    const pending = await exists(journal);
    if (await exists(backup)) {
      if (!await exists(current)) {
        await rename(backup, current);
      } else if (pending && await readFile(journal, 'utf8') !== record.rootfsGeneration) {
        // The metadata rename commits the swap. Until then the backup is authoritative.
        await rm(current, { recursive: true });
        await rename(backup, current);
      } else {
        await rm(backup, { recursive: true });
      }
    }
    if (pending) {await rm(journal);}
  }

  async upgrade(reference: string, remote: string, privileges: unknown, authValue?: string): Promise<void> {
    const previous = this.resolve(reference);
    const id = previous.plugin.Id;
    if (previous.plugin.Enabled) {throw new ImageEngineError(409, 'Plugin must be disabled before it can be upgraded');}
    this.assertNotUpgrading(id);
    this.upgrading.add(id);
    try {
      await this.images.withBlobTransaction(async () => {
        await this.recoverUpgrade(previous);
        const pulled = await this.fetchPlugin(remote, authValue, true);
        validatePrivileges(pluginPrivileges(pulled.config), normalizePrivileges(privileges));
        const rootfs = await this.unpackPulledRootfs(pulled);
        const root = this.pluginRoot(id);
        const current = join(root, 'rootfs');
        const generation = randomBytes(16).toString('hex');
        try {
          if (this.records.get(id) !== previous || previous.plugin.Enabled) {throw new ImageEngineError(409, 'Plugin changed during upgrade');}
          const plugin = { ...previous.plugin, PluginReference: pulled.pluginReference,
            Config: cloneJson(pulled.config), Settings: initializeSettings(pulled.config) };
          const updated = { ...previous, plugin, rootfsGeneration: generation, configDigest: pulled.configDigest,
            manifestDigest: pulled.manifestDigest, layers: pulled.layers };
          await writeFile(join(root, 'rootfs-upgrade-generation'), generation, { flag: 'wx', mode: 0o600 });
          await rename(current, join(root, 'rootfs-upgrade-backup'));
          await rename(rootfs, current);
          await this.save(updated);
          this.records.set(id, updated);
        } finally {
          try {await this.recoverUpgrade(this.records.get(id) ?? previous);}
          finally {await rm(rootfs, { recursive: true, force: true });}
        }
      });
    } finally {this.upgrading.delete(id);}
  }

  async enable(reference: string, timeoutSeconds = 0): Promise<void> {
    const record = this.resolve(reference);
    this.assertNotUpgrading(record.plugin.Id);
    if (record.plugin.Enabled) {throw new ImageEngineError(409, 'Plugin is already enabled: ' + record.plugin.Name);}
    await this.startRuntime(record, timeoutSeconds);
    const enabled = { ...record, plugin: { ...record.plugin, Enabled: true } };
    try {await this.save(enabled);}
    catch (error) {
      await this.stopRuntime(enabled).catch(() => undefined);
      throw error;
    }
    this.records.set(enabled.plugin.Id, enabled);
    this.events.emit('plugin', 'enable', enabled.plugin.Id, { name: enabled.plugin.Name });
  }

  async disable(reference: string, force = false): Promise<void> {
    const record = this.resolve(reference);
    if (!record.plugin.Enabled) {throw new ImageEngineError(409, 'Plugin is already disabled: ' + record.plugin.Name);}
    if (!force && await this.usageChecker?.(record.plugin.Name)) {
      throw new ImageEngineError(409, 'Plugin is in use: ' + record.plugin.Name);
    }
    const id = record.plugin.Id;
    if (this.stoppingPlugins.has(id)) {throw new ImageEngineError(409, 'Plugin is being disabled: ' + record.plugin.Name);}
    this.stoppingPlugins.add(id);
    try {
      await this.restarting.get(id)?.catch(() => undefined);
      await this.stopRuntime(record);
      const disabled = { ...record, plugin: { ...record.plugin, Enabled: false } };
      try {await this.save(disabled);}
      catch (error) {
        try {await this.startRuntime(record, 0);}
        catch (restartError) {
          console.error('Plugin rollback restart failed:', record.plugin.Name, errorMessage(restartError));
        }
        throw error;
      }
      this.records.set(disabled.plugin.Id, disabled);
      this.events.emit('plugin', 'disable', disabled.plugin.Id, { name: disabled.plugin.Name });
    } finally {
      this.stoppingPlugins.delete(id);
    }
  }

  async remove(reference: string, force = false): Promise<PluginObject> {
    let record = this.resolve(reference);
    this.assertNotUpgrading(record.plugin.Id);
    if (!force && await this.usageChecker?.(record.plugin.Name)) {
      throw new ImageEngineError(409, 'Plugin is in use: ' + record.plugin.Name);
    }
    if (record.plugin.Enabled) {
      if (!force) {throw new ImageEngineError(409, 'Plugin is active: ' + record.plugin.Name);}
      await this.disable(reference, true);
      record = this.resolve(reference);
    }
    await rm(this.recordPath(record.plugin.Id), { force: true });
    await rm(this.pluginRoot(record.plugin.Id), { recursive: true, force: true });
    this.records.delete(record.plugin.Id);
    this.events.emit('plugin', 'remove', record.plugin.Id, { name: record.plugin.Name });
    return cloneJson(record.plugin);
  }

  async set(reference: string, values: unknown): Promise<void> {
    const record = this.resolve(reference);
    this.assertNotUpgrading(record.plugin.Id);
    if (record.plugin.Enabled) {throw new ImageEngineError(409, 'Cannot configure an active plugin; disable it first');}
    if (!Array.isArray(values) || !values.every((value) => typeof value === 'string')) {
      throw new ImageEngineError(400, 'Plugin settings must be an array of strings');
    }
    const config = record.plugin.Config;
    const settings = cloneJson(record.plugin.Settings) as {
      Args: string[];
      Devices: Record<string, unknown>[];
      Env: string[];
      Mounts: Record<string, unknown>[];
    };
    const envConfig = asArray(config.Env);
    const mountConfig = asArray(config.Mounts);
    const deviceConfig = asArray(asRecord(config.Linux).Devices);
    const argsConfig = asRecord(config.Args);
    for (const value of values) {
      const separator = value.indexOf('=');
      if (separator <= 0) {throw new ImageEngineError(400, 'Plugin settings must use NAME=VALUE');}
      const name = value.slice(0, separator);
      const setting = value.slice(separator + 1);
      const envIndex = envConfig.findIndex((entry) => asRecord(entry).Name === name);
      if (envIndex >= 0) {
        assertSettable(envConfig[envIndex], 'value', name);
        const envName = String(asRecord(envConfig[envIndex]).Name);
        settings.Env = settings.Env.filter((item) => item.slice(0, item.indexOf('=')) !== envName);
        settings.Env.push(envName + '=' + setting);
        continue;
      }
      const mountIndex = mountConfig.findIndex((entry) => asRecord(entry).Name === name);
      if (mountIndex >= 0) {
        assertSettable(mountConfig[mountIndex], 'source', name);
        settings.Mounts[mountIndex] = { ...settings.Mounts[mountIndex], Source: setting };
        continue;
      }
      const deviceIndex = deviceConfig.findIndex((entry) => asRecord(entry).Name === name);
      if (deviceIndex >= 0) {
        assertSettable(deviceConfig[deviceIndex], 'path', name);
        settings.Devices[deviceIndex] = { ...settings.Devices[deviceIndex], Path: setting };
        continue;
      }
      if (argsConfig.Name === name) {
        assertSettable(argsConfig, 'value', name);
        settings.Args = setting ? setting.split(/\s+/) : [];
        continue;
      }
      throw new ImageEngineError(400, 'Plugin setting not found: ' + name);
    }
    const updated = { ...record, plugin: { ...record.plugin, Settings: settings } };
    await this.save(updated);
    this.records.set(updated.plugin.Id, updated);
  }

  async push(reference: string, authValue?: string): Promise<void> {
    const record = this.resolve(reference);
    const target = parseImageReference(record.plugin.Name);
    const auth = decodeRegistryAuthHeader(authValue, target.registry);
    const client = new RegistryClient(getRegistryOrigin(target, this.config.insecureRegistries), auth);
    const configSize = await blobSize(this.images, record.configDigest);
    const descriptors = [
      { digest: record.configDigest, size: configSize },
      ...record.layers.map((layer) => ({ digest: layer.digest, size: layer.size })),
    ];
    const pushed = new Set<string>();
    for (const descriptor of descriptors) {
      if (pushed.has(descriptor.digest)) {continue;}
      if (!await this.images.hasBlob(descriptor.digest, descriptor.size)) {
        throw new ImageEngineError(500, 'Plugin is missing verified registry blob ' + descriptor.digest);
      }
      await client.pushBlob(target.repository, descriptor.digest, this.images.blobPath(descriptor.digest), descriptor.size);
      pushed.add(descriptor.digest);
    }
    if (!await this.images.hasBlob(record.manifestDigest)) {
      const manifest = buildManifest(record, configSize);
      await this.images.putBlobBuffer(record.manifestDigest, manifest);
    }
    const manifestBytes = await this.images.readBlob(record.manifestDigest, MAX_PLUGIN_CONFIG_BYTES);
    await client.pushManifest(target.repository, target.tag ?? 'latest', DOCKER_MANIFEST_MEDIA_TYPE, record.manifestDigest, manifestBytes);
    this.events.emit('plugin', 'push', record.plugin.Id, { name: record.plugin.Name });
  }

  async call(reference: string, method: string, payload: unknown): Promise<Record<string, unknown>> {
    const record = this.resolve(reference);
    if (!record.plugin.Enabled) {throw new ImageEngineError(503, 'Plugin is not enabled: ' + record.plugin.Name);}
    if (!/^[A-Za-z][A-Za-z0-9.]*$/.test(method)) {throw new ImageEngineError(400, 'Plugin method name is invalid');}
    const result = await this.callSocket(record, method, payload, 30_000);
    const error = typeof result.Err === 'string' ? result.Err : '';
    if (error) {throw new ImageEngineError(500, error);}
    return result;
  }

  async callForCapability(reference: string, capability: string, method: string, payload: unknown): Promise<Record<string, unknown>> {
    const record = this.resolve(reference);
    const required = normalizeCapabilityType(capability);
    if (!pluginCapabilities(record.plugin.Config).includes(required)) {
      throw new ImageEngineError(501, 'Plugin does not provide the required capability: ' + capability);
    }
    return this.call(record.plugin.Id, method, payload);
  }

  info(): Record<string, readonly string[]> {
    const groups: Record<string, string[]> = {
      Volume: ['local'], Network: [...NETWORK_DRIVERS], Authorization: [], Log: [...LOG_DRIVERS],
    };
    for (const record of this.records.values()) {
      if (!record.plugin.Enabled) {continue;}
      for (const capability of pluginCapabilities(record.plugin.Config)) {
        const group = capability === 'volumedriver' ? 'Volume'
          : capability === 'networkdriver' ? 'Network'
            : capability === 'authorization' || capability === 'authz' ? 'Authorization'
              : capability === 'logdriver' ? 'Log' : undefined;
        if (group && !groups[group]!.includes(record.plugin.Name)) {groups[group]!.push(record.plugin.Name);}
      }
    }
    return Object.fromEntries(Object.entries(groups).map(([name, values]) => [name, values.sort()]));
  }

  private async createRecord(
    name: string,
    pluginReference: string,
    configValue: Record<string, unknown>,
    configDigest: string,
    manifestDigest: string,
    layers: readonly OciDescriptor[],
    sourceRootfs: string,
    swarmOwnership?: Readonly<{ swarmServiceId: string }>,
  ): Promise<PluginRecord> {
    const normalizedName = normalizePluginName(name);
    if ([...this.records.values()].some((record) => record.plugin.Name === normalizedName)) {
      throw new ImageEngineError(409, 'Plugin already exists: ' + normalizedName);
    }
    const id = randomBytes(32).toString('hex');
    const pluginRoot = this.pluginRoot(id);
    const rootfs = join(pluginRoot, 'rootfs');
    await mkdir(pluginRoot, { recursive: true, mode: 0o700 });
    try {
      await rename(sourceRootfs, rootfs);
      await ensurePluginDestination(rootfs, '/run/docker/plugins', true);
      const config = normalizePluginConfig(configValue);
      const record: PluginRecord = {
        plugin: {
          Id: id,
          Name: normalizedName,
          Enabled: false,
          PluginReference: pluginReference,
          Settings: initializeSettings(config),
          Config: config,
        },
        configDigest,
        manifestDigest,
        layers: layers.map((layer) => ({ ...layer })),
        createdAt: new Date().toISOString(),
        ...(swarmOwnership ? { swarmServiceId: swarmOwnership.swarmServiceId, swarmTaskIds: [] } : {}),
      };
      await this.save(record);
      this.records.set(id, record);
      return record;
    } catch (error) {
      await rm(pluginRoot, { recursive: true, force: true });
      throw error;
    }
  }

  private async createArtifact(configValue: Record<string, unknown>, rootfs: string): Promise<Readonly<{
    config: Record<string, unknown>;
    configDigest: string;
    manifestDigest: string;
    layers: readonly OciDescriptor[];
  }>> {
    const layer = await createRootfsLayer(this.images, rootfs);
    const config = normalizePluginConfig({ ...configValue, rootfs: { type: 'layers', diff_ids: [layer.diffId] } });
    const configBytes = Buffer.from(JSON.stringify(config), 'utf8');
    const configDigest = digestBytes('sha256', configBytes);
    await this.images.putBlobBuffer(configDigest, configBytes);
    const configDescriptor: OciDescriptor = { mediaType: PLUGIN_CONFIG_MEDIA_TYPE, digest: configDigest, size: configBytes.byteLength };
    const layerDescriptor: OciDescriptor = { mediaType: DOCKER_LAYER_GZIP_MEDIA_TYPE, digest: layer.digest, size: layer.size };
    const manifest: PluginManifest = { schemaVersion: 2, mediaType: DOCKER_MANIFEST_MEDIA_TYPE, config: configDescriptor, layers: [layerDescriptor] };
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    const manifestDigest = digestBytes('sha256', manifestBytes);
    await this.images.putBlobBuffer(manifestDigest, manifestBytes);
    return { config, configDigest, manifestDigest, layers: [layerDescriptor] };
  }

  private async fetchPlugin(remote: string, authValue: string | undefined, downloadLayers: boolean): Promise<PulledPlugin> {
    const reference = parseImageReference(remote);
    const registryAuth = decodeRegistryAuthHeader(authValue, reference.registry);
    const client = new RegistryClient(getRegistryOrigin(reference, this.config.insecureRegistries), registryAuth);
    const manifestReference = reference.digest ?? reference.tag ?? 'latest';
    const response = await client.fetchManifest(reference.repository, manifestReference);
    if (!isObject(response.body) || response.body.schemaVersion !== 2) {
      throw new ImageEngineError(502, 'Registry returned an invalid plugin manifest');
    }
    const mediaType = stringValue(response.body, 'mediaType') ?? response.mediaType;
    if (mediaType !== DOCKER_MANIFEST_MEDIA_TYPE || !isObject(response.body.config) || !Array.isArray(response.body.layers)) {
      throw new ImageEngineError(502, 'Registry reference is not a Docker plugin manifest');
    }
    const configDescriptor = parseDescriptor(response.body.config, 'plugin config');
    if (configDescriptor.mediaType !== PLUGIN_CONFIG_MEDIA_TYPE) {
      throw new ImageEngineError(502, 'Registry manifest does not contain a Docker plugin config');
    }
    if (configDescriptor.size > MAX_PLUGIN_CONFIG_BYTES) {
      throw new ImageEngineError(502, 'Plugin config exceeds the 16 MiB size limit');
    }
    const layers = response.body.layers.map((layer, index) => parseDescriptor(layer, 'plugin layer ' + index));
    if (layers.some((layer) => !isPluginLayerMediaType(layer.mediaType))) {
      throw new ImageEngineError(502, 'Registry plugin manifest contains an unsupported rootfs layer type');
    }
    await this.images.putBlobBuffer(response.digest, response.bytes);
    const configResponse = await client.fetchBlob(reference.repository, configDescriptor.digest);
    await this.images.putBlobResponse(configDescriptor.digest, configDescriptor.size, configResponse);
    const configBytes = await this.images.readBlob(configDescriptor.digest, MAX_PLUGIN_CONFIG_BYTES);
    const config = normalizePluginConfig(parseJson(configBytes, 'Registry plugin config'));
    const diffIds = asRecord(config.rootfs).diff_ids;
    if (!Array.isArray(diffIds) || diffIds.length !== layers.length || !diffIds.every((item) => typeof item === 'string')) {
      throw new ImageEngineError(502, 'Plugin config layer diff_ids do not match its manifest');
    }
    if (downloadLayers) {
      for (const layer of layers) {
        const layerResponse = await client.fetchBlob(reference.repository, layer.digest);
        await this.images.putBlobResponse(layer.digest, layer.size, layerResponse);
      }
    }
    const pluginReference = reference.digest
      ? imageReferenceDigest(reference, reference.digest)
      : imageReferenceTag(reference);
    const manifest: PluginManifest = { schemaVersion: 2, mediaType: DOCKER_MANIFEST_MEDIA_TYPE, config: configDescriptor, layers };
    return {
      reference,
      pluginReference,
      config,
      configBytes,
      configDigest: configDescriptor.digest,
      manifestDigest: response.digest,
      layers,
      manifest,
    };
  }

  private async unpackPulledRootfs(pulled: PulledPlugin): Promise<string> {
    const rootfs = await mkdtemp(join(this.temporaryDirectory, 'rootfs-'));
    try {
      for (const layer of pulled.layers) {
        if (!await this.images.hasBlob(layer.digest, layer.size)) {
          throw new ImageEngineError(500, 'Plugin rootfs layer is missing from local storage: ' + layer.digest);
        }
      }
      const rootfsInfo = asRecord(pulled.config.rootfs);
      const syntheticImage: StoredImage = {
        id: pulled.configDigest,
        configDigest: pulled.configDigest,
        manifestDigest: pulled.manifestDigest,
        indexDigest: null,
        registry: pulled.reference.registry,
        repository: pulled.reference.repository,
        platform: { os: 'linux', architecture: 'amd64' },
        repoTags: [],
        repoDigests: [],
        manifest: pulled.manifest as OciManifest,
        config: {
          os: 'linux',
          architecture: 'amd64',
          rootfs: {
            type: typeof rootfsInfo.type === 'string' ? rootfsInfo.type : 'layers',
            diff_ids: Array.isArray(rootfsInfo.diff_ids) ? rootfsInfo.diff_ids.filter((item): item is string => typeof item === 'string') : [],
          },
        },
        size: pulled.layers.reduce((total, layer) => total + layer.size, pulled.configBytes.byteLength),
        lastTagTime: null,
      };
      await prepareContainerRootfs(this.images, syntheticImage, rootfs);
      await ensurePluginDestination(rootfs, '/run/docker/plugins', true);
      return rootfs;
    } catch (error) {
      await rm(rootfs, { recursive: true, force: true });
      throw error;
    }
  }

  private resolve(reference: string): PluginRecord {
    const normalized = reference.trim();
    const idMatches = [...this.records.values()].filter((record) => record.plugin.Id.startsWith(normalized));
    if (/^[a-f0-9]{6,64}$/i.test(normalized) && idMatches.length > 0) {
      if (idMatches.length > 1) {throw new ImageEngineError(409, 'Plugin ID is ambiguous: ' + normalized);}
      return idMatches[0]!;
    }
    let name: string;
    try {name = normalizePluginName(normalized);}
    catch {throw new ImageEngineError(404, 'plugin "' + reference + '" not found');}
    const match = [...this.records.values()].find((record) => record.plugin.Name === name);
    if (!match) {throw new ImageEngineError(404, 'plugin "' + reference + '" not found');}
    return match;
  }

  private async startRuntime(record: PluginRecord, timeoutSeconds: number): Promise<void> {
    if (this.processes.has(record.plugin.Id)) {return;}
    const rootfs = join(this.pluginRoot(record.plugin.Id), 'rootfs');
    if (!await exists(rootfs)) {throw new ImageEngineError(500, 'Plugin rootfs is missing: ' + record.plugin.Name);}
    const runDirectory = this.execDirectory(record.plugin.Id);
    const bundle = this.bundlePath(record.plugin.Id);
    await rm(bundle, { recursive: true, force: true });
    await rm(runDirectory, { recursive: true, force: true });
    await mkdir(runDirectory, { recursive: true, mode: 0o700 });
    await mkdir(join(runDirectory, 'logging'), { mode: 0o700 });
    await mkdir(bundle, { recursive: true, mode: 0o700 });
    await this.writeRuntimeSpec(record, bundle, rootfs, runDirectory);
    await this.runRunc(['delete', '--force', record.plugin.Id]).catch(() => undefined);
    const stdout = createWriteStream(join(this.pluginRoot(record.plugin.Id), 'stdout.log'), { flags: 'a', mode: 0o600 });
    const stderr = createWriteStream(join(this.pluginRoot(record.plugin.Id), 'stderr.log'), { flags: 'a', mode: 0o600 });
    const child = spawn(this.config.runcBinary, [
      '--root', this.runtimeDirectory,
      '--log', join(this.pluginRoot(record.plugin.Id), 'runc.log'),
      '--log-format', 'json',
      'run', '--keep', '--pid-file', join(this.pluginRoot(record.plugin.Id), 'init.pid'),
      '--bundle', bundle,
      record.plugin.Id,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    child.stdout?.pipe(stdout);
    child.stderr?.pipe(stderr);
    const stopping = { value: false };
    const exited = waitForChild(child);
    const runtime: PluginRuntime = { child, stdout, stderr, stopping, exited };
    this.processes.set(record.plugin.Id, runtime);
    child.once('close', (code, signal) => {
      stdout.end();
      stderr.end();
      if (this.processes.get(record.plugin.Id) === runtime) {this.processes.delete(record.plugin.Id);}
      if (!stopping.value && !this.shuttingDown) {
        console.error('Plugin process exited:', record.plugin.Name, code, signal);
        const timer = setTimeout(() => {void this.restartAfterExit(record);}, 1_000);
        timer.unref();
      }
    });
    child.once('error', () => {stdout.end(); stderr.end();});
    try {await this.waitForActivation(record, timeoutSeconds, exited);}
    catch (error) {
      await this.stopRuntime(record).catch(() => undefined);
      throw error;
    }
  }

  private async restartAfterExit(record: PluginRecord): Promise<void> {
    const id = record.plugin.Id;
    const current = this.records.get(id);
    if (!current?.plugin.Enabled || this.shuttingDown || this.processes.has(id) || this.stoppingPlugins.has(id) || this.restarting.has(id)) {return;}
    const restart = this.startRuntime(current, 0);
    this.restarting.set(id, restart);
    try {await restart;}
    catch (error) {
      console.error('Plugin restart failed:', current.plugin.Name, errorMessage(error));
      const timer = setTimeout(() => {void this.restartAfterExit(current);}, 5_000);
      timer.unref();
    } finally {this.restarting.delete(id);}
  }

  private async stopRuntime(record: PluginRecord): Promise<void> {
    const runtime = this.processes.get(record.plugin.Id);
    if (runtime) {
      runtime.stopping.value = true;
      await this.runRunc(['kill', record.plugin.Id, 'SIGTERM']).catch(() => undefined);
      const terminated = runtime.exited.then(() => true, () => true);
      let exited = await Promise.race([terminated, delay(10_000, false, { ref: false })]);
      if (!exited) {
        await this.runRunc(['kill', record.plugin.Id, 'SIGKILL']).catch(() => undefined);
        runtime.child.kill('SIGTERM');
        exited = await Promise.race([terminated, delay(2_000, false, { ref: false })]);
      }
      if (!exited) {runtime.child.kill('SIGKILL'); await Promise.race([terminated, delay(2_000, false, { ref: false })]);}
      if (this.processes.get(record.plugin.Id) === runtime) {this.processes.delete(record.plugin.Id);}
    }
    await this.runRunc(['delete', '--force', record.plugin.Id]).catch(() => undefined);
    await rm(this.bundlePath(record.plugin.Id), { recursive: true, force: true });
    await rm(this.execDirectory(record.plugin.Id), { recursive: true, force: true });
  }

  private async waitForActivation(
    record: PluginRecord,
    timeoutSeconds: number,
    exited: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>,
  ): Promise<void> {
    const timeoutMs = timeoutSeconds > 0 ? timeoutSeconds * 1000 : 30_000;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      const exit = await Promise.race([exited.then((result) => result), delay(50).then(() => undefined)]);
      if (exit) {throw new ImageEngineError(500, 'Plugin exited before activating: ' + record.plugin.Name);}
      try {
        const response = await this.callSocket(record, 'Plugin.Activate', {}, Math.min(1_000, Math.max(100, deadline - Date.now())));
        const implemented = Array.isArray(response.Implements) ? response.Implements.filter((item): item is string => typeof item === 'string') : [];
        const expected = stringArray(asRecord(record.plugin.Config.Interface).Types);
        if (implemented.length === 0 || expected.some((type) => !implemented.some((item) => normalizeCapabilityType(item) === normalizeCapabilityType(type)))) {
          throw new ImageEngineError(500, 'Plugin activation response does not match its declared interfaces');
        }
        return;
      } catch (error) {
        lastError = error;
        await delay(250);
      }
    }
    throw new ImageEngineError(500, 'Plugin did not activate within ' + timeoutMs / 1000 + ' seconds: ' + errorMessage(lastError));
  }

  private async callSocket(record: PluginRecord, method: string, payload: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const socketName = stringValue(asRecord(record.plugin.Config.Interface), 'Socket') ?? '';
    if (!socketName || socketName.startsWith('/') || socketName.split(/[\\/]/).includes('..')) {
      throw new ImageEngineError(500, 'Plugin socket path is invalid');
    }
    const socketPath = join(this.execDirectory(record.plugin.Id), socketName);
    assertUnixSocketPath(socketPath);
    return new Promise((resolvePromise, rejectPromise) => {
      const request = httpRequest({
        socketPath,
        path: '/' + method.replace(/^\/+/, ''),
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_PLUGIN_RESPONSE_BYTES) {
            response.destroy(new ImageEngineError(502, 'Plugin response exceeded the 4 MiB size limit'));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.once('end', () => {
          if (response.statusCode !== 200) {
            rejectPromise(new ImageEngineError(500, 'Plugin method ' + method + ' returned HTTP ' + response.statusCode));
            return;
          }
          const bytes = Buffer.concat(chunks, size);
          if (bytes.length === 0) {resolvePromise({}); return;}
          try {
            const parsed: unknown = JSON.parse(bytes.toString('utf8')) as unknown;
            if (!isObject(parsed)) {throw new Error('response must be an object');}
            resolvePromise(parsed);
          } catch (error) {
            rejectPromise(new ImageEngineError(502, 'Plugin method ' + method + ' returned invalid JSON: ' + errorMessage(error)));
          }
        });
        response.once('error', rejectPromise);
      });
      request.setTimeout(Math.max(100, timeoutMs), () => request.destroy(new Error('Plugin method timed out: ' + method)));
      request.once('error', rejectPromise);
      request.end(JSON.stringify(payload ?? {}));
    });
  }

  private async writeRuntimeSpec(record: PluginRecord, bundle: string, rootfs: string, runDirectory: string): Promise<void> {
    const config = record.plugin.Config;
    const socketPath = join(rootfs, 'run', 'docker', 'plugins');
    await ensurePluginDestination(rootfs, '/run/docker/plugins', true);
    await ensurePluginDestination(rootfs, '/run/docker/logging', true);
    await mkdir(socketPath, { recursive: true, mode: 0o755 });
    for (const destination of ['/proc', '/dev', '/dev/pts', '/dev/shm', '/dev/mqueue', '/sys', '/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom']) {
      await ensurePluginDestination(rootfs, destination, destination !== '/dev/null' && destination !== '/dev/zero'
        && destination !== '/dev/full' && destination !== '/dev/random' && destination !== '/dev/urandom');
    }
    const mounts: Array<Record<string, unknown>> = [
      { destination: '/proc', type: 'proc', source: 'proc', options: ['nosuid', 'noexec', 'nodev'] },
      { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=65536k'] },
      { destination: '/dev/pts', type: 'devpts', source: 'devpts', options: ['nosuid', 'noexec', 'newinstance', 'ptmxmode=0666', 'mode=0620', 'gid=5'] },
      { destination: '/dev/shm', type: 'tmpfs', source: 'shm', options: ['nosuid', 'noexec', 'nodev', 'mode=1777', 'size=65536k'] },
      { destination: '/dev/mqueue', type: 'mqueue', source: 'mqueue', options: ['nosuid', 'noexec', 'nodev'] },
      { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', 'ro'] },
      { destination: '/run/docker/plugins', type: 'bind', source: runDirectory, options: ['rbind', 'rw', 'rshared'] },
      { destination: '/run/docker/logging', type: 'bind', source: join(runDirectory, 'logging'), options: ['bind', 'rw'] },
      ...['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom'].map((path) =>
        ({ destination: path, type: 'bind', source: path, options: ['rbind', 'rw'] })),
    ];
    const configMounts = asArray(config.Mounts);
    for (let index = 0; index < configMounts.length; index += 1) {
      const declaration = asRecord(configMounts[index]);
      const setting = asRecord(record.plugin.Settings.Mounts[index]);
      const source = stringValue(setting, 'Source') ?? stringValue(declaration, 'Source');
      const destination = stringValue(declaration, 'Destination');
      if (!source || !destination) {throw new ImageEngineError(400, 'Plugin mount requires a source and destination');}
      if (!source.startsWith('/') || !destination.startsWith('/')) {throw new ImageEngineError(400, 'Plugin mount paths must be absolute');}
      let sourceInfo: Awaited<ReturnType<typeof lstat>>;
      try {sourceInfo = await lstat(source);}
      catch (error) {throw new ImageEngineError(400, 'Plugin mount source does not exist: ' + source, { cause: error });}
      await ensurePluginDestination(rootfs, destination, sourceInfo.isDirectory());
      mounts.push({
        destination,
        type: stringValue(declaration, 'Type') ?? 'bind',
        source,
        options: stringArray(declaration.Options).length > 0 ? stringArray(declaration.Options) : ['rbind', 'rw'],
      });
    }
    const propagatedMount = stringValue(config, 'PropagatedMount');
    if (propagatedMount) {
      const propagatedRoot = join(this.pluginRoot(record.plugin.Id), 'propagated-mount');
      await mkdir(propagatedRoot, { recursive: true, mode: 0o755 });
      await ensurePluginDestination(rootfs, propagatedMount, true);
      mounts.push({ destination: propagatedMount, type: 'bind', source: propagatedRoot, options: ['rbind', 'rw', 'rshared'] });
    }
    const networkType = stringValue(config.Network, 'Type') ?? '';
    if (networkType !== '') {
      for (const path of ['/etc/hosts', '/etc/resolv.conf']) {
        await ensurePluginDestination(rootfs, path, false);
        mounts.push({ destination: path, type: 'bind', source: path, options: ['rbind', 'ro'] });
      }
    }
    const baseCapabilities = [
      'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FOWNER', 'CAP_FSETID', 'CAP_KILL', 'CAP_SETGID',
      'CAP_SETUID', 'CAP_SETPCAP', 'CAP_NET_BIND_SERVICE', 'CAP_NET_RAW', 'CAP_SYS_CHROOT',
      'CAP_MKNOD', 'CAP_AUDIT_WRITE', 'CAP_SETFCAP',
    ];
    const extraCapabilities = stringArray(asRecord(config.Linux).Capabilities).map(normalizeCapability);
    const capabilities = [...new Set([...baseCapabilities, ...extraCapabilities])];
    const user = asRecord(config.User);
    const uid = numberValue(user, 'UID', 0);
    const gid = numberValue(user, 'GID', 0);
    const interfaceConfig = asRecord(config.Interface);
    const socketName = stringValue(interfaceConfig, 'Socket') ?? '';
    if (!socketName || socketName.startsWith('/') || socketName.split(/[\\/]/).includes('..')) {
      throw new ImageEngineError(400, 'Plugin interface socket must be a relative path');
    }
    assertUnixSocketPath(join(runDirectory, socketName));
    await mkdir(dirname(join(runDirectory, socketName)), { recursive: true, mode: 0o700 });
    const args = [...stringArray(config.Entrypoint), ...record.plugin.Settings.Args];
    if (args.length === 0) {throw new ImageEngineError(400, 'Plugin config requires a non-empty Entrypoint');}
    const namespaces: Array<Record<string, unknown>> = [
      { type: 'pid' }, { type: 'network' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' },
    ];
    if (networkType === 'host') {removeNamespace(namespaces, 'network');}
    if (config.PidHost === true) {removeNamespace(namespaces, 'pid');}
    if (config.IpcHost === true) {removeNamespace(namespaces, 'ipc');}
    const deviceSpecs: Array<Record<string, unknown>> = [
      { path: '/dev/null', type: 'c', major: 1, minor: 3, fileMode: 0o666, uid: 0, gid: 0 },
      { path: '/dev/zero', type: 'c', major: 1, minor: 5, fileMode: 0o666, uid: 0, gid: 0 },
      { path: '/dev/full', type: 'c', major: 1, minor: 7, fileMode: 0o666, uid: 0, gid: 0 },
      { path: '/dev/random', type: 'c', major: 1, minor: 8, fileMode: 0o666, uid: 0, gid: 0 },
      { path: '/dev/urandom', type: 'c', major: 1, minor: 9, fileMode: 0o666, uid: 0, gid: 0 },
      { path: '/dev/tty', type: 'c', major: 5, minor: 0, fileMode: 0o666, uid: 0, gid: 0 },
    ];
    const deviceRules: Array<Record<string, unknown>> = deviceSpecs.map((device) => ({
      allow: true, type: device.type, major: device.major, minor: device.minor, access: 'rwm',
    }));
    for (const entry of record.plugin.Settings.Devices) {
      const devicePath = stringValue(entry, 'Path');
      if (!devicePath || !devicePath.startsWith('/dev/')) {throw new ImageEngineError(400, 'Plugin device Path must be an absolute /dev path');}
      const deviceInfo = await stat(devicePath);
      if (!deviceInfo.isCharacterDevice() && !deviceInfo.isBlockDevice()) {
        throw new ImageEngineError(400, 'Plugin device Path must name a character or block device: ' + devicePath);
      }
      const type = deviceInfo.isCharacterDevice() ? 'c' : 'b';
      const { major, minor } = linuxDeviceNumbers(deviceInfo.rdev);
      deviceSpecs.push({ path: devicePath, type, major, minor, fileMode: deviceInfo.mode & 0o7777, uid: deviceInfo.uid, gid: deviceInfo.gid });
      deviceRules.push({ allow: true, type, major, minor, access: 'rwm' });
    }
    if (asRecord(config.Linux).AllowAllDevices === true) {deviceRules.push({ allow: true, access: 'rwm' });}
    const linux: Record<string, unknown> = {
      namespaces,
      devices: deviceSpecs,
      resources: { devices: deviceRules },
      maskedPaths: ['/proc/acpi', '/proc/asound', '/proc/interrupts', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/sched_debug', '/proc/scsi', '/proc/timer_list', '/proc/timer_stats'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    };
    const spec = {
      ociVersion: '1.0.2',
      process: {
        terminal: false,
        user: { uid, gid, additionalGids: [] },
        args,
        env: ['PATH=' + DEFAULT_PLUGIN_PATH, ...record.plugin.Settings.Env],
        cwd: stringValue(config, 'WorkDir') || '/',
        capabilities: { bounding: capabilities, effective: capabilities, inheritable: extraCapabilities, permitted: capabilities, ambient: extraCapabilities },
        noNewPrivileges: false,
      },
      root: { path: resolve(rootfs), readonly: false },
      hostname: record.plugin.Id.slice(0, 12),
      mounts,
      linux,
    };
    await writeFile(join(bundle, 'config.json'), JSON.stringify(spec), { mode: 0o600 });
  }

  private async runRunc(args: readonly string[]): Promise<void> {
    await runCommand(this.config.runcBinary, ['--root', this.runtimeDirectory, ...args]);
  }

  private pluginRoot(id: string): string {return join(this.pluginDirectory, id);}
  private recordPath(id: string): string {return join(this.recordsDirectory, id + '.json');}
  private bundlePath(id: string): string {return join(this.bundleDirectory, id);}
  private execDirectory(id: string): string {
    const pluginKey = createHash('sha256').update(id).digest('hex').slice(0, 16);
    return join(this.execDirectoryRoot, pluginKey);
  }

  private async save(record: PluginRecord): Promise<void> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolvePromise) => {release = resolvePromise;});
    await previous;
    const path = this.recordPath(record.plugin.Id);
    const temp = path + '.tmp-' + process.pid + '-' + randomBytes(8).toString('hex');
    try {await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 }); await rename(temp, path);}
    finally {
      try {await rm(temp, { force: true });}
      finally {release();}
    }
  }

  private async releaseSwarmTaskLocked(taskId: string): Promise<void> {
    const record = [...this.records.values()].find((item) => item.swarmTaskIds?.includes(taskId));
    if (!record) {return;}
    const taskIds = (record.swarmTaskIds ?? []).filter((id) => id !== taskId);
    if (taskIds.length > 0) {
      const updated = { ...record, swarmTaskIds: taskIds };
      await this.save(updated);
      this.records.set(updated.plugin.Id, updated);
      return;
    }
    if (!record.swarmServiceId) {return;}
    await this.remove(record.plugin.Id, true);
  }

  private async withSwarmTaskLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.swarmTaskQueue;
    let release = (): void => undefined;
    this.swarmTaskQueue = new Promise<void>((resolvePromise) => {release = resolvePromise;});
    await previous;
    try {return await operation();}
    finally {release();}
  }

  private async readRecord(path: string): Promise<PluginRecord> {
    let value: unknown;
    try {value = JSON.parse(await readFile(path, 'utf8')) as unknown;}
    catch (error) {throw new ImageEngineError(500, 'Could not read plugin metadata: ' + errorMessage(error), { cause: error });}
    if (!isObject(value) || !isObject(value.plugin) || typeof value.plugin.Id !== 'string'
      || typeof value.plugin.Name !== 'string' || typeof value.plugin.Enabled !== 'boolean'
      || !isObject(value.plugin.Config) || !isObject(value.plugin.Settings)
      || (value.swarmServiceId !== undefined && typeof value.swarmServiceId !== 'string')
      || (value.swarmTaskIds !== undefined && (!Array.isArray(value.swarmTaskIds)
        || !value.swarmTaskIds.every((taskId) => typeof taskId === 'string')))
      || typeof value.configDigest !== 'string' || typeof value.manifestDigest !== 'string'
      || !Array.isArray(value.layers) || !value.layers.every((layer) => isObject(layer)
        && typeof layer.mediaType === 'string' && typeof layer.digest === 'string'
        && Number.isSafeInteger(layer.size) && Number(layer.size) >= 0)) {
      throw new ImageEngineError(500, 'Plugin metadata has an invalid shape: ' + path);
    }
    const settings = value.plugin.Settings;
    if (!Array.isArray(settings.Args) || !settings.Args.every((item) => typeof item === 'string')
      || !Array.isArray(settings.Env) || !settings.Env.every((item) => typeof item === 'string')
      || !Array.isArray(settings.Mounts) || !settings.Mounts.every(isObject)
      || !Array.isArray(settings.Devices) || !settings.Devices.every(isObject)) {
      throw new ImageEngineError(500, 'Plugin metadata has invalid settings: ' + path);
    }
    try {
      normalizeDigest(value.configDigest);
      normalizeDigest(value.manifestDigest);
      for (const layer of value.layers) {normalizeDigest(String(layer.digest));}
      normalizePluginConfig(value.plugin.Config);
      normalizePluginName(value.plugin.Name);
    } catch (error) {
      throw new ImageEngineError(500, 'Plugin metadata has invalid plugin data: ' + path, { cause: error });
    }
    return value as unknown as PluginRecord;
  }
}

type RootfsLayer = Readonly<{ digest: string; size: number; diffId: string }>;

async function createRootfsLayer(images: ImageStore, rootfs: string): Promise<RootfsLayer> {
  const temporary = await mkdtemp(join(images.dataRoot, '.plugin-layer-'));
  const layerPath = join(temporary, 'layer.tar.gz');
  const tar = spawn('tar', [
    '--create', '--file=-', '--directory=' + rootfs, '--numeric-owner', '--sort=name', '--format=gnu', '.',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const closed = waitForChild(tar);
  const diffId = new HashTransform();
  const compressed = new HashTransform();
  try {
    await pipeline(tar.stdout!, diffId, createGzip({ level: 9 }), compressed, createWriteStream(layerPath, { flags: 'wx', mode: 0o600 }));
    const result = await closed;
    if (result.code !== 0) {
      throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not create plugin rootfs layer');
    }
    const stored = await images.putBlobStream(createReadStream(layerPath));
    const digest = compressed.hexDigest();
    if (stored.digest !== digest || stored.size !== compressed.size) {
      throw new ImageEngineError(500, 'Created plugin layer failed its digest check');
    }
    return { digest, size: compressed.size, diffId: diffId.hexDigest() };
  } catch (error) {
    tar.kill('SIGTERM');
    await closed.catch(() => undefined);
    if (error instanceof ImageEngineError) {throw error;}
    throw new ImageEngineError(500, 'Could not package plugin rootfs: ' + errorMessage(error), { cause: error });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function listTarEntries(archivePath: string): Promise<string[]> {
  const child = spawn('tar', ['--list', '--file=' + archivePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_PLUGIN_ARCHIVE_INDEX_BYTES) {child.kill('SIGTERM'); return;}
    chunks.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const result = await waitForChild(child);
  if (size > MAX_PLUGIN_ARCHIVE_INDEX_BYTES) {throw new ImageEngineError(413, 'Plugin archive contains too many entries');}
  if (result.code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Plugin archive is not a valid tar file');}
  const names: string[] = [];
  const normalized = new Set<string>();
  for (const raw of Buffer.concat(chunks, size).toString('utf8').split('\n')) {
    if (!raw) {continue;}
    const name = normalizeArchiveMember(raw);
    if (normalized.has(name)) {throw new ImageEngineError(400, 'Plugin archive contains duplicate path: ' + name);}
    normalized.add(name);
    names.push(raw);
  }
  return names;
}

async function readTarEntry(archivePath: string, member: string, maxBytes: number): Promise<Buffer> {
  const child = spawn('tar', ['--extract', '--to-stdout', '--file=' + archivePath, '--', member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {child.kill('SIGTERM'); return;}
    chunks.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const result = await waitForChild(child);
  if (size > maxBytes) {throw new ImageEngineError(413, 'Plugin archive entry exceeded its size limit: ' + member);}
  if (result.code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Could not read plugin archive entry ' + member);}
  return Buffer.concat(chunks, size);
}

async function extractPluginArchive(archivePath: string, destination: string): Promise<void> {
  await runCommand('tar', [
    '--extract', '--file=' + archivePath, '--directory=' + destination,
    '--no-same-owner', '--no-same-permissions', '--delay-directory-restore', '--warning=no-unknown-keyword',
  ]);
}

function normalizeArchiveMember(value: string): string {
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new ImageEngineError(400, 'Plugin archive contains an unsafe path: ' + value);
  }
  let normalized = value;
  while (normalized.startsWith('./')) {normalized = normalized.slice(2);}
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized) {return '.';}
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '' || segment === '.')) {
    throw new ImageEngineError(400, 'Plugin archive contains an unsafe path: ' + value);
  }
  return normalized;
}

function ensurePluginDestination(rootfs: string, destination: string, directory: boolean): Promise<string> {
  return ensureRootfsDestination(rootfs, destination, directory);
}

function normalizePluginConfig(value: unknown): Record<string, unknown> {
  if (!isObject(value)) {throw new ImageEngineError(400, 'Plugin config must be a JSON object');}
  const raw = value;
  const interfaceValue = asRecord(raw.Interface);
  const types = interfaceValue.Types;
  if (!Array.isArray(types) || types.length === 0 || !types.every((item) => typeof item === 'string' && item.length > 0)) {
    throw new ImageEngineError(400, 'Plugin Interface.Types must contain strings');
  }
  const socket = interfaceValue.Socket;
  if (typeof socket !== 'string' || !socket || socket.startsWith('/') || socket.includes('\0') || socket.split(/[\\/]/).includes('..')) {
    throw new ImageEngineError(400, 'Plugin Interface.Socket must be a safe relative path');
  }
  if (interfaceValue.ProtocolScheme !== undefined
    && !['', 'moby.plugins.http/v1'].includes(String(interfaceValue.ProtocolScheme))) {
    throw new ImageEngineError(400, 'Plugin Interface.ProtocolScheme must use HTTP v1');
  }
  const entrypoint = requireStringArray(raw.Entrypoint, 'Plugin Entrypoint');
  if (entrypoint.length === 0 || !entrypoint[0] || entrypoint.some((item) => item.includes('\0'))) {
    throw new ImageEngineError(400, 'Plugin Entrypoint must contain executable strings without NUL bytes');
  }
  const networkValue = raw.Network === undefined ? { Type: 'null' } : raw.Network;
  if (!isObject(networkValue) || typeof networkValue.Type !== 'string') {throw new ImageEngineError(400, 'Plugin Network.Type must be a string');}
  const linuxRaw = raw.Linux === undefined ? {} : raw.Linux;
  if (!isObject(linuxRaw)) {throw new ImageEngineError(400, 'Plugin Linux config must be an object');}
  if (linuxRaw.AllowAllDevices !== undefined && typeof linuxRaw.AllowAllDevices !== 'boolean') {
    throw new ImageEngineError(400, 'Plugin Linux.AllowAllDevices must be a boolean');
  }
  for (const field of ['IpcHost', 'PidHost'] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {throw new ImageEngineError(400, 'Plugin ' + field + ' must be a boolean');}
  }
  const capabilities = requireStringArray(linuxRaw.Capabilities ?? [], 'Plugin Linux.Capabilities');
  const devices = normalizePluginEntries(linuxRaw.Devices ?? [], 'Plugin Linux.Devices', ['Name', 'Description']);
  const mounts = normalizePluginEntries(raw.Mounts ?? [], 'Plugin Mounts', ['Name', 'Description', 'Destination', 'Type']);
  const env = normalizePluginEntries(raw.Env ?? [], 'Plugin Env', ['Name', 'Description', 'Value']);
  const mountNames = new Set<string>();
  for (const item of mounts) {
    const destination = item.Destination;
    if (typeof destination !== 'string' || !destination.startsWith('/') || destination.includes('\0')) {
      throw new ImageEngineError(400, 'Plugin mount Destination must be an absolute path');
    }
    validateSettable(item, 'mount');
    if (typeof item.Source !== 'undefined' && typeof item.Source !== 'string') {throw new ImageEngineError(400, 'Plugin mount Source must be a string');}
    if (typeof item.Source === 'string' && item.Source && !item.Source.startsWith('/')) {
      throw new ImageEngineError(400, 'Plugin mount Source must be an absolute host path');
    }
    if (typeof item.Source === 'string' && item.Source.includes('\0')) {throw new ImageEngineError(400, 'Plugin mount Source cannot contain NUL bytes');}
    if (item.Type !== 'bind') {throw new ImageEngineError(400, 'Plugin mount Type must be bind');}
    if (destination.split('/').includes('..')) {throw new ImageEngineError(400, 'Plugin mount Destination cannot contain back traversals');}
    if (typeof item.Options !== 'undefined') {item.Options = requireStringArray(item.Options, 'Plugin mount Options');}
    if (mountNames.has(String(item.Name))) {throw new ImageEngineError(400, 'Plugin mount names must be unique');}
    mountNames.add(String(item.Name));
  }
  const envNames = new Set<string>();
  for (const item of env) {
    if (typeof item.Value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(item.Name))) {
      throw new ImageEngineError(400, 'Plugin environment entries require a valid Name and string Value');
    }
    validateSettable(item, 'env');
    if (envNames.has(String(item.Name))) {throw new ImageEngineError(400, 'Plugin environment names must be unique');}
    envNames.add(String(item.Name));
  }
  const deviceNames = new Set<string>();
  for (const item of devices) {
    if (typeof item.Path !== 'undefined' && typeof item.Path !== 'string') {throw new ImageEngineError(400, 'Plugin device Path must be a string');}
    if (typeof item.Path === 'string' && item.Path && (!item.Path.startsWith('/dev/') || item.Path.split('/').includes('..'))) {
      throw new ImageEngineError(400, 'Plugin device Path must be below /dev');
    }
    validateSettable(item, 'device');
    if (deviceNames.has(String(item.Name))) {throw new ImageEngineError(400, 'Plugin device names must be unique');}
    deviceNames.add(String(item.Name));
  }
  const argsRaw = raw.Args === undefined ? { Name: 'args', Description: '', Settable: [], Value: [] } : raw.Args;
  if (!isObject(argsRaw) || typeof argsRaw.Name !== 'string' || typeof argsRaw.Description !== 'string') {
    throw new ImageEngineError(400, 'Plugin Args must contain Name and Description strings');
  }
  const argsSettable = normalizeSettable(argsRaw.Settable, 'Plugin Args.Settable');
  const argsValue = argsRaw.Value === undefined ? [] : requireStringArray(argsRaw.Value, 'Plugin Args.Value');
  if (argsValue.some((item) => item.includes('\0'))) {throw new ImageEngineError(400, 'Plugin Args.Value cannot contain NUL bytes');}
  if (typeof raw.WorkDir !== 'undefined' && typeof raw.WorkDir !== 'string') {throw new ImageEngineError(400, 'Plugin WorkDir must be a string');}
  if (typeof raw.WorkDir === 'string' && raw.WorkDir && (!raw.WorkDir.startsWith('/') || raw.WorkDir.split('/').includes('..'))) {
    throw new ImageEngineError(400, 'Plugin WorkDir must be a safe absolute path');
  }
  for (const field of ['Description', 'Documentation', 'PropagatedMount'] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') {throw new ImageEngineError(400, 'Plugin ' + field + ' must be a string');}
  }
  const userRaw = raw.User === undefined ? {} : raw.User;
  if (!isObject(userRaw)) {throw new ImageEngineError(400, 'Plugin User must be an object');}
  const uid = optionalUnsignedInteger(userRaw.UID, 'Plugin User.UID');
  const gid = optionalUnsignedInteger(userRaw.GID, 'Plugin User.GID');
  const propagatedMount = typeof raw.PropagatedMount === 'string' ? raw.PropagatedMount : '';
  if (propagatedMount && (!propagatedMount.startsWith('/') || propagatedMount.split('/').includes('..'))) {
    throw new ImageEngineError(400, 'Plugin PropagatedMount must be a safe absolute path');
  }
  const config: Record<string, unknown> = {
    ...cloneJson(raw),
    Description: typeof raw.Description === 'string' ? raw.Description : '',
    Documentation: typeof raw.Documentation === 'string' ? raw.Documentation : '',
    Interface: { ...interfaceValue, Types: [...types], Socket: socket },
    Entrypoint: entrypoint,
    WorkDir: typeof raw.WorkDir === 'string' ? raw.WorkDir : '',
    User: { ...userRaw, ...(uid !== undefined ? { UID: uid } : {}), ...(gid !== undefined ? { GID: gid } : {}) },
    Network: { ...networkValue },
    Linux: {
      ...linuxRaw,
      Capabilities: capabilities,
      AllowAllDevices: linuxRaw.AllowAllDevices === true,
      Devices: devices,
    },
    PropagatedMount: propagatedMount,
    IpcHost: raw.IpcHost === true,
    PidHost: raw.PidHost === true,
    Mounts: mounts,
    Env: env,
    Args: { ...argsRaw, Settable: argsSettable, Value: argsValue },
  };
  if (raw.rootfs !== undefined) {
    if (!isObject(raw.rootfs) || !Array.isArray(raw.rootfs.diff_ids)
      || !raw.rootfs.diff_ids.every((item) => typeof item === 'string')) {
      throw new ImageEngineError(400, 'Plugin rootfs must contain a diff_ids string array');
    }
    for (const digest of raw.rootfs.diff_ids) {
      try {normalizeDigest(digest);}
      catch (error) {throw new ImageEngineError(400, 'Plugin rootfs contains an invalid diff ID', { cause: error });}
    }
    config.rootfs = { ...raw.rootfs, type: typeof raw.rootfs.type === 'string' ? raw.rootfs.type : 'layers', diff_ids: [...raw.rootfs.diff_ids] };
  }
  return config;
}

function normalizePluginEntries(value: unknown, label: string, required: readonly string[]): Record<string, unknown>[] {
  if (!Array.isArray(value)) {throw new ImageEngineError(400, label + ' must be an array');}
  return value.map((entry, index) => {
    if (!isObject(entry)) {throw new ImageEngineError(400, label + '[' + index + '] must be an object');}
    const normalized = cloneJson(entry);
    for (const key of required) {
      if (typeof normalized[key] !== 'string') {throw new ImageEngineError(400, label + '[' + index + '].' + key + ' must be a string');}
    }
    normalized.Settable = normalizeSettable(normalized.Settable, label + '[' + index + '].Settable');
    return normalized;
  });
}

function normalizeSettable(value: unknown, label: string): string[] {
  if (value === null || value === undefined) {return [];}
  return requireStringArray(value, label);
}

function validateSettable(entry: Record<string, unknown>, kind: 'mount' | 'env' | 'device'): void {
  const allowed = kind === 'mount' ? new Set(['source']) : kind === 'device' ? new Set(['path']) : new Set(['value']);
  for (const field of normalizeSettable(entry.Settable, 'Plugin Settable')) {
    if (!allowed.has(field.toLowerCase())) {throw new ImageEngineError(400, 'Plugin Settable contains unsupported field: ' + field);}
  }
}

function initializeSettings(config: Record<string, unknown>): PluginSettings {
  return {
    Args: [...stringArray(asRecord(config.Args).Value)],
    Devices: asArray(asRecord(config.Linux).Devices).map((item) => {
      const entry = asRecord(item);
      return { Name: entry.Name, ...(typeof entry.Path === 'string' ? { Path: entry.Path } : {}) };
    }),
    Env: asArray(config.Env).map((item) => {
      const entry = asRecord(item);
      return String(entry.Name) + '=' + String(entry.Value ?? '');
    }),
    Mounts: asArray(config.Mounts).map((item) => {
      const entry = asRecord(item);
      return { Name: entry.Name, ...(typeof entry.Source === 'string' ? { Source: entry.Source } : {}) };
    }),
  };
}

function pluginCapabilities(config: Record<string, unknown>): string[] {
  return stringArray(asRecord(config.Interface).Types).map(normalizeCapabilityType);
}

function normalizeCapabilityType(value: string): string {
  const capability = value.split('/', 1)[0]!.split('.').at(-1) ?? value;
  return capability.toLowerCase();
}

function assertUnixSocketPath(path: string): void {
  if (Buffer.byteLength(path) >= 108) {
    throw new ImageEngineError(400, 'Plugin interface socket path exceeds the Unix socket path limit');
  }
}

function pluginPrivileges(config: Record<string, unknown>): Record<string, unknown>[] {
  const privileges: Record<string, unknown>[] = [];
  const network = stringValue(config.Network, 'Type') ?? '';
  if (network && network !== 'null' && network !== 'bridge') {
    privileges.push({ Name: 'network', Description: 'permissions to access a network', Value: [network] });
  }
  if (config.IpcHost === true) {privileges.push({ Name: 'host ipc namespace', Description: 'allow access to host ipc namespace', Value: ['true'] });}
  if (config.PidHost === true) {privileges.push({ Name: 'host pid namespace', Description: 'allow access to host pid namespace', Value: ['true'] });}
  for (const item of asArray(config.Mounts)) {
    const source = stringValue(item, 'Source');
    if (source !== undefined) {privileges.push({ Name: 'mount', Description: 'host path to mount', Value: [source] });}
  }
  for (const item of asArray(asRecord(config.Linux).Devices)) {
    const path = stringValue(item, 'Path');
    if (path !== undefined) {privileges.push({ Name: 'device', Description: 'host device to access', Value: [path] });}
  }
  if (asRecord(config.Linux).AllowAllDevices === true) {
    privileges.push({ Name: 'allow-all-devices', Description: "allow 'rwm' access to all devices", Value: ['true'] });
  }
  const capabilities = stringArray(asRecord(config.Linux).Capabilities);
  if (capabilities.length > 0) {
    privileges.push({ Name: 'capabilities', Description: 'list of additional capabilities required', Value: capabilities });
  }
  return privileges;
}

function normalizePrivileges(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'Plugin privileges must be an array');}
  return value.map((item, index) => {
    if (!isObject(item) || typeof item.Name !== 'string' || !Array.isArray(item.Value)
      || !item.Value.every((entry) => typeof entry === 'string')) {
      throw new ImageEngineError(400, 'Plugin privilege at index ' + index + ' is invalid');
    }
    return { Name: item.Name, Value: [...item.Value].sort() };
  }).sort((left, right) => String(left.Name).localeCompare(String(right.Name)));
}

function validatePrivileges(required: readonly Record<string, unknown>[], accepted: readonly Record<string, unknown>[]): void {
  const expected = normalizePrivileges(required);
  const actual = normalizePrivileges(accepted);
  if (expected.length !== actual.length || expected.some((item, index) => item.Name !== actual[index]?.Name
    || JSON.stringify(item.Value) !== JSON.stringify(actual[index]?.Value))) {
    throw new ImageEngineError(403, 'Plugin privileges do not match the permissions required by this plugin');
  }
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, label + ' must be an array of strings');
  }
  return [...value];
}

function optionalUnsignedInteger(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new ImageEngineError(400, label + ' must be an unsigned 32-bit integer');
  }
  return value;
}

function assertSettable(value: unknown, field: string, name: string): void {
  if (!isObject(value) || !normalizeSettable(value.Settable, 'Plugin Settable').some((item) => item.toLowerCase() === field)) {
    throw new ImageEngineError(400, 'Plugin setting is not configurable: ' + name);
  }
}

function normalizePluginName(value: string): string {
  try {
    const reference = parseImageReference(value);
    if (reference.digest) {throw new Error('Plugin names cannot use digests');}
    return imageReferenceTag(reference);
  } catch (error) {
    throw new ImageEngineError(400, 'Invalid plugin name: ' + value, { cause: error });
  }
}

function parseDescriptor(value: unknown, label: string): OciDescriptor {
  if (!isObject(value) || typeof value.mediaType !== 'string' || typeof value.digest !== 'string'
    || !Number.isSafeInteger(value.size) || Number(value.size) < 0) {
    throw new ImageEngineError(502, 'Registry returned an invalid ' + label + ' descriptor');
  }
  try {return { mediaType: value.mediaType, digest: normalizeDigest(value.digest), size: Number(value.size) };}
  catch (error) {throw new ImageEngineError(502, 'Registry returned an invalid ' + label + ' digest', { cause: error });}
}

function isPluginLayerMediaType(value: string): boolean {
  return new Set([
    DOCKER_LAYER_GZIP_MEDIA_TYPE,
    'application/vnd.oci.image.layer.v1.tar+gzip',
    'application/vnd.oci.image.layer.v1.tar',
    'application/vnd.docker.image.rootfs.diff.tar',
    'application/vnd.oci.image.layer.v1.tar+zstd',
  ]).has(value);
}

function buildManifest(record: PluginRecord, configSize: number): Buffer {
  const manifest: PluginManifest = {
    schemaVersion: 2,
    mediaType: DOCKER_MANIFEST_MEDIA_TYPE,
    config: { mediaType: PLUGIN_CONFIG_MEDIA_TYPE, digest: record.configDigest, size: configSize },
    layers: record.layers,
  };
  return Buffer.from(JSON.stringify(manifest), 'utf8');
}

async function blobSize(images: ImageStore, digest: string): Promise<number> {
  if (!await images.hasBlob(digest)) {throw new ImageEngineError(500, 'Plugin blob is missing from local storage: ' + digest);}
  return (await stat(images.blobPath(digest))).size;
}

function waitForChild(child: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise);
    child.once('close', (code, signal) => resolvePromise({ code, signal }));
  });
}

function runCommand(binary: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', (error) => rejectPromise(new ImageEngineError(500, 'Could not execute ' + binary + ': ' + error.message, { cause: error })));
    child.once('close', (code) => code === 0
      ? resolvePromise(Buffer.concat(stdout).toString('utf8'))
      : rejectPromise(new ImageEngineError(500, Buffer.concat(stderr).toString('utf8').trim() || binary + ' exited with code ' + code)));
  });
}

function normalizeCapability(value: string): string {
  const normalized = value.startsWith('CAP_') ? value.toUpperCase() : 'CAP_' + value.toUpperCase();
  if (!/^CAP_[A-Z0-9_]+$/.test(normalized)) {throw new ImageEngineError(400, 'Invalid plugin Linux capability: ' + value);}
  return normalized;
}

function removeNamespace(namespaces: Array<Record<string, unknown>>, type: string): void {
  const index = namespaces.findIndex((item) => item.type === type);
  if (index >= 0) {namespaces.splice(index, 1);}
}

function asRecord(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringArray(value: unknown): string[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, 'Expected an array of strings');
  }
  return [...value];
}

function stringValue(value: unknown, key: string): string | undefined {
  const item = asRecord(value)[key];
  return typeof item === 'string' ? item : undefined;
}

function numberValue(value: unknown, key: string, fallback: number): number {
  const item = asRecord(value)[key];
  return typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? item : fallback;
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(bytes: Buffer, label: string): unknown {
  try {return JSON.parse(bytes.toString('utf8')) as unknown;}
  catch (error) {throw new ImageEngineError(400, label + ' is not valid JSON', { cause: error });}
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseFilterBoolean(value: string): boolean {
  if (value === '1' || value.toLowerCase() === 'true') {return true;}
  if (value === '0' || value.toLowerCase() === 'false') {return false;}
  throw new ImageEngineError(400, 'Plugin enable filter must be true or false');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

class HashTransform extends Transform {
  private readonly hash = createHash('sha256');
  size = 0;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    this.hash.update(chunk);
    callback(null, chunk);
  }

  hexDigest(): string {
    return 'sha256:' + this.hash.digest('hex');
  }
}

class SizeLimitTransform extends Transform {
  private size = 0;

  constructor(private readonly limit: number) {super();}

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.limit) {
      callback(new ImageEngineError(413, 'Plugin archive exceeds the 32 GiB limit'));
      return;
    }
    callback(null, chunk);
  }
}

async function exists(path: string): Promise<boolean> {
  try {await lstat(path); return true;}
  catch (error) {if (isMissingFile(error)) {return false;} throw error;}
}
