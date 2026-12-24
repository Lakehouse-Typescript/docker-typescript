import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, chown, mkdir, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { hostname as systemHostname } from 'node:os';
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
import { ensureRootfsDestination, prepareContainerRootfs, resolveImageRootfsSubpath } from './rootfs.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative } from './rootfs-path.js';
import { removeOwnershipFile } from '../images/root-ownership.js';
import { DEFAULT_BRIDGE_GATEWAY, NetworkManager, type NetworkPluginClient, type SwarmNetworkRoutingTarget, type SwarmTaskNetworkReservation } from './network.js';
import { hasEmbeddedDns, NetworkDnsManager } from './network-dns.js';
import { VolumeManager, type PluginVolumeClient, type VolumeRecord } from './volumes.js';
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
import { EngineEventBus } from '../engine/events.js';
import { assertSupportedFilters, filterValues, matchesLabel, matchesLabelFilters, matchesNamePattern, parseUntilFilter } from '../engine/filters.js';
import { type ContainerLogStream } from './log-writer.js';
import { listLogSegments, logSegment, readLogBatch } from './log-storage.js';
import { containerLogConfig, mergeLogConfig, parseLogConfig } from './log-config.js';
import { driverLogPath, logAttributes } from './log-format.js';
import { readJournalLogs } from './journald.js';
import { type LogPluginClient, pluginCanRead } from './log-plugin.js';
import { containerHealthInspect, containerHealthStatus, containerHealthSummary, effectiveHealthcheck, HealthcheckManager, mergeHealthcheckConfig } from './health.js';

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
}>;
type RootOptions = Readonly<{ runcBinary?: string; runtimeRoot?: string; initPath?: string; ipv6?: boolean; cdiSpecDirs?: readonly string[]; events?: EngineEventBus; logConfig?: unknown }>;
type LinkedHostEntry = Readonly<{ aliases: readonly string[]; ipv4: string; ipv6: string }>;
type ContainerLogOptions = Readonly<{
  streams: readonly ContainerLogStream[];
  tail: number;
  since?: number;
  until?: number;
  timestamps: boolean;
  tty: boolean;
}>;
type ContainerLogChunk = Readonly<{
  stream: ContainerLogStream;
  time?: number;
  sequence: number;
  content: Buffer;
}>;
type ContainerLogLine = ContainerLogChunk;

const adjectiveNames = ['bright', 'calm', 'eager', 'gentle', 'jolly', 'keen', 'kind', 'lucky', 'merry', 'swift'];
const animalNames = ['badger', 'beaver', 'bobcat', 'dolphin', 'falcon', 'gecko', 'lemur', 'otter', 'panda', 'tiger'];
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

export class ContainerEngine {
  private readonly runtime: RuncRuntime;
  private readonly networks: NetworkManager;
  private readonly networkDns: NetworkDnsManager;
  private readonly volumes: VolumeManager;
  private readonly execs: ExecManager;
  private readonly healthchecks: HealthcheckManager;
  private readonly managedStops = new Map<string, number>();
  private readonly attachments = new Map<string, Set<Promise<void>>>();
  private readonly restarts = new Map<string, Promise<void>>();
  private logPlugins: LogPluginClient | undefined;
  private readonly defaultLogConfig: ReturnType<typeof parseLogConfig>;
  readonly events: EngineEventBus;

  constructor(
    readonly images: ImageStore,
    readonly containers: ContainerStore,
    options: RootOptions = {},
  ) {
    this.images.setContainerImages(async () => (await containers.list()).flatMap((container) =>
      container.imageSnapshot ? [container.imageSnapshot] : []));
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
    }, async (id) => {
      const container = await this.containers.get(id).catch(() => undefined);
      if (container) {
        this.events.emit('container', 'die', id, {
          ...eventAttributes(container),
          exitCode: String(container.state.exitCode),
          ...(container.state.restarting ? { restarting: 'true' } : {}),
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
      if (container && !this.managedStops.has(id) && removesAfterExit(container)) {
        void this.runtime.whenStartSettles(id).then(() => this.removeAutomatically(id));
      }
    }, async (id, automatic) => {
      const container = await this.containers.get(id).catch(() => undefined);
      if (container) {
        if (automatic) {this.events.emit('container', 'restart', id, eventAttributes(container));}
        this.events.emit('container', 'start', id, eventAttributes(container));
      }
      await this.networkDns.refreshAll().catch(() => undefined);
      await this.healthchecks.start(id);
    }, (container, signal) => {
      this.events.emit('container', 'kill', container.id, { ...eventAttributes(container), signal: String(signal) });
    }, (container) => {
      this.events.emit('container', 'oom', container.id, eventAttributes(container));
    });
    this.execs = new ExecManager(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
    }, (reference) => this.runtime.refreshState(reference), (action, containerId, attributes) => {
      void this.containers.get(containerId).then((container) => {
        this.events.emit('container', action, containerId, { ...eventAttributes(container), ...attributes });
      }).catch(() => undefined);
    });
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
    return this.execs.create(container, body);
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
    const resourceWarnings = await normalizeMemoryResources(hostConfig);
    const logConfig = mergeLogConfig(hostConfig.LogConfig, {
      Type: this.defaultLogConfig.driverName, Config: this.defaultLogConfig.options,
    }, true);
    let logPluginRead = false;
    if (logConfig.type === 'plugin') {
      if (!this.logPlugins) {throw new ImageEngineError(400, 'Logging plugins are unavailable');}
      try {this.logPlugins.socketPathForCapability(logConfig.driverName, 'logdriver');}
      catch (error) {throw new ImageEngineError(400, 'Logging plugin is unavailable: ' + logConfig.driverName, { cause: error });}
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
    const image = await this.images.find(imageReference, requestedPlatform);
    const name = (requestedName ?? generatedName()).replace(/^\//, '');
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
      await prepareContainerRootfs(this.images, image, rootfsPath, { containerId: id });
      await prepareSwarmFileOwnership(options.swarmFileMounts ?? [], rootfsPath, configWithDefaults, imageConfig);
      await ensureRuntimeMountpoints(rootfsPath, hostConfig);
      mounts = await this.volumes.attach(id, rootfsPath, hostConfig, imageConfig, configWithDefaults, async (reference, subpath) => {
        const mountedImage = await this.images.find(reference);
        return {
          path: await resolveImageRootfsSubpath(this.images, mountedImage, subpath),
          imageId: mountedImage.id,
        };
      });
      await writeRuntimeConfigFiles(rootfsPath, id, configWithDefaults, network, hostConfig, await this.linkedHostEntries(links, network));
      await ensureWorkingDirectory(rootfsPath, stringValue(configWithDefaults, 'WorkingDir') ?? stringValue(imageConfig.config ?? {}, 'WorkingDir') ?? '/');
      const container = await this.containers.create({
        id,
        name,
        createdAt: new Date().toISOString(),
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
        ...(this.images.snapshotter ? { snapshotter: 'containerd-native' as const } : {}),
        stdoutPath,
        stderrPath,
        runtimeLogPath,
        pidPath,
        state: initialContainerState(),
      });
      createdContainer = container;
      await this.runtime.createBundle(container);
      this.events.emit('container', 'create', container.id, eventAttributes(container));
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
    const all = parseBoolean(query.get('all'));
    const includeSize = parseBoolean(query.get('size'));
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
      throw new ImageEngineError(400, "invalid filter 'status=" + invalidStatus + "': must be one of " + containerStates.join(', '));
    }
    let containers = await this.containers.list();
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
      const codes = filters.exited.map(Number);
      if (codes.some((code) => !Number.isSafeInteger(code))) {throw new ImageEngineError(400, 'exited filter must contain integer exit codes');}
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
      ResolvConfPath: '',
      HostnamePath: '',
      HostsPath: '',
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
    const current = await this.containers.get(reference);
    const hasPluginVolumes = current.mounts.some((mount) => mount.type === 'volume' && mount.driver !== 'local');
    const container = hasPluginVolumes
      ? { ...current, mounts: await this.volumes.mountPluginVolumes(current.id, current.mounts) }
      : current;
    if (hasPluginVolumes) {await this.containers.save(container); await this.runtime.createBundle(container);}
    await this.ensureLinkedContainersRunning(container);
    await this.networkDns.refreshAll(container.id);
    let started: StoredContainer;
    try {started = await this.runtime.start(container);}
    catch (error) {await this.recordStartFailure(container, error); throw error;}
    await this.syncPluginNetworkPlan(started);
    await this.networkDns.refreshAll().catch(() => undefined);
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
      if (waitForClients) {await this.attachedClientsSettled(id);}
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
    this.events.emit('container', 'stop', container.id, eventAttributes(container));
    if (removesAfterExit(container)) {
      // A client that stops reading delays the removal, but not the answer to the stop request.
      await Promise.race([this.removeAutomatically(container.id), delay(5_000, undefined, { ref: false })]);
    }
  }

  /** Attached clients read output from the container log, so the log has to outlive them. */
  private async attachedClientsSettled(id: string): Promise<void> {
    while (this.attachments.has(id)) {await Promise.allSettled([...this.attachments.get(id) ?? []]);}
  }

  async kill(reference: string, signal = 'SIGKILL'): Promise<void> {
    const container = await this.containers.get(reference);
    signal ||= 'SIGKILL';
    await this.runtime.signal(container, signal);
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
    this.events.emit('container', 'pause', container.id, eventAttributes(container));
  }

  async unpause(reference: string): Promise<void> {
    const container = await this.containers.get(reference);
    await this.runtime.resume(container);
    await this.healthchecks.resume(container.id).catch(() => undefined);
    this.events.emit('container', 'unpause', container.id, eventAttributes(container));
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
      this.events.emit('container', 'stop', container.id, eventAttributes(container));
    }
    const stoppedRecord = await this.containers.get(container.id);
    const hasPluginVolumes = stoppedRecord.mounts.some((mount) => mount.type === 'volume' && mount.driver !== 'local');
    const stopped = hasPluginVolumes
      ? { ...stoppedRecord, mounts: await this.volumes.mountPluginVolumes(stoppedRecord.id, stoppedRecord.mounts) }
      : stoppedRecord;
    if (hasPluginVolumes) {await this.containers.save(stopped); await this.runtime.createBundle(stopped);}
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
    this.events.emit('container', 'restart', activeContainer.id, eventAttributes(activeContainer));
  }

  async remove(reference: string, force = false, removeVolumes = false): Promise<Readonly<{ Id: string }>> {
    const container = await this.containers.get(reference);
    if (container.state.running && !force) {
      throw new ImageEngineError(409, 'Cannot remove a running container. Stop the container before removing or force remove');
    }
    const finishRemoval = this.execs.beginContainerRemoval(container.id);
    try {
      await this.healthchecks.remove(container.id);
      await this.withManagedStop(container.id, () => this.runtime.remove(container));
      await this.execs.removeForContainer(container.id);
      await this.images.snapshotter?.removeContainerRootfs(container.id).catch((error: unknown) => {
        console.error('Containerd snapshot cleanup failed:', container.id, error instanceof Error ? error.message : String(error));
      });
      const finalState = await this.containers.get(container.id);
      await this.volumes.unmountPluginVolumes(container.id);
      await this.networks.cleanupHostResources(container.id);
      await this.networkDns.stop(container.id);
      await cleanupSwarmFileDirectory(container.swarmFileDirectory, this.containers.dataRoot);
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
      this.events.emit('container', 'destroy', container.id, { ...eventAttributes(container), exitCode: String(finalState.state.exitCode) });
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
  ): Promise<Readonly<{ Id: string; Warning: string }>> {
    const result = await this.networks.createNetwork(body, swarmState, swarmDataPathPort);
    const network = await this.networks.inspectNetwork(result.Id);
    this.events.emit('network', 'create', result.Id, { name: String(network.Name), driver: String(network.Driver), ...labelAttributes(stringRecord(network.Labels)) });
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
    this.events.emit('network', 'destroy', String(network.Id), { name: String(network.Name) });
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
      throw new ImageEngineError(403, 'This container network mode cannot join another network');
    }
    const networkInfo = await this.networks.inspectNetwork(reference);
    const networkId = stringValue(networkInfo, 'Id') ?? '';
    if (networkInfo.Scope === 'swarm' && networkInfo.Attachable !== true) {
      throw new ImageEngineError(403, 'Swarm-scoped network is not attachable: ' + reference);
    }
    const attached = networkAttachments(container.network, container.id);
    if (attached.some((endpoint) => endpoint.networkId === networkId)) {
      throw new ImageEngineError(403, 'Container is already connected to network ' + reference);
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
    this.events.emit('network', 'connect', endpoint.networkId, { container: container.id, name: container.name });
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
    const networkInfo = await this.networks.inspectNetwork(reference);
    const networkId = stringValue(networkInfo, 'Id') ?? '';
    const attached = networkAttachments(container.network, container.id);
    const endpoint = attached.find((item) => item.networkId === networkId);
    if (!endpoint) {
      if (force) {return;}
      throw new ImageEngineError(403, 'Container is not connected to network ' + reference);
    }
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
      await this.networks.releaseEndpoint(endpoint);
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
    this.events.emit('network', 'disconnect', endpoint.networkId, { container: container.id, name: container.name });
  }

  async pruneNetworks(query: URLSearchParams): Promise<Readonly<{ NetworksDeleted: readonly string[] }>> {
    const filters = decodeFilters(query.get('filters'), networkPruneFilters);
    const until = filters.until?.map(parseUntilFilter);
    const networks = await this.networks.listNetworks();
    const deleted: string[] = [];
    for (const network of networks) {
      const name = typeof network.Name === 'string' ? network.Name : '';
      const id = typeof network.Id === 'string' ? network.Id : '';
      if (!id || ['bridge', 'host', 'none'].includes(name) || await this.networks.networkInUse(id)) {continue;}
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
      this.events.emit('container', 'commit', current.id, { ...eventAttributes(current), image: image.id });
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
    throw new ImageEngineError(503, 'This node is not part of a swarm');
  }

  async removeVolume(name: string, force = false): Promise<void> {
    // Force ignores a missing volume. It never removes data that a container still references.
    if (force) {
      try {await this.volumes.get(name);}
      catch (error) {if (error instanceof ImageEngineError && error.statusCode === 404) {return;} throw error;}
    }
    if (await this.volumes.inUse(name)) {throw new ImageEngineError(409, 'Volume is in use by a container: ' + name);}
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
    this.events.emit('container', 'rename', container.id, { ...eventAttributes(container), oldName: container.name, newName: name, name });
  }

  async update(reference: string, body: unknown): Promise<Readonly<{ Warnings: readonly string[] }>> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Container update must be a JSON object');}
    const container = await this.runtime.refreshState(reference);
    const hostConfig = { ...container.hostConfig };
    const updatedResourceFields: string[] = [];
    for (const key of updateNumericFields) {
      if (body[key] === undefined || body[key] === null) {continue;}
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
      if (body[key] !== undefined && body[key] !== null) {
        if (typeof body[key] !== 'string') {throw new ImageEngineError(400, key + ' must be a string');}
        hostConfig[key] = body[key];
        updatedResourceFields.push(key);
      }
    }
    for (const key of updateArrayFields) {
      if (body[key] === undefined) {continue;}
      if (body[key] !== null && !Array.isArray(body[key])) {throw new ImageEngineError(400, key + ' must be an array');}
      hostConfig[key] = body[key] ?? [];
      updatedResourceFields.push(key);
    }
    const memoryUpdate: Record<string, unknown> = {};
    for (const key of ['Memory', 'MemoryReservation', 'MemorySwap']) {
      if (body[key] !== undefined && body[key] !== null) {memoryUpdate[key] = body[key];}
    }
    const resourceWarnings = await normalizeMemoryResources(memoryUpdate, true);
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
    const nanoCpusProvided = body.NanoCpus !== undefined && body.NanoCpus !== null;
    const cpuPeriodProvided = body.CpuPeriod !== undefined && body.CpuPeriod !== null;
    const cpuQuotaProvided = body.CpuQuota !== undefined && body.CpuQuota !== null;
    if ((nanoCpusProvided || cpuPeriodProvided) && !cpuQuotaProvided) {
      const nanoCpus = typeof hostConfig.NanoCpus === 'number' ? hostConfig.NanoCpus : 0;
      if (nanoCpus > 0) {
        const period = typeof hostConfig.CpuPeriod === 'number' && hostConfig.CpuPeriod > 0 ? hostConfig.CpuPeriod : 100_000;
        hostConfig.CpuPeriod = period;
        hostConfig.CpuQuota = cpuQuotaForNanoCpus(nanoCpus, period);
        updatedResourceFields.push('CpuPeriod', 'CpuQuota');
      } else if (nanoCpusProvided) {
        hostConfig.CpuQuota = 0;
        updatedResourceFields.push('CpuQuota');
      }
    }
    if (body.OomKillDisable !== undefined && body.OomKillDisable !== null) {
      if (typeof body.OomKillDisable !== 'boolean') {throw new ImageEngineError(400, 'OomKillDisable must be a boolean');}
      hostConfig.OomKillDisable = body.OomKillDisable;
      updatedResourceFields.push('OomKillDisable');
    }
    const restartPolicyProvided = body.RestartPolicy !== undefined && body.RestartPolicy !== null;
    if (restartPolicyProvided) {hostConfig.RestartPolicy = validateRestartPolicy(body.RestartPolicy);}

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
    this.events.emit('container', 'update', container.id, eventAttributes(container));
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
      } else if (event.Action === 'destroy' && condition === 'removed') {
        const exitCode = Number(event.Actor.Attributes.exitCode);
        if (Number.isSafeInteger(exitCode) && exitCode >= 0) {initialExitCode = exitCode;}
        result = initialExitCode;
      }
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
    const container = await this.containers.get(reference);
    await this.assertReadableLogs(container);
    parseContainerLogOptions(query, booleanValue(container.config, 'Tty', false));
  }

  async logs(reference: string, query: URLSearchParams, raw = false): Promise<Buffer> {
    const container = await this.containers.get(reference);
    await this.assertReadableLogs(container);
    const options = parseContainerLogOptions(query, booleanValue(container.config, 'Tty', false));
    const logging = containerLogConfig(container);
    let chunks: readonly ContainerLogChunk[];
    if (logging.type === 'journald') {
      const journal: ContainerLogChunk[] = [];
      for await (const chunk of readJournalLogs(container, { ...options, follow: false })) {
        if (options.streams.includes(chunk.stream)) {journal.push(chunk);}
      }
      chunks = journal;
    } else if (!logging.storageType && logging.type === 'plugin') {
      chunks = await collectPluginLogs(this.runtime, container, options);
    } else {chunks = await readLogBatch(container, options.streams);}
    const lines = filterContainerLogLines(collectContainerLogLines(chunks), options);
    return Buffer.concat(encodeContainerLogLines(selectContainerLogTail(lines, options.tail), options.timestamps, options.tty || raw));
  }

  async *streamLogs(reference: string, query: URLSearchParams, signal: AbortSignal): AsyncGenerator<Buffer, void, void> {
    const container = await this.containers.get(reference);
    await this.assertReadableLogs(container);
    const options = parseContainerLogOptions(query, booleanValue(container.config, 'Tty', false));
    const logging = containerLogConfig(container);
    if (logging.type === 'journald' || !logging.storageType && logging.type === 'plugin') {
      const assembler = new ContainerLogLineAssembler();
      let requestedFollow = parseBoolean(query.get('follow'));
      if (logging.type === 'journald' && requestedFollow) {
        requestedFollow = (await this.runtime.refreshState(container.id)).state.running;
      }
      const remaining = options.until === undefined ? undefined : options.until - Date.now();
      const follow = requestedFollow && (remaining === undefined || remaining > 0);
      const deadline = new AbortController();
      const timer = follow && remaining !== undefined && remaining <= 2_147_483_647
        ? setTimeout(() => deadline.abort(), remaining) : undefined;
      timer?.unref();
      const reading = AbortSignal.any([signal, deadline.signal]);
      let checking = false;
      let stopped = false;
      const monitor = logging.type === 'journald' && follow ? setInterval(() => {
        if (checking) {return;}
        checking = true;
        void this.runtime.refreshState(container.id).then((current) => {
          if (!current.state.running || current.state.startedAt !== container.state.startedAt) {
            if (stopped) {deadline.abort();}
            stopped = true;
          }
        }, () => deadline.abort()).finally(() => {checking = false;});
      }, 250) : undefined;
      monitor?.unref();
      try {
        const source = logging.type === 'journald'
          ? readJournalLogs(container, { ...options, follow, signal: reading })
          : this.runtime.readPluginLogs(container, { ...options, follow, signal: reading });
        for await (const chunk of source) {
          if (reading.aborted) {return;}
          if (!options.streams.includes(chunk.stream)) {continue;}
          const lines = filterContainerLogLines(assembler.append([chunk]), options);
          for (const output of encodeContainerLogLines(lines, options.timestamps, options.tty)) {yield output;}
        }
      } catch (error) {
        if (!reading.aborted) {throw error;}
      } finally {
        if (timer) {clearTimeout(timer);}
        if (monitor) {clearInterval(monitor);}
      }
      for (const output of encodeContainerLogLines(filterContainerLogLines(assembler.flush(), options), options.timestamps, options.tty)) {
        if (signal.aborted) {return;} yield output;
      }
      return;
    }
    const cursors = new Map<number, number>();
    const assembler = new ContainerLogLineAssembler();
    const initialChunks = await readLogBatch(container, options.streams, cursors, true);
    const initialLines = assembler.append(initialChunks);
    initialLines.push(...assembler.flush());
    const follow = parseBoolean(query.get('follow'));
    if (!follow) {
      const output = encodeContainerLogLines(
        selectContainerLogTail(filterContainerLogLines(initialLines, options), options.tail),
        options.timestamps,
        options.tty,
      );
      for (const chunk of output) {if (signal.aborted) {return;} yield chunk;}
      return;
    }
    const initialOutput = encodeContainerLogLines(
      selectContainerLogTail(filterContainerLogLines(initialLines, options), options.tail),
      options.timestamps,
      options.tty,
    );
    for (const chunk of initialOutput) {if (signal.aborted) {return;} yield chunk;}
    if (signal.aborted) {return;}
    const initialState = await this.runtime.refreshState(container.id);
    if (!initialState.state.running) {
      const finalOutput = encodeContainerLogLines(filterContainerLogLines(assembler.flush(), options), options.timestamps, options.tty);
      for (const chunk of finalOutput) {if (signal.aborted) {return;} yield chunk;}
      return;
    }
    const startedAt = initialState.state.startedAt;
    while (!signal.aborted) {
      const current = await this.runtime.refreshState(container.id);
      const sameProcess = current.state.running && current.state.startedAt === startedAt;
      const chunks = await readLogBatch(container, options.streams, cursors);
      const lines = filterContainerLogLines(assembler.append(chunks), options);
      for (const output of encodeContainerLogLines(lines, options.timestamps, options.tty)) {
        if (signal.aborted) {return;}
        yield output;
      }
      if (!sameProcess || (options.until !== undefined && Date.now() >= options.until)) {
        const finalOutput = encodeContainerLogLines(filterContainerLogLines(assembler.flush(), options), options.timestamps, options.tty);
        for (const output of finalOutput) {if (signal.aborted) {return;} yield output;}
        return;
      }
      try {await delay(100, undefined, { signal });}
      catch {return;}
    }
  }

  async top(reference: string, psArgs = '-ef'): Promise<Readonly<{ Titles: readonly string[]; Processes: readonly (readonly string[])[] }>> {
    const container = await this.runtime.refreshState(reference);
    if (!container.state.running || container.state.pid < 1) {
      throw new ImageEngineError(409, 'Container is not running');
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
    this.events.emit('container', 'attach', container.id, eventAttributes(container));
    return { ...session, run: (...args) => this.trackAttachment(container.id, session.run(...args)) };
  }

  private trackAttachment(id: string, operation: Promise<void>): Promise<void> {
    const active = this.attachments.get(id) ?? new Set<Promise<void>>();
    this.attachments.set(id, active);
    active.add(operation);
    const finish = (): void => {
      active.delete(operation);
      if (active.size === 0 && this.attachments.get(id) === active) {this.attachments.delete(id);}
    };
    void operation.then(finish, finish);
    return operation;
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
      Ports: portSummary(container.network),
      Labels: asObject(container.config.Labels),
      State: container.state.status,
      Status: statusText(container),
      HostConfig: { NetworkMode: inspectNetworkMode(container.hostConfig) },
      NetworkSettings: networkSettings(container),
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
  if (!workingDirectory.startsWith('/')) {throw new ImageEngineError(400, 'WorkingDir must be an absolute path');}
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
    else if (!info.isDirectory()) {throw new ImageEngineError(400, 'WorkingDir traverses a non-directory path in the image');}
  }
}

async function ensureRuntimeMountpoints(rootfs: string, hostConfig: JsonObject): Promise<void> {
  for (const destination of ['/proc', '/dev', '/dev/pts', '/dev/shm', '/dev/mqueue', '/sys']) {
    await ensureRootfsDestination(rootfs, destination, true);
  }
  void hostConfig;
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
  const hostLines = ['127.0.0.1 localhost', '::1 localhost ip6-localhost ip6-loopback', '127.0.1.1 ' + hostname + (domainname ? ' ' + hostname + '.' + domainname : '')];
  if (network.ipAddress) {hostLines.push(network.ipAddress + ' ' + hostname);}
  if (network.ipv6Address) {hostLines.push(network.ipv6Address + ' ' + hostname);}
  for (const entry of stringArray(hostConfig, 'ExtraHosts')) {
    const separator = entry.indexOf(':');
    const host = entry.slice(0, separator);
    const requested = entry.slice(separator + 1);
    const address = requested === 'host-gateway' ? DEFAULT_BRIDGE_GATEWAY : requested;
    if (separator < 1 || !host || /\s/.test(host) || isIP(address) === 0) {
      throw new ImageEngineError(400, 'ExtraHosts entries must use hostname:ip-address format');
    }
    hostLines.push(address + ' ' + host);
  }
  for (const endpoint of networkAttachments(network, id)) {
    if (endpoint.aliases.length === 0) {continue;}
    const addresses = endpoint.ipamAddresses ?? [
      ...(endpoint.ipAddress ? [{ address: endpoint.ipAddress }] : []),
      ...(endpoint.ipv6Address ? [{ address: endpoint.ipv6Address }] : []),
    ];
    for (const assigned of addresses) {hostLines.push(assigned.address + ' ' + endpoint.aliases.join(' '));}
  }
  for (const linkedHost of linkedHosts) {
    if (linkedHost.ipv4) {hostLines.push(linkedHost.ipv4 + ' ' + linkedHost.aliases.join(' '));}
    if (linkedHost.ipv6) {hostLines.push(linkedHost.ipv6 + ' ' + linkedHost.aliases.join(' '));}
  }
  const embeddedDns = hasEmbeddedDns(network, id);
  let resolvers = embeddedDns ? ['127.0.0.11'] : stringArray(hostConfig, 'Dns');
  if (!resolvers.length && network.rootless && network.mode === 'bridge') {resolvers = ['10.0.2.3'];}
  if (resolvers.length === 0) {
    const resolverConfig = await readFile('/etc/resolv.conf', 'utf8').catch(() => '');
    resolvers = resolverConfig.split('\n')
      .map((line) => /^\s*nameserver\s+([^\s#]+)/.exec(line)?.[1])
      .filter((value): value is string => Boolean(value) && value !== '127.0.0.53' && value !== '127.0.0.1' && value !== '::1');
    if (resolvers.length === 0) {resolvers = ['1.1.1.1'];}
  }
  const searchDomains = stringArray(hostConfig, 'DnsSearch');
  const dnsOptions = stringArray(hostConfig, 'DnsOptions');
  const options = embeddedDns && !dnsOptions.some((option) => /^ndots:/.test(option))
    ? [...dnsOptions, 'ndots:0']
    : dnsOptions;
  const resolvLines = [
    ...resolvers.map((resolver) => 'nameserver ' + resolver),
    ...(searchDomains.length > 0 ? ['search ' + searchDomains.join(' ')] : []),
    ...(options.length > 0 ? ['options ' + options.join(' ')] : []),
  ];
  const files: ReadonlyArray<readonly [string, string]> = [
    ['/etc/hostname', hostname + '\n'],
    ['/etc/hosts', hostLines.join('\n') + '\n'],
    ['/etc/resolv.conf', resolvLines.join('\n') + '\n'],
  ];
  for (const [containerPath, contents] of files) {
    // These files belong to the container, so a link in the image must not redirect them to another path.
    await writeFile(await ensureRootfsDestination(rootfs, containerPath, false, false), contents, { mode: 0o644 });
  }
}

function assertImagePlatform(image: StoredImage, requested: string | undefined): void {
  if (!requested) {return;}
  const [os, architecture, variant] = requested.split('/');
  if (!os || !architecture || !matchesOciPlatform(image.platform, { os, architecture, ...(variant ? { variant } : {}) })) {
    throw new ImageEngineError(404, 'Image is not available for platform ' + requested);
  }
}

async function collectPluginLogs(runtime: RuncRuntime, container: StoredContainer, options: ContainerLogOptions): Promise<ContainerLogChunk[]> {
  const chunks: ContainerLogChunk[] = [];
  for await (const chunk of runtime.readPluginLogs(container, { ...options, follow: false })) {
    if (options.streams.includes(chunk.stream)) {chunks.push(chunk);}
  }
  return chunks;
}

function parseContainerLogOptions(query: URLSearchParams, tty: boolean): ContainerLogOptions {
  const includeStdout = parseLogBoolean(query.get('stdout'), false, 'stdout');
  const includeStderr = parseLogBoolean(query.get('stderr'), false, 'stderr');
  if (!includeStdout && !includeStderr) {throw new ImageEngineError(400, 'At least one of stdout or stderr must be selected');}
  const streams: ContainerLogStream[] = tty
    ? [1]
    : [
        ...(includeStdout ? [1 as const] : []),
        ...(includeStderr ? [2 as const] : []),
      ];
  const tailValue = query.get('tail') ?? 'all';
  let tail = Infinity;
  if (tailValue !== 'all' && tailValue !== '-1') {
    if (!/^[0-9]+$/.test(tailValue)) {throw new ImageEngineError(400, 'tail must be a non-negative integer or "all"');}
    tail = Number(tailValue);
    if (!Number.isSafeInteger(tail)) {throw new ImageEngineError(400, 'tail must be a non-negative integer or "all"');}
  }
  const since = parseLogTimestamp(query.get('since'), 'since');
  const until = parseLogTimestamp(query.get('until'), 'until');
  return {
    streams,
    tail,
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    timestamps: parseLogBoolean(query.get('timestamps'), false, 'timestamps'),
    tty,
  };
}

function parseLogBoolean(value: string | null, fallback: boolean, name: string): boolean {
  if (value === null) {return fallback;}
  if (value === '1' || value.toLowerCase() === 'true') {return true;}
  if (value === '0' || value.toLowerCase() === 'false') {return false;}
  throw new ImageEngineError(400, name + ' must be true or false');
}

function parseLogTimestamp(value: string | null, name: string): number | undefined {
  if (value === null || value === '') {return undefined;}
  const numeric = /^-?[0-9]+(?:\.[0-9]+)?$/.test(value) ? Number(value) * 1000 : Number.NaN;
  const timestamp = Number.isFinite(numeric) ? numeric : Date.parse(value);
  if (!Number.isFinite(timestamp) || !Number.isFinite(new Date(timestamp).getTime())) {
    throw new ImageEngineError(400, name + ' must be a Unix timestamp or an RFC3339 timestamp');
  }
  return timestamp === 0 ? undefined : timestamp;
}

function collectContainerLogLines(chunks: readonly ContainerLogChunk[]): ContainerLogLine[] {
  const pending = new Map<ContainerLogStream, { sequence: number; time?: number; content: Buffer[] }>();
  const complete = consumeContainerLogChunks(chunks, pending);
  for (const [stream, line] of pending) {complete.push(finishContainerLogLine(stream, line));}
  return complete.sort((left, right) => left.sequence - right.sequence);
}

class ContainerLogLineAssembler {
  private readonly pending = new Map<ContainerLogStream, { sequence: number; time?: number; content: Buffer[] }>();
  private nextSequence = 0;

  append(chunks: readonly ContainerLogChunk[]): ContainerLogLine[] {
    const sequenced = chunks.map((chunk) => ({ ...chunk, sequence: this.nextSequence++ }));
    return consumeContainerLogChunks(sequenced, this.pending).sort((left, right) => left.sequence - right.sequence);
  }

  flush(): ContainerLogLine[] {
    const lines = [...this.pending].map(([stream, line]) => finishContainerLogLine(stream, line));
    this.pending.clear();
    return lines.sort((left, right) => left.sequence - right.sequence);
  }
}

function consumeContainerLogChunks(
  chunks: readonly ContainerLogChunk[],
  pending: Map<ContainerLogStream, { sequence: number; time?: number; content: Buffer[] }>,
): ContainerLogLine[] {
  const lines: ContainerLogLine[] = [];
  for (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.content.length) {
      const newline = chunk.content.indexOf(0x0a, offset);
      const end = newline < 0 ? chunk.content.length : newline + 1;
      const current = pending.get(chunk.stream) ?? {
        sequence: chunk.sequence,
        ...(chunk.time !== undefined ? { time: chunk.time } : {}),
        content: [],
      };
      current.content.push(chunk.content.subarray(offset, end));
      if (newline >= 0) {
        lines.push(finishContainerLogLine(chunk.stream, current));
        pending.delete(chunk.stream);
      } else {
        pending.set(chunk.stream, current);
      }
      offset = end;
    }
  }
  return lines;
}

function finishContainerLogLine(
  stream: ContainerLogStream,
  line: { sequence: number; time?: number; content: Buffer[] },
): ContainerLogLine {
  return {
    stream,
    sequence: line.sequence,
    ...(line.time !== undefined ? { time: line.time } : {}),
    content: Buffer.concat(line.content),
  };
}

function filterContainerLogLines(lines: readonly ContainerLogLine[], options: ContainerLogOptions): ContainerLogLine[] {
  return lines.filter((line) => {
    if (line.time === undefined) {return options.since === undefined && options.until === undefined;}
    return (options.since === undefined || line.time >= options.since)
      && (options.until === undefined || line.time < options.until);
  });
}

function selectContainerLogTail(lines: readonly ContainerLogLine[], tail: number): readonly ContainerLogLine[] {
  if (tail === Infinity || lines.length <= tail) {return lines;}
  if (tail === 0) {return [];}
  return lines.slice(-tail);
}

function encodeContainerLogLines(lines: readonly ContainerLogLine[], timestamps: boolean, tty: boolean): Buffer[] {
  const output: Buffer[] = [];
  for (const line of lines) {
    const content = timestamps && line.time !== undefined
      ? Buffer.concat([Buffer.from(formatDockerTimestamp(line.time) + ' ', 'utf8'), line.content])
      : line.content;
    for (let offset = 0; offset < content.length; offset += 32 * 1024) {
      const chunk = content.subarray(offset, Math.min(content.length, offset + 32 * 1024));
      if (tty) {
        output.push(chunk);
        continue;
      }
      const header = Buffer.alloc(8);
      header[0] = line.stream;
      header.writeUInt32BE(chunk.length, 4);
      output.push(Buffer.concat([header, chunk]));
    }
  }
  return output;
}

function formatDockerTimestamp(time: number): string {
  return new Date(time).toISOString().replace(/\.(\d{3})Z$/, (_match, milliseconds: string) => '.' + milliseconds + '000000Z');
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
    Labels: volume.labels,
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

function networkSettings(container: StoredContainer): Record<string, unknown> {
  const network = container.network;
  const attachments = networkAttachments(network, container.id);
  const defaultEndpoint = defaultNetworkAttachment(attachments);
  const networkKey = network.mode === 'container' ? 'container:' + network.namespacePath : network.networkName || network.mode;
  const networks = Object.fromEntries(attachments.map((endpoint) => [endpoint.networkName, {
    NetworkID: endpoint.networkId,
    EndpointID: endpoint.endpointId,
    Gateway: endpoint.gateway,
    IPv6Gateway: endpoint.ipv6Gateway ?? '',
    IPAddress: endpoint.ipAddress,
    IPPrefixLen: endpoint.prefixLength,
    GlobalIPv6Address: endpoint.ipv6Address ?? '',
    GlobalIPv6PrefixLen: endpoint.ipv6PrefixLength ?? 0,
    MacAddress: endpoint.macAddress,
    Links: endpoint.links,
    Aliases: endpoint.aliases,
    DNSNames: [...new Set([
      container.name,
      container.id.slice(0, 12),
      stringValue(container.config, 'Hostname') ?? '',
      ...endpoint.aliases,
    ].filter(Boolean))],
    GwPriority: endpoint.gatewayPriority,
  }]));
  const primary = defaultEndpoint ?? attachments[0];
  const secondaryIPv4 = primary?.ipamAddresses?.filter((assigned) => assigned.family === 4 && assigned.address !== primary.ipAddress)
    .map((assigned) => ({ Addr: assigned.address, PrefixLen: assigned.prefixLength })) ?? [];
  const secondaryIPv6 = primary?.ipamAddresses?.filter((assigned) => assigned.family === 6 && assigned.address !== primary.ipv6Address)
    .map((assigned) => ({ Addr: assigned.address, PrefixLen: assigned.prefixLength })) ?? [];
  return {
    Bridge: primary?.bridgeName ?? network.bridgeName,
    SandboxID: '',
    HairpinMode: false,
    LinkLocalIPv6Address: '',
    LinkLocalIPv6PrefixLen: 0,
    Ports: network.ports,
    SandboxKey: '',
    SecondaryIPAddresses: secondaryIPv4.length > 0 ? secondaryIPv4 : null,
    SecondaryIPv6Addresses: secondaryIPv6.length > 0 ? secondaryIPv6 : null,
    EndpointID: primary?.endpointId ?? '',
    Gateway: primary?.gateway ?? network.gateway,
    GlobalIPv6Address: primary?.ipv6Address ?? network.ipv6Address ?? '',
    GlobalIPv6PrefixLen: primary?.ipv6PrefixLength ?? network.ipv6PrefixLength ?? 0,
    IPAddress: primary?.ipAddress ?? network.ipAddress,
    IPPrefixLen: primary?.prefixLength ?? network.prefixLength,
    IPv6Gateway: primary?.ipv6Gateway ?? network.ipv6Gateway ?? '',
    MacAddress: primary?.macAddress ?? network.macAddress,
    Networks: attachments.length > 0 ? networks : { [networkKey]: {
      NetworkID: network.networkId,
      EndpointID: network.endpointId ?? '',
      Gateway: network.gateway,
      IPv6Gateway: network.ipv6Gateway ?? '',
      IPAddress: network.ipAddress,
      IPPrefixLen: network.prefixLength,
      GlobalIPv6Address: network.ipv6Address ?? '',
      GlobalIPv6PrefixLen: network.ipv6PrefixLength ?? 0,
      MacAddress: network.macAddress,
      Links: network.links ?? [],
      Aliases: network.aliases ?? [],
      GwPriority: network.gatewayPriority ?? 0,
    } },
  };
}

function portSummary(network: ContainerNetwork): readonly Record<string, unknown>[] {
  const result: Array<Record<string, unknown>> = [];
  for (const [containerPort, bindings] of Object.entries(network.ports)) {
    const [portText, protocol] = containerPort.split('/');
    for (const binding of bindings) {
      result.push({
        IP: binding.HostIp,
        PrivatePort: Number(portText),
        PublicPort: Number(binding.HostPort),
        Type: protocol ?? 'tcp',
      });
    }
  }
  return result;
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
  const passwd = await readFile(join(rootfs, 'etc', 'passwd'), 'utf8').catch(() => '');
  const groups = await readFile(join(rootfs, 'etc', 'group'), 'utf8').catch(() => '');
  const imageConfigObject = asObject(imageConfig.config);
  const containerUser = stringValue(config, 'User') ?? stringValue(imageConfigObject, 'User') ?? '';
  const configOwner = resolveContainerFileOwner(containerUser, passwd, groups);
  const hostUid = process.getuid?.() ?? 0;

  for (const mount of mounts) {
    const defaultOwner = mount.kind === 'config' ? configOwner : { uid: 0, gid: 0 };
    const uid = resolveFileIdentity(mount.uid, passwd, groups, 'user', defaultOwner.uid);
    const gid = resolveFileIdentity(mount.gid, passwd, groups, 'group', defaultOwner.gid);
    if (hostUid !== 0 && (uid !== 0 || gid !== 0)) {
      throw new ImageEngineError(501, 'Swarm file ownership for non-root container IDs requires a rootful runtime');
    }
    if (hostUid === 0) {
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

function parseBoolean(value: string | null): boolean {
  if (value === null || value === '0' || value.toLowerCase() === 'false') {return false;}
  if (value === '1' || value.toLowerCase() === 'true') {return true;}
  throw new ImageEngineError(400, 'Boolean query parameter must be true or false');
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

function generatedName(): string {
  const pick = (values: readonly string[]): string => values[randomBytes(2).readUInt16BE() % values.length]!;
  return pick(adjectiveNames) + '_' + pick(animalNames) + '_' + randomBytes(2).readUInt16BE().toString(10);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function isCurrentPidNamespace(pid: number): Promise<boolean> {
  try {
    const [current, target] = await Promise.all([readlink('/proc/self/ns/pid'), readlink('/proc/' + pid + '/ns/pid')]);
    return current === target;
  } catch {
    return false;
  }
}

type TopProcess = Readonly<{
  pid: string;
  ppid: string;
  uid: string;
  comm: string;
  command: string;
  state: string;
  tty: string;
  start: string;
  time: string;
  cpuPercent: string;
  memoryPercent: string;
  virtualMemory: string;
  residentMemory: string;
}>;

async function containerProcessList(
  hostPid: number,
  psArgs: string,
): Promise<Readonly<{ Titles: readonly string[]; Processes: readonly (readonly string[])[] }>> {
  const procRoot = '/proc/' + hostPid + '/root/proc';
  const samePidNamespace = await isCurrentPidNamespace(hostPid);
  const visibleInitPid = samePidNamespace ? String(hostPid) : '1';
  const initCgroup = samePidNamespace ? await processCgroup(procRoot, visibleInitPid) : undefined;
  const [entries, bootTime, uptime, memoryInfo] = await Promise.all([
    readdir(procRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') {throw new ImageEngineError(409, 'Container is not running');}
      throw error;
    }),
    readBootTime(procRoot),
    readUptime(procRoot),
    readTotalMemory(procRoot),
  ]);
  const rows = await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (pid) => {
    if (samePidNamespace && initCgroup) {
      const cgroup = await processCgroup(procRoot, pid);
      if (!cgroup || (cgroup !== initCgroup && !cgroup.startsWith(initCgroup.replace(/\/$/, '') + '/'))) {return undefined;}
    }
    return readTopProcess(procRoot, pid, bootTime, uptime, memoryInfo);
  }));
  const processes = rows.filter((row): row is TopProcess => row !== undefined)
    .sort((left, right) => Number(left.pid) - Number(right.pid));
  const columns = topColumns(psArgs);
  return {
    Titles: columns.map((column) => column.title),
    Processes: processes.map((process) => columns.map((column) => topValue(process, column.field))),
  };
}

type TopColumn = Readonly<{ title: string; field: string }>;

function topColumns(psArgs: string): readonly TopColumn[] {
  const args = psArgs.trim().split(/\s+/).filter(Boolean);
  const formatIndex = args.findIndex((argument) => argument === '-o' || argument === 'o' || argument === '--format');
  const inlineFormat = args.find((argument) => argument.startsWith('--format=') || (argument.startsWith('-o') && argument.length > 2));
  const format = formatIndex >= 0 ? args[formatIndex + 1] : inlineFormat?.slice(inlineFormat.indexOf('=') + 1 || 2);
  if (format) {
    const columns = format.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [fieldValue, titleValue] = part.split('=', 2);
      const field = (fieldValue ?? '').toLowerCase();
      return { field, title: titleValue || (fieldValue ?? '').toUpperCase() };
    });
    if (columns.length > 0) {return columns;}
  }
  if (args.some((argument) => argument === 'aux' || argument === '-aux' || argument === 'axu')) {
    return [
      { title: 'USER', field: 'user' }, { title: 'PID', field: 'pid' }, { title: '%CPU', field: 'cpu' },
      { title: '%MEM', field: 'mem' }, { title: 'VSZ', field: 'vsz' }, { title: 'RSS', field: 'rss' },
      { title: 'TTY', field: 'tty' }, { title: 'STAT', field: 'stat' }, { title: 'START', field: 'start' },
      { title: 'TIME', field: 'time' }, { title: 'COMMAND', field: 'command' },
    ];
  }
  return [
    { title: 'UID', field: 'uid' }, { title: 'PID', field: 'pid' }, { title: 'PPID', field: 'ppid' },
    { title: 'C', field: 'cpu' }, { title: 'STIME', field: 'start' }, { title: 'TTY', field: 'tty' },
    { title: 'TIME', field: 'time' }, { title: 'CMD', field: 'command' },
  ];
}

async function readTopProcess(
  procRoot: string,
  pid: string,
  bootTime: number,
  uptime: number,
  totalMemoryKb: number,
): Promise<TopProcess | undefined> {
  const processRoot = join(procRoot, pid);
  const stat = await readFile(join(processRoot, 'stat'), 'utf8').catch(() => undefined);
  if (!stat) {return undefined;}
  const openParen = stat.indexOf('(');
  const closeParen = stat.lastIndexOf(')');
  if (openParen < 0 || closeParen <= openParen) {return undefined;}
  const comm = stat.slice(openParen + 1, closeParen);
  const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
  const state = fields[0] ?? '?';
  const ppid = fields[1] ?? '0';
  const cpuTicks = Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
  const startTicks = Number(fields[19] ?? 0);
  const virtualBytes = Number(fields[20] ?? 0);
  const residentPages = Number(fields[21] ?? 0);
  const status = await readFile(join(processRoot, 'status'), 'utf8').catch(() => '');
  const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1] ?? '0';
  const commandLine = await readFile(join(processRoot, 'cmdline'), 'utf8').catch(() => '');
  const command = commandLine.replace(/\0/g, ' ').trim() || '[' + comm + ']';
  const ttyNumber = Number(fields[4] ?? 0);
  const ttyTarget = ttyNumber === 0 ? '' : await readlink(join(processRoot, 'fd', '0')).catch(() => '');
  const tty = ttyNumber === 0 ? '?' : /\/dev\/(pts\/\d+|tty[^/]+)/.exec(ttyTarget)?.[1] ?? '?';
  const startTime = bootTime + startTicks / 100;
  const elapsed = Math.max(1, uptime - startTicks / 100);
  const cpuPercent = (cpuTicks / elapsed).toFixed(1);
  const residentKb = Math.max(0, residentPages * 4);
  const memoryPercent = totalMemoryKb > 0 ? (residentKb / totalMemoryKb * 100).toFixed(1) : '0.0';
  return {
    pid,
    ppid,
    uid,
    comm,
    command,
    state,
    tty,
    start: formatProcessStart(startTime),
    time: formatProcessTime(cpuTicks / 100),
    cpuPercent,
    memoryPercent,
    virtualMemory: String(Math.floor(virtualBytes / 1024)),
    residentMemory: String(residentKb),
  };
}

function topValue(process: TopProcess, field: string): string {
  switch (field.toLowerCase()) {
    case 'uid': case 'user': return process.uid;
    case 'pid': return process.pid;
    case 'ppid': return process.ppid;
    case 'c': case 'pcpu': case '%cpu': return process.cpuPercent;
    case 'pmem': case '%mem': return process.memoryPercent;
    case 'vsz': case 'vsize': return process.virtualMemory;
    case 'rss': return process.residentMemory;
    case 'tty': case 'tt': return process.tty;
    case 'stat': case 's': return process.state;
    case 'start': case 'stime': return process.start;
    case 'time': case 'time+': return process.time;
    case 'comm': return process.comm;
    case 'cmd': case 'args': case 'command': return process.command;
    default: return '';
  }
}

async function processCgroup(procRoot: string, pid: string): Promise<string | undefined> {
  const value = await readFile(join(procRoot, pid, 'cgroup'), 'utf8').catch(() => '');
  return value.split('\n').map((line) => line.slice(line.lastIndexOf(':') + 1)).find(Boolean);
}

async function readBootTime(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'stat'), 'utf8').catch(() => '');
  return Number(/^btime\s+(\d+)/m.exec(value)?.[1] ?? 0);
}

async function readUptime(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'uptime'), 'utf8').catch(() => '');
  return Number(value.split(/\s+/)[0] ?? 0);
}

async function readTotalMemory(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'meminfo'), 'utf8').catch(() => '');
  return Number(/^MemTotal:\s+(\d+)/m.exec(value)?.[1] ?? 0);
}

function formatProcessStart(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) {return '?';}
  const date = new Date(epochSeconds * 1000);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
}

function formatProcessTime(secondsValue: number): string {
  const seconds = Math.max(0, Math.floor(secondsValue));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0');
}
