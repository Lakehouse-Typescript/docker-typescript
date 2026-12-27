import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { type OciImageConfiguration } from '../images/types.js';
import { MetadataDirectory } from '../storage/metadata-directory.js';
import { cleanPath, mountTmpfsOptions, parseBind, parseTmpfsOptions, parseVolumesFrom } from './mount-options.js';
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
  private readonly records: MetadataDirectory<VolumeRecord>;
  private writeQueue: Promise<void> = Promise.resolve();
  private pluginClient: PluginVolumeClient | undefined;
  private readonly activePluginMounts = new Map<string, ActivePluginMount>();

  constructor(private readonly containers: ContainerStore) {
    this.volumesDirectory = join(containers.dataRoot, 'volumes');
    this.recordsDirectory = join(this.volumesDirectory, 'metadata');
    this.records = new MetadataDirectory(this.recordsDirectory, (path) => this.read(path), isMissingFile);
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
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
      throw new ImageEngineError(400, 'create ' + name + ': "' + name + '" includes invalid characters for a local volume name, only '
        + '"[a-zA-Z0-9][a-zA-Z0-9_.-]" are allowed. If you intended to pass a host directory, use absolute path');
    }
    if (name.length < 2) {
      throw new ImageEngineError(400, 'create ' + name + ': volume name is too short, names should be at least two alphanumeric characters');
    }
    if (anonymous) {labels = { ...labels, [ANONYMOUS_VOLUME_LABEL]: '' };}
    const normalizedOptions = normalizeVolumeOptions(options);
    let normalizedDriver = driver;
    if (driver !== 'local') {
      try {normalizedDriver = this.requirePluginClient().canonicalName(driver);}
      catch (error) {
        if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
        throw new ImageEngineError(404, 'create ' + name + ': error looking up volume plugin ' + driver + ': ' + error.message, { cause: error });
      }
    }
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
    const volumes = [...(await this.records.records()).values()];
    return structuredClone(volumes.sort((left, right) => left.name.localeCompare(right.name)));
  }

  async get(name: string): Promise<VolumeRecord> {
    const volume = await this.getIfExists(name);
    if (!volume) {throw new ImageEngineError(404, 'get ' + name + ': no such volume');}
    return volume;
  }

  /** Prepares the mounts of a new container. Anonymous volumes are removed again when that fails. */
  async attach(
    id: string,
    rootfs: string,
    hostConfig: JsonObject,
    imageConfig: OciImageConfiguration,
    config: JsonObject,
    resolveImageMount: ImageMountResolver,
  ): Promise<readonly ContainerMount[]> {
    const created = new Set<string>();
    try {return await this.attachMounts(id, rootfs, hostConfig, imageConfig, config, resolveImageMount, created);}
    catch (error) {
      for (const name of created) {await this.remove(name).catch(() => undefined);}
      throw error;
    }
  }

  private async attachMounts(
    id: string,
    rootfs: string,
    hostConfig: JsonObject,
    imageConfig: OciImageConfiguration,
    config: JsonObject,
    resolveImageMount: ImageMountResolver,
    createdAnonymousVolumes: Set<string>,
  ): Promise<readonly ContainerMount[]> {
    const mounts: ContainerMount[] = [];
    const clientMounts: ContainerMount[] = [];
    const mountedDestinations = new Set<string>();
    const createVolume = async (name: string | undefined, driver: string, labels: Readonly<Record<string, string>>,
      options: Parameters<VolumeManager['create']>[3], anonymous: boolean): Promise<VolumeRecord> => {
      const volume = await this.create(name, driver, labels, options, anonymous);
      if (anonymous) {createdAnonymousVolumes.add(volume.name);}
      return volume;
    };
    if (hostConfig.VolumeDriver !== undefined && hostConfig.VolumeDriver !== null && typeof hostConfig.VolumeDriver !== 'string') {
      throw new ImageEngineError(400, 'HostConfig.VolumeDriver must be a string');
    }
    const volumeDriver = typeof hostConfig.VolumeDriver === 'string' && hostConfig.VolumeDriver ? hostConfig.VolumeDriver : 'local';
    const binds = hostConfig.Binds;
    if (Array.isArray(binds)) {
      for (const value of binds) {
        const { source: sourceValue, destination, mode, options } = parseBind(value);
        const readWrite = !options.includes('ro');
        if (sourceValue.startsWith('/')) {
          await ensureHostPath(sourceValue);
          await ensureRootfsDestination(rootfs, destination, await isDirectory(sourceValue));
          clientMounts.push({ type: 'bind', name: '', source: sourceValue, destination, driver: '', mode, readWrite, propagation: options.find((option) => /private|shared|slave/.test(option)) ?? 'rprivate', anonymous: false });
        } else {
          const volume = await createVolume(sourceValue || undefined, volumeDriver, {}, null, !sourceValue);
          if (!sourceValue) {createdAnonymousVolumes.add(volume.name);}
          const noCopy = options.includes('nocopy') || options.includes('volume-nocopy');
          const volumeSource = await this.mountVolume(id, rootfs, destination, volume, readWrite, mode, noCopy);
          clientMounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode, readWrite, propagation: '', anonymous: !sourceValue,
            ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        }
        mountedDestinations.add(destination);
      }
    }

    const explicitMounts = hostConfig.Mounts;
    if (Array.isArray(explicitMounts)) {
      for (const raw of explicitMounts as JsonObject[]) {
        const type = stringValue(raw, 'Type')!;
        const destination = cleanPath(stringValue(raw, 'Target')!);
        const source = stringValue(raw, 'Source') ?? '';
        const readWrite = raw.ReadOnly !== true;
        if (type === 'bind') {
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
          const volume = await createVolume(source || undefined, driver, labels, driverOptions, !source);
          if (!source) {createdAnonymousVolumes.add(volume.name);}
          const volumeSource = await this.mountVolume(id, rootfs, destination, volume, readWrite, readWrite ? 'rw' : 'ro', noCopy || subpath !== '', subpath);
          clientMounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: readWrite ? 'rw' : 'ro', readWrite, propagation: '', anonymous: !source,
            ...(volume.driver !== 'local' ? { pluginSubpath: subpath } : {}) });
        } else if (type === 'image') {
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
        } else {
          const options = mountTmpfsOptions(raw.TmpfsOptions);
          clientMounts.push({ type: 'tmpfs', name: '', source: 'tmpfs', destination, driver: '', mode: readWrite ? 'rw' : 'ro', readWrite, propagation: '', anonymous: false,
            tmpfsOptions: await prepareTmpfsDestination(rootfs, destination, options) });
        }
        mountedDestinations.add(destination);
      }
    }

    // Explicit tmpfs mounts replace the volumes that the image declares at the same path.
    if (isJsonObject(hostConfig.Tmpfs)) {
      for (const [path, rawOptions] of Object.entries(hostConfig.Tmpfs)) {
        const destination = cleanPath(path);
        const options = typeof rawOptions === 'string' ? parseTmpfsOptions(rawOptions) : {};
        mounts.push({ type: 'tmpfs', name: '', source: 'tmpfs', destination, driver: '', mode: typeof rawOptions === 'string' ? rawOptions : 'rw', readWrite: options.ro !== true, propagation: '', anonymous: false,
          tmpfsOptions: await prepareTmpfsDestination(rootfs, destination, options) });
        mountedDestinations.add(destination);
      }
    }

    const imageVolumes = imageConfig.config?.Volumes;
    if (isJsonObject(imageVolumes)) {
      for (const path of Object.keys(imageVolumes)) {
        const destination = cleanPath('/' + path);
        if (mountedDestinations.has(destination)) {continue;}
        const volume = await createVolume(undefined, volumeDriver, {}, null, true);
        const volumeSource = await this.mountVolume(id, rootfs, destination, volume, true, 'rw', false);
        mounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: 'rw', readWrite: true, propagation: '', anonymous: true,
          ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        mountedDestinations.add(destination);
      }
    }

    const configVolumes = config.Volumes;
    if (isJsonObject(configVolumes)) {
      for (const path of Object.keys(configVolumes)) {
        const destination = cleanPath('/' + path);
        if (mountedDestinations.has(destination)) {continue;}
        const volume = await createVolume(undefined, volumeDriver, {}, null, true);
        const volumeSource = await this.mountVolume(id, rootfs, destination, volume, true, 'rw', false);
        mounts.push({ type: 'volume', name: volume.name, source: volumeSource, destination, driver: volume.driver, mode: 'rw', readWrite: true, propagation: '', anonymous: true,
          ...(volume.driver !== 'local' ? { pluginSubpath: '' } : {}) });
        mountedDestinations.add(destination);
      }
    }

    const volumesFrom = hostConfig.VolumesFrom;
    if (Array.isArray(volumesFrom)) {
      for (const rawReference of volumesFrom) {
        const { reference, readOnly } = parseVolumesFrom(rawReference);
        const sourceContainer = await this.containers.get(reference).catch((error: unknown) => {
          // Docker clients take a 404 for a missing image, and would try to pull it.
          throw error instanceof ImageEngineError && error.statusCode === 404 ? new ImageEngineError(400, error.message, { cause: error }) : error;
        });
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
              && createdAnonymousVolumes.has(existing.name) && existing.name !== inheritedMount.name) {
              await this.remove(existing.name);
              createdAnonymousVolumes.delete(existing.name);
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
          && createdAnonymousVolumes.has(existing.name) && existing.name !== clientMount.name) {
          await this.remove(existing.name);
          createdAnonymousVolumes.delete(existing.name);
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
      this.records.invalidate();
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
    return (await this.users(name)).length > 0;
  }

  /** Lists the containers that refer to a volume. */
  async users(name: string): Promise<readonly string[]> {
    return (await this.containers.list({ shared: true })).filter((container) =>
      container.mounts.some((mount) => mount.type === 'volume' && mount.name === name)).map((container) => container.id);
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
    const inImage = await lstatOrUndefined(await resolveRootfsPath(rootfs, destination));
    const target = await ensureRootfsDestination(rootfs, destination, sourceInfo.isDirectory());
    // An empty volume starts as a copy of the directory in the image, with its owner and mode.
    if (sourceInfo.isDirectory() && !noCopy && inImage?.isDirectory() && (await readdir(source)).length === 0) {
      await runSystemCommand('cp', ['--archive', '--no-target-directory', '--', target, source]);
    }
    return source;
  }

  /** Mounts the volumes of a container that have their own file system. The mounts end with the namespace of the daemon. */
  async mountLocalVolumes(mounts: readonly ContainerMount[]): Promise<void> {
    for (const mount of mounts) {
      if (mount.type === 'volume' && mount.driver === 'local') {await this.ensureMounted(await this.get(mount.name));}
    }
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
    try {
      await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
      this.records.invalidate();
    }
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
    if (!isMissingFile(error)) {throw error;}
    if (requireExisting) {throw new ImageEngineError(400, 'invalid mount config for type "bind": bind source path does not exist: ' + path);}
    await mkdir(path, { recursive: true, mode: 0o755 }).catch((failure: NodeJS.ErrnoException) => {
      throw new ImageEngineError(500, "error while creating mount source path '" + path + "': mkdir " + (failure.path ?? path) + ': '
        + (failure.code === 'EACCES' ? 'permission denied' : failure.message), { cause: failure });
    });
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


/** The runtime gives a tmpfs the mode of the directory below it. Docker uses 1777 when the image has none. */
async function prepareTmpfsDestination(rootfs: string, destination: string, options: Readonly<Record<string, unknown>>):
  Promise<Readonly<Record<string, unknown>>> {
  const missing = !await lstatOrUndefined(await resolveRootfsPath(rootfs, destination));
  await ensureRootfsDestination(rootfs, destination, true);
  return missing && options.mode === undefined ? { ...options, mode: 0o1777 } : options;
}
