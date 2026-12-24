import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { type OciImageConfiguration } from '../images/types.js';
import { ensureRootfsDestination } from './rootfs.js';
import { lstatOrUndefined, resolveRootfsPath } from './rootfs-path.js';
import { type ContainerMount, type JsonObject } from './types.js';
import { ContainerStore, isJsonObject } from './store.js';

export type VolumeRecord = Readonly<{
  name: string;
  driver: string;
  mountpoint: string;
  createdAt: string;
  labels: Readonly<Record<string, string>>;
  options: Readonly<Record<string, string>> | null;
  scope: string;
  anonymous: boolean;
}>;
type ImageMountSource = Readonly<{ path: string; imageId: string }>;
type ImageMountResolver = (reference: string, subpath: string) => Promise<ImageMountSource>;
export interface PluginVolumeClient {
  canonicalName(reference: string): string;
  callForCapability(reference: string, capability: string, method: string, payload: unknown): Promise<Record<string, unknown>>;
}
type ActivePluginMount = Readonly<{ driver: string; name: string; containerId: string; mountpoint: string }>;

const ANONYMOUS_VOLUME_LABEL = 'com.docker.volume.anonymous';

export class VolumeManager {
  readonly volumesDirectory: string;
  private readonly recordsDirectory: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private pluginClient: PluginVolumeClient | undefined;
  private readonly activePluginMounts = new Map<string, ActivePluginMount>();

  constructor(private readonly containers: ContainerStore) {
    this.volumesDirectory = join(containers.dataRoot, 'volumes');
    this.recordsDirectory = join(this.volumesDirectory, 'metadata');
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.volumesDirectory, { recursive: true, mode: 0o700 }),
    ]);
  }

  setPluginClient(client: PluginVolumeClient): void {
    this.pluginClient = client;
  }

  async create(nameValue: string | undefined, driver = 'local', labels: Readonly<Record<string, string>> = {}, options: Readonly<Record<string, string>> | null = null, anonymous = false): Promise<VolumeRecord> {
    const name = nameValue || randomBytes(32).toString('hex');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {throw new ImageEngineError(400, 'Invalid volume name: ' + name);}
    if (name.length < 2) {
      throw new ImageEngineError(400, 'volume name is too short, names should be at least two alphanumeric characters');
    }
    if (anonymous) {labels = { ...labels, [ANONYMOUS_VOLUME_LABEL]: '' };}
    const normalizedOptions = normalizeVolumeOptions(options);
    const normalizedDriver = driver === 'local' ? driver : this.requirePluginClient().canonicalName(driver);
    if (normalizedDriver === 'local') {validateLocalVolumeOptions(normalizedOptions);}
    return this.withWriteLock(async () => {
      const existing = await this.getIfExists(name);
      if (existing) {
        if (normalizedDriver !== existing.driver) {
          throw new ImageEngineError(409, 'Volume ' + name + ' already exists with a different driver');
        }
        return existing;
      }
      if (normalizedDriver === 'local') {
        const mountpoint = join(this.volumesDirectory, name, '_data');
        await mkdir(mountpoint, { recursive: true, mode: 0o755 });
        const record: VolumeRecord = {
          name,
          driver: normalizedDriver,
          mountpoint,
          createdAt: new Date().toISOString(),
          labels,
          options: normalizedOptions,
          scope: 'local',
          anonymous,
        };
        try {await this.write(record);}
        catch (error) {await rm(join(this.volumesDirectory, name), { recursive: true, force: true }); throw error;}
        return record;
      }

      const client = this.requirePluginClient();
      await client.callForCapability(normalizedDriver, 'volumedriver', 'VolumeDriver.Create', { Name: name, Opts: normalizedOptions ?? {} });
      try {
        const pathResponse = await client.callForCapability(normalizedDriver, 'volumedriver', 'VolumeDriver.Path', { Name: name });
        const mountpoint = absolutePluginMountpoint(pathResponse.Mountpoint, 'VolumeDriver.Path');
        const capabilities = await client.callForCapability(normalizedDriver, 'volumedriver', 'VolumeDriver.Capabilities', {});
        const scope = stringValue(asObject(capabilities.Capabilities), 'Scope') === 'global' ? 'global' : 'local';
        const record: VolumeRecord = {
          name,
          driver: normalizedDriver,
          mountpoint,
          createdAt: new Date().toISOString(),
          labels,
          options: normalizedOptions,
          scope,
          anonymous,
        };
        await this.write(record);
        return record;
      } catch (error) {
        await client.callForCapability(normalizedDriver, 'volumedriver', 'VolumeDriver.Remove', { Name: name }).catch(() => undefined);
        throw error;
      }
    });
  }

  async list(): Promise<readonly VolumeRecord[]> {
    const entries = await import('node:fs/promises').then(({ readdir }) => readdir(this.recordsDirectory, { withFileTypes: true }));
    const volumes: VolumeRecord[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        volumes.push(await this.read(join(this.recordsDirectory, entry.name)));
      }
    }
    return volumes.sort((left, right) => left.name.localeCompare(right.name));
  }

  async get(name: string): Promise<VolumeRecord> {
    const volume = await this.getIfExists(name);
    if (!volume) {throw new ImageEngineError(404, 'get ' + name + ': no such volume');}
    return volume;
  }

  async attach(
    id: string,
    rootfs: string,
    hostConfig: JsonObject,
    imageConfig: OciImageConfiguration,
    config: JsonObject,
    resolveImageMount: ImageMountResolver,
  ): Promise<readonly ContainerMount[]> {
    const mounts: ContainerMount[] = [];
    const clientMounts: ContainerMount[] = [];
    const clientMountDestinations = new Set<string>();
    const mountedDestinations = new Set<string>();
    const locallyCreatedAnonymousVolumes = new Set<string>();
    if (hostConfig.VolumeDriver !== undefined && hostConfig.VolumeDriver !== null && typeof hostConfig.VolumeDriver !== 'string') {
      throw new ImageEngineError(400, 'HostConfig.VolumeDriver must be a string');
    }
    const volumeDriver = typeof hostConfig.VolumeDriver === 'string' && hostConfig.VolumeDriver ? hostConfig.VolumeDriver : 'local';
    const binds = hostConfig.Binds;
    if (Array.isArray(binds)) {
      for (const value of binds) {
        if (typeof value !== 'string') {throw new ImageEngineError(400, 'Binds must contain strings');}
        const parts = value.split(':');
        if (parts.length < 2 || parts.length > 3 || !parts[1]?.startsWith('/')) {
          throw new ImageEngineError(400, 'Bind mount must use /source:/destination[:options]');
        }
        const [sourceValue, destination, optionValue = 'rw'] = parts as [string, string, string?];
        assertMountDestination(destination);
        if (clientMountDestinations.has(destination)) {throw new ImageEngineError(400, 'Duplicate mount destination: ' + destination);}
        clientMountDestinations.add(destination);
        const options = parseBindMode(optionValue, !sourceValue.startsWith('/'));
        const readWrite = !options.includes('ro');
        if (sourceValue.startsWith('/')) {
          await ensureHostPath(sourceValue);
          await ensureRootfsDestination(rootfs, destination, await isDirectory(sourceValue));
          clientMounts.push({ type: 'bind', name: '', source: sourceValue, destination, driver: '', mode: optionValue, readWrite, propagation: options.find((option) => option.includes('private') || option.includes('shared') || option.includes('slave')) ?? 'rprivate', anonymous: false });
        } else {
          const volume = await this.create(sourceValue || undefined, volumeDriver, {}, null, !sourceValue);
          if (!sourceValue) {locallyCreatedAnonymousVolumes.add(volume.name);}
          const noCopy = options.includes('nocopy') || options.includes('volume-nocopy');
          const volumeSource = await this.mountVolume(id, rootfs, destination, volume, readWrite, optionValue, noCopy);
          clientMounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: optionValue, readWrite, propagation: '', anonymous: !sourceValue,
            ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        }
        mountedDestinations.add(destination);
      }
    }

    const explicitMounts = hostConfig.Mounts;
    if (Array.isArray(explicitMounts)) {
      for (const raw of explicitMounts) {
        if (!isJsonObject(raw)) {throw new ImageEngineError(400, 'Mount entries must be objects');}
        const type = stringValue(raw, 'Type') ?? 'volume';
        const destination = stringValue(raw, 'Target');
        const source = stringValue(raw, 'Source') ?? '';
        if (!destination?.startsWith('/')) {throw new ImageEngineError(400, 'Mount Target must be an absolute container path');}
        assertMountDestination(destination);
        if (clientMountDestinations.has(destination)) {throw new ImageEngineError(400, 'Duplicate mount destination: ' + destination);}
        clientMountDestinations.add(destination);
        const readWrite = raw.ReadOnly !== true;
        if (type === 'bind') {
          if (!source.startsWith('/')) {throw new ImageEngineError(400, 'Bind mount Source must be an absolute host path');}
          await ensureHostPath(source, true);
          clientMounts.push({ type: 'bind', name: '', source, destination, driver: '', mode: readWrite ? 'rw' : 'ro', readWrite, propagation: stringValue(asObject(raw.BindOptions), 'Propagation') ?? 'rprivate', anonymous: false });
          await ensureRootfsDestination(rootfs, destination, await isDirectory(source));
        } else if (type === 'volume') {
          if (raw.VolumeOptions !== undefined && !isJsonObject(raw.VolumeOptions)) {
            throw new ImageEngineError(400, 'VolumeOptions must be an object');
          }
          const volumeOptions = asObject(raw.VolumeOptions);
          const noCopy = volumeOptions.NoCopy === true;
          if (volumeOptions.Subpath !== undefined && typeof volumeOptions.Subpath !== 'string') {
            throw new ImageEngineError(400, 'VolumeOptions.Subpath must be a string');
          }
          const subpath = typeof volumeOptions.Subpath === 'string' ? volumeOptions.Subpath : '';
          const labels = stringRecord(volumeOptions.Labels);
          if (volumeOptions.DriverConfig !== undefined && !isJsonObject(volumeOptions.DriverConfig)) {
            throw new ImageEngineError(400, 'VolumeOptions.DriverConfig must be an object');
          }
          const driverConfig = asObject(volumeOptions.DriverConfig);
          const driver = stringValue(driverConfig, 'Name') || volumeDriver;
          const driverOptions = driverConfig.Options === undefined
            ? null
            : stringRecordOrError(driverConfig.Options, 'VolumeOptions.DriverConfig.Options');
          const volume = await this.create(source || undefined, driver, labels, driverOptions, !source);
          if (!source) {locallyCreatedAnonymousVolumes.add(volume.name);}
          const volumeSource = await this.mountVolume(id, rootfs, destination, volume, readWrite, readWrite ? 'rw' : 'ro', noCopy || subpath !== '', subpath);
          clientMounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: readWrite ? 'rw' : 'ro', readWrite, propagation: '', anonymous: !source,
            ...(volume.driver !== 'local' ? { pluginSubpath: subpath } : {}) });
        } else if (type === 'image') {
          if (!source) {throw new ImageEngineError(400, 'Image mounts require a Source image reference');}
          if (raw.ImageOptions !== undefined && !isJsonObject(raw.ImageOptions)) {
            throw new ImageEngineError(400, 'ImageOptions must be an object');
          }
          const imageOptions = asObject(raw.ImageOptions);
          if (imageOptions.Subpath !== undefined && typeof imageOptions.Subpath !== 'string') {
            throw new ImageEngineError(400, 'ImageOptions.Subpath must be a string');
          }
          const imageMount = await resolveImageMount(source, typeof imageOptions.Subpath === 'string' ? imageOptions.Subpath : '');
          await ensureRootfsDestination(rootfs, destination, await isDirectory(imageMount.path));
          clientMounts.push({
            type: 'image',
            name: source,
            imageId: imageMount.imageId,
            source: imageMount.path,
            destination,
            driver: '',
            mode: 'ro',
            readWrite: false,
            propagation: '',
            anonymous: false,
          });
        } else if (type === 'tmpfs') {
          const options = mountTmpfsOptions(raw.TmpfsOptions);
          clientMounts.push({ type: 'tmpfs', name: '', source: 'tmpfs', destination, driver: '', mode: readWrite ? 'rw' : 'ro', readWrite, propagation: '', anonymous: false,
            tmpfsOptions: await prepareTmpfsDestination(rootfs, destination, options) });
        } else {
          throw new ImageEngineError(400, 'Mount Type must be bind, volume, image, or tmpfs');
        }
        mountedDestinations.add(destination);
      }
    }

    // Explicit tmpfs mounts replace the volumes that the image declares at the same path.
    if (isJsonObject(hostConfig.Tmpfs)) {
      for (const [destination, rawOptions] of Object.entries(hostConfig.Tmpfs)) {
        if (!destination.startsWith('/')) {throw new ImageEngineError(400, 'Tmpfs destinations must be absolute paths');}
        if (mountedDestinations.has(destination)) {continue;}
        const options = typeof rawOptions === 'string' ? parseTmpfsOptions(rawOptions) : {};
        mounts.push({ type: 'tmpfs', name: '', source: 'tmpfs', destination, driver: '', mode: typeof rawOptions === 'string' ? rawOptions : 'rw', readWrite: options.ro !== true, propagation: '', anonymous: false,
          tmpfsOptions: await prepareTmpfsDestination(rootfs, destination, options) });
        mountedDestinations.add(destination);
      }
    }

    const imageVolumes = imageConfig.config?.Volumes;
    if (isJsonObject(imageVolumes)) {
      for (const destination of Object.keys(imageVolumes)) {
        if (mountedDestinations.has(destination)) {continue;}
        if (!destination.startsWith('/')) {throw new ImageEngineError(502, 'Image declares a volume with a non-absolute path');}
        const volume = await this.create(undefined, volumeDriver, {}, null, true);
        locallyCreatedAnonymousVolumes.add(volume.name);
        const volumeSource = await this.mountVolume(id, rootfs, destination, volume, true, 'rw', false);
        mounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: 'rw', readWrite: true, propagation: '', anonymous: true,
          ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        mountedDestinations.add(destination);
      }
    }

    const configVolumes = config.Volumes;
    if (isJsonObject(configVolumes)) {
      for (const destination of Object.keys(configVolumes)) {
        if (mountedDestinations.has(destination)) {continue;}
        if (!destination.startsWith('/')) {throw new ImageEngineError(400, 'Container volume destinations must be absolute paths');}
        const volume = await this.create(undefined, volumeDriver, {}, null, true);
        locallyCreatedAnonymousVolumes.add(volume.name);
        const volumeSource = await this.mountVolume(id, rootfs, destination, volume, true, 'rw', false);
        mounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: 'rw', readWrite: true, propagation: '', anonymous: true,
          ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        mountedDestinations.add(destination);
      }
    }

    const volumesFrom = hostConfig.VolumesFrom;
    if (volumesFrom !== undefined && volumesFrom !== null) {
      if (!Array.isArray(volumesFrom)) {throw new ImageEngineError(400, 'VolumesFrom must be an array of strings');}
      for (const rawReference of volumesFrom) {
        const { reference, readOnly } = parseVolumesFrom(rawReference);
        const sourceContainer = await this.containers.get(reference);
        for (const sourceMount of sourceContainer.mounts) {
          const readWrite = sourceMount.readWrite && !readOnly;
          let inheritedMount: ContainerMount = {
            ...sourceMount,
            readWrite,
            mode: withReadWriteMode(sourceMount.mode, readWrite),
          };
          if (sourceMount.type === 'bind') {
            await ensureHostPath(sourceMount.source, true);
            await ensureRootfsDestination(rootfs, sourceMount.destination, await isDirectory(sourceMount.source));
          } else if (sourceMount.type === 'volume') {
            const volume = await this.get(sourceMount.name);
            let volumeSource: string;
            if (volume.driver === 'local') {
              await this.ensureMounted(volume);
              volumeSource = await resolveExistingVolumeSource(volume, sourceMount.source);
            } else {
              const mountpoint = await this.mountPluginVolume(volume, id);
              volumeSource = await resolveVolumeSubpath({ ...volume, mountpoint }, sourceMount.pluginSubpath ?? volumeSubpath(volume.mountpoint, sourceMount.source));
            }
            await ensureRootfsDestination(rootfs, sourceMount.destination, (await lstat(volumeSource)).isDirectory());
            inheritedMount = {
              ...inheritedMount,
              name: volume.name,
              source: volumeSource,
              driver: volume.driver,
            };
          } else if (sourceMount.type === 'tmpfs') {
            await ensureRootfsDestination(rootfs, sourceMount.destination, true);
          } else if (sourceMount.type === 'image') {
            await ensureHostPath(sourceMount.source, true);
            await ensureRootfsDestination(rootfs, sourceMount.destination, await isDirectory(sourceMount.source));
            inheritedMount = { ...inheritedMount, readWrite: false, mode: 'ro' };
          } else {
            throw new ImageEngineError(500, 'Container has an unsupported mount type: ' + String(sourceMount.type));
          }

          const existingIndex = mounts.findIndex((mount) => mount.destination === sourceMount.destination);
          if (existingIndex >= 0) {
            const existing = mounts[existingIndex]!;
            if (existing.type === 'volume' && existing.anonymous
              && locallyCreatedAnonymousVolumes.has(existing.name) && existing.name !== inheritedMount.name) {
              await this.remove(existing.name);
              locallyCreatedAnonymousVolumes.delete(existing.name);
            }
            mounts[existingIndex] = inheritedMount;
          } else {
            mounts.push(inheritedMount);
          }
          mountedDestinations.add(sourceMount.destination);
        }
      }
    }

    for (const clientMount of clientMounts) {
      const existingIndex = mounts.findIndex((mount) => mount.destination === clientMount.destination);
      if (existingIndex >= 0) {
        const existing = mounts[existingIndex]!;
        if (existing.type === 'volume' && existing.anonymous
          && locallyCreatedAnonymousVolumes.has(existing.name) && existing.name !== clientMount.name) {
          await this.remove(existing.name);
          locallyCreatedAnonymousVolumes.delete(existing.name);
        }
        mounts[existingIndex] = clientMount;
      } else {
        mounts.push(clientMount);
      }
    }
    return mounts;
  }

  async remove(name: string): Promise<number> {
    const volume = await this.get(name);
    return this.withWriteLock(async () => {
      if (volume.driver !== 'local') {
        for (const [key, mount] of [...this.activePluginMounts.entries()]) {
          if (mount.driver !== volume.driver || mount.name !== volume.name) {continue;}
          await this.requirePluginClient().callForCapability(volume.driver, 'volumedriver', 'VolumeDriver.Unmount', {
            Name: volume.name,
            ID: mount.containerId,
          });
          this.activePluginMounts.delete(key);
        }
        await this.requirePluginClient().callForCapability(volume.driver, 'volumedriver', 'VolumeDriver.Remove', { Name: volume.name });
      } else if (await isMountPoint(volume.mountpoint)) {
        try {await runSystemCommand('umount', [volume.mountpoint]);}
        catch (error) {throw new ImageEngineError(500, 'Could not unmount volume ' + name + ': ' + errorMessage(error), { cause: error });}
      }
      const reclaimed = volume.driver === 'local' ? await directorySize(join(this.volumesDirectory, volume.name)) : 0;
      if (volume.driver === 'local') {await rm(join(this.volumesDirectory, volume.name), { recursive: true, force: true });}
      await rm(this.recordPath(volume.name), { force: true });
      return reclaimed;
    });
  }

  async mountPluginVolumes(containerId: string, mounts: readonly ContainerMount[]): Promise<readonly ContainerMount[]> {
    const updated: ContainerMount[] = [];
    const mountpoints = new Map<string, string>();
    for (const mount of mounts) {
      if (mount.type !== 'volume' || mount.driver === 'local') {updated.push(mount); continue;}
      const volume = await this.get(mount.name);
      const mountpoint = mountpoints.get(volume.name) ?? await this.mountPluginVolume(volume, containerId);
      mountpoints.set(volume.name, mountpoint);
      const source = await resolveVolumeSubpath({ ...volume, mountpoint }, mount.pluginSubpath ?? volumeSubpath(volume.mountpoint, mount.source));
      updated.push({ ...mount, source });
    }
    return updated;
  }

  async unmountPluginVolumes(containerId: string): Promise<void> {
    const active = [...this.activePluginMounts.entries()].filter(([, mount]) => mount.containerId === containerId);
    for (const [key, mount] of active) {
      await this.requirePluginClient().callForCapability(mount.driver, 'volumedriver', 'VolumeDriver.Unmount', {
        Name: mount.name,
        ID: containerId,
      });
      this.activePluginMounts.delete(key);
    }
  }

  async inUse(name: string): Promise<boolean> {
    const containers = await this.containers.list();
    return containers.some((container) => container.mounts.some((mount) => mount.type === 'volume' && mount.name === name));
  }

  async usesDriver(driver: string): Promise<boolean> {
    return (await this.list()).some((volume) => volume.driver === driver);
  }

  matchesDriverFilter(volumeDriver: string, filter: string): boolean {
    if (volumeDriver === filter) {return true;}
    if (volumeDriver === 'local' || !this.pluginClient) {return false;}
    try {return this.pluginClient.canonicalName(filter) === volumeDriver;}
    catch {return false;}
  }

  private async mountVolume(
    containerId: string,
    rootfs: string,
    destination: string,
    volume: VolumeRecord,
    _readWrite: boolean,
    _mode: string,
    noCopy: boolean,
    subpath = '',
  ): Promise<string> {
    const sourceVolume = volume.driver === 'local'
      ? (await this.ensureMounted(volume), volume)
      : { ...volume, mountpoint: await this.mountPluginVolume(volume, containerId) };
    const source = await resolveVolumeSubpath(sourceVolume, subpath);
    const sourceInfo = await lstat(source);
    const target = await ensureRootfsDestination(rootfs, destination, sourceInfo.isDirectory());
    if (sourceInfo.isDirectory() && !noCopy) {
      const [content, volumeContent] = await Promise.all([readdir(target), readdir(source)]);
      if (content.length > 0 && volumeContent.length === 0) {
        await cp(target, source, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true, verbatimSymlinks: true });
      }
    }
    return source;
  }

  private async ensureMounted(volume: VolumeRecord): Promise<void> {
    if (volume.driver !== 'local') {return;}
    await this.withWriteLock(async () => {
      const options = volume.options ?? {};
      validateLocalVolumeOptions(options);
      if (!options.type || !options.device || await isMountPoint(volume.mountpoint)) {return;}
      const args = ['-t', options.type];
      if (options.o) {args.push('-o', options.o);}
      args.push(options.device, volume.mountpoint);
      try {await runSystemCommand('mount', args);}
      catch (error) {throw new ImageEngineError(500, 'Could not mount volume ' + volume.name + ': ' + errorMessage(error), { cause: error });}
    });
  }

  private async mountPluginVolume(volume: VolumeRecord, containerId: string): Promise<string> {
    const key = [volume.driver, volume.name, containerId].join('\0');
    const existing = this.activePluginMounts.get(key);
    if (existing) {return existing.mountpoint;}
    const response = await this.requirePluginClient().callForCapability(volume.driver, 'volumedriver', 'VolumeDriver.Mount', {
      Name: volume.name,
      ID: containerId,
    });
    const mountpoint = absolutePluginMountpoint(response.Mountpoint, 'VolumeDriver.Mount');
    this.activePluginMounts.set(key, { driver: volume.driver, name: volume.name, containerId, mountpoint });
    return mountpoint;
  }

  private requirePluginClient(): PluginVolumeClient {
    if (!this.pluginClient) {throw new ImageEngineError(501, 'Docker volume plugins are not available');}
    return this.pluginClient;
  }

  private async getIfExists(name: string): Promise<VolumeRecord | undefined> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {return undefined;}
    try {return await this.read(this.recordPath(name));}
    catch (error) {if (isMissingFile(error)) {return undefined;} throw error;}
  }

  private recordPath(name: string): string {
    return join(this.recordsDirectory, name + '.json');
  }

  private async write(record: VolumeRecord): Promise<void> {
    const path = this.recordPath(record.name);
    const temp = path + '.tmp-' + process.pid + '-' + randomUUID();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 }); await rename(temp, path);}
    finally {await rm(temp, { force: true });}
  }

  private async read(path: string): Promise<VolumeRecord> {
    const value: unknown = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!isJsonObject(value) || typeof value.name !== 'string' || typeof value.mountpoint !== 'string'
      || typeof value.driver !== 'string' || typeof value.createdAt !== 'string') {
      throw new ImageEngineError(500, 'Volume metadata is malformed: ' + path);
    }
    return {
      ...value,
      labels: isJsonObject(value.labels) ? stringRecord(value.labels) : {},
      options: isJsonObject(value.options) ? stringRecord(value.options) : null,
      scope: typeof value.scope === 'string' ? value.scope : 'local',
      anonymous: value.anonymous === true,
    } as unknown as VolumeRecord;
  }

  private async withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => {release = resolve;});
    await previous;
    try {return await action();}
    finally {release();}
  }
}

function asObject(value: unknown): JsonObject {return isJsonObject(value) ? value : {};}
function stringValue(value: JsonObject, key: string): string | undefined {return typeof value[key] === 'string' ? value[key] as string : undefined;}
function absolutePluginMountpoint(value: unknown, method: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || value.split('/').includes('..')) {
    throw new ImageEngineError(502, method + ' returned an invalid mountpoint');
  }
  return resolve(value);
}

function volumeSubpath(mountpoint: string, source: string): string {
  const subpath = relative(mountpoint, source);
  if (subpath === '..' || subpath.startsWith('..' + sep)) {
    throw new ImageEngineError(400, 'Volume mount source resolves outside the plugin mountpoint');
  }
  return subpath;
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (!isJsonObject(value)) {return {};}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
function stringRecordOrError(value: unknown, field: string): Readonly<Record<string, string>> {
  if (!isJsonObject(value) || !Object.values(value).every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, field + ' must be an object with string values');
  }
  return value as Readonly<Record<string, string>>;
}
function parseVolumesFrom(value: unknown): Readonly<{ reference: string; readOnly: boolean }> {
  if (typeof value !== 'string') {throw new ImageEngineError(400, 'VolumesFrom must contain strings');}
  const parts = value.split(':');
  const reference = parts[0]?.trim() ?? '';
  if (!reference || parts.length > 2 || (parts.length === 2 && parts[1] !== 'ro' && parts[1] !== 'rw')) {
    throw new ImageEngineError(400, 'VolumesFrom entries must use <container>[:<ro|rw>]');
  }
  return { reference, readOnly: parts[1] === 'ro' };
}
function withReadWriteMode(mode: string, readWrite: boolean): string {
  const options = mode.split(',').map((option) => option.trim()).filter((option) => option && option !== 'rw' && option !== 'ro');
  options.push(readWrite ? 'rw' : 'ro');
  return options.join(',');
}
function normalizeVolumeOptions(value: Readonly<Record<string, string>> | null): Readonly<Record<string, string>> | null {
  if (!value || Object.keys(value).length === 0) {return null;}
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}
function validateLocalVolumeOptions(options: Readonly<Record<string, string>> | null): void {
  if (!options) {return;}
  const allowed = new Set(['type', 'device', 'o', 'size']);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {throw new ImageEngineError(400, 'Invalid local volume option: ' + key);}
  }
  if (options.size !== undefined) {throw new ImageEngineError(501, 'Local volume filesystem quotas are not available');}
  const needsMount = options.type !== undefined || options.device !== undefined || options.o !== undefined;
  if (needsMount && (!options.type || !options.device)) {
    throw new ImageEngineError(400, 'Local volume mount options require both type and device');
  }
}
async function isMountPoint(path: string): Promise<boolean> {
  const mountInfo = await readFile('/proc/self/mountinfo', 'utf8');
  const encodedPath = path.replace(/\\/g, '\\134').replace(/ /g, '\\040').replace(/\t/g, '\\011').replace(/\n/g, '\\012');
  return mountInfo.split('\n').some((line) => line.split(' ')[4] === encodedPath);
}
function runSystemCommand(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('close', (code) => code === 0
      ? resolve()
      : reject(new Error(command + ' ' + args.join(' ') + ' failed: ' + Buffer.concat(stderr).toString('utf8').trim())));
  });
}
function errorMessage(error: unknown): string {return error instanceof Error ? error.message : String(error);}
async function ensureHostPath(path: string, requireExisting = false): Promise<void> {
  try {await lstat(path);}
  catch (error) {
    if (isMissingFile(error) && !requireExisting) {await mkdir(path, { recursive: true, mode: 0o755 });}
    else if (isMissingFile(error)) {throw new ImageEngineError(400, 'Bind mount source does not exist: ' + path);}
    else {throw error;}
  }
}
async function isDirectory(path: string): Promise<boolean> {
  try {return (await lstat(path)).isDirectory();}
  catch (error) {if (isMissingFile(error)) {return true;} throw error;}
}
async function resolveVolumeSubpath(volume: VolumeRecord, subpath: string): Promise<string> {
  if (subpath.includes('\0') || subpath.startsWith('/') || subpath.split('/').includes('..')) {
    throw new ImageEngineError(400, 'VolumeOptions.Subpath must be relative and cannot contain back traversals');
  }
  const volumeRoot = resolve(volume.mountpoint);
  const requestedPath = resolve(volumeRoot, subpath || '.');
  if (!isPathWithin(volumeRoot, requestedPath)) {
    throw new ImageEngineError(400, 'VolumeOptions.Subpath resolves outside the volume');
  }
  try {
    const [resolvedRoot, resolvedPath] = await Promise.all([realpath(volumeRoot), realpath(requestedPath)]);
    if (!isPathWithin(resolvedRoot, resolvedPath)) {
      throw new ImageEngineError(400, 'VolumeOptions.Subpath resolves outside the volume');
    }
    return resolvedPath;
  } catch (error) {
    if (isMissingPath(error)) {throw new ImageEngineError(400, 'VolumeOptions.Subpath does not exist: ' + subpath);}
    throw error;
  }
}
async function resolveExistingVolumeSource(volume: VolumeRecord, source: string): Promise<string> {
  const volumeRoot = resolve(volume.mountpoint);
  const requestedPath = resolve(source);
  if (!isPathWithin(volumeRoot, requestedPath)) {
    throw new ImageEngineError(400, 'Inherited volume mount source resolves outside the volume');
  }
  try {
    const [resolvedRoot, resolvedPath] = await Promise.all([realpath(volumeRoot), realpath(requestedPath)]);
    if (!isPathWithin(resolvedRoot, resolvedPath)) {
      throw new ImageEngineError(400, 'Inherited volume mount source resolves outside the volume');
    }
    return resolvedPath;
  } catch (error) {
    if (isMissingPath(error)) {throw new ImageEngineError(400, 'Inherited volume mount source does not exist');}
    throw error;
  }
}
function isPathWithin(base: string, target: string): boolean {
  const pathFromBase = relative(base, target);
  return pathFromBase === '' || (pathFromBase !== '..' && !pathFromBase.startsWith('..' + sep));
}
function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

async function directorySize(path: string): Promise<number> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {info = await lstat(path);}
  catch (error) {if (isMissingFile(error)) {return 0;} throw error;}
  if (!info.isDirectory()) {return info.isFile() ? info.size : 0;}
  let size = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    size += await directorySize(join(path, entry.name));
  }
  return size;
}

const tmpfsFlags = new Set(['rw', 'ro', 'suid', 'nosuid', 'dev', 'nodev', 'exec', 'noexec', 'sync', 'async', 'dirsync',
  'atime', 'noatime', 'diratime', 'nodiratime', 'relatime', 'norelatime', 'strictatime', 'nostrictatime', 'tmpcopyup']);
const tmpfsSettings = new Set(['size', 'mode', 'uid', 'gid', 'nr_inodes', 'nr_blocks', 'mpol']);

function parseTmpfsOptions(value: string): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const option of value.split(',').filter(Boolean)) {
    const separator = option.indexOf('=');
    setTmpfsOption(result, separator < 0 ? option : option.slice(0, separator), separator < 0 ? undefined : option.slice(separator + 1));
  }
  return result;
}

function setTmpfsOption(result: Record<string, unknown>, key: string, setting: string | undefined): void {
  if (setting === undefined ? !tmpfsFlags.has(key) : !tmpfsSettings.has(key)) {
    throw new ImageEngineError(400, 'Invalid tmpfs option ' + JSON.stringify(setting === undefined ? key : key + '=' + setting));
  }
  if (setting === undefined) {
    // The last flag of an opposing pair wins, as it does for mount.
    delete result[key.startsWith('no') ? key.slice(2) : 'no' + key];
    if (key === 'rw') {delete result.ro;}
    if (key === 'ro') {delete result.rw;}
    result[key] = true;
  } else if (key === 'size') {result.size = parseSize(setting);}
  else if (key === 'mode') {
    if (!/^(?:0o)?[0-7]+$/.test(setting)) {throw new ImageEngineError(400, 'Invalid tmpfs mode: ' + setting);}
    result.mode = Number.parseInt(setting.replace(/^0o/, ''), 8);
  } else {result[key] = setting;}
}

function mountTmpfsOptions(value: unknown): Readonly<Record<string, unknown>> {
  const options = asObject(value);
  const result: Record<string, unknown> = {};
  if (options.SizeBytes !== undefined && options.SizeBytes !== null) {
    if (typeof options.SizeBytes !== 'number' || !Number.isSafeInteger(options.SizeBytes) || options.SizeBytes < 0) {
      throw new ImageEngineError(400, 'TmpfsOptions.SizeBytes must be a non-negative integer');
    }
    if (options.SizeBytes > 0) {result.size = options.SizeBytes;}
  }
  if (options.Mode !== undefined && options.Mode !== null) {
    if (typeof options.Mode !== 'number' || !Number.isSafeInteger(options.Mode) || options.Mode < 0 || options.Mode > 0o7777) {
      throw new ImageEngineError(400, 'TmpfsOptions.Mode must be a valid file mode');
    }
    if (options.Mode > 0) {result.mode = options.Mode;}
  }
  if (options.Options !== undefined && options.Options !== null) {
    if (!Array.isArray(options.Options)) {throw new ImageEngineError(400, 'TmpfsOptions.Options must be an array');}
    for (const entry of options.Options as unknown[]) {
      if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2 || !entry.every((item): item is string => typeof item === 'string')) {
        throw new ImageEngineError(400, 'TmpfsOptions.Options entries must contain a name and an optional value');
      }
      setTmpfsOption(result, entry[0]!, entry[1]);
    }
  }
  return result;
}

const bindModeGroups: readonly (readonly string[])[] = [
  ['rw', 'ro'],
  ['z', 'Z'],
  ['private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave'],
  ['consistent', 'cached', 'delegated'],
  ['nocopy', 'volume-nocopy'],
];

/** Validates a bind mode. An ignored typo in `ro` would leave the source writable. */
function parseBindMode(mode: string, volume: boolean): readonly string[] {
  if (!mode) {return [];}
  const options = mode.split(',');
  const groups = options.map((option) => bindModeGroups.findIndex((group) => group.includes(option)));
  if (groups.includes(-1) || new Set(groups).size !== groups.length || (!volume && groups.includes(4))) {
    throw new ImageEngineError(400, 'invalid mode: ' + mode);
  }
  return options;
}

function assertMountDestination(destination: string): void {
  if (posix.normalize(destination).replace(/\/+$/, '') === '') {
    throw new ImageEngineError(400, "invalid mount specification: destination can't be '/'");
  }
}

function parseSize(value: string): number | string {
  const match = /^(\d+)([kmg]?)$/i.exec(value);
  if (!match?.[1]) {return value;}
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'g' ? 1024 ** 3 : suffix === 'm' ? 1024 ** 2 : suffix === 'k' ? 1024 : 1;
  return Number(match[1]) * multiplier;
}

/** The runtime gives a tmpfs the mode of the directory below it. Docker uses 1777 when the image has none. */
async function prepareTmpfsDestination(rootfs: string, destination: string, options: Readonly<Record<string, unknown>>):
  Promise<Readonly<Record<string, unknown>>> {
  const missing = !await lstatOrUndefined(await resolveRootfsPath(rootfs, destination));
  await ensureRootfsDestination(rootfs, destination, true);
  return missing && options.mode === undefined ? { ...options, mode: 0o1777 } : options;
}
