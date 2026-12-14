import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, chown, mkdir, open, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { parseImageReference } from '../images/reference.js';
import { commitContainerImage, type CommitImageOptions } from '../images/commit.js';
import { type ImageStore } from '../images/store.js';
import { type OciImageConfiguration, type StoredImage } from '../images/types.js';
import { containerFilesystemSizes } from './archive.js';
import { ensureRootfsDestination, prepareContainerRootfs, resolveImageRootfsSubpath } from './rootfs.js';
import { NetworkManager, type NetworkPluginClient, type SwarmNetworkRoutingTarget, type SwarmTaskNetworkReservation } from './network.js';
import { hasEmbeddedDns, NetworkDnsManager } from './network-dns.js';
import { VolumeManager, type PluginVolumeClient, type VolumeRecord } from './volumes.js';
import { ContainerStore, isJsonObject } from './store.js';
import { defaultGatewayAttachment, defaultNetworkAttachment, networkAttachments, type ContainerLink, type ContainerMount, type ContainerNetwork, type ContainerNetworkEndpoint, type JsonObject, type StoredContainer, initialContainerState } from './types.js';
import { cpuQuotaForNanoCpus, normalizeLinuxHostConfig, normalizeSignal, RuncRuntime } from './runtime.js';
import { connectContainerEndpoint, disconnectContainerEndpoint } from './network-hook.js';
import { ExecManager } from './exec.js';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { type ContainerAttachSession, prepareContainerAttach } from './attach.js';
import { isIP, type Socket } from 'node:net';
import { EngineEventBus } from '../engine/events.js';
import { containerLogEventsPath, type ContainerLogEvent, type ContainerLogStream } from './log-writer.js';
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
type RootOptions = Readonly<{ runcBinary?: string; runtimeRoot?: string; ipv6?: boolean; cdiSpecDirs?: readonly string[]; events?: EngineEventBus }>;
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
type ContainerLogIndex = Readonly<{
  base?: Readonly<{ stdout: number; stderr: number }>;
  events: readonly ContainerLogEvent[];
  cursor: number;
}>;

const adjectiveNames = ['bright', 'calm', 'eager', 'gentle', 'jolly', 'keen', 'kind', 'lucky', 'merry', 'swift'];
const animalNames = ['badger', 'beaver', 'bobcat', 'dolphin', 'falcon', 'gecko', 'lemur', 'otter', 'panda', 'tiger'];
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
  readonly events: EngineEventBus;

  constructor(
    readonly images: ImageStore,
    readonly containers: ContainerStore,
    options: RootOptions = {},
  ) {
    this.events = options.events ?? new EngineEventBus();
    this.networks = new NetworkManager(containers, options.ipv6 ?? false);
    this.networkDns = new NetworkDnsManager(containers);
    this.volumes = new VolumeManager(containers);
    this.healthchecks = new HealthcheckManager(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
    }, this.events);
    this.runtime = new RuncRuntime(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
      ...(options.cdiSpecDirs ? { cdiSpecDirs: options.cdiSpecDirs } : {}),
    }, async (id) => {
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
      const container = await this.containers.get(id).catch(() => undefined);
      if (container && container.state.manuallyStopped !== true) {
        this.events.emit('container', 'die', id, {
          ...eventAttributes(container),
          exitCode: String(container.state.exitCode),
          ...(container.state.restarting ? { restarting: 'true' } : {}),
        });
      }
      const restartPolicyName = stringValue(asObject(container?.hostConfig.RestartPolicy), 'Name') ?? '';
      if (container && booleanValue(container.hostConfig, 'AutoRemove', false)
        && (restartPolicyName === '' || restartPolicyName === 'no')) {
        await this.remove(id, true, true).catch(() => undefined);
      }
    }, async (id, automatic) => {
      await this.networkDns.refreshAll().catch(() => undefined);
      await this.healthchecks.start(id);
      if (automatic) {
        const container = await this.containers.get(id).catch(() => undefined);
        if (container) {
          this.events.emit('container', 'restart', id, eventAttributes(container));
          this.events.emit('container', 'start', id, eventAttributes(container));
        }
      }
    });
    this.execs = new ExecManager(containers, {
      ...(options.runcBinary ? { binary: options.runcBinary } : {}),
      ...(options.runtimeRoot ? { runtimeRoot: options.runtimeRoot } : {}),
    }, (reference) => this.runtime.refreshState(reference));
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
    await this.execs.initialize();
    await this.healthchecks.initialize();
    await this.networkDns.refreshAll().catch(() => undefined);
    for (const container of await this.containers.list()) {
      if (!container.state.running || !effectiveHealthcheck(container)) {continue;}
      const current = await this.runtime.refreshState(container.id);
      if (current.state.running) {await this.healthchecks.start(current.id, true).catch(() => undefined);}
    }
  }

  setPluginClient(client: PluginVolumeClient & NetworkPluginClient): void {
    this.volumes.setPluginClient(client);
    this.networks.setPluginClient(client);
  }

  async isPluginInUse(pluginName: string): Promise<boolean> {
    return await this.volumes.usesDriver(pluginName) || await this.networks.usesDriver(pluginName);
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
    const hostConfig = normalizeLinuxHostConfig(asObject(config.HostConfig));
    if (hostConfig.RestartPolicy !== undefined) {hostConfig.RestartPolicy = validateRestartPolicy(hostConfig.RestartPolicy);}
    const networkingConfig = asObject(config.NetworkingConfig);
    delete config.HostConfig;
    delete config.NetworkingConfig;
    const imageReference = stringValue(config, 'Image');
    if (!imageReference) {throw new ImageEngineError(400, 'Container configuration requires an Image');}
    const parsedImageReference = parseImageReference(imageReference);
    const image = await this.images.find(imageReference);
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
    const args = buildCommand(configWithDefaults, imageConfig);
    if (args.length === 0) {throw new ImageEngineError(400, 'No command was specified and the image has no default command');}

    const network = await this.networks.allocate(
      id,
      configWithDefaults,
      hostConfig,
      networkingConfig,
      options.allowNonAttachableSwarmNetworks === true,
      options.swarmTaskNetworkReservations,
    );
    let mounts: readonly ContainerMount[] = [];
    let createdContainer: StoredContainer | undefined;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const links = await this.resolveLegacyLinks(id, network, hostConfig.Links);
      await prepareContainerRootfs(this.images, image, rootfsPath);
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
        imageReference: parsedImageReference.familiarName + (parsedImageReference.tag ? ':' + parsedImageReference.tag : parsedImageReference.digest ? '@' + parsedImageReference.digest : ''),
        imageId: image.id,
        imageConfig,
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
        Warnings: links.length > 0 ? ['Links on the default bridge network are deprecated and will be removed in a future release. Use a custom network instead.'] : [],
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
    return { ...container.hostConfig, Links: links };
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
    const updated = { ...container, network: updatedNetwork };
    await this.containers.save(updated);
    return updated;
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
      await this.containers.save(updated);
    }
  }

  async list(query: URLSearchParams): Promise<readonly Record<string, unknown>[]> {
    const all = parseBoolean(query.get('all'));
    const includeSize = parseBoolean(query.get('size'));
    let limit = 0;
    if (query.has('limit')) {
      limit = Number(query.get('limit'));
      if (!Number.isSafeInteger(limit) || limit < 0) {throw new ImageEngineError(400, 'limit must be a non-negative integer');}
    }
    let containers = await this.containers.list();
    if (!all && limit === 0) {containers = containers.filter((container) => container.state.running);}
    const filters = decodeFilters(query.get('filters'));
    if (filters.id?.length) {
      containers = containers.filter((container) => filters.id!.some((value) => container.id.startsWith(value)));
    }
    if (filters.name?.length) {
      containers = containers.filter((container) => filters.name!.some((value) => container.name.includes(value.replace(/^\//, ''))));
    }
    if (filters.status?.length) {
      containers = containers.filter((container) => filters.status!.includes(container.state.status));
    }
    if (filters.exited?.length) {
      const codes = filters.exited.map(Number);
      if (codes.some((code) => !Number.isSafeInteger(code))) {throw new ImageEngineError(400, 'exited filter must contain integer exit codes');}
      containers = containers.filter((container) => codes.includes(container.state.exitCode));
    }
    if (filters.label?.length) {
      containers = containers.filter((container) => filters.label!.some((label) => labelMatches(asObject(container.config.Labels), label)));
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
      containers = containers.filter((container) => filters.annotation!.some((filter) => labelMatches(asObject(container.config.Annotations), filter)));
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
      const ancestors = await Promise.all(filters.ancestor.map(async (value) => {
        try {return (await this.images.find(value)).id;}
        catch {throw new ImageEngineError(400, 'ancestor filter references an image that does not exist: ' + value);}
      }));
      containers = containers.filter((container) => ancestors.some((ancestor) => imageHasAncestor(container.imageId, ancestor, imageById)));
    }
    if (limit > 0) {containers = containers.slice(0, limit);}
    return Promise.all(containers.map((container) => this.summary(container, includeSize)));
  }

  async inspect(reference: string, includeSize = false): Promise<Record<string, unknown>> {
    const container = await this.runtime.refreshState(reference);
    const image = await this.images.find(container.imageId);
    const hostConfig = await this.inspectedHostConfig(container);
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
      LogPath: container.stdoutPath,
      Name: '/' + container.name,
      RestartCount: container.state.restartCount ?? 0,
      Driver: 'vfs',
      Platform: image.platform.os + '/' + image.platform.architecture,
      MountLabel: '',
      ProcessLabel: '',
      AppArmorProfile: '',
      ExecIDs: null,
      HostConfig: hostConfig,
      GraphDriver: { Name: 'vfs', Data: {} },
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
    catch (error) {await this.networkDns.refreshAll().catch(() => undefined); throw error;}
    const activeContainer = await this.syncPluginNetworkPlan(started);
    await this.networkDns.refreshAll().catch(() => undefined);
    this.events.emit('container', 'start', activeContainer.id, eventAttributes(activeContainer));
  }

  async stop(reference: string, signal?: string, timeout?: number): Promise<void> {
    const container = await this.containers.get(reference);
    await this.healthchecks.stop(container.id);
    await this.runtime.stop(container, signal ?? containerStopSignal(container), timeout ?? containerStopTimeout(container));
    await this.volumes.unmountPluginVolumes(container.id);
    await this.networkDns.refreshAll().catch(() => undefined);
    if (container.state.running) {
      const stopped = await this.containers.get(container.id);
      this.events.emit('container', 'die', container.id, { ...eventAttributes(container), exitCode: String(stopped.state.exitCode) });
      this.events.emit('container', 'stop', container.id, eventAttributes(container));
    }
  }

  async kill(reference: string, signal = 'SIGKILL'): Promise<void> {
    const container = await this.containers.get(reference);
    await this.runtime.signal(container, signal);
    this.events.emit('container', 'kill', container.id, { ...eventAttributes(container), signal });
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
    if (container.state.running) {
      await this.healthchecks.stop(container.id);
      await this.runtime.stop(container, signal ?? containerStopSignal(container), timeout ?? containerStopTimeout(container));
      await this.volumes.unmountPluginVolumes(container.id);
      const stopped = await this.containers.get(container.id);
      this.events.emit('container', 'die', container.id, {
        ...eventAttributes(container),
        exitCode: String(stopped.state.exitCode),
        restarting: 'true',
      });
      this.events.emit('container', 'stop', container.id, eventAttributes(container));
    }
    const stoppedRecord = await this.containers.get(reference);
    const hasPluginVolumes = stoppedRecord.mounts.some((mount) => mount.type === 'volume' && mount.driver !== 'local');
    const stopped = hasPluginVolumes
      ? { ...stoppedRecord, mounts: await this.volumes.mountPluginVolumes(stoppedRecord.id, stoppedRecord.mounts) }
      : stoppedRecord;
    if (hasPluginVolumes) {await this.containers.save(stopped); await this.runtime.createBundle(stopped);}
    await this.ensureLinkedContainersRunning(stopped);
    await this.networkDns.refreshAll(stopped.id);
    let started: StoredContainer;
    try {started = await this.runtime.start(stopped);}
    catch (error) {await this.networkDns.refreshAll().catch(() => undefined); throw error;}
    const activeContainer = await this.syncPluginNetworkPlan(started);
    await this.networkDns.refreshAll().catch(() => undefined);
    this.events.emit('container', 'restart', activeContainer.id, eventAttributes(activeContainer));
    this.events.emit('container', 'start', activeContainer.id, eventAttributes(activeContainer));
  }

  async remove(reference: string, force = false, removeVolumes = false): Promise<Readonly<{ Id: string }>> {
    const container = await this.containers.get(reference);
    if (container.state.running && !force) {
      throw new ImageEngineError(409, 'Cannot remove a running container. Stop the container before removing or force remove');
    }
    await this.healthchecks.remove(container.id);
    await this.runtime.remove(container);
    await this.volumes.unmountPluginVolumes(container.id);
    await this.networks.cleanupHostResources(container.id);
    await cleanupSwarmFileDirectory(container.swarmFileDirectory, this.containers.dataRoot);
    await this.containers.remove(container.id);
    await this.removeLinksTo(container.id);
    await this.networkDns.stop(container.id).catch(() => undefined);
    await this.networkDns.refreshAll().catch(() => undefined);
    await this.networks.release(container.network);
    if (removeVolumes) {
      const anonymousVolumes = new Set(container.mounts
        .filter((mount) => mount.type === 'volume' && mount.anonymous)
        .map((mount) => mount.name));
      for (const volumeName of anonymousVolumes) {
        if (!await this.volumes.inUse(volumeName)) {await this.volumes.remove(volumeName);}
      }
    }
    this.events.emit('container', 'destroy', container.id, eventAttributes(container));
    return { Id: container.id };
  }

  async isImageInUse(imageId: string): Promise<boolean> {
    return (await this.containers.list()).some((container) => container.imageId === imageId
      || container.mounts.some((mount) => mount.type === 'image' && mount.imageId === imageId));
  }

  async listNetworks(query: URLSearchParams): Promise<readonly Record<string, unknown>[]> {
    const filters = decodeFilters(query.get('filters'));
    let networks = [...await this.networks.listNetworks()];
    if (filters.name?.length) {networks = networks.filter((network) => filters.name!.some((value) => String(network.Name).includes(value)));}
    if (filters.id?.length) {networks = networks.filter((network) => filters.id!.some((value) => String(network.Id).startsWith(value)));}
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
      networks = networks.filter((network) => filters.label!.some((filter) => networkLabelMatches(asObject(network.Labels), filter)));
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
        inUse: typeof network.Id === 'string' ? await this.networks.networkInUse(network.Id) : false,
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
    const endpoint = await this.networks.allocateEndpoint(
      reference,
      nextNetworkInterface(attached),
      endpointConfig,
      container.config,
      container.hostConfig,
      container.network.ports,
    );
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
        liveAttachAttempted = true;
        connectedEndpoint = await connectContainerEndpoint(container.id, container.state.pid, endpoint, endpointDefaultIPv4, endpointDefaultIPv6, slirpPidPath);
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
      await this.containers.save(updatedContainer);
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
        );
      }
      await this.runtime.updateNetworkPlan(updatedContainer, updatedNetwork);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, updatedNetwork, container.hostConfig, await this.linkedHostEntries(container.links, updatedNetwork));
      if (endpoint.rootless) {await this.networks.cleanupHostResources(container.id);}
      await this.networks.releaseEndpoint(endpoint);
      await this.networkDns.refreshAll(undefined, updatedContainer);
      await this.containers.save(updatedContainer);
      await this.refreshLinkedHostFiles(container.id);
    } catch (error) {
      if (liveDetachAttempted) {
        await connectContainerEndpoint(container.id, container.state.pid, endpoint, removeDefaultRoute, removeDefaultIPv6Route, slirpPidPath).catch(() => undefined);
      }
      await this.runtime.updateNetworkPlan(container, container.network).catch(() => undefined);
      await writeRuntimeConfigFiles(container.rootfsPath, container.id, container.config, container.network, container.hostConfig, await this.linkedHostEntries(container.links, container.network)).catch(() => undefined);
      await this.networkDns.refreshAll().catch(() => undefined);
      throw error;
    }
    this.events.emit('network', 'disconnect', endpoint.networkId, { container: container.id, name: container.name });
  }

  async pruneNetworks(query: URLSearchParams): Promise<Readonly<{ NetworksDeleted: readonly string[] }>> {
    const filters = decodeFilters(query.get('filters'));
    const networks = await this.networks.listNetworks();
    const deleted: string[] = [];
    for (const network of networks) {
      const name = typeof network.Name === 'string' ? network.Name : '';
      const id = typeof network.Id === 'string' ? network.Id : '';
      if (!id || ['bridge', 'host', 'none'].includes(name) || await this.networks.networkInUse(id)) {continue;}
      if (filters.label?.length && !filters.label.some((filter) => networkLabelMatches(asObject(network.Labels), filter))) {continue;}
      await this.removeNetwork(id);
      deleted.push(id);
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
    const filters = decodeFilters(query.get('filters'));
    const dangling = filters.dangling ?? [];
    if (dangling.some((value) => !['true', 'false', '1', '0'].includes(value))) {
      throw new ImageEngineError(400, 'dangling filter must be true or false');
    }
    let volumes = await this.volumes.list();
    if (filters.driver?.length) {volumes = volumes.filter((volume) => filters.driver!.some((driver) => this.volumes.matchesDriverFilter(volume.driver, driver)));}
    if (filters.label?.length) {volumes = volumes.filter((volume) => filters.label!.some((label) => labelMatches(volume.labels, label)));}
    if (filters.name?.length) {volumes = volumes.filter((volume) => filters.name!.some((name) => volume.name.includes(name)));}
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
    const volume = await this.volumes.create(name, driver, labels, options);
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
    if (!force && await this.volumes.inUse(name)) {throw new ImageEngineError(409, 'Volume is in use by a container: ' + name);}
    await this.volumes.remove(name);
    this.events.emit('volume', 'destroy', name, { name });
  }

  async pruneVolumes(query: URLSearchParams): Promise<Readonly<{ VolumesDeleted: readonly string[]; SpaceReclaimed: number }>> {
    const filters = decodeFilters(query.get('filters'));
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
      if (filters.label?.length && !filters.label.some((label) => volumePruneLabelMatches(volume.labels, label))) {continue;}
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
      if (body[key] === undefined) {continue;}
      const value = body[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new ImageEngineError(400, key + ' must be an integer');
      }
      const allowNegative = key === 'MemorySwap' || key === 'MemorySwappiness' || key === 'CpuQuota'
        || key === 'CpuRealtimeRuntime' || key === 'PidsLimit';
      if (value < 0 && !allowNegative) {throw new ImageEngineError(400, key + ' must be non-negative');}
      if (key === 'MemorySwappiness' && value > 100) {throw new ImageEngineError(400, 'MemorySwappiness must be between -1 and 100');}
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
      if (body[key] !== undefined) {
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
    if ((body.NanoCpus !== undefined || body.CpuPeriod !== undefined) && body.CpuQuota === undefined) {
      const nanoCpus = typeof hostConfig.NanoCpus === 'number' ? hostConfig.NanoCpus : 0;
      if (nanoCpus > 0) {
        const period = typeof hostConfig.CpuPeriod === 'number' && hostConfig.CpuPeriod > 0 ? hostConfig.CpuPeriod : 100_000;
        hostConfig.CpuPeriod = period;
        hostConfig.CpuQuota = cpuQuotaForNanoCpus(nanoCpus, period);
        updatedResourceFields.push('CpuPeriod', 'CpuQuota');
      } else if (body.NanoCpus !== undefined) {
        hostConfig.CpuQuota = 0;
        updatedResourceFields.push('CpuQuota');
      }
    }
    if (body.OomKillDisable !== undefined) {
      if (typeof body.OomKillDisable !== 'boolean') {throw new ImageEngineError(400, 'OomKillDisable must be a boolean');}
      hostConfig.OomKillDisable = body.OomKillDisable;
      updatedResourceFields.push('OomKillDisable');
    }
    if (body.RestartPolicy !== undefined) {hostConfig.RestartPolicy = validateRestartPolicy(body.RestartPolicy);}

    if (updatedResourceFields.length > 0) {
      await this.runtime.updateResources(container, hostConfig, updatedResourceFields);
    }
    await this.containers.save({ ...container, hostConfig });
    this.events.emit('container', 'update', container.id, eventAttributes(container));
    return { Warnings: [] };
  }

  async wait(reference: string): Promise<Readonly<{ StatusCode: number; Error: null }>> {
    while (true) {
      const container = await this.runtime.refreshState(reference);
      if (!container.state.running) {return { StatusCode: container.state.exitCode, Error: null };}
      await delay(100);
    }
  }

  async logs(reference: string, query: URLSearchParams): Promise<Buffer> {
    const container = await this.containers.get(reference);
    const options = parseContainerLogOptions(query, booleanValue(container.config, 'Tty', false));
    const index = await readLogIndex(containerLogEventsPath(container.stdoutPath));
    const chunks = await readContainerLogChunks(container, index, options.streams);
    const lines = filterContainerLogLines(collectContainerLogLines(chunks), options);
    return Buffer.concat(encodeContainerLogLines(selectContainerLogTail(lines, options.tail), options.timestamps, options.tty));
  }

  async *streamLogs(reference: string, query: URLSearchParams, signal: AbortSignal): AsyncGenerator<Buffer, void, void> {
    const container = await this.containers.get(reference);
    const options = parseContainerLogOptions(query, booleanValue(container.config, 'Tty', false));
    const path = containerLogEventsPath(container.stdoutPath);
    const index = await readLogIndex(path);
    const assembler = new ContainerLogLineAssembler();
    const initialChunks = await readContainerLogChunks(container, index, options.streams);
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
    let cursor = index.cursor;

    while (!signal.aborted) {
      const current = await this.runtime.refreshState(container.id);
      const sameProcess = current.state.running && current.state.startedAt === startedAt;
      const appended = await readLogIndex(path, cursor);
      cursor = appended.cursor;
      const chunks = await readContainerLogChunks(container, appended, options.streams, false);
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
    const args = psArgs.trim().split(/\s+/).filter(Boolean);
    const psArguments = args.length ? args : ['-ef'];
    const useCurrentNamespace = await isCurrentPidNamespace(container.state.pid);
    const output = await (useCurrentNamespace
      ? runProcess('ps', psArguments)
      : runProcess('nsenter', ['--target', String(container.state.pid), '--mount', '--pid', '--', 'ps', ...psArguments]));
    const lines = output.trimEnd().split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) {return { Titles: [], Processes: [] };}
    const titles = [...lines[0]!.matchAll(/\S+/g)];
    const starts = titles.map((match) => match.index ?? 0);
    const parseRow = (line: string): readonly string[] => starts.map((start, index) => {
      const end = starts[index + 1];
      return line.slice(start, end).trim();
    });
    return { Titles: titles.map((match) => match[0]), Processes: lines.slice(1).map(parseRow) };
  }

  async resize(reference: string, height: number, width: number): Promise<void> {
    const container = await this.runtime.refreshState(reference);
    await this.runtime.resize(container, height, width);
  }

  prepareAttach(reference: string, query: URLSearchParams): Promise<ContainerAttachSession> {
    return prepareContainerAttach(this.containers, this.runtime, reference, query);
  }

  private async summary(container: StoredContainer, includeSize: boolean): Promise<Record<string, unknown>> {
    const image = await this.images.find(container.imageId);
    const result: Record<string, unknown> = {
      Id: container.id,
      Names: ['/' + container.name],
      Image: container.imageReference,
      ImageID: container.imageId,
      Command: [container.path, ...container.args].join(' '),
      Created: Math.floor(Date.parse(container.createdAt) / 1000),
      Ports: portSummary(container.network),
      Labels: asObject(container.config.Labels),
      State: container.state.status,
      Status: statusText(container),
      HostConfig: { NetworkMode: stringValue(container.hostConfig, 'NetworkMode') ?? 'bridge' },
      NetworkSettings: networkSettings(container),
      Mounts: containerMounts(container),
      Health: containerHealthSummary(container),
    };
    if (includeSize) {Object.assign(result, await containerFilesystemSizes(this.images, container));}
    return result;
  }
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
  const normalized: JsonObject = {
    ...config,
    AttachStdin: booleanValue(config, 'AttachStdin', false),
    AttachStdout: booleanValue(config, 'AttachStdout', true),
    AttachStderr: booleanValue(config, 'AttachStderr', true),
    Tty: booleanValue(config, 'Tty', false),
    OpenStdin: booleanValue(config, 'OpenStdin', false),
    StdinOnce: booleanValue(config, 'StdinOnce', false),
    Env: mergeEnvironment(stringArray(imageDefaults, 'Env'), stringArray(config, 'Env')),
    Cmd: Array.isArray(config.Cmd) ? stringArray(config, 'Cmd') : stringArray(imageDefaults, 'Cmd'),
    Entrypoint: Array.isArray(config.Entrypoint) ? stringArray(config, 'Entrypoint') : stringArray(imageDefaults, 'Entrypoint'),
    User: stringValue(config, 'User') ?? stringValue(imageDefaults, 'User') ?? '',
    WorkingDir: stringValue(config, 'WorkingDir') ?? stringValue(imageDefaults, 'WorkingDir') ?? '/',
    StopSignal: typeof stopSignal === 'string' ? stopSignal : '',
    ...(typeof stopTimeout === 'number' ? { StopTimeout: stopTimeout } : {}),
    ExposedPorts: { ...asObject(imageDefaults.ExposedPorts), ...asObject(config.ExposedPorts) },
    Labels: asObject(config.Labels),
    ...(healthcheck ? { Healthcheck: healthcheck } : {}),
  };
  return normalized;
}

function containerStopSignal(container: StoredContainer): string {
  return stringValue(container.config, 'StopSignal') || 'SIGTERM';
}

function containerStopTimeout(container: StoredContainer): number {
  const value = container.config.StopTimeout;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 10;
}

function buildCommand(config: JsonObject, imageConfig: OciImageConfiguration): readonly string[] {
  const imageDefaults = imageConfig.config ?? {};
  const entrypoint = Array.isArray(config.Entrypoint) ? stringArray(config, 'Entrypoint')
    : stringArray(imageDefaults, 'Entrypoint');
  const command = Array.isArray(config.Cmd) ? stringArray(config, 'Cmd') : stringArray(imageDefaults, 'Cmd');
  return [...entrypoint, ...command];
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
  const relativeDirectory = workingDirectory.replace(/^\/+/, '') || '.';
  const target = join(rootfs, relativeDirectory);
  if (target !== rootfs && !target.startsWith(rootfs + '/')) {throw new ImageEngineError(400, 'WorkingDir escapes the container root filesystem');}
  let current = rootfs;
  for (const part of relativeDirectory.split('/').filter(Boolean)) {
    current = join(current, part);
    try {
      const info = await import('node:fs/promises').then(({ lstat }) => lstat(current));
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new ImageEngineError(400, 'WorkingDir traverses a non-directory path in the image');
      }
    } catch (error) {
      if (isMissingFile(error)) {await mkdir(current, { mode: 0o755 });}
      else {throw error;}
    }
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
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(hostname)) {
    throw new ImageEngineError(400, 'Hostname must be a valid RFC 1123 hostname');
  }
  const hostLines = ['127.0.0.1 localhost', '::1 localhost ip6-localhost ip6-loopback', '127.0.1.1 ' + hostname + (domainname ? ' ' + hostname + '.' + domainname : '')];
  if (network.ipAddress) {hostLines.push(network.ipAddress + ' ' + hostname);}
  if (network.ipv6Address) {hostLines.push(network.ipv6Address + ' ' + hostname);}
  for (const entry of stringArray(hostConfig, 'ExtraHosts')) {
    const separator = entry.indexOf(':');
    const host = entry.slice(0, separator);
    const address = entry.slice(separator + 1);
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
  let resolvers = embeddedDns ? ['127.0.0.11'] : network.rootless ? ['10.0.2.3'] : stringArray(hostConfig, 'Dns');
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
    await ensureRootfsDestination(rootfs, containerPath, false);
    await writeFile(join(rootfs, containerPath.replace(/^\/+/, '')), contents, { mode: 0o644 });
  }
}

function assertImagePlatform(image: StoredImage, requested: string | undefined): void {
  if (!requested) {return;}
  const parts = requested.toLowerCase().split('/');
  const os = parts[0];
  const architecture = normalizeArchitecture(parts[1] ?? '');
  const variant = parts[2];
  if (!os || !architecture || os !== image.platform.os || architecture !== image.platform.architecture
    || (variant !== undefined && variant !== image.platform.variant)) {
    throw new ImageEngineError(404, 'Image is not available for platform ' + requested);
  }
}

function normalizeArchitecture(value: string): string {
  return ({ x64: 'amd64', x86_64: 'amd64', aarch64: 'arm64', i386: '386', i686: '386' } as Record<string, string>)[value] ?? value;
}

async function readLogSnapshot(path: string): Promise<Readonly<{ content: Buffer; end: number }>> {
  let handle;
  try {handle = await open(path, 'r');}
  catch (error) {
    if (isMissingFile(error)) {return { content: Buffer.alloc(0), end: 0 };}
    throw error;
  }
  try {
    const end = (await handle.stat()).size;
    return { content: await readLogFileRange(handle, 0, end), end };
  } finally {
    await handle.close();
  }
}

async function readLogRange(path: string, start: number): Promise<Readonly<{ content: Buffer; end: number }>> {
  let handle;
  try {handle = await open(path, 'r');}
  catch (error) {
    if (isMissingFile(error)) {return { content: Buffer.alloc(0), end: start };}
    throw error;
  }
  try {
    const end = (await handle.stat()).size;
    if (end <= start) {return { content: Buffer.alloc(0), end: start };}
    return { content: await readLogFileRange(handle, start, end), end };
  } finally {
    await handle.close();
  }
}

async function readLogFileRange(handle: Awaited<ReturnType<typeof open>>, start: number, end: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(32 * 1024);
  let offset = start;
  while (offset < end) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
    if (bytesRead === 0) {break;}
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    offset += bytesRead;
  }
  return Buffer.concat(chunks, offset - start);
}

async function readLogIndex(path: string, start = 0): Promise<ContainerLogIndex> {
  const snapshot = start === 0 ? await readLogSnapshot(path) : await readLogRange(path, start);
  const completeLength = snapshot.content.lastIndexOf(0x0a) + 1;
  const complete = snapshot.content.subarray(0, completeLength);
  let base: Readonly<{ stdout: number; stderr: number }> | undefined;
  const events: ContainerLogEvent[] = [];
  for (const line of complete.toString('utf8').split('\n')) {
    if (!line) {continue;}
    let value: unknown;
    try {value = JSON.parse(line) as unknown;}
    catch {continue;}
    if (!isJsonObject(value)) {continue;}
    if (value.version === 1 && isJsonObject(value.base)) {
      const stdout = value.base.stdout;
      const stderr = value.base.stderr;
      if (Number.isSafeInteger(stdout) && Number(stdout) >= 0 && Number.isSafeInteger(stderr) && Number(stderr) >= 0) {
        base = { stdout: Number(stdout), stderr: Number(stderr) };
      }
      continue;
    }
    const stream = value.stream;
    const time = value.time;
    const offset = value.offset;
    const length = value.length;
    if ((stream === 1 || stream === 2) && typeof time === 'number' && Number.isFinite(time)
      && Number.isSafeInteger(offset) && Number(offset) >= 0
      && Number.isSafeInteger(length) && Number(length) > 0) {
      events.push({ stream, time, offset: Number(offset), length: Number(length) });
    }
  }
  return { ...(base ? { base } : {}), events, cursor: start + completeLength };
}

async function readContainerLogChunks(
  container: StoredContainer,
  index: ContainerLogIndex,
  streams: readonly ContainerLogStream[],
  includeLegacy = true,
): Promise<readonly ContainerLogChunk[]> {
  const pathByStream = new Map<ContainerLogStream, string>([[1, container.stdoutPath], [2, container.stderrPath]]);
  const handles = new Map<ContainerLogStream, Awaited<ReturnType<typeof open>> | undefined>();
  for (const stream of streams) {
    const path = pathByStream.get(stream)!;
    try {handles.set(stream, await open(path, 'r'));}
    catch (error) {
      if (!isMissingFile(error)) {throw error;}
      handles.set(stream, undefined);
    }
  }

  try {
    const chunks: ContainerLogChunk[] = [];
    let sequence = 0;
    if (includeLegacy) {
      for (const stream of streams) {
        const handle = handles.get(stream);
        if (!handle) {continue;}
        const label = stream === 1 ? 'stdout' : 'stderr';
        const firstEvent = index.events.find((event) => event.stream === stream);
        const end = index.base?.[label] ?? firstEvent?.offset ?? (index.events.length === 0 ? (await handle.stat()).size : 0);
        if (end <= 0) {continue;}
        const content = await readLogFileRange(handle, 0, end);
        if (content.length > 0) {chunks.push({ stream, sequence: sequence++, content });}
      }
    }
    for (const event of index.events) {
      if (!streams.includes(event.stream)) {continue;}
      const handle = handles.get(event.stream);
      if (!handle) {continue;}
      const content = await readLogFileRange(handle, event.offset, event.offset + event.length);
      if (content.length === 0) {continue;}
      chunks.push({ stream: event.stream, time: event.time, sequence: sequence++, content });
    }
    return chunks;
  } finally {
    await Promise.all([...handles.values()].filter((handle): handle is Awaited<ReturnType<typeof open>> => handle !== undefined)
      .map((handle) => handle.close()));
  }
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
      rootless: false,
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
    namespacePath: '',
    ports: primary.rootless ? primary.ports : previous.ports,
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
  if (container.state.running) {
    const health = containerHealthStatus(container);
    const suffix = health === 'none' ? '' : health === 'starting' ? ' (health: starting)' : ' (' + health + ')';
    return 'Up ' + relativeTime(container.state.startedAt) + suffix;
  }
  if (container.state.status === 'created') {return 'Created';}
  return 'Exited (' + container.state.exitCode + ') ' + relativeTime(container.state.finishedAt);
}

function relativeTime(value: string): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {return '0 seconds';}
  const seconds = Math.max(0, Math.floor((Date.now() - milliseconds) / 1000));
  if (seconds < 60) {return seconds + ' seconds';}
  if (seconds < 3600) {return Math.floor(seconds / 60) + ' minutes';}
  if (seconds < 86400) {return Math.floor(seconds / 3600) + ' hours';}
  return Math.floor(seconds / 86400) + ' days';
}

function decodeFilters(value: string | null): Readonly<Record<string, readonly string[]>> {
  if (!value) {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'filters must be a JSON object');}
  if (!isJsonObject(parsed)) {throw new ImageEngineError(400, 'filters must be a JSON object');}
  const result: Record<string, readonly string[]> = {};
  for (const [key, filter] of Object.entries(parsed)) {
    if (!Array.isArray(filter) || !filter.every((item) => typeof item === 'string')) {
      throw new ImageEngineError(400, 'filter ' + key + ' must contain string values');
    }
    result[key] = filter;
  }
  return result;
}

function labelMatches(labels: JsonObject, filter: string): boolean {
  const separator = filter.indexOf('=');
  const key = separator < 0 ? filter : filter.slice(0, separator);
  const expected = separator < 0 ? undefined : filter.slice(separator + 1);
  return Object.prototype.hasOwnProperty.call(labels, key)
    && (expected === undefined || labels[key] === expected);
}

function volumePruneLabelMatches(labels: Readonly<Record<string, string>>, filter: string): boolean {
  const excluded = filter.startsWith('label!=') || filter.startsWith('!');
  const candidate = filter.startsWith('label!=') ? filter.slice('label!='.length) : excluded ? filter.slice(1) : filter;
  const separator = candidate.indexOf('=');
  const key = separator < 0 ? candidate : candidate.slice(0, separator);
  const exists = Object.prototype.hasOwnProperty.call(labels, key)
    && (separator < 0 || labels[key] === candidate.slice(separator + 1));
  return excluded ? !exists : exists;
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

function networkLabelMatches(labels: JsonObject, filter: string): boolean {
  const exclude = filter.startsWith('!');
  const candidate = exclude ? filter.slice(1) : filter;
  const matches = labelMatches(labels, candidate);
  return exclude ? !matches : matches;
}

function eventAttributes(container: StoredContainer): Record<string, string> {
  return {
    name: container.name,
    image: container.imageReference,
    ...labelAttributes(stringRecord(container.config.Labels)),
  };
}

function labelAttributes(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).map(([key, value]) => ['label:' + key, value]));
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

function runProcess(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {resolveOutput(Buffer.concat(output).toString('utf8'));}
      else {reject(new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || command + ' failed'));}
    });
  });
}
