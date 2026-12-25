import { createHash } from 'node:crypto';
import { chmod, chown, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, hostname as systemHostname } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { matchesOciPlatform } from '../images/platform.js';
import { parseImageReference } from '../images/reference.js';
import { commitContainerImage, type CommitImageOptions } from '../images/commit.js';
import { type ImageStore } from '../images/store.js';
import { type OciImageConfiguration, type StoredImage } from '../images/types.js';
import { containerFilesystemSizes } from './archive.js';
import { containerImage, containerImageSnapshot } from './image.js';
import { ensureRootfsDestination, moveRootfs, prepareContainerRootfs, resolveImageRootfsSubpath } from './rootfs.js';
import { readRootfsFile } from './container-directories.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative } from './rootfs-path.js';
import { removeOwnershipFile } from '../images/root-ownership.js';
import { FALLBACK_NAMESERVER, hostsFile, parseResolverFile, reachableHostResolver, resolverFile, SLIRP_NAMESERVER, type LinkedHostEntry, type ResolverConfig } from './network-files.js';
import { DEFAULT_BRIDGE_GATEWAY, NetworkManager, type NetworkPluginClient, type SwarmNetworkRoutingTarget, type SwarmTaskNetworkReservation } from './network.js';
import { publicNetworkId } from './network-ids.js';
import { networkSettings, networkSummary, portSummary } from './network-settings.js';
import { hasEmbeddedDns, NetworkDnsManager } from './network-dns.js';
import { containerProcessList } from './top.js';
import { validateMounts } from './mount-options.js';
import { VolumeManager, type PluginVolumeClient, type VolumeRecord } from './volumes.js';
import { resolveJoinedContainers, unmountSharedMemory, validateNetworkMode } from './shared-namespaces.js';
import { ContainerStore, isJsonObject } from './store.js';
import { defaultGatewayAttachment, defaultNetworkAttachment, networkAttachments, type ContainerLink, type ContainerMount, type ContainerNetwork, type ContainerNetworkEndpoint, type JsonObject, type StoredContainer, initialContainerState } from './types.js';
import { buildPathRestrictions, cpuQuotaForNanoCpus, DEFAULT_SHM_SIZE, isKillSignal, normalizeLinuxHostConfig, normalizeSignal, RuncRuntime } from './runtime.js';
import { normalizeMemoryResources } from './memory-resources.js';
import { validateContainerConfiguration } from './config-validation.js';
import { connectContainerEndpoint, disconnectContainerEndpoint } from './network-hook.js';
import { ExecManager } from './exec.js';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Writable } from 'node:stream';
import { type ContainerAttachSession, prepareContainerAttach } from './attach.js';
import { isIP, type Socket } from 'node:net';
import { booleanQuery } from '../engine/boolean-query.js';
import { randomName } from '../engine/random-name.js';
import { EngineEventBus } from '../engine/events.js';
import { assertSupportedFilters, filterValues, matchesLabel, matchesLabelFilters, matchesNamePattern, parseUntilFilter } from '../engine/filters.js';
import { containerLogOptions, parseLogOptions, readContainerLogs, streamContainerLogs } from './log-reader.js';
import { listLogSegments, logSegment } from './log-storage.js';
import { containerLogConfig, mergeLogConfig, parseLogConfig } from './log-config.js';
import { containerOutput, type OutputPart } from './live-output.js';
import { driverLogPath, logAttributes } from './log-format.js';
import { type LogPluginClient, pluginCanRead } from './log-plugin.js';
import { containerHealthInspect, containerHealthStatus, containerHealthSummary, effectiveHealthcheck, HealthcheckManager, mergeHealthcheckConfig } from './health.js';
import { containerNotRunning } from './state-errors.js';
import { DEFAULT_SWARM_POOLS } from '../swarm/state.js';
import { canChangeOwners } from '../engine/privileges.js';

type ContainerCreateResult = Readonly<{ Id: string; Warnings: readonly string[] }>;
type SwarmFileMount = Readonly<{
  source: string;
  kind: 'secret' | 'config';
  mode: number;
  uid?: string;
  gid?: string;
}>;
type ContainerCreateOptions = Readonly<{
  swarmFileDirectory?: string;
  swarmFileMounts?: readonly SwarmFileMount[];
  allowNonAttachableSwarmNetworks?: boolean;
  swarmTaskNetworkReservations?: Readonly<Record<string, SwarmTaskNetworkReservation>>;
  /**
   * Runs in this directory instead of a copy of the image. The directory moves into the container,
   * until releaseRootfs moves it back. It must be below the data root.
   */
  rootfs?: Readonly<{ path: string; image: StoredImage }>;
  hidden?: boolean;
}>;
type RootOptions = Readonly<{ runcBinary?: string; runtimeRoot?: string; initPath?: string; ipv6?: boolean; cdiSpecDirs?: readonly string[]; events?: EngineEventBus; logConfig?: unknown }>;
const containerStates: readonly string[] = ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'];
const containerListFilters = ['ancestor', 'annotation', 'before', 'exited', 'expose', 'health', 'id', 'is-task', 'isolation',
  'label', 'name', 'network', 'publish', 'since', 'status', 'volume'];
const networkListFilters = ['dangling', 'driver', 'id', 'label', 'name', 'scope', 'type'];
const networkPruneFilters = ['label', 'label!', 'until'];
const volumeListFilters = ['dangling', 'driver', 'label', 'label!', 'name'];
const volumePruneFilters = ['all', 'label', 'label!'];
const updateNumericFields = [
  'Memory', 'MemoryReservation', 'MemorySwap', 'MemorySwappiness', 'KernelMemory', 'KernelMemoryTCP',
  'CpuShares', 'NanoCpus', 'CpuPeriod', 'CpuQuota', 'CpuRealtimePeriod', 'CpuRealtimeRuntime', 'CpuBurst', 'CpuIdle',
  'BlkioWeight', 'BlkioLeafWeight', 'PidsLimit',
] as const;
const updateStringFields = ['CpusetCpus', 'CpusetMems'] as const;
const updateArrayFields = ['BlkioWeightDevice', 'BlkioDeviceReadBps', 'BlkioDeviceWriteBps', 'BlkioDeviceReadIOps', 'BlkioDeviceWriteIOps'] as const;

export function swarmFileDirectoryPrefix(dataRoot: string): string {
  const namespace = createHash('sha256').update(dataRoot).digest('hex').slice(0, 16);
  return join('/dev/shm', 'docker-ts-swarm-' + namespace + '-');
}

/** How long the removal of a container waits for clients that follow its log. */
const LOG_READER_TIMEOUT = 10_000;

export class ContainerEngine {
  private readonly runtime: RuncRuntime;
  private readonly networks: NetworkManager;
  private readonly networkDns: NetworkDnsManager;
  private readonly volumes: VolumeManager;
  private readonly execs: ExecManager;
  private readonly healthchecks: HealthcheckManager;
  private readonly managedStops = new Map<string, number>();
  /** The readers that follow the log of a container. */
  private readonly logReaders = new Map<string, Set<Promise<void>>>();
  private readonly restarts = new Map<string, Promise<void>>();
  private logPlugins: LogPluginClient | undefined;
  private readonly defaultLogConfig: ReturnType<typeof parseLogConfig>;
  readonly events: EngineEventBus;

  constructor(
    readonly images: ImageStore,
    readonly containers: ContainerStore,
    options: RootOptions = {},
  ) {
    this.images.setContainerImages(() => containers.images());
    this.events = options.events ?? new EngineEventBus();
    this.defaultLogConfig = parseLogConfig(options.logConfig, true);
    this.networks = new NetworkManager(containers, options.ipv6 ?? false);
    this.networkDns = new NetworkDnsManager(containers, { runningOnly: true });
    this.volumes = new VolumeManager(containers);
    this.healthchecks = new HealthcheckManager(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
    }, this.events);
    this.runtime = new RuncRuntime(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
      ...(options.cdiSpecDirs ? { cdiSpecDirs: options.cdiSpecDirs } : {}),
      ...(options.initPath ? { initPath: options.initPath } : {}),
    }, async (id, started) => {
      const container = await this.containers.get(id).catch(() => undefined);
      if (container && started) {
        this.emitNetworkEvents('disconnect', container);
        this.emitContainerEvent('die', container, {
          exitCode: String(container.state.exitCode),
          execDuration: String(Math.max(0, Math.floor((Date.parse(container.state.finishedAt) - Date.parse(container.state.startedAt)) / 1000)) || 0),
          ...(container.state.restarting || this.restarts.has(id) ? { restarting: 'true' } : {}),
        });
      }
      await this.healthchecks.stop(id);
      await this.volumes.unmountPluginVolumes(id).catch((error: unknown) => {
        console.error('Plugin volume unmount failed:', id, error instanceof Error ? error.message : String(error));
      });
      await this.networks.leaveContainerEndpoints(id).catch((error: unknown) => {
        console.error('Network plugin leave failed:', id, error instanceof Error ? error.message : String(error));
      });
      await this.networkDns.stop(id);
      await this.networks.cleanupHostResources(id);
      await this.networkDns.refreshAll();
      if (container && started && !this.managedStops.has(id) && removesAfterExit(container)) {
        void this.runtime.whenStartSettles(id).then(() => this.removeAutomatically(id));
      }
    }, async (id) => {
      const container = await this.containers.get(id).catch(() => undefined);
      if (container) {
        this.emitNetworkEvents('connect', container);
        this.emitContainerEvent('start', container);
      }
      await this.networkDns.refreshAll().catch(() => undefined);
      await this.healthchecks.start(id);
    }, (container, signal) => {
      this.emitContainerEvent('kill', container, { signal: String(signal) });
    }, (container) => {
      this.emitContainerEvent('oom', container);
    });
    this.execs = new ExecManager(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
    }, (reference) => this.runtime.refreshState(reference), (action, containerId, attributes) => {
      void this.containers.get(containerId).then((container) => {
        this.emitContainerEvent(action, container, { ...attributes });
      }).catch(() => undefined);
    });
  }

  /** Reports the networks that a container joins when it starts and leaves when it ends. */
  private emitContainerEvent(action: string, container: StoredContainer, attributes: Readonly<Record<string, string>> = {}): void {
    this.events.emit('container', action, container.id, { ...eventAttributes(container), ...attributes }, container.hidden);
  }

  private emitNetworkEvents(action: 'connect' | 'disconnect', container: StoredContainer): void {
    if (container.hidden) {return;}
    const { mode } = container.network;
    if (mode === 'host') {this.events.emit('network', action, 'host', { container: container.id, name: 'host', type: 'host' });}
    if (mode === 'none') {this.events.emit('network', action, 'none', { container: container.id, name: 'none', type: 'null' });}
    for (const { networkId, networkName, driver } of networkAttachments(container.network, container.id)) {
      this.events.emit('network', action, networkId, { container: container.id, name: networkName, type: driver ?? 'bridge' });
    }
  }

  async initialize(): Promise<void> {
    await this.containers.initialize();
    await cleanupOrphanedSwarmFileDirectories(this.containers.dataRoot, await this.containers.list());
    await this.networks.initialize();
    await this.networks.refreshSwarmNetworkRoutes();
    await this.volumes.initialize();
    for (const container of await this.containers.list()) {
      if (!container.mounts.some((mount) => mount.type === 'volume' && mount.driver !== 'local')) {continue;}
      try {
        const updated = { ...container, mounts: await this.volumes.mountPluginVolumes(container.id, container.mounts) };
        await this.containers.save(updated);
        if (!container.state.running) {await this.runtime.createBundle(updated);}
      } catch (error) {
        console.error('Plugin volume restore failed:', container.name, error instanceof Error ? error.message : String(error));
      }
    }
    for (const container of await this.containers.list()) {
      if (container.hidden) {await this.remove(container.id, true, true).catch(() => undefined);}
    }
    await this.execs.initialize(await this.containers.retainedIds());
    await this.healthchecks.initialize();
    await this.networkDns.refreshAll().catch(() => undefined);
    for (const container of await this.containers.list()) {
      const policy = stringValue(asObject(container.hostConfig.RestartPolicy), 'Name');
      if (policy === 'always' && container.state.status === 'exited' && container.state.manuallyStopped
        && Date.parse(container.state.startedAt) > 0) {
        await this.containers.update(container.id, (current) => ({
          ...current, state: { ...current.state, restartAfterDaemonShutdown: true, manuallyStopped: false },
        }));
      }
      if (!container.state.running || !effectiveHealthcheck(container)) {continue;}
      const current = await this.runtime.refreshState(container.id);
      if (current.state.running) {await this.healthchecks.start(current.id, true).catch(() => undefined);}
    }
  }

  startReconciliation(): () => Promise<void> {
    let inFlight: Promise<void> | undefined;
    let stopping = false;
    const reconcile = (): void => {
      if (inFlight || stopping) {return;}
      inFlight = (async () => {
        await this.runtime.reconcileUnsupervised();
        for (const container of await this.containers.list()) {
          if (stopping) {return;}
          if (!container.state.restartAfterDaemonShutdown || container.state.running) {continue;}
          await this.start(container.id).catch((error: unknown) => {
            console.error('Container startup recovery failed:', container.id, error instanceof Error ? error.message : String(error));
          });
        }
      })().catch((error: unknown) => {
        console.error('Container reconciliation failed:', error instanceof Error ? error.message : String(error));
      }).finally(() => {inFlight = undefined;});
    };
    const timer = setInterval(reconcile, 5_000);
    timer.unref();
    reconcile();
    return async () => {
      stopping = true;
      clearInterval(timer);
      this.runtime.cancelPendingRestarts();
      await inFlight;
      await this.healthchecks.shutdown();
    };
  }

  async shutdown(): Promise<void> {
    try {
      const running = (await this.containers.list()).filter((container) => container.state.running);
      await Promise.all(running.map(async (container) => {
        try {
          const policy = stringValue(asObject(container.hostConfig.RestartPolicy), 'Name');
          await this.stop(container.id);
          if (policy === 'always' || policy === 'unless-stopped') {
            await this.containers.update(container.id, (current) => ({
              ...current, state: { ...current.state, restartAfterDaemonShutdown: true, manuallyStopped: false },
            }));
          }
        } catch (error) {
          console.error('Container shutdown failed:', container.id, error instanceof Error ? error.message : String(error));
        }
      }));
      if (!(await this.containers.list()).some((container) => container.state.running)) {
        await this.runtime.shutdownRootlessNamespace();
      }
    } finally {
      await this.runtime.close();
    }
  }

  setPluginClient(client: PluginVolumeClient & NetworkPluginClient & LogPluginClient): void {
    this.logPlugins = client;
    this.runtime.setLogPluginClient(client);
    this.volumes.setPluginClient(client);
    this.networks.setPluginClient(client);
  }

  async isPluginInUse(pluginName: string): Promise<boolean> {
    if (await this.volumes.usesDriver(pluginName) || await this.networks.usesDriver(pluginName)) {return true;}
    return (await this.containers.list()).some((container) => {
      const config = containerLogConfig(container);
      if (config.type !== 'plugin') {return false;}
      try {return this.logPlugins?.canonicalName(config.driverName) === pluginName;}
      catch {return false;}
    });
  }

  async createExec(reference: string, body: unknown): Promise<Readonly<{ Id: string; Warnings: readonly string[] }>> {
    const container = await this.runtime.refreshState(reference);
    return this.execs.create(container, body, reference);
  }

  async startExec(reference: string, body: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.execs.startHttp(reference, body, request, response);
  }

  async startExecHijacked(reference: string, body: unknown, socket: Socket, initialInput: Buffer): Promise<void> {
    await this.execs.startHijacked(reference, body, socket, initialInput);
  }

  async inspectExec(reference: string): Promise<Record<string, unknown>> {
    return this.execs.inspect(reference);
  }

  resizeExec(reference: string, height: number, width: number): Promise<void> {
    return this.execs.resize(reference, height, width);
  }

  async create(body: unknown, requestedName?: string, requestedPlatform?: string, options: ContainerCreateOptions = {}): Promise<ContainerCreateResult> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Container configuration must be a JSON object');}
    const config = { ...body };
    validateContainerConfiguration(config);
    const hostConfig = normalizeLinuxHostConfig(asObject(config.HostConfig));
    validateNetworkMode(config, hostConfig);
    validateMounts(hostConfig);
    await resolveJoinedContainers(hostConfig, this.containers);
    const resourceWarnings = await normalizeMemoryResources(hostConfig);
    const logConfig = mergeLogConfig(hostConfig.LogConfig, {
      Type: this.defaultLogConfig.driverName, Config: this.defaultLogConfig.options,
    }, true);
    let logPluginRead = false;
    if (logConfig.type === 'plugin') {
      if (!this.logPlugins) {throw new ImageEngineError(400, 'Logging plugins are unavailable');}
      try {this.logPlugins.socketPathForCapability(logConfig.driverName, 'logdriver');}
      catch (error) {
        throw new ImageEngineError(400, 'error looking up logging plugin ' + logConfig.driverName + ': '
          + (error instanceof Error ? error.message : String(error)), { cause: error });
      }
      logPluginRead = await pluginCanRead(this.logPlugins, logConfig.driverName).catch(() => false);
    }
    hostConfig.LogConfig = { Type: logConfig.driverName, Config: logConfig.options };
    if (hostConfig.RestartPolicy !== undefined) {hostConfig.RestartPolicy = validateRestartPolicy(hostConfig.RestartPolicy);}
    const networkingConfig = asObject(config.NetworkingConfig);
    delete config.HostConfig;
    delete config.NetworkingConfig;
    const imageReference = stringValue(config, 'Image');
    if (!imageReference) {throw new ImageEngineError(400, 'Container configuration requires an Image');}
    const parsedImageReference = parseImageReference(imageReference);
    const image = options.rootfs?.image ?? await this.images.find(imageReference, requestedPlatform);
    const name = (requestedName ?? randomName()).replace(/^\//, '');
    await this.containers.ensureNameAvailable(name);
    const id = this.containers.createId();
    const containerDirectory = join(this.containers.dataRoot, 'containers');
    const rootfsPath = join(this.containers.rootfsDirectory, id);
    const bundlePath = join(this.containers.bundlesDirectory, id);
    const directory = join(containerDirectory, 'runtime-files', id);
    const stdoutPath = join(directory, 'stdout.log');
    const stderrPath = join(directory, 'stderr.log');
    const runtimeLogPath = join(directory, 'runc.log');
    const pidPath = join(directory, 'init.pid');
    const imageConfig = image.config;
    assertImagePlatform(image, requestedPlatform);
    const configWithDefaults = normalizeConfig(config, imageConfig);
    const workingDirectory = stringValue(configWithDefaults, 'WorkingDir') ?? '/';
    if (!workingDirectory.startsWith('/')) {
      throw new ImageEngineError(400, "the working directory '" + workingDirectory + "' is invalid, it needs to be an absolute path");
    }
    configWithDefaults.Hostname ||= defaultHostname(id, hostConfig);
    const args = [...stringArray(configWithDefaults, 'Entrypoint'), ...stringArray(configWithDefaults, 'Cmd')];
    if (!args[0]) {throw new ImageEngineError(400, 'No command was specified and the image has no default command');}
    if (logConfig.type !== 'none') {
      logAttributes(logConfig.options, { id, name, imageId: image.id, imageReference, path: args[0]!, args: args.slice(1), config: configWithDefaults });
    }

    const network = await this.networks.allocate(
      id,
      configWithDefaults,
      hostConfig,
      networkingConfig,
      options.allowNonAttachableSwarmNetworks === true,
      options.swarmTaskNetworkReservations,
    ).catch((error: unknown) => {
      // Docker clients take a 404 from this request for a missing image, and would try to pull it.
      if (error instanceof ImageEngineError && error.statusCode === 404) {throw new ImageEngineError(400, error.message, { cause: error });}
      throw error;
    });
    let mounts: readonly ContainerMount[] = [];
    let createdContainer: StoredContainer | undefined;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const links = await this.resolveLegacyLinks(id, network, hostConfig.Links);
      if (options.rootfs) {await moveRootfs(options.rootfs.path, rootfsPath);}
      else {await prepareContainerRootfs(this.images, image, rootfsPath, { containerId: id });}
      await prepareSwarmFileOwnership(options.swarmFileMounts ?? [], rootfsPath, configWithDefaults, imageConfig);
      const etc = await lstatOrUndefined(join(rootfsPath, 'etc'));
      await ensureRuntimeMountpoints(rootfsPath);
      mounts = await this.volumes.attach(id, rootfsPath, hostConfig, imageConfig, configWithDefaults, async (reference, subpath) => {
        const mountedImage = await this.images.find(reference);
        return {
          path: await resolveImageRootfsSubpath(this.images, mountedImage, subpath),
          imageId: mountedImage.id,
        };
      });
      await writeRuntimeConfigFiles(rootfsPath, id, configWithDefaults, network, hostConfig, await this.linkedHostEntries(links, network));
      // The files of the daemon are not a change that the container made.
      if (etc?.isDirectory()) {await utimes(join(rootfsPath, 'etc'), etc.atimeMs / 1000, etc.mtimeMs / 1000);}
      await ensureWorkingDirectory(rootfsPath, workingDirectory);
      const container = await this.containers.create({
        id,
        name,
        createdAt: new Date().toISOString(),
        ...(options.hidden ? { hidden: true as const } : {}),
        ...(logPluginRead ? { logPluginRead: true } : {}),
        imageReference: parsedImageReference.familiarName + (parsedImageReference.tag ? ':' + parsedImageReference.tag : parsedImageReference.digest ? '@' + parsedImageReference.digest : ''),
        imageId: image.id,
        imageConfig,
        imageSnapshot: containerImageSnapshot(image),
        path: args[0]!,
        args: args.slice(1),
        config: configWithDefaults,
        hostConfig,
        networkingConfig,
        links,
        network,
        mounts,
        ...(options.swarmFileDirectory ? { swarmFileDirectory: options.swarmFileDirectory } : {}),
        bundlePath,
        rootfsPath,
        ...(this.images.snapshotter && !options.rootfs ? { snapshotter: 'containerd-native' as const } : {}),
        stdoutPath,
        stderrPath,
        runtimeLogPath,
        pidPath,
        state: initialContainerState(),
      });
      createdContainer = container;
      await this.runtime.createBundle(container);
      this.emitContainerEvent('create', container);
      return {
        Id: container.id,
        Warnings: [...resourceWarnings, ...(links.length > 0 ? ['Links on the default bridge network are deprecated and will be removed in a future release. Use a custom network instead.'] : [])],
      };
    } catch (error) {
      await this.volumes.unmountPluginVolumes(id).catch(() => undefined);
      if (createdContainer) {await this.containers.remove(createdContainer.id).catch(() => undefined);}
      for (const mount of mounts) {
        if (mount.type === 'volume' && mount.anonymous && !await this.volumes.inUse(mount.name)) {
          await this.volumes.remove(mount.name).catch(() => undefined);
        }
      }
      await this.networks.release(network).catch(() => undefined);
      await rm(rootfsPath, { recursive: true, force: true });
      await removeOwnershipFile(rootfsPath);
      await this.images.snapshotter?.removeContainerRootfs(id).catch(() => undefined);
      await rm(bundlePath, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
      await cleanupSwarmFileDirectory(options.swarmFileDirectory, this.containers.dataRoot);
      throw error;
    }
  }

  /** Moves the root filesystem of a stopped container to another place below the data root. The container cannot start again. */
  async releaseRootfs(reference: string, destination: string): Promise<void> {
    const container = await this.containers.get(reference);
    if (container.state.running) {throw new ImageEngineError(409, 'Container is running');}
    await moveRootfs(container.rootfsPath, destination);
  }

  private async resolveLegacyLinks(id: string, network: ContainerNetwork, value: unknown): Promise<readonly ContainerLink[]> {
    const specifications = parseLegacyLinkSpecifications(value);
    if (specifications.length === 0) {return [];}
    if (network.mode === 'bridge' && network.networkName !== 'bridge') {return [];}
    if (network.mode !== 'bridge' || network.networkName !== 'bridge') {
      throw new ImageEngineError(400, 'HostConfig.Links can only be used with the default bridge network');
    }
    const aliases = new Set<string>();
    const links: ContainerLink[] = [];
    for (const specification of specifications) {
      const target = await this.containers.get(specification.reference);
      if (target.id === id) {throw new ImageEngineError(400, 'A container cannot link to itself');}
      if (!networkAttachments(target.network, target.id).some((endpoint) => endpoint.networkName === 'bridge')) {
        throw new ImageEngineError(400, 'Cannot link to a container that does not belong to the default bridge network: ' + specification.reference);
      }
      const alias = specification.alias ?? target.name;
      if (aliases.has(alias.toLowerCase())) {
        throw new ImageEngineError(400, 'HostConfig.Links contains a duplicate alias: ' + alias);
      }
      aliases.add(alias.toLowerCase());
      links.push({ targetId: target.id, alias });
    }
    return links;
  }

  private async linkedHostEntries(links: readonly ContainerLink[], parentNetwork: ContainerNetwork): Promise<readonly LinkedHostEntry[]> {
    if (!networkAttachments(parentNetwork, '').some((endpoint) => endpoint.networkName === 'bridge')) {return [];}
    const entries: LinkedHostEntry[] = [];
    for (const link of links) {
      const target = await this.containers.get(link.targetId);
      const endpoint = networkAttachments(target.network, target.id).find((item) => item.networkName === 'bridge');
      if (!endpoint) {continue;}
      const configuredHostname = stringValue(target.config, 'Hostname') || target.id.slice(0, 12);
      const aliases = [...new Set([link.alias, configuredHostname, target.name].filter(Boolean))];
      const addresses = endpoint.ipamAddresses ?? [
        ...(endpoint.ipAddress ? [{ family: 4 as const, address: endpoint.ipAddress }] : []),
        ...(endpoint.ipv6Address ? [{ family: 6 as const, address: endpoint.ipv6Address }] : []),
      ];
      for (const assigned of addresses) {
        entries.push({ aliases, ipv4: assigned.family === 4 ? assigned.address : '', ipv6: assigned.family === 6 ? assigned.address : '' });
      }
    }
    return entries;
  }

  private async ensureLinkedContainersRunning(container: StoredContainer): Promise<void> {
    if (!networkAttachments(container.network, container.id).some((endpoint) => endpoint.networkName === 'bridge')) {return;}
    for (const link of container.links) {
      const target = await this.runtime.refreshState(link.targetId);
      const hasDefaultBridge = networkAttachments(target.network, target.id).some((endpoint) => endpoint.networkName === 'bridge');
      if (!target.state.running || !hasDefaultBridge) {
        throw new ImageEngineError(500, 'Cannot link to a non running container: /' + target.name + ' AS /' + container.name + '/' + link.alias);
      }
    }
  }

  private async inspectedHostConfig(container: StoredContainer): Promise<JsonObject> {
    const links: string[] = [];
    for (const link of container.links) {
      const target = await this.containers.get(link.targetId).catch(() => undefined);
      if (!target) {continue;}
      links.push('/' + target.name + ':/' + container.name + '/' + link.alias);
    }
    return inspectHostConfig(container.hostConfig, links);
  }

  private async syncPluginNetworkPlan(container: StoredContainer): Promise<StoredContainer> {
    const currentEndpoints = networkAttachments(container.network, container.id);
    if (!currentEndpoints.some((endpoint) => endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay')) {return container;}
    let planValue: unknown;
    try {planValue = JSON.parse(await readFile(join(container.bundlePath, 'network-plan.json'), 'utf8')) as unknown;}
    catch (error) {if (isMissingFile(error)) {return container;} throw error;}
    if (!isJsonObject(planValue)) {return container;}
    const plannedEndpoints = networkAttachments(planValue as unknown as ContainerNetwork, container.id);
    const plannedById = new Map(plannedEndpoints.map((endpoint) => [endpoint.endpointId, endpoint]));
    const updatedEndpoints = currentEndpoints.map((endpoint) => {
      const planned = plannedById.get(endpoint.endpointId);
      return planned ? {
        ...endpoint,
        interfaceName: planned.interfaceName,
        gateway: planned.gateway,
        ipv6Gateway: planned.ipv6Gateway ?? '',
      } : endpoint;
    });
    const updatedNetwork = networkWithAttachments(container.network, updatedEndpoints, container.id);
    if (JSON.stringify(updatedNetwork) === JSON.stringify(container.network)) {return container;}
    return this.containers.update(container.id, (current) => ({ ...current, network: updatedNetwork }));
  }

  private async refreshLinkedHostFiles(targetId: string): Promise<void> {
    for (const container of await this.containers.list()) {
      if (!container.links.some((link) => link.targetId === targetId)) {continue;}
      await writeRuntimeConfigFiles(
        container.rootfsPath,
        container.id,
        container.config,
        container.network,
        container.hostConfig,
        await this.linkedHostEntries(container.links, container.network),
      );
    }
  }

  private async removeLinksTo(targetId: string): Promise<void> {
    for (const container of await this.containers.list()) {
      const links = container.links.filter((link) => link.targetId !== targetId);
      if (links.length === container.links.length) {continue;}
      const updated = { ...container, links };
      await writeRuntimeConfigFiles(
        updated.rootfsPath,
        updated.id,
        updated.config,
        updated.network,
        updated.hostConfig,
        await this.linkedHostEntries(links, updated.network),
      );
      await this.containers.update(container.id, (current) => ({ ...current, links }));
    }
  }

  async list(query: URLSearchParams): Promise<readonly Record<string, unknown>[]> {
    const all = booleanQuery(query.get('all'));
    const includeSize = booleanQuery(query.get('size'));
    let limit = 0;
    if (query.has('limit')) {
      limit = Number(query.get('limit'));
      if (!Number.isSafeInteger(limit)) {throw new ImageEngineError(400, 'limit must be an integer');}
      // Docker clients send -1 for an unlimited list.
      limit = Math.max(0, limit);
    }
    const filters = decodeFilters(query.get('filters'), containerListFilters);
    const invalidStatus = filters.status?.find((value) => !containerStates.includes(value));
    if (invalidStatus !== undefined) {
      throw new ImageEngineError(400, "invalid filter 'status=" + invalidStatus + "': invalid value for state (" + invalidStatus
        + '): must be one of ' + containerStates.join(', '));
    }
    let containers = (await this.containers.list()).filter((container) => !container.hidden);
    // A status filter selects from every container, including stopped ones.
    if (!all && limit === 0 && !filters.status?.length) {containers = containers.filter((container) => container.state.running);}
    if (filters.id?.length) {
      containers = containers.filter((container) => matchesNamePattern([container.id], filters.id!));
    }
    if (filters.name?.length) {
      containers = containers.filter((container) => matchesNamePattern(['/' + container.name, container.name], filters.name!));
    }
    if (filters.status?.length) {
      containers = containers.filter((container) => filters.status!.includes(container.state.status));
    }
    if (filters.exited?.length) {
      const invalidCode = filters.exited.find((code) => !/^[+-]?[0-9]+$/.test(code));
      if (invalidCode !== undefined) {
        throw new ImageEngineError(400, "invalid filter 'exited=" + invalidCode + "': the exit code must be an integer");
      }
      const codes = filters.exited.map(Number);
      containers = containers.filter((container) => !container.state.running && container.state.status !== 'created'
        && codes.includes(container.state.exitCode));
    }
    if (filters.label?.length) {
      containers = containers.filter((container) => filters.label!.every((label) => matchesLabel(asObject(container.config.Labels), label)));
    }
    if (filters.network?.length) {
      containers = containers.filter((container) => networkAttachments(container.network, container.id).some((endpoint) =>
        filters.network!.some((value) => endpoint.networkId === value || endpoint.networkId.startsWith(value) || endpoint.networkName === value)));
    }
    if (filters.volume?.length) {
      containers = containers.filter((container) => container.mounts.some((mount) =>
        filters.volume!.some((value) => mount.name === value || mount.destination === value)));
    }
    if (filters.expose?.length) {
      containers = containers.filter((container) => Object.keys(asObject(container.config.ExposedPorts)).some((port) =>
        filters.expose!.some((filter) => portFilterMatches(filter, port))));
    }
    if (filters.publish?.length) {
      containers = containers.filter((container) => Object.entries(container.network.ports).some(([containerPort, bindings]) =>
        bindings.some((binding) => filters.publish!.some((filter) => portFilterMatches(filter, binding.HostPort + '/' + (containerPort.split('/')[1] ?? 'tcp'))))));
    }
    if (filters.annotation?.length) {
      containers = containers.filter((container) => filters.annotation!.every((filter) => matchesLabel(asObject(container.config.Annotations), filter)));
    }
    if (filters.health?.length) {
      if (filters.health.some((value) => !['starting', 'healthy', 'unhealthy', 'none'].includes(value))) {
        throw new ImageEngineError(400, 'health filter must be starting, healthy, unhealthy, or none');
      }
      containers = containers.filter((container) => filters.health!.includes(containerHealthStatus(container)));
    }
    if (filters['is-task']?.length) {
      const values = filters['is-task']!;
      if (values.some((value) => !['true', 'false', '1', '0'].includes(value))) {throw new ImageEngineError(400, 'is-task filter must be true or false');}
      if (values.some((value) => value === 'true' || value === '1')) {containers = [];}
    }
    if (filters.isolation?.length) {
      if (filters.isolation.some((value) => !['default', 'process', 'hyperv', ''].includes(value))) {
        throw new ImageEngineError(400, 'isolation filter must be default, process, or hyperv');
      }
      if (!filters.isolation.includes('default')) {containers = [];}
    }
    if (filters.before?.length || filters.since?.length) {
      for (const [key, before] of [['before', true], ['since', false]] as const) {
        const values = filters[key];
        if (!values?.length) {continue;}
        const anchors = await Promise.all(values.map(async (value) => {
          try {return await this.containers.get(value);}
          catch {throw new ImageEngineError(400, key + ' filter references a container that does not exist: ' + value);}
        }));
        containers = containers.filter((container) => anchors.some((anchor) => before
          ? container.createdAt < anchor.createdAt
          : container.createdAt > anchor.createdAt));
      }
    }
    if (filters.ancestor?.length) {
      const images = await this.images.list();
      const imageById = new Map(images.map((image) => [image.id, image]));
      const ancestors = (await Promise.all(filters.ancestor.map(async (value) => {
        try {return [(await this.images.find(value)).id];}
        catch {return [];}
      }))).flat();
      containers = containers.filter((container) => ancestors.some((ancestor) => imageHasAncestor(container.imageId, ancestor, imageById)));
    }
    if (limit > 0) {containers = containers.slice(0, limit);}
    return Promise.all(containers.map((container) => this.summary(container, includeSize)));
  }

  async inspect(reference: string, includeSize = false): Promise<Record<string, unknown>> {
    const container = await this.runtime.refreshState(reference);
    const image = await containerImage(this.images, container);
    const hostConfig = await this.inspectedHostConfig(container);
    const logging = containerLogConfig(container);
    const activeSegment = logging.storageType && logging.maxSize >= 0 ? (await listLogSegments(container)).at(-1) : undefined;
    const logPath = !logging.storageType ? '' : logging.maxSize >= 0
      ? driverLogPath(activeSegment?.id ? activeSegment : logSegment(container.stdoutPath, 1), logging.storageType)
      : driverLogPath(container, logging.storageType);
    const result: Record<string, unknown> = {
      Id: container.id,
      Created: container.createdAt,
      Path: container.path,
      Args: container.args,
      State: dockerState(container),
      Image: container.imageId,
      ResolvConfPath: join(container.rootfsPath, 'etc', 'resolv.conf'),
      HostnamePath: join(container.rootfsPath, 'etc', 'hostname'),
      HostsPath: join(container.rootfsPath, 'etc', 'hosts'),
      LogPath: logPath,
      Name: '/' + container.name,
      RestartCount: container.state.restartCount ?? 0,
      Driver: container.snapshotter === 'containerd-native' ? 'native' : 'vfs',
      Platform: image.platform.os + '/' + image.platform.architecture,
      MountLabel: '',
      ProcessLabel: '',
      AppArmorProfile: '',
      ExecIDs: null,
      HostConfig: hostConfig,
      GraphDriver: { Name: container.snapshotter === 'containerd-native' ? 'native' : 'vfs', Data: {} },
      Mounts: containerMounts(container),
      Config: container.config,
      NetworkSettings: networkSettings(container),
    };
    if (includeSize) {Object.assign(result, await containerFilesystemSizes(this.images, container));}
    return result;
  }

  async start(reference: string): Promise<void> {
    const container = await this.prepareStart(await this.containers.get(reference));
    await this.ensureLinkedContainersRunning(container);
    await this.networkDns.refreshAll(container.id);
    let started: StoredContainer;
    try {started = await this.runtime.start(container);}
    catch (error) {await this.recordStartFailure(container, error); throw error;}
    await this.syncPluginNetworkPlan(started);
    await this.networkDns.refreshAll().catch(() => undefined);
  }

  /** Mounts the volumes of a container that is about to start, and checks its networks. */
  private async prepareStart(stored: StoredContainer): Promise<StoredContainer> {
    // The record of a container that ended with the host still says that it runs.
    const current = stored.state.running ? await this.runtime.refreshState(stored.id) : stored;
    if (current.state.running) {return current;}
    await this.volumes.mountLocalVolumes(current.mounts);
    let container = current;
    if (current.mounts.some((mount) => mount.type === 'volume' && mount.driver !== 'local')) {
      container = { ...current, mounts: await this.volumes.mountPluginVolumes(current.id, current.mounts) };
      await this.containers.save(container);
      await this.runtime.createBundle(container);
    }
    return this.restoreNetworks(container);
  }

  /** Networks can be removed while a container is stopped. It joins those that were created again under the same name. */
  private async restoreNetworks(container: StoredContainer): Promise<StoredContainer> {
    const missing = new Set((await this.networks.missingEndpoints(container)).map((endpoint) => endpoint.endpointId));
    if (!missing.size) {return container;}
    const endpoints: ContainerNetworkEndpoint[] = [];
    const allocated: ContainerNetworkEndpoint[] = [];
    try {
      for (const endpoint of networkAttachments(container.network, container.id)) {
        if (!missing.has(endpoint.endpointId)) {endpoints.push(endpoint); continue;}
        const settings = asObject(asObject(container.networkingConfig.EndpointsConfig)[endpoint.networkName]);
        const replacement = await this.networks.allocateEndpoint(endpoint.networkName, endpoint.interfaceName, settings,
          container.config, container.hostConfig, container.network.ports);
        allocated.push(replacement);
        endpoints.push({ ...replacement, ports: endpoint.ports });
      }
      const network = networkWithAttachments(container.network, endpoints, container.id);
      const restored = { ...container, network };
      await this.runtime.updateNetworkPlan(restored, network);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, network, container.hostConfig, await this.linkedHostEntries(container.links, network));
      return await this.containers.update(container.id, (current) => ({ ...current, network }));
    } catch (error) {
      await Promise.all(allocated.map((endpoint) => this.networks.releaseEndpoint(endpoint).catch(() => undefined)));
      if (!(error instanceof ImageEngineError)) {throw error;}
      throw new ImageEngineError(error.statusCode, 'failed to set up container networking: ' + error.message, { cause: error });
    }
  }

  /** Keeps the reason on the container, and removes it when it was created to disappear after its first run. */
  private async recordStartFailure(container: StoredContainer, error: unknown): Promise<void> {
    const alreadyStarted = error instanceof ImageEngineError && error.statusCode === 304;
    if (!alreadyStarted) {
      try {
        await this.containers.update(container.id, (current) => current.state.running ? current : {
          ...current, state: { ...current.state, exitCode: current.state.exitCode || 128,
            error: error instanceof Error ? error.message : String(error) },
        });
      } catch { /* The start error matters more than recording it. */ }
    }
    await this.networkDns.refreshAll().catch(() => undefined);
    // There is no output to wait for, and attached clients only leave after the answer to the start request.
    if (!alreadyStarted && removesAfterExit(container)) {await this.removeAutomatically(container.id, false);}
  }

  private async removeAutomatically(id: string, waitForClients = true): Promise<void> {
    try {
      if (waitForClients) {await this.logReadersSettled(id);}
      await this.remove(id, true, true);
    } catch (error) {
      // A failed start and the exit of its runtime can both get here, as can a removal by a client.
      if (error instanceof ImageEngineError && (error.statusCode === 404 || error.statusCode === 409)) {return;}
      console.error('Automatic container removal failed:', id, error instanceof Error ? error.message : String(error));
    }
  }

  async stop(reference: string, signal?: string, timeout?: number): Promise<void> {
    const container = await this.containers.get(reference);
    if (!container.state.running && !container.state.restarting && !this.runtime.isStarting(container.id)) {
      throw new ImageEngineError(304, 'Container is already stopped');
    }
    const stopSignal = signal || containerStopSignal(container);
    normalizeSignal(stopSignal);
    if (container.state.restartAfterDaemonShutdown) {
      await this.containers.update(container.id, (current) => {
        const { restartAfterDaemonShutdown: _restartAfterDaemonShutdown, ...state } = current.state;
        return { ...current, state: { ...state, manuallyStopped: true } };
      });
    }
    await this.healthchecks.stop(container.id);
    await this.withManagedStop(container.id, () => this.runtime.stop(container, stopSignal, timeout ?? containerStopTimeout(container)));
    await this.volumes.unmountPluginVolumes(container.id);
    await this.networkDns.refreshAll().catch(() => undefined);
    this.emitContainerEvent('stop', container);
    if (removesAfterExit(container)) {
      // A client that stops reading delays the removal, but not the answer to the stop request.
      await Promise.race([this.removeAutomatically(container.id), delay(5_000, undefined, { ref: false })]);
    }
  }

  /** Lets clients that follow a log read its end before it goes away. One that does not read does not hold it up for long. */
  private async logReadersSettled(id: string): Promise<void> {
    const readers = this.logReaders.get(id);
    if (readers) {await Promise.race([Promise.all(readers), delay(LOG_READER_TIMEOUT, undefined, { ref: false })]);}
  }

  async kill(reference: string, signal = 'SIGKILL'): Promise<void> {
    const container = await this.containers.get(reference);
    signal ||= 'SIGKILL';
    try {await this.runtime.signal(container, signal);}
    catch (error) {
      if (!(error instanceof ImageEngineError)) {throw error;}
      throw new ImageEngineError(error.statusCode, 'cannot kill container: ' + reference + ': ' + error.message, { cause: error });
    }
    if (isKillSignal(signal)) {await this.runtime.waitAfterKill(container.id);}
  }

  private async withManagedStop<T>(id: string, operation: () => Promise<T>): Promise<T> {
    this.managedStops.set(id, (this.managedStops.get(id) ?? 0) + 1);
    try {return await operation();}
    finally {
      const count = (this.managedStops.get(id) ?? 1) - 1;
      if (count) {this.managedStops.set(id, count);} else {this.managedStops.delete(id);}
    }
  }

  async pause(reference: string): Promise<void> {
    const container = await this.containers.get(reference);
    await this.healthchecks.pause(container.id);
    try {await this.runtime.pause(container);}
    catch (error) {await this.healthchecks.resume(container.id).catch(() => undefined); throw error;}
    this.emitContainerEvent('pause', container);
  }

  async unpause(reference: string): Promise<void> {
    const container = await this.containers.get(reference);
    await this.runtime.resume(container);
    await this.healthchecks.resume(container.id).catch(() => undefined);
    this.emitContainerEvent('unpause', container);
  }

  async restart(reference: string, signal?: string, timeout?: number): Promise<void> {
    const container = await this.containers.get(reference);
    const existing = this.restarts.get(container.id);
    if (existing) {return existing;}
    const operation = this.restartContainer(container, signal, timeout);
    this.restarts.set(container.id, operation);
    try {await operation;}
    finally {if (this.restarts.get(container.id) === operation) {this.restarts.delete(container.id);}}
  }

  private async restartContainer(container: StoredContainer, signal?: string, timeout?: number): Promise<void> {
    if (container.state.running || container.state.restarting || this.runtime.isStarting(container.id)) {
      const stopSignal = signal || containerStopSignal(container);
      normalizeSignal(stopSignal);
      await this.healthchecks.stop(container.id);
      await this.withManagedStop(container.id, () => this.runtime.stop(container, stopSignal, timeout ?? containerStopTimeout(container)));
      await this.volumes.unmountPluginVolumes(container.id);
      this.emitContainerEvent('stop', container);
    }
    const stopped = await this.prepareStart(await this.containers.get(container.id));
    await this.ensureLinkedContainersRunning(stopped);
    await this.networkDns.refreshAll(stopped.id);
    let started: StoredContainer;
    try {started = await this.runtime.start(stopped);}
    catch (error) {
      await this.networkDns.refreshAll().catch(() => undefined);
      if (error instanceof ImageEngineError && error.statusCode === 304) {
        await this.runtime.whenStartSettles(container.id);
        if ((await this.containers.get(container.id)).state.running) {return;}
      }
      throw error;
    }
    const activeContainer = await this.syncPluginNetworkPlan(started);
    await this.networkDns.refreshAll().catch(() => undefined);
    this.emitContainerEvent('restart', activeContainer);
  }

  async remove(reference: string, force = false, removeVolumes = false): Promise<Readonly<{ Id: string }>> {
    const container = await this.containers.get(reference);
    if (container.state.running && !force) {
      throw new ImageEngineError(409, 'cannot remove container "' + container.name + '": container is ' + (container.state.paused
        ? 'paused and must be unpaused first'
        : (container.state.restarting ? 'restarting' : 'running') + ': stop the container before removing or force remove'));
    }
    const finishRemoval = this.execs.beginContainerRemoval(container.id);
    try {
      await this.healthchecks.remove(container.id);
      await this.withManagedStop(container.id, () => this.runtime.remove(container));
      await this.execs.removeForContainer(container.id);
      await this.images.snapshotter?.removeContainerRootfs(container.id).catch((error: unknown) => {
        console.error('Containerd snapshot cleanup failed:', container.id, error instanceof Error ? error.message : String(error));
      });
      await this.volumes.unmountPluginVolumes(container.id);
      await this.networks.cleanupHostResources(container.id);
      await this.networkDns.stop(container.id);
      await cleanupSwarmFileDirectory(container.swarmFileDirectory, this.containers.dataRoot);
      await unmountSharedMemory(container);
      await this.containers.remove(container.id);
      await this.removeLinksTo(container.id);
      await this.networkDns.refreshAll().catch(() => undefined);
      await this.networks.release(container.network);
      await rm(join(this.containers.dataRoot, 'containers', 'runtime-files', container.id), { recursive: true, force: true });
      if (removeVolumes) {
        const anonymousVolumes = new Set(container.mounts
          .filter((mount) => mount.type === 'volume' && mount.anonymous)
          .map((mount) => mount.name));
        for (const volumeName of anonymousVolumes) {
          if (!await this.volumes.inUse(volumeName)) {await this.volumes.remove(volumeName);}
        }
      }
      this.emitContainerEvent('destroy', container);
      return { Id: container.id };
    } finally {finishRemoval();}
  }

  async isImageInUse(imageId: string): Promise<boolean> {
    return (await this.containers.list()).some((container) => container.imageId === imageId
      || container.mounts.some((mount) => mount.type === 'image' && mount.imageId === imageId));
  }

  async prepareImageRemoval(imageIds: readonly string[], force: boolean): Promise<void> {
    const ids = new Set(imageIds);
    const containers = (await this.containers.list()).filter((container) => ids.has(container.imageId)
      || container.mounts.some((mount) => mount.type === 'image' && mount.imageId && ids.has(mount.imageId)));
    for (const container of containers) {
      const mounted = container.mounts.find((mount) => mount.type === 'image' && mount.imageId && ids.has(mount.imageId))?.imageId;
      if (!force || mounted || container.state.running || container.state.restarting) {
        throw imageInUse(container, mounted ?? container.imageId, !mounted);
      }
    }
    for (const container of containers) {
      if (container.imageSnapshot) {continue;}
      const image = await this.images.find(container.imageId);
      await this.containers.update(container.id, (current) => {
        if (current.state.running || current.state.restarting) {
          throw imageInUse(current, current.imageId, true);
        }
        return { ...current, imageSnapshot: containerImageSnapshot(image) };
      });
    }
  }

  async listNetworks(query: URLSearchParams): Promise<readonly Record<string, unknown>[]> {
    const filters = decodeFilters(query.get('filters'), networkListFilters);
    let networks = [...await this.networks.listNetworks()];
    if (filters.name?.length) {networks = networks.filter((network) => matchesNamePattern([String(network.Name)], filters.name!));}
    if (filters.id?.length) {networks = networks.filter((network) => matchesNamePattern([String(network.Id)], filters.id!));}
    if (filters.driver?.length) {networks = networks.filter((network) => filters.driver!.includes(String(network.Driver)));}
    if (filters.scope?.length) {
      networks = networks.filter((network) => filters.scope!.some((scope) => scope === String(network.Scope)
        || (scope === 'global' && network.Scope === 'swarm')));
    }
    if (filters.type?.length) {
      if (filters.type.some((value) => value !== 'custom' && value !== 'builtin')) {throw new ImageEngineError(400, 'type filter must be custom or builtin');}
      networks = networks.filter((network) => filters.type!.some((value) => value === (['bridge', 'host', 'none'].includes(String(network.Name)) ? 'builtin' : 'custom')));
    }
    if (filters.label?.length) {
      networks = networks.filter((network) => filters.label!.every((filter) => matchesLabel(asObject(network.Labels), filter)));
    }
    if (filters.dangling?.length) {
      if (filters.dangling.some((value) => !['true', 'false', '1', '0'].includes(value))) {
        throw new ImageEngineError(400, 'dangling filter must be true or false');
      }
      const danglingValues = new Set(filters.dangling);
      const includeDangling = danglingValues.has('true') || danglingValues.has('1');
      const includeUsed = danglingValues.has('false') || danglingValues.has('0');
      const checked = await Promise.all(networks.map(async (network) => ({
        network,
        // The predefined networks always exist, so they are never dangling.
        inUse: ['bridge', 'host', 'none'].includes(String(network.Name))
          || (typeof network.Id === 'string' && await this.networks.networkInUse(network.Id)),
      })));
      networks = checked.filter(({ inUse }) => inUse ? includeUsed : includeDangling).map(({ network }) => network);
    }
    return networks;
  }

  async createNetwork(
    body: unknown,
    swarmState: 'active' | 'inactive' | 'locked' = 'inactive',
    swarmDataPathPort = 4789,
    swarmPools = DEFAULT_SWARM_POOLS,
  ): Promise<Readonly<{ Id: string; Warning: string }>> {
    const result = await this.networks.createNetwork(body, swarmState, swarmDataPathPort, swarmPools);
    const network = await this.networks.inspectNetwork(result.Id);
    this.events.emit('network', 'create', result.Id, { name: String(network.Name), type: String(network.Driver) });
    return result;
  }

  async importSwarmNetwork(body: unknown, swarmDataPathPort: number, localNodeId: string): Promise<void> {
    await this.networks.importSwarmNetwork(body, swarmDataPathPort, localNodeId);
    if (isJsonObject(body) && typeof body.Id === 'string' && Array.isArray(body.DNSRecords)) {
      const records = body.DNSRecords.filter((record): record is Record<string, unknown> => isJsonObject(record));
      await this.networkDns.updateSwarmNetworkDnsRecordsForNetwork(body.Id, records);
    }
  }

  updateSwarmNetworkDnsRecords(records: readonly Record<string, unknown>[]): Promise<void> {
    return this.networkDns.updateSwarmNetworkDnsRecords(records);
  }

  networkOccupiedAddresses(reference: string): Promise<readonly string[]> {
    return this.networks.occupiedAddresses(reference);
  }

  updateSwarmNetworkReservations(networkId: string, addresses: readonly string[]): Promise<void> {
    return this.networks.updateSwarmNetworkReservations(networkId, addresses);
  }

  updateSwarmNetworkRoutingTargets(networkId: string, targets: readonly SwarmNetworkRoutingTarget[]): Promise<void> {
    return this.networks.updateSwarmNetworkRoutingTargets(networkId, targets);
  }

  refreshSwarmNetworkRoutes(): Promise<void> {
    return this.networks.refreshSwarmNetworkRoutes();
  }

  inspectNetwork(reference: string): Promise<Record<string, unknown>> {
    return this.networks.inspectNetwork(reference);
  }

  async removeNetwork(reference: string): Promise<void> {
    const network = await this.networks.inspectNetwork(reference);
    await this.networks.removeNetwork(reference);
    this.events.emit('network', 'destroy', String(network.Id), { name: String(network.Name), type: String(network.Driver) });
  }

  async connectNetwork(reference: string, body: unknown): Promise<void> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Network connect request must be a JSON object');}
    const containerReference = stringValue(body, 'Container');
    if (!containerReference) {throw new ImageEngineError(400, 'Network connect request requires Container');}
    if (body.EndpointConfig !== undefined && body.EndpointConfig !== null && !isJsonObject(body.EndpointConfig)) {
      throw new ImageEngineError(400, 'EndpointConfig must be a JSON object');
    }
    const endpointConfig = asObject(body.EndpointConfig);
    const container = await this.runtime.refreshState(containerReference);
    if (container.network.mode === 'host' || container.network.mode === 'container') {
      throw new ImageEngineError(400, 'container sharing network namespace with another container or host cannot be connected to any other network');
    }
    const networkInfo = await this.networks.inspectNetwork(reference);
    const networkId = stringValue(networkInfo, 'Id') ?? '';
    if (networkInfo.Scope === 'swarm' && networkInfo.Attachable !== true) {
      throw new ImageEngineError(403, 'Swarm-scoped network is not attachable: ' + reference);
    }
    const attached = networkAttachments(container.network, container.id)
      // An endpoint of a removed network makes room for one in the new network with that name.
      .filter((endpoint) => endpoint.networkId === networkId || endpoint.networkName !== networkInfo.Name);
    if (attached.some((endpoint) => endpoint.networkId === networkId)) {
      throw new ImageEngineError(403, 'endpoint with name ' + container.name + ' already exists in network ' + reference);
    }
    const allocatedEndpoint = await this.networks.allocateEndpoint(
      reference,
      nextNetworkInterface(attached),
      endpointConfig,
      container.config,
      container.hostConfig,
      container.network.ports,
    );
    const endpoint = attached.length === 0 ? { ...allocatedEndpoint, ports: container.network.ports } : allocatedEndpoint;
    let connectedEndpoint = endpoint;
    const slirpPidPath = endpoint.rootless ? join(dirname(container.pidPath), 'slirp.pid') : undefined;
    const previousDefaultIPv4 = defaultGatewayAttachment(attached, 4);
    const previousDefaultIPv6 = defaultGatewayAttachment(attached, 6);
    const nextEndpoints = [...attached, endpoint];
    const nextDefaultIPv4 = defaultGatewayAttachment(nextEndpoints, 4);
    const nextDefaultIPv6 = defaultGatewayAttachment(nextEndpoints, 6);
    const endpointDefaultIPv4 = endpoint.endpointId === nextDefaultIPv4?.endpointId;
    const endpointDefaultIPv6 = endpoint.endpointId === nextDefaultIPv6?.endpointId;
    let liveAttachAttempted = false;
    try {
      if (container.state.running) {
        if (container.network.rootlessNamespace) {
          await this.runtime.ensureRootlessTransport(container.network.rootlessNamespace, Boolean(endpoint.ipv6Address));
        }
        liveAttachAttempted = true;
        connectedEndpoint = await connectContainerEndpoint(container.id, container.state.pid, endpoint, endpointDefaultIPv4, endpointDefaultIPv6, slirpPidPath, container.network.rootlessNamespace);
      }
      const updatedNetwork = networkWithAttachments(container.network, [...attached, connectedEndpoint], container.id);
      const endpointConfigs = { ...asObject(container.networkingConfig.EndpointsConfig), [endpoint.networkName]: endpointConfig };
      const updatedContainer: StoredContainer = {
        ...container,
        network: updatedNetwork,
        networkingConfig: { ...container.networkingConfig, EndpointsConfig: endpointConfigs },
      };
      await this.runtime.updateNetworkPlan(updatedContainer, updatedNetwork);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, updatedNetwork, container.hostConfig, await this.linkedHostEntries(container.links, updatedNetwork));
      await this.networkDns.refreshAll(undefined, updatedContainer);
      await this.containers.update(container.id, (current) => ({
        ...current, network: updatedNetwork, networkingConfig: updatedContainer.networkingConfig,
      }));
      await this.refreshLinkedHostFiles(container.id);
    } catch (error) {
      if (liveAttachAttempted) {
        await disconnectContainerEndpoint(
          container.state.pid,
          connectedEndpoint,
          endpointDefaultIPv4,
          previousDefaultIPv4,
          undefined,
          endpointDefaultIPv6,
          previousDefaultIPv6,
          slirpPidPath,
          container.network.rootlessNamespace,
        ).catch(() => undefined);
      }
      await this.runtime.updateNetworkPlan(container, container.network).catch(() => undefined);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, container.network, container.hostConfig, await this.linkedHostEntries(container.links, container.network)).catch(() => undefined);
      await this.networkDns.refreshAll().catch(() => undefined);
      await this.networks.releaseEndpoint(endpoint).catch(() => undefined);
      throw error;
    }
    if (container.state.running) {
      this.events.emit('network', 'connect', publicNetworkId(endpoint.networkId), { container: container.id, name: endpoint.networkName, type: endpoint.driver ?? 'bridge' });
    }
  }

  async disconnectNetwork(reference: string, body: unknown): Promise<void> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Network disconnect request must be a JSON object');}
    const containerReference = stringValue(body, 'Container');
    if (!containerReference) {throw new ImageEngineError(400, 'Network disconnect request requires Container');}
    if (body.Force !== undefined && typeof body.Force !== 'boolean') {
      throw new ImageEngineError(400, 'Force must be a boolean');
    }
    const force = body.Force === true;
    const container = await this.runtime.refreshState(containerReference);
    // The network can be gone when the container is stopped.
    const networkInfo = await this.networks.inspectNetwork(reference).catch((error: unknown) => {
      if (error instanceof ImageEngineError && error.statusCode === 404 && (force || !container.state.running)) {return undefined;}
      throw error;
    });
    const networkId = networkInfo && stringValue(networkInfo, 'Id') || reference;
    const attached = networkAttachments(container.network, container.id);
    const endpoint = attached.find((item) => publicNetworkId(item.networkId) === networkId || item.networkId === networkId)
      ?? (container.state.running ? undefined : attached.find((item) => item.networkName === (networkInfo?.Name ?? reference)));
    if (!endpoint) {
      throw new ImageEngineError(500, 'container ' + container.id
        + ' is not connected to ' + (container.state.running ? '' : 'the ') + 'network ' + (networkInfo?.Name ?? reference));
    }
    const abandoned = (await this.networks.missingEndpoints(container)).some((item) => item.endpointId === endpoint.endpointId);
    const slirpPidPath = endpoint.rootless ? join(dirname(container.pidPath), 'slirp.pid') : undefined;
    const remaining = attached.filter((item) => item.endpointId !== endpoint.endpointId);
    const updatedNetwork = networkWithAttachments(container.network, remaining, container.id);
    const endpointConfigs = { ...asObject(container.networkingConfig.EndpointsConfig) };
    delete endpointConfigs[endpoint.networkName];
    delete endpointConfigs[reference];
    delete endpointConfigs[networkId];
    const updatedContainer: StoredContainer = {
      ...container,
      network: updatedNetwork,
      networkingConfig: { ...container.networkingConfig, EndpointsConfig: endpointConfigs },
    };
    const previousDefaultIPv4 = defaultGatewayAttachment(attached, 4);
    const previousDefaultIPv6 = defaultGatewayAttachment(attached, 6);
    const nextDefaultIPv4 = defaultGatewayAttachment(remaining, 4);
    const nextDefaultIPv6 = defaultGatewayAttachment(remaining, 6);
    const removeDefaultRoute = endpoint.endpointId === previousDefaultIPv4?.endpointId;
    const removeDefaultIPv6Route = endpoint.endpointId === previousDefaultIPv6?.endpointId;
    const nextPrimary = networkAttachments(updatedNetwork, container.id)[0];
    const portReplacement = hasPortBindings(endpoint.ports) && nextPrimary
      ? { ...nextPrimary, ports: endpoint.ports }
      : undefined;
    let liveDetachAttempted = false;
    try {
      if (container.state.running) {
        liveDetachAttempted = true;
        await disconnectContainerEndpoint(
          container.state.pid,
          endpoint,
          removeDefaultRoute,
          removeDefaultRoute ? nextDefaultIPv4 : undefined,
          portReplacement,
          removeDefaultIPv6Route,
          removeDefaultIPv6Route ? nextDefaultIPv6 : undefined,
          slirpPidPath,
          container.network.rootlessNamespace,
        );
      }
      await this.runtime.updateNetworkPlan(updatedContainer, updatedNetwork);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, updatedNetwork, container.hostConfig, await this.linkedHostEntries(container.links, updatedNetwork));
      if (endpoint.rootless && !container.network.rootlessNamespace) {await this.networks.cleanupHostResources(container.id);}
      if (!abandoned) {await this.networks.releaseEndpoint(endpoint);}
      await this.networkDns.refreshAll(undefined, updatedContainer);
      await this.containers.update(container.id, (current) => ({
        ...current, network: updatedNetwork, networkingConfig: updatedContainer.networkingConfig,
      }));
      await this.refreshLinkedHostFiles(container.id);
    } catch (error) {
      if (liveDetachAttempted) {
        await connectContainerEndpoint(container.id, container.state.pid, endpoint, removeDefaultRoute, removeDefaultIPv6Route, slirpPidPath, container.network.rootlessNamespace).catch(() => undefined);
      }
      await this.runtime.updateNetworkPlan(container, container.network).catch(() => undefined);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, container.network, container.hostConfig, await this.linkedHostEntries(container.links, container.network)).catch(() => undefined);
      await this.networkDns.refreshAll().catch(() => undefined);
      throw error;
    }
    this.events.emit('network', 'disconnect', publicNetworkId(endpoint.networkId), { container: container.id, name: endpoint.networkName, type: endpoint.driver ?? 'bridge' });
  }

  /** Removes the networks that no container uses. Networks that services use stay, also when their tasks run elsewhere. */
  async pruneNetworks(query: URLSearchParams, services: ReadonlyMap<string, string> = new Map()): Promise<Readonly<{ NetworksDeleted: readonly string[] }>> {
    const filters = decodeFilters(query.get('filters'), networkPruneFilters);
    const until = filters.until?.map(parseUntilFilter);
    const networks = await this.networks.listNetworks();
    const deleted: string[] = [];
    for (const network of networks) {
      const name = typeof network.Name === 'string' ? network.Name : '';
      const id = typeof network.Id === 'string' ? network.Id : '';
      if (!id || ['bridge', 'host', 'none'].includes(name) || services.has(id) || services.has(name) || await this.networks.networkInUse(id)) {continue;}
      if (!matchesLabelFilters(asObject(network.Labels), filters)) {continue;}
      if (until?.length && !until.some((limit) => Date.parse(String(network.Created)) / 1000 <= limit)) {continue;}
      await this.removeNetwork(id);
      deleted.push(name);
    }
    if (deleted.length > 0) {this.events.emit('network', 'prune', '', { count: String(deleted.length) });}
    return { NetworksDeleted: deleted };
  }

  async commitImage(reference: string, options: CommitImageOptions, pause = true): Promise<Readonly<{ Id: string }>> {
    const initial = await this.runtime.refreshState(reference);
    const resumeAfterCommit = pause && initial.state.running && !initial.state.paused;
    if (resumeAfterCommit) {await this.runtime.pause(initial);}
    try {
      const current = await this.containers.get(initial.id);
      const image = await commitContainerImage(this.images, current, options);
      this.emitContainerEvent('commit', current, { image: image.id });
      return { Id: image.id };
    } finally {
      if (resumeAfterCommit) {
        const latest = await this.runtime.refreshState(initial.id).catch(() => undefined);
        if (latest?.state.paused) {await this.runtime.resume(latest);}
      }
    }
  }

  async listVolumes(query: URLSearchParams = new URLSearchParams()): Promise<Readonly<{ Volumes: readonly Record<string, unknown>[]; Warnings: null }>> {
    const filters = decodeFilters(query.get('filters'), volumeListFilters);
    const dangling = filters.dangling ?? [];
    if (dangling.some((value) => !['true', 'false', '1', '0'].includes(value))) {
      throw new ImageEngineError(400, 'dangling filter must be true or false');
    }
    let volumes = await this.volumes.list();
    if (filters.driver?.length) {volumes = volumes.filter((volume) => filters.driver!.some((driver) => this.volumes.matchesDriverFilter(volume.driver, driver)));}
    volumes = volumes.filter((volume) => matchesLabelFilters(volume.labels, filters));
    if (filters.name?.length) {volumes = volumes.filter((volume) => matchesNamePattern([volume.name], filters.name!));}
    if (dangling.length) {
      const includeDangling = dangling.some((value) => value === 'true' || value === '1');
      const includeInUse = dangling.some((value) => value === 'false' || value === '0');
      const usage = await Promise.all(volumes.map(async (volume) => [volume.name, await this.volumes.inUse(volume.name)] as const));
      const inUse = new Map(usage);
      volumes = volumes.filter((volume) => inUse.get(volume.name) ? includeInUse : includeDangling);
    }
    return { Volumes: volumes.map(volumeApiObject), Warnings: null };
  }

  async createVolume(body: unknown): Promise<Record<string, unknown>> {
    const value = isJsonObject(body) ? body : {};
    const name = stringValue(value, 'Name');
    const driver = stringValue(value, 'Driver') || 'local';
    const labels = stringRecord(value.Labels);
    const options = value.DriverOpts === undefined || value.DriverOpts === null
      ? null
      : stringRecordOrError(value.DriverOpts, 'DriverOpts');
    const volume = await this.volumes.create(name, driver, labels, options, !name);
    this.events.emit('volume', 'create', volume.name, { name: volume.name, driver: volume.driver, ...labelAttributes(volume.labels) });
    return volumeApiObject(volume);
  }

  async inspectVolume(name: string): Promise<Record<string, unknown>> {
    return volumeApiObject(await this.volumes.get(name));
  }

  async updateVolume(name: string): Promise<void> {
    await this.volumes.get(name);
    throw new ImageEngineError(503, 'volume update only valid for cluster volumes, but swarm is unavailable');
  }

  async removeVolume(name: string, force = false): Promise<void> {
    // Force ignores a missing volume. It never removes data that a container still references.
    if (force) {
      try {await this.volumes.get(name);}
      catch (error) {if (error instanceof ImageEngineError && error.statusCode === 404) {return;} throw error;}
    }
    const users = await this.volumes.users(name);
    if (users.length > 0) {throw new ImageEngineError(409, 'remove ' + name + ': volume is in use - [' + users.join(', ') + ']');}
    await this.volumes.remove(name);
    this.events.emit('volume', 'destroy', name, { name });
  }

  async pruneVolumes(query: URLSearchParams): Promise<Readonly<{ VolumesDeleted: readonly string[]; SpaceReclaimed: number }>> {
    const filters = decodeFilters(query.get('filters'), volumePruneFilters);
    const allValues = filters.all ?? [];
    if (allValues.some((value) => !['true', 'false', '1', '0'].includes(value))) {
      throw new ImageEngineError(400, 'all filter must be true or false');
    }
    const removeNamedVolumes = allValues.some((value) => value === 'true' || value === '1');
    const deleted: string[] = [];
    let spaceReclaimed = 0;
    for (const volume of await this.volumes.list()) {
      if (await this.volumes.inUse(volume.name)) {continue;}
      if (!removeNamedVolumes && !volume.anonymous) {continue;}
      if (!matchesLabelFilters(volume.labels, filters)) {continue;}
      spaceReclaimed += await this.volumes.remove(volume.name);
      this.events.emit('volume', 'destroy', volume.name, { name: volume.name });
      deleted.push(volume.name);
    }
    if (deleted.length > 0) {this.events.emit('volume', 'prune', '', { count: String(deleted.length) });}
    return { VolumesDeleted: deleted, SpaceReclaimed: spaceReclaimed };
  }

  async rename(reference: string, name: string): Promise<void> {
    const container = await this.containers.get(reference);
    await this.containers.rename(container.id, name);
    await this.refreshLinkedHostFiles(container.id);
    await this.networkDns.refreshAll().catch(() => undefined);
    this.emitContainerEvent('rename', container, { oldName: container.name, newName: name, name });
  }

  async update(reference: string, body: unknown): Promise<Readonly<{ Warnings: readonly string[] }>> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Container update must be a JSON object');}
    const container = await this.runtime.refreshState(reference);
    const hostConfig = { ...container.hostConfig };
    const updatedResourceFields: string[] = [];
    const refuse = (message: string): ImageEngineError =>
      new ImageEngineError(409, 'Cannot update container ' + container.id + ': ' + message);
    // Clients send zero values for all options that the user did not name. Only these fields use zero as a setting.
    const zeroIsSetting = new Set(['MemorySwappiness', 'PidsLimit']);
    for (const key of updateNumericFields) {
      if (body[key] === undefined || body[key] === null || (body[key] === 0 && !zeroIsSetting.has(key))) {continue;}
      const value = body[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new ImageEngineError(400, key + ' must be an integer');
      }
      const allowNegative = key === 'MemorySwap' || key === 'MemorySwappiness' || key === 'CpuQuota'
        || key === 'CpuRealtimeRuntime' || key === 'PidsLimit';
      if (value < 0 && !allowNegative) {throw new ImageEngineError(400, key + ' must be non-negative');}
      if (key === 'MemorySwappiness' && value > 100) {throw new ImageEngineError(400, 'MemorySwappiness must be between -1 and 100');}
      if (key === 'MemorySwappiness' && value < -1) {throw new ImageEngineError(400, 'MemorySwappiness must be between -1 and 100');}
      if (key === 'MemorySwap' && value < -1) {throw new ImageEngineError(400, 'MemorySwap must be -1 or non-negative');}
      if ((key === 'CpuQuota' || key === 'CpuRealtimeRuntime' || key === 'PidsLimit') && value < -1) {
        throw new ImageEngineError(400, key + ' must be -1 or non-negative');
      }
      if ((key === 'BlkioWeight' || key === 'BlkioLeafWeight') && value !== 0 && (value < 10 || value > 1000)) {
        throw new ImageEngineError(400, key + ' must be 0 or between 10 and 1000');
      }
      hostConfig[key] = value;
      updatedResourceFields.push(key);
    }
    for (const key of updateStringFields) {
      if (body[key] !== undefined && body[key] !== null && body[key] !== '') {
        if (typeof body[key] !== 'string') {throw new ImageEngineError(400, key + ' must be a string');}
        hostConfig[key] = body[key];
        updatedResourceFields.push(key);
      }
    }
    for (const key of updateArrayFields) {
      if (body[key] === undefined || body[key] === null) {continue;}
      if (!Array.isArray(body[key])) {throw new ImageEngineError(400, key + ' must be an array');}
      if (body[key].length === 0) {continue;}
      hostConfig[key] = body[key];
      updatedResourceFields.push(key);
    }
    const positive = (value: unknown): value is number => typeof value === 'number' && value > 0;
    if (positive(body.NanoCpus) && body.NanoCpus > availableParallelism() * 1e9) {
      throw new ImageEngineError(400, 'range of CPUs is from 0.01 to ' + availableParallelism() + '.00, as there are only '
        + availableParallelism() + ' CPUs available');
    }
    for (const [key, label] of [['CpuPeriod', 'CPU Period'], ['CpuQuota', 'CPU Quota']] as const) {
      if (positive(container.hostConfig.NanoCpus)) {
        if (positive(body[key]) && !positive(body.NanoCpus)) {
          throw refuse('Conflicting options: ' + label + ' cannot be updated as NanoCPUs has already been set');
        }
      } else if (positive(body.NanoCpus) && positive(container.hostConfig[key])) {
        throw refuse('Conflicting options: Nano CPUs cannot be updated as ' + label + ' has already been set');
      }
    }
    const memoryUpdate: Record<string, unknown> = {};
    for (const key of ['Memory', 'MemoryReservation', 'MemorySwap']) {
      if (body[key] !== undefined && body[key] !== null) {memoryUpdate[key] = body[key];}
    }
    const resourceWarnings = await normalizeMemoryResources(memoryUpdate, true);
    const swapLimit = typeof container.hostConfig.MemorySwap === 'number' ? container.hostConfig.MemorySwap : 0;
    if (positive(memoryUpdate.Memory) && !memoryUpdate.MemorySwap && memoryUpdate.Memory > swapLimit) {
      throw refuse('Memory limit should be smaller than already set memoryswap limit, update the memoryswap at the same time');
    }
    if (memoryUpdate.Memory === 0 && typeof body.Memory === 'number' && body.Memory > 0) {
      // A discarded limit leaves the existing container limit unchanged.
      for (const key of ['Memory', 'MemorySwap']) {
        const index = updatedResourceFields.indexOf(key);
        if (index >= 0) {updatedResourceFields.splice(index, 1);}
        if (Object.hasOwn(container.hostConfig, key)) {hostConfig[key] = container.hostConfig[key];}
        else {delete hostConfig[key];}
      }
    } else if (memoryUpdate.MemorySwap !== undefined && memoryUpdate.MemorySwap !== body.MemorySwap) {
      hostConfig.MemorySwap = memoryUpdate.MemorySwap;
      updatedResourceFields.push('MemorySwap');
    }
    if (memoryUpdate.MemoryReservation === 0 && typeof body.MemoryReservation === 'number' && body.MemoryReservation > 0) {
      const index = updatedResourceFields.indexOf('MemoryReservation');
      if (index >= 0) {updatedResourceFields.splice(index, 1);}
      if (Object.hasOwn(container.hostConfig, 'MemoryReservation')) {hostConfig.MemoryReservation = container.hostConfig.MemoryReservation;}
      else {delete hostConfig.MemoryReservation;}
    }
    if (positive(body.NanoCpus) && !body.CpuQuota) {
      const period = positive(hostConfig.CpuPeriod) ? hostConfig.CpuPeriod : 100_000;
      hostConfig.CpuPeriod = period;
      hostConfig.CpuQuota = cpuQuotaForNanoCpus(body.NanoCpus, period);
      updatedResourceFields.push('CpuPeriod', 'CpuQuota');
    }
    if (body.OomKillDisable !== undefined && body.OomKillDisable !== null) {
      if (typeof body.OomKillDisable !== 'boolean') {throw new ImageEngineError(400, 'OomKillDisable must be a boolean');}
      hostConfig.OomKillDisable = body.OomKillDisable;
      updatedResourceFields.push('OomKillDisable');
    }
    const restartPolicy = body.RestartPolicy === undefined || body.RestartPolicy === null ? undefined : validateRestartPolicy(body.RestartPolicy);
    const restartPolicyProvided = Boolean(restartPolicy?.Name);
    if (restartPolicyProvided) {
      if (container.hostConfig.AutoRemove === true && restartPolicy!.Name !== 'no') {
        throw refuse('Restart policy cannot be updated because AutoRemove is enabled for the container');
      }
      hostConfig.RestartPolicy = restartPolicy;
    }

    if (updatedResourceFields.length === 0 && !restartPolicyProvided) {return { Warnings: resourceWarnings };}

    if (updatedResourceFields.length > 0) {
      await this.runtime.updateResources(container, hostConfig, updatedResourceFields);
    }
    const changedFields = new Set(updatedResourceFields);
    if (restartPolicyProvided) {changedFields.add('RestartPolicy');}
    await this.containers.update(container.id, (current) => ({
      ...current,
      hostConfig: { ...current.hostConfig, ...Object.fromEntries([...changedFields].map((key) => [key, hostConfig[key]])) },
    }));
    this.emitContainerEvent('update', container);
    return { Warnings: resourceWarnings };
  }

  async wait(
    reference: string,
    condition: 'not-running' | 'next-exit' | 'removed' = 'not-running',
    signal?: AbortSignal,
    onReady?: () => void,
  ): Promise<Readonly<{ StatusCode: number; Error: null }>> {
    const pendingEvents: ReturnType<EngineEventBus['emit']>[] = [];
    let targetId: string | undefined;
    let initialExitCode = 0;
    let result: number | undefined;
    let resolveWait!: (statusCode: number | undefined) => void;
    const waitForEvent = new Promise<number | undefined>((resolveWaitEvent) => {resolveWait = resolveWaitEvent;});
    const abort = (): void => resolveWait(undefined);
    if (signal?.aborted) {abort();}
    else {signal?.addEventListener('abort', abort, { once: true });}
    const handleEvent = (event: ReturnType<EngineEventBus['emit']>): void => {
      if (!targetId || event.Type !== 'container' || event.Actor.ID !== targetId || result !== undefined) {return;}
      if (event.Action === 'die') {
        const exitCode = Number(event.Actor.Attributes.exitCode);
        if (Number.isSafeInteger(exitCode) && exitCode >= 0) {initialExitCode = exitCode;}
        if (condition !== 'removed') {result = initialExitCode;}
      } else if (event.Action === 'destroy' && condition === 'removed') {result = initialExitCode;}
      if (result !== undefined) {resolveWait(result);}
    };
    const unsubscribe = this.events.subscribe((event) => {
      if (!targetId) {pendingEvents.push(event);}
      else {handleEvent(event);}
    });
    try {
      const initial = await this.containers.get(reference);
      targetId = initial.id;
      initialExitCode = initial.state.exitCode;
      for (const event of pendingEvents) {handleEvent(event);}
      if (signal?.aborted) {throw signal.reason ?? new Error('Container wait cancelled');}
      onReady?.();
      if (result !== undefined) {return { StatusCode: result, Error: null };}
      if (condition === 'not-running' && !initial.state.running) {
        await this.runtime.whenExitSettles?.(initial.id);
        return { StatusCode: initial.state.exitCode, Error: null };
      }
      const statusCode = await waitForEvent;
      if (statusCode === undefined) {throw signal?.reason ?? new Error('Container wait cancelled');}
      return { StatusCode: statusCode, Error: null };
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    }
  }

  private async assertReadableLogs(container: StoredContainer): Promise<void> {
    const config = containerLogConfig(container);
    if (config.storageType || config.type === 'journald') {return;}
    if (config.type === 'plugin' && await this.runtime.canReadPluginLogs(container)) {return;}
    throw new ImageEngineError(501, 'configured logging driver does not support reading');
  }

  async hasTerminal(reference: string): Promise<boolean> {
    return booleanValue((await this.containers.get(reference)).config, 'Tty', false);
  }

  async validateLogs(reference: string, query: URLSearchParams): Promise<void> {
    parseLogOptions(query);
    await this.assertReadableLogs(await this.containers.get(reference));
  }

  async logs(reference: string, query: URLSearchParams, raw = false): Promise<Buffer> {
    await this.validateLogs(reference, query);
    const container = await this.containers.get(reference);
    const options = containerLogOptions(container, query);
    return readContainerLogs(container, this.runtime, raw ? { ...options, tty: true } : options);
  }

  /** All that a container without a terminal prints, from its start to its end. Its log must be readable. */
  async *output(reference: string, signal: AbortSignal): AsyncGenerator<OutputPart, void, void> {
    yield* containerOutput(await this.containers.get(reference), signal);
  }

  /** The attributes replace the ones that the logging options of the container select. */
  async *streamLogs(reference: string, query: URLSearchParams, signal: AbortSignal,
    attributes?: Readonly<Record<string, string>>): AsyncGenerator<Buffer, void, void> {
    await this.validateLogs(reference, query);
    const container = await this.containers.get(reference);
    const options = containerLogOptions(container, query, attributes);
    const lines = streamContainerLogs(container, this.runtime, options, signal);
    if (!options.follow) {yield* lines; return;}
    let resolve = (): void => undefined;
    const promise = new Promise<void>((settle) => {resolve = settle;});
    const readers = this.logReaders.get(container.id) ?? new Set<Promise<void>>();
    this.logReaders.set(container.id, readers.add(promise));
    try {yield* lines;}
    finally {
      resolve();
      readers.delete(promise);
      if (!readers.size && this.logReaders.get(container.id) === readers) {this.logReaders.delete(container.id);}
    }
  }

  async top(reference: string, psArgs = '-ef'): Promise<Readonly<{ Titles: readonly string[]; Processes: readonly (readonly string[])[] }>> {
    const container = await this.runtime.refreshState(reference);
    if (!container.state.running || container.state.pid < 1) {
      throw containerNotRunning(container.id);
    }
    return containerProcessList(container.state.pid, psArgs);
  }

  async resize(reference: string, height: number, width: number): Promise<void> {
    const container = await this.runtime.refreshState(reference);
    await this.runtime.resize(container, height, width);
  }

  async prepareAttach(reference: string, query: URLSearchParams): Promise<ContainerAttachSession> {
    const session = await prepareContainerAttach(this.containers, this.runtime, reference, query);
    const container = await this.containers.get(reference);
    this.emitContainerEvent('attach', container);
    return session;
  }

  containerStdin(reference: string): Writable | undefined {
    return this.runtime.stdin(reference);
  }

  private async summary(container: StoredContainer, includeSize: boolean): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {
      Id: container.id,
      Names: ['/' + container.name],
      Image: container.imageReference,
      ImageID: container.imageId,
      Command: commandText(container),
      Created: Math.floor(Date.parse(container.createdAt) / 1000),
      Ports: portSummary(container),
      Labels: asObject(container.config.Labels),
      State: container.state.status,
      Status: statusText(container),
      HostConfig: { NetworkMode: inspectNetworkMode(container.hostConfig) },
      NetworkSettings: networkSummary(container),
      Mounts: containerMounts(container),
      Health: containerHealthSummary(container),
    };
    if (includeSize) {Object.assign(result, await containerFilesystemSizes(this.images, container));}
    return result;
  }
}

// Stopped containers keep a copy of their image configuration, but a mounted image has to stay.
function imageInUse(container: StoredContainer, imageId: string, forceable: boolean): ImageEngineError {
  const active = container.state.running || container.state.restarting;
  return new ImageEngineError(409, 'conflict: unable to delete ' + imageId.replace(/^sha256:/, '').slice(0, 12)
    + (active || !forceable ? ' (cannot be forced)' : ' (must be forced)') + ' - image is being used by '
    + (active ? 'running' : 'stopped') + ' container ' + container.id.slice(0, 12));
}

function removesAfterExit(container: StoredContainer): boolean {
  const restartPolicy = stringValue(asObject(container.hostConfig.RestartPolicy), 'Name') ?? '';
  return booleanValue(container.hostConfig, 'AutoRemove', false) && (restartPolicy === '' || restartPolicy === 'no');
}

function normalizeConfig(config: JsonObject, imageConfig: OciImageConfiguration): JsonObject {
  const imageDefaults = imageConfig.config ?? {};
  const requestedStopSignal = config.StopSignal;
  const imageStopSignal = imageDefaults.StopSignal;
  if (requestedStopSignal !== undefined && requestedStopSignal !== null && typeof requestedStopSignal !== 'string') {
    throw new ImageEngineError(400, 'StopSignal must be a string');
  }
  if (imageStopSignal !== undefined && imageStopSignal !== null && typeof imageStopSignal !== 'string') {
    throw new ImageEngineError(400, 'Image StopSignal must be a string');
  }
  const stopSignal = typeof requestedStopSignal === 'string' && requestedStopSignal
    ? requestedStopSignal
    : typeof imageStopSignal === 'string' ? imageStopSignal : '';
  if (typeof stopSignal === 'string' && stopSignal) {normalizeSignal(stopSignal);}
  const stopTimeout = config.StopTimeout;
  if (stopTimeout !== undefined && stopTimeout !== null && (typeof stopTimeout !== 'number' || !Number.isSafeInteger(stopTimeout))) {
    throw new ImageEngineError(400, 'StopTimeout must be an integer');
  }
  let healthcheck: Record<string, unknown> | undefined;
  try {healthcheck = mergeHealthcheckConfig(config.Healthcheck, imageDefaults.Healthcheck);}
  catch (error) {throw new ImageEngineError(400, error instanceof Error ? error.message : String(error));}
  // The image command belongs to the image entrypoint, so a new entrypoint discards it. An entrypoint of
  // [""] is how Docker clients clear the image entrypoint.
  const requestedEntrypoint = Array.isArray(config.Entrypoint) ? stringArray(config, 'Entrypoint') : undefined;
  const clearsEntrypoint = requestedEntrypoint?.length === 1 && requestedEntrypoint[0] === '';
  const entrypoint = clearsEntrypoint ? [] : requestedEntrypoint ?? stringArray(imageDefaults, 'Entrypoint');
  const requestedCommand = stringArray(config, 'Cmd');
  const command = requestedCommand.length > 0 || requestedEntrypoint?.length ? requestedCommand : stringArray(imageDefaults, 'Cmd');
  const volumes = { ...asObject(imageDefaults.Volumes), ...asObject(config.Volumes) };
  const normalized: JsonObject = {
    ...config,
    AttachStdin: booleanValue(config, 'AttachStdin', false),
    AttachStdout: booleanValue(config, 'AttachStdout', true),
    AttachStderr: booleanValue(config, 'AttachStderr', true),
    Domainname: stringValue(config, 'Domainname') ?? '',
    Tty: booleanValue(config, 'Tty', false),
    OpenStdin: booleanValue(config, 'OpenStdin', false),
    StdinOnce: booleanValue(config, 'StdinOnce', false),
    Env: mergeEnvironment(stringArray(imageDefaults, 'Env'), stringArray(config, 'Env')),
    Cmd: command,
    Entrypoint: entrypoint,
    User: stringValue(config, 'User') || stringValue(imageDefaults, 'User') || '',
    WorkingDir: stringValue(config, 'WorkingDir') || stringValue(imageDefaults, 'WorkingDir') || '/',
    StopSignal: typeof stopSignal === 'string' ? stopSignal : '',
    ...(typeof stopTimeout === 'number' ? { StopTimeout: stopTimeout } : {}),
    ExposedPorts: { ...asObject(imageDefaults.ExposedPorts), ...asObject(config.ExposedPorts) },
    Labels: { ...asObject(imageDefaults.Labels), ...asObject(config.Labels) },
    Volumes: Object.keys(volumes).length > 0 ? volumes : null,
    ...(healthcheck ? { Healthcheck: healthcheck } : {}),
  };
  return normalized;
}

// Docker also accepts underscores, which RFC 1123 does not allow.
const hostnamePattern = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9_])?$/;

function defaultHostname(id: string, hostConfig: JsonObject): string {
  const host = systemHostname();
  return stringValue(hostConfig, 'NetworkMode') === 'host' && hostnamePattern.test(host) ? host : id.slice(0, 12);
}

/** Docker reports every HostConfig field, including the ones that the client left out. */
function inspectHostConfig(hostConfig: JsonObject, links: readonly string[]): JsonObject {
  const restartPolicy = asObject(hostConfig.RestartPolicy);
  const paths = buildPathRestrictions(hostConfig);
  return {
    Binds: null, ContainerIDFile: '', PortBindings: {}, AutoRemove: false, VolumeDriver: '', VolumesFrom: null,
    ConsoleSize: [0, 0], CapAdd: null, CapDrop: null, Dns: null, DnsOptions: null, DnsSearch: null, ExtraHosts: null,
    GroupAdd: null, Cgroup: '', OomScoreAdj: 0, PidMode: '', Privileged: false, PublishAllPorts: false,
    ReadonlyRootfs: false, SecurityOpt: null, UTSMode: '', UsernsMode: '', Isolation: '', CpuShares: 0, Memory: 0,
    NanoCpus: 0, CgroupParent: '', BlkioWeight: 0, BlkioWeightDevice: null, BlkioDeviceReadBps: null,
    BlkioDeviceWriteBps: null, BlkioDeviceReadIOps: null, BlkioDeviceWriteIOps: null, CpuPeriod: 0, CpuQuota: 0,
    CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0, CpusetCpus: '', CpusetMems: '', Devices: null, DeviceCgroupRules: null,
    DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: null, OomKillDisable: false,
    PidsLimit: null, Ulimits: null, CpuCount: 0, CpuPercent: 0, IOMaximumIOps: 0, IOMaximumBandwidth: 0,
    ...hostConfig,
    NetworkMode: inspectNetworkMode(hostConfig),
    RestartPolicy: {
      Name: stringValue(restartPolicy, 'Name') || 'no',
      MaximumRetryCount: numberValue(restartPolicy, 'MaximumRetryCount') ?? 0,
    },
    IpcMode: stringValue(hostConfig, 'IpcMode') || 'private',
    CgroupnsMode: stringValue(hostConfig, 'CgroupnsMode') || 'private',
    ShmSize: numberValue(hostConfig, 'ShmSize') || DEFAULT_SHM_SIZE,
    Runtime: stringValue(hostConfig, 'Runtime') || 'runc',
    // The stored period and quota follow from NanoCpus and are not settings of the container.
    ...(numberValue(hostConfig, 'NanoCpus') ? { CpuPeriod: 0, CpuQuota: 0 } : {}),
    MaskedPaths: paths.maskedPaths,
    ReadonlyPaths: paths.readonlyPaths,
    Links: links,
  };
}

function inspectNetworkMode(hostConfig: JsonObject): string {
  const mode = stringValue(hostConfig, 'NetworkMode') || 'default';
  return mode === 'default' ? 'bridge' : mode;
}

function commandText(container: StoredContainer): string {
  const args = container.args.map((argument) => argument.includes(' ') ? "'" + argument + "'" : argument);
  return [container.path, ...args].join(' ');
}

function containerStopSignal(container: StoredContainer): string {
  return stringValue(container.config, 'StopSignal') || 'SIGTERM';
}

function containerStopTimeout(container: StoredContainer): number {
  const value = container.config.StopTimeout;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 10;
}

function mergeEnvironment(imageValues: readonly string[], containerValues: readonly string[]): readonly string[] {
  const values = new Map<string, string>();
  for (const entry of imageValues) {setEnvironment(values, entry);}
  for (const entry of containerValues) {setEnvironment(values, entry);}
  return [...values].map(([key, value]) => key + '=' + value);
}

function setEnvironment(values: Map<string, string>, entry: string): void {
  const separator = entry.indexOf('=');
  const key = separator < 0 ? entry : entry.slice(0, separator);
  if (!key) {return;}
  if (separator < 0) {values.delete(key);}
  else {values.set(key, entry.slice(separator + 1));}
}

async function ensureWorkingDirectory(rootfs: string, workingDirectory: string): Promise<void> {
  const requested = join(rootfs, workingDirectory);
  if (requested !== rootfs && requested !== rootfs + '/' && !requested.startsWith(rootfs + '/')) {
    throw new ImageEngineError(400, 'WorkingDir escapes the container root filesystem');
  }
  const target = await resolveRootfsPath(rootfs, posix.normalize(workingDirectory));
  let current = rootfs;
  for (const part of rootfsRelative(rootfs, target).split('/').filter(Boolean)) {
    current = join(current, part);
    const info = await lstatOrUndefined(current);
    if (!info) {await mkdir(current, { mode: 0o755 });}
    else if (!info.isDirectory()) {throw new ImageEngineError(400, 'Cannot mkdir: ' + workingDirectory + ' is not a directory');}
  }
}

async function ensureRuntimeMountpoints(rootfs: string): Promise<void> {
  for (const destination of ['/proc', '/dev', '/dev/pts', '/dev/shm', '/dev/mqueue', '/sys']) {
    await ensureRootfsDestination(rootfs, destination, true);
  }
  // Programs look for this file to learn that they run in a container.
  const marker = await ensureRootfsDestination(rootfs, '/.dockerenv', false, false);
  await chmod(marker, 0o755);
  if (!await lstatOrUndefined(join(rootfs, 'etc', 'mtab'))) {
    await symlink('/proc/mounts', join(dirname(await ensureRootfsDestination(rootfs, '/etc/hosts', false, false)), 'mtab'))
      .catch((error: NodeJS.ErrnoException) => {if (error.code !== 'EEXIST') {throw error;}});
  }
}

async function writeRuntimeConfigFiles(
  rootfs: string,
  id: string,
  config: JsonObject,
  network: ContainerNetwork,
  hostConfig: JsonObject = {},
  linkedHosts: readonly LinkedHostEntry[] = [],
): Promise<void> {
  const hostname = stringValue(config, 'Hostname') || id.slice(0, 12);
  const domainname = stringValue(config, 'Domainname') || '';
  if (!hostnamePattern.test(hostname)) {
    throw new ImageEngineError(400, 'Hostname must contain only letters, digits, underscores, periods, and hyphens');
  }
  const embeddedDns = hasEmbeddedDns(network, id);
  const hosts = hostsFile({
    hostname,
    domainname,
    ...(network.mode === 'host' ? { base: await readFile('/etc/hosts', 'utf8').catch(() => '127.0.0.1\tlocalhost\n') } : {}),
    extraHosts: stringArray(hostConfig, 'ExtraHosts'),
    gateway: DEFAULT_BRIDGE_GATEWAY,
    endpoints: networkAttachments(network, id).map((endpoint) => ({
      addresses: endpoint.ipamAddresses?.map(({ address }) => address)
        ?? [endpoint.ipAddress, endpoint.ipv6Address ?? ''].filter(Boolean),
      // The network's own DNS service answers for the other names of the container.
      aliases: embeddedDns ? [] : endpoint.aliases,
    })),
    links: linkedHosts,
  });
  const resolver = await containerResolver(network, hostConfig, embeddedDns);
  const files: ReadonlyArray<readonly [string, string]> = [
    ['/etc/hostname', hostname + '\n'],
    ['/etc/hosts', hosts],
    ['/etc/resolv.conf', resolverFile(resolver)],
  ];
  for (const [containerPath, contents] of files) {
    // These files belong to the container, so a link in the image must not redirect them to another path.
    await writeFile(await ensureRootfsDestination(rootfs, containerPath, false, false), contents, { mode: 0o644 });
  }
}

async function containerResolver(network: ContainerNetwork, hostConfig: JsonObject, embeddedDns: boolean): Promise<ResolverConfig> {
  const host = network.mode === 'host'
    ? parseResolverFile(await readFile('/etc/resolv.conf', 'utf8').catch(() => ''))
    : await reachableHostResolver();
  const nameservers = stringArray(hostConfig, 'Dns');
  const search = stringArray(hostConfig, 'DnsSearch');
  const options = stringArray(hostConfig, 'DnsOptions');
  const inherited = network.mode === 'bridge' && network.rootless ? [SLIRP_NAMESERVER]
    : host.nameservers.filter((server) => isIP(server) === 4 || network.mode !== 'bridge' || Boolean(network.ipv6Address));
  return {
    nameservers: embeddedDns ? ['127.0.0.11']
      : nameservers.length > 0 ? nameservers : inherited.length > 0 ? inherited : [FALLBACK_NAMESERVER],
    search: search.length > 0 ? search : host.search,
    options: !embeddedDns ? options.length > 0 ? options : host.options
      : options.some((option) => /^ndots:/.test(option)) ? options : [...options, 'ndots:0'],
  };
}

function assertImagePlatform(image: StoredImage, requested: string | undefined): void {
  if (!requested) {return;}
  const [os, architecture, variant] = requested.split('/');
  if (!os || !architecture || !matchesOciPlatform(image.platform, { os, architecture, ...(variant ? { variant } : {}) })) {
    throw new ImageEngineError(404, 'Image is not available for platform ' + requested);
  }
}

function dockerState(container: StoredContainer): Record<string, unknown> {
  return {
    Status: container.state.status,
    Running: container.state.running,
    Paused: container.state.paused,
    Restarting: container.state.restarting,
    OOMKilled: container.state.oomKilled,
    Dead: container.state.dead,
    Pid: container.state.pid,
    ExitCode: container.state.exitCode,
    Error: container.state.error,
    StartedAt: container.state.startedAt,
    FinishedAt: container.state.finishedAt,
    Health: containerHealthInspect(container),
  };
}

function containerMounts(container: StoredContainer): readonly Record<string, unknown>[] {
  return container.mounts.map((mount) => ({
    Type: mount.type,
    Name: mount.name,
    Source: mount.source,
    Destination: mount.destination,
    Driver: mount.driver,
    Mode: mount.mode,
    RW: mount.readWrite,
    Propagation: mount.propagation,
  }));
}

function volumeApiObject(volume: VolumeRecord): Record<string, unknown> {
  return {
    Name: volume.name,
    Driver: volume.driver,
    Mountpoint: volume.mountpoint,
    CreatedAt: volume.createdAt,
    Labels: Object.keys(volume.labels).length > 0 ? volume.labels : null,
    Scope: volume.scope,
    Options: volume.options,
    Status: null,
    UsageData: null,
  };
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

function nextNetworkInterface(endpoints: readonly ContainerNetworkEndpoint[]): string {
  const used = new Set(endpoints.map((endpoint) => endpoint.interfaceName));
  let index = 0;
  while (used.has('eth' + index)) {index += 1;}
  return 'eth' + index;
}

function hasPortBindings(ports: ContainerNetwork['ports']): boolean {
  return Object.values(ports).some((bindings) => bindings.length > 0);
}

function networkWithAttachments(
  previous: ContainerNetwork,
  endpoints: readonly ContainerNetworkEndpoint[],
  containerId: string,
): ContainerNetwork {
  if (endpoints.length === 0) {
    return {
      mode: 'none',
      networkName: 'none',
      internal: false,
      ipAddress: '',
      gateway: '',
      prefixLength: 0,
      networkId: '',
      macAddress: '',
      bridgeName: '',
      subnet: '',
      rootless: previous.rootless,
      ...(previous.rootlessNamespace ? { rootlessNamespace: previous.rootlessNamespace } : {}),
      namespacePath: '',
      ports: previous.ports,
      secondaryEndpoints: [],
    };
  }
  const previousPrimary = networkAttachments(previous, containerId)[0];
  const primary = previousPrimary && endpoints.find((endpoint) => endpoint.endpointId === previousPrimary.endpointId)
    ? endpoints.find((endpoint) => endpoint.endpointId === previousPrimary.endpointId)!
    : defaultNetworkAttachment(endpoints)!;
  return {
    mode: 'bridge',
    endpointId: primary.endpointId,
    interfaceName: primary.interfaceName,
    aliases: primary.aliases,
    links: primary.links,
    gatewayPriority: primary.gatewayPriority,
    networkName: primary.networkName,
    internal: primary.internal,
    ipAddress: primary.ipAddress,
    ...(primary.ipv6Address !== undefined ? { ipv6Address: primary.ipv6Address } : {}),
    gateway: primary.gateway,
    ...(primary.ipv6Gateway !== undefined ? { ipv6Gateway: primary.ipv6Gateway } : {}),
    prefixLength: primary.prefixLength,
    ...(primary.ipv6PrefixLength !== undefined ? { ipv6PrefixLength: primary.ipv6PrefixLength } : {}),
    networkId: primary.networkId,
    macAddress: primary.macAddress,
    ...(primary.driver ? { driver: primary.driver } : {}),
    ...(primary.vxlanId !== undefined ? { vxlanId: primary.vxlanId } : {}),
    ...(primary.vxlanPort !== undefined ? { vxlanPort: primary.vxlanPort } : {}),
    ...(primary.pluginSocketPath ? { pluginSocketPath: primary.pluginSocketPath } : {}),
    ...(primary.driverOptions ? { driverOptions: primary.driverOptions } : {}),
    ...(primary.ipamConfig ? { ipamConfig: primary.ipamConfig } : {}),
    bridgeName: primary.bridgeName,
    subnet: primary.subnet,
    ...(primary.ipv6Subnet !== undefined ? { ipv6Subnet: primary.ipv6Subnet } : {}),
    ...(primary.ipamPools ? { ipamPools: primary.ipamPools } : {}),
    ...(primary.ipamAddresses ? { ipamAddresses: primary.ipamAddresses } : {}),
    rootless: primary.rootless,
    ...(previous.rootlessNamespace ? { rootlessNamespace: previous.rootlessNamespace } : {}),
    namespacePath: '',
    ports: previous.ports,
    secondaryEndpoints: endpoints
      .filter((endpoint) => endpoint.endpointId !== primary.endpointId)
      .map((endpoint) => ({ ...endpoint, ports: {} })),
  };
}

function statusText(container: StoredContainer): string {
  const { state } = container;
  if (state.restarting) {return 'Restarting (' + state.exitCode + ') ' + relativeTime(state.finishedAt) + ' ago';}
  if (state.running) {
    if (state.paused) {return 'Up ' + relativeTime(state.startedAt) + ' (Paused)';}
    const health = containerHealthStatus(container);
    const suffix = health === 'none' ? '' : health === 'starting' ? ' (health: starting)' : ' (' + health + ')';
    return 'Up ' + relativeTime(state.startedAt) + suffix;
  }
  if (state.status === 'created') {return 'Created';}
  return 'Exited (' + state.exitCode + ') ' + relativeTime(state.finishedAt) + ' ago';
}

/** Matches the wording and rounding that Docker clients expect in a container status. */
function relativeTime(value: string): string {
  const milliseconds = Date.parse(value);
  const seconds = Number.isFinite(milliseconds) ? Math.max(0, Math.floor((Date.now() - milliseconds) / 1000)) : 0;
  if (seconds < 1) {return 'Less than a second';}
  if (seconds === 1) {return '1 second';}
  if (seconds < 60) {return seconds + ' seconds';}
  const minutes = Math.floor(seconds / 60);
  if (minutes === 1) {return 'About a minute';}
  if (minutes < 60) {return minutes + ' minutes';}
  const hours = Math.round(seconds / 3600);
  if (hours === 1) {return 'About an hour';}
  if (hours < 48) {return hours + ' hours';}
  if (hours < 24 * 14) {return Math.floor(hours / 24) + ' days';}
  if (hours < 24 * 60) {return Math.floor(hours / 24 / 7) + ' weeks';}
  if (hours < 24 * 365 * 2) {return Math.floor(hours / 24 / 30) + ' months';}
  return Math.floor(seconds / 3600 / 24 / 365) + ' years';
}

function decodeFilters(value: string | null, supported: readonly string[]): Readonly<Record<string, readonly string[]>> {
  if (!value) {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'filters must be a JSON object');}
  if (!isJsonObject(parsed)) {throw new ImageEngineError(400, 'filters must be a JSON object');}
  assertSupportedFilters(parsed, supported);
  const result: Record<string, readonly string[]> = {};
  for (const [key, filter] of Object.entries(parsed)) {
    const values = filterValues(filter);
    if (!values) {
      throw new ImageEngineError(400, 'filter ' + key + ' must contain string values');
    }
    result[key] = values;
  }
  return result;
}

async function prepareSwarmFileOwnership(
  mounts: readonly SwarmFileMount[],
  rootfs: string,
  config: JsonObject,
  imageConfig: OciImageConfiguration,
): Promise<void> {
  if (mounts.length === 0) {return;}
  const passwd = await readRootfsFile(rootfs, '/etc/passwd') ?? '';
  const groups = await readRootfsFile(rootfs, '/etc/group') ?? '';
  const imageConfigObject = asObject(imageConfig.config);
  const containerUser = stringValue(config, 'User') ?? stringValue(imageConfigObject, 'User') ?? '';
  const configOwner = resolveContainerFileOwner(containerUser, passwd, groups);
  const changeOwners = canChangeOwners();

  for (const mount of mounts) {
    const defaultOwner = mount.kind === 'config' ? configOwner : { uid: 0, gid: 0 };
    const uid = resolveFileIdentity(mount.uid, passwd, groups, 'user', defaultOwner.uid);
    const gid = resolveFileIdentity(mount.gid, passwd, groups, 'group', defaultOwner.gid);
    if (!changeOwners && (uid !== 0 || gid !== 0)) {
      throw new ImageEngineError(501, 'Swarm file ownership for non-root container IDs requires a rootful runtime');
    }
    if (changeOwners) {
      try {await chown(mount.source, uid, gid);}
      catch (error) {
        throw new ImageEngineError(501, 'Could not apply Swarm file ownership for ' + mount.source, { cause: error });
      }
    }
    await chmod(mount.source, mount.mode);
  }
}

function resolveContainerFileOwner(value: string, passwd: string, groups: string): Readonly<{ uid: number; gid: number }> {
  if (!value) {return { uid: 0, gid: 0 };}
  const [userName = '', groupName] = value.split(':', 2);
  const userEntry = passwd.split('\n').find((line) => line.split(':')[0] === userName || line.split(':')[2] === userName);
  const uid = userEntry ? Number(userEntry.split(':')[2]) : parseFileIdentityNumber(userName);
  let gid = userEntry ? Number(userEntry.split(':')[3]) : parseFileIdentityNumber(userName);
  if (groupName) {gid = resolveFileIdentity(groupName, passwd, groups, 'group', gid ?? 0);}
  if (uid === undefined || gid === undefined || !Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)
    || uid < 0 || gid < 0 || uid > 0xffff_ffff || gid > 0xffff_ffff) {
    throw new ImageEngineError(400, 'Container user could not be resolved in the image: ' + value);
  }
  return { uid, gid };
}

function resolveFileIdentity(
  value: string | undefined,
  passwd: string,
  groups: string,
  kind: 'user' | 'group',
  fallback: number,
): number {
  if (value === undefined || value === '') {return fallback;}
  const numeric = parseFileIdentityNumber(value);
  if (numeric !== undefined) {return numeric;}
  const entries = kind === 'user' ? passwd : groups;
  const entry = entries.split('\n').find((line) => line.split(':')[0] === value);
  const id = entry ? Number(entry.split(':')[kind === 'user' ? 2 : 2]) : undefined;
  if (id === undefined || !Number.isSafeInteger(id) || id < 0 || id > 0xffff_ffff) {
    throw new ImageEngineError(400, 'Container ' + kind + ' could not be resolved in the image: ' + value);
  }
  return id;
}

function parseFileIdentityNumber(value: string): number | undefined {
  if (!/^\d+$/.test(value)) {return undefined;}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
    throw new ImageEngineError(400, 'Swarm file UID and GID must be valid unsigned 32-bit integers or names');
  }
  return parsed;
}

async function cleanupSwarmFileDirectory(directory: string | undefined, dataRoot: string): Promise<void> {
  if (!directory?.startsWith(swarmFileDirectoryPrefix(dataRoot))) {return;}
  await rm(directory, { recursive: true, force: true });
}

async function cleanupOrphanedSwarmFileDirectories(dataRoot: string, containers: readonly StoredContainer[]): Promise<void> {
  const prefix = swarmFileDirectoryPrefix(dataRoot);
  const directoryPrefix = prefix.slice('/dev/shm/'.length);
  let entries;
  try {entries = await readdir('/dev/shm', { withFileTypes: true });}
  catch (error) {
    if (isMissingFile(error)) {return;}
    throw error;
  }
  const activeDirectories = new Set(containers.flatMap((container) => container.swarmFileDirectory ? [container.swarmFileDirectory] : []));
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(directoryPrefix)) {continue;}
    const directory = join('/dev/shm', entry.name);
    if (!activeDirectories.has(directory)) {await rm(directory, { recursive: true, force: true });}
  }
}

function eventAttributes(container: StoredContainer): Record<string, string> {
  return {
    ...stringRecord(container.config.Labels),
    name: container.name,
    image: container.imageReference,
  };
}

function labelAttributes(labels: Readonly<Record<string, string>>): Record<string, string> {
  return { ...labels };
}

function parseLegacyLinkSpecifications(value: unknown): readonly Readonly<{ reference: string; alias?: string }>[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'HostConfig.Links must be an array of strings');}
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ImageEngineError(400, 'HostConfig.Links[' + index + '] must be a non-empty string');
    }
    const parts = item.trim().split(':');
    if (parts.length > 2) {throw new ImageEngineError(400, 'HostConfig.Links entries must use container[:alias] format');}
    const reference = (parts[0] ?? '').trim().replace(/^\/+/, '');
    const rawAlias = parts[1]?.trim();
    const alias = rawAlias === undefined ? undefined : rawAlias.split('/').filter(Boolean).at(-1);
    if (!reference || (rawAlias !== undefined && (!alias || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(alias)))) {
      throw new ImageEngineError(400, 'HostConfig.Links entries must use container[:alias] format');
    }
    return { reference, ...(alias ? { alias } : {}) };
  });
}

function asObject(value: unknown): JsonObject {
  return isJsonObject(value) ? { ...value } : {};
}

function validateRestartPolicy(value: unknown): JsonObject {
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'RestartPolicy must be a JSON object');}
  const name = value.Name;
  if (name !== undefined && (typeof name !== 'string' || !['', 'no', 'always', 'unless-stopped', 'on-failure'].includes(name))) {
    throw new ImageEngineError(400, 'RestartPolicy.Name must be no, always, unless-stopped, or on-failure');
  }
  const retryCount = value.MaximumRetryCount;
  if (retryCount !== undefined && (typeof retryCount !== 'number' || !Number.isSafeInteger(retryCount) || retryCount < 0)) {
    throw new ImageEngineError(400, 'RestartPolicy.MaximumRetryCount must be a non-negative integer');
  }
  const normalizedName = name ?? '';
  const normalizedRetryCount = retryCount ?? 0;
  if (normalizedName !== 'on-failure' && normalizedRetryCount !== 0) {
    throw new ImageEngineError(400, 'RestartPolicy.MaximumRetryCount is only valid with on-failure');
  }
  return { Name: normalizedName, MaximumRetryCount: normalizedRetryCount };
}

function stringValue(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}

function stringArray(value: Record<string, unknown>, key: string): readonly string[] {
  const result = value[key];
  return Array.isArray(result) ? result.filter((item): item is string => typeof item === 'string') : [];
}

function numberValue(value: JsonObject, key: string): number | undefined {
  const result = value[key];
  return typeof result === 'number' && Number.isFinite(result) ? result : undefined;
}

function booleanValue(value: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof value[key] === 'boolean' ? value[key] as boolean : fallback;
}

function portFilterMatches(filter: string, value: string): boolean {
  const [range, protocolValue] = filter.toLowerCase().split('/', 2);
  const [portText, protocol = 'tcp'] = value.toLowerCase().split('/', 2);
  if (!range || (protocolValue && protocolValue !== protocol)) {return false;}
  const [first, last = first] = range.split('-', 2);
  const start = Number(first);
  const end = Number(last);
  const port = Number(portText);
  if (![start, end, port].every(Number.isSafeInteger) || start < 1 || end > 65535 || start > end) {return false;}
  return port >= start && port <= end;
}

function imageHasAncestor(imageId: string, ancestorId: string, images: ReadonlyMap<string, StoredImage>): boolean {
  const visited = new Set<string>();
  let current: string | undefined = imageId;
  while (current && !visited.has(current)) {
    if (current === ancestorId) {return true;}
    visited.add(current);
    current = images.get(current)?.parentId;
  }
  return false;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

