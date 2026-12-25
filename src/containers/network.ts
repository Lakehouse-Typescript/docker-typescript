import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isRootless } from '../engine/privileges.js';
import { ImageEngineError } from '../images/errors.js';
import { normalizePortBindings } from './port-bindings.js';
import { defaultNetworkAttachment, networkAttachments, overlayVxlanInterfaceName, type ContainerNetwork, type ContainerNetworkEndpoint, type ContainerNetworkIPAMAddress, type ContainerNetworkIPAMPool, type JsonObject, type StoredContainer, type SwarmNetworkPeer } from './types.js';
import { ContainerStore, isJsonObject } from './store.js';
import { BRIDGE_MARK, ensureSwarmNetworkBridge, hostVethName, removeInterface, removeRootlessBridge, removeSharedPortBindings, runNetworkCommand, stopRootlessNetwork } from './network-hook.js';
import { RootlessNamespaceManager } from './rootless-namespace.js';
import { DEFAULT_BRIDGE_ID, publicNetworkId } from './network-ids.js';
import { builtinEndpointId } from './network-settings.js';
import { DEFAULT_SWARM_POOLS, SWARM_LOCKED, type SwarmAddressPools } from '../swarm/state.js';

type LeaseFile = Readonly<{ addresses: readonly string[] }>;
export type SwarmTaskNetworkReservation = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4Addresses?: readonly string[];
  IPv6Addresses?: readonly string[];
}>;
export type SwarmNetworkRoutingTarget = Readonly<{
  virtualIP?: string;
  backends?: readonly string[];
  publishedPort?: number;
  targetPort?: number;
  protocol?: string;
}>;
export type NetworkIPAMPool = ContainerNetworkIPAMPool;
export type NetworkRecord = Readonly<{
  id: string;
  name: string;
  createdAt: string;
  driver: string;
  vxlanId?: number;
  vxlanPort?: number;
  scope?: 'local' | 'swarm' | 'global';
  connectivityScope?: 'local' | 'global';
  ipamDriver?: string;
  ipamOptions?: Readonly<Record<string, string>>;
  configFrom?: string;
  subnet: string;
  gateway: string;
  prefixLength: number;
  subnet6?: string;
  gateway6?: string;
  prefixLength6?: number;
  ipamPools?: readonly NetworkIPAMPool[];
  bridgeName: string;
  internal: boolean;
  enableIPv4: boolean;
  enableIPv6: boolean;
  attachable: boolean;
  ingress: boolean;
  configOnly: boolean;
  peers?: readonly SwarmNetworkPeer[];
  reservedAddresses?: readonly string[];
  routingTargets?: readonly SwarmNetworkRoutingTarget[];
  labels: Readonly<Record<string, string>>;
  options: Readonly<Record<string, string>>;
}>;

export interface NetworkPluginClient {
  canonicalName(reference: string): string;
  callForCapability(reference: string, capability: string, method: string, payload: unknown): Promise<Record<string, unknown>>;
  socketPathForCapability(reference: string, capability: string): string;
}

export class NetworkManager {
  private readonly rootlessNamespaces: RootlessNamespaceManager;
  private readonly leasePath: string;
  private readonly recordsDirectory: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private swarmRouteFingerprint = '';
  /** The address families for which this daemon has set rules. */
  private readonly swarmRuleFamilies = new Set<4 | 6>();
  private readonly startedAt = new Date().toISOString();
  private pluginClient: NetworkPluginClient | undefined;

  constructor(private readonly containers: ContainerStore, private readonly ipv6 = false) {
    this.rootlessNamespaces = new RootlessNamespaceManager(containers.dataRoot);
    const networksDirectory = join(containers.dataRoot, 'networks');
    this.leasePath = join(networksDirectory, 'leases.json');
    this.recordsDirectory = join(networksDirectory, 'records');
  }

  async initialize(): Promise<void> {
    await mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 });
    await this.syncBridgeIsolation();
  }

  setPluginClient(client: NetworkPluginClient): void {
    this.pluginClient = client;
  }

  async listNetworks(): Promise<readonly Record<string, unknown>[]> {
    return (await this.networkRecords()).map(networkApiObject);
  }

  async inspectNetwork(reference: string): Promise<Record<string, unknown>> {
    const network = await this.findNetwork(reference);
    const attached = await this.attachedContainers(network);
    const { addresses } = await this.readLeases(network.id);
    return { ...networkApiObject(network), Containers: Object.fromEntries(attached.map((container) => [container.id, networkMember(network, container)])),
      Status: { IPAM: poolUsage(networkIPAMPools(network), [...addresses, ...network.reservedAddresses ?? []]) } };
  }

  /** The containers that have an endpoint in the network now. A stopped container has none, although it names the network. */
  private async attachedContainers(network: NetworkRecord): Promise<readonly StoredContainer[]> {
    const builtin = network.id === 'host' || network.id === 'none';
    const candidates = (builtin ? undefined : await this.containers.listForNetwork?.(network.id)) ?? await this.containers.list();
    return candidates.filter((container) => (container.state.running || container.state.restarting) && (builtin
      ? container.network.mode === network.id
      : networkAttachments(container.network, container.id).some((endpoint) => endpoint.networkId === network.id)));
  }

  async occupiedAddresses(reference: string): Promise<readonly string[]> {
    const network = await this.findNetwork(reference);
    return this.withWriteLock(async () => {
      const leases = await this.readLeases(network.id);
      const currentAddresses = (await this.containers.listForNetwork?.(network.id) ?? await this.containers.list())
        .flatMap((container) => networkAttachments(container.network, container.id))
        .filter((endpoint) => endpoint.networkId === network.id)
        .flatMap(endpointIPAMAddresses);
      const reservedAddresses = networkIPAMPools(network).flatMap(ipamPoolAddresses);
      return [...new Set([...leases.addresses, ...currentAddresses, ...reservedAddresses])];
    });
  }

  async updateSwarmNetworkReservations(networkId: string, addresses: readonly string[]): Promise<void> {
    await this.withWriteLock(async () => {
      const network = (await this.networkRecords()).find((item) => item.id === networkId);
      if (!network || network.scope !== 'swarm') {return;}
      const reservedAddresses = [...new Set(addresses.filter((address) => isIP(address) !== 0))].sort();
      if (isDeepStrictEqual(network.reservedAddresses ?? [], reservedAddresses)) {return;}
      await this.writeNetwork({ ...network, reservedAddresses });
    });
  }

  async updateSwarmNetworkRoutingTargets(networkId: string, targets: readonly SwarmNetworkRoutingTarget[]): Promise<void> {
    await this.withWriteLock(async () => {
      const network = (await this.networkRecords()).find((item) => item.id === networkId);
      if (!network || network.scope !== 'swarm') {return;}
      const routingTargets = normalizeSwarmNetworkRoutingTargets(targets);
      if (isDeepStrictEqual(network.routingTargets ?? [], routingTargets)) {return;}
      await this.writeNetwork({ ...network, routingTargets });
    });
    await this.syncSwarmNetworkRoutes();
  }

  async refreshSwarmNetworkRoutes(): Promise<void> {
    await this.syncSwarmNetworkRoutes();
  }

  async createNetwork(
    value: unknown,
    swarmState: 'active' | 'inactive' | 'locked' = 'inactive',
    swarmDataPathPort = 4789,
    swarmPools = DEFAULT_SWARM_POOLS,
  ): Promise<Readonly<{ Id: string; Warning: string }>> {
    if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Network configuration must be a JSON object');}
    const name = stringValue(value, 'Name');
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {throw new ImageEngineError(400, 'Network Name must be a valid network name');}
    if (['bridge', 'host', 'none', 'default'].includes(name)) {
      throw new ImageEngineError(403, 'operation is not permitted on predefined ' + name + ' network');
    }
    if (value.ConfigOnly != null && typeof value.ConfigOnly !== 'boolean') {
      throw new ImageEngineError(400, 'Network ConfigOnly must be a boolean');
    }
    const configOnly = booleanValue(value, 'ConfigOnly', false);
    if (value.ConfigFrom !== undefined && value.ConfigFrom !== null && !isJsonObject(value.ConfigFrom)) {
      throw new ImageEngineError(400, 'Network ConfigFrom must be an object');
    }
    const configFromValue = asObject(value.ConfigFrom);
    if (configFromValue.Network != null && typeof configFromValue.Network !== 'string') {
      throw new ImageEngineError(400, 'Network ConfigFrom.Network must be a string');
    }
    const configFromName = stringValue(configFromValue, 'Network') || undefined;
    for (const field of ['EnableIPv4', 'EnableIPv6', 'Internal', 'Attachable', 'Ingress'] as const) {
      if (value[field] != null && typeof value[field] !== 'boolean') {
        throw new ImageEngineError(400, 'Network ' + field + ' must be a boolean');
      }
    }
    let driver = configOnly ? 'null' : stringValue(value, 'Driver') || 'bridge';
    const rawScope = stringValue(value, 'Scope');
    if (value.Scope != null && typeof value.Scope !== 'string') {throw new ImageEngineError(400, 'Network Scope must be a string');}
    if (rawScope && !['local', 'swarm', 'global'].includes(rawScope)) {
      throw new ImageEngineError(400, 'Network Scope must be local or swarm');
    }
    if (configOnly && (Boolean(rawScope) || configFromName || booleanValue(value, 'Internal', false)
      || booleanValue(value, 'Attachable', false) || booleanValue(value, 'Ingress', false))) {
      throw new ImageEngineError(403, 'Configuration networks cannot set ConfigFrom, Scope, Internal, Attachable, or Ingress');
    }
    const normalizedScope = rawScope === 'global' ? 'swarm' : rawScope;
    const requestedScope: 'local' | 'swarm' | undefined = normalizedScope === 'local' || normalizedScope === 'swarm'
      ? normalizedScope
      : undefined;
    let driverScope: 'local' | 'global' = 'local';
    let connectivityScope: 'local' | 'global' = 'local';
    let networkScope: 'local' | 'swarm' = configOnly ? 'local' : requestedScope ?? 'local';
    let gwAllocChecker = false;
    if (configOnly) {
      driver = 'null';
    } else if (driver === 'host' || driver === 'null') {
      throw new ImageEngineError(403, 'only one instance of "' + driver + '" network is allowed');
    } else if (driver === 'bridge') {
      driverScope = 'local';
    } else if (driver === 'overlay') {
      driverScope = 'global';
      connectivityScope = 'global';
      if (requestedScope === 'local') {throw new ImageEngineError(403, 'Overlay networks require swarm scope');}
      networkScope = 'swarm';
    } else {
      const client = this.requirePluginClient();
      driver = client.canonicalName(driver);
      const capabilities = await client.callForCapability(driver, 'networkdriver', 'NetworkDriver.GetCapabilities', {});
      const rawDriverScope = capabilities.Scope;
      const rawConnectivityScope = capabilities.ConnectivityScope ?? rawDriverScope;
      if (rawDriverScope !== 'local' && rawDriverScope !== 'global') {
        throw new ImageEngineError(502, 'NetworkDriver.GetCapabilities returned an invalid Scope');
      }
      if (rawConnectivityScope !== 'local' && rawConnectivityScope !== 'global') {
        throw new ImageEngineError(502, 'NetworkDriver.GetCapabilities returned an invalid ConnectivityScope');
      }
      driverScope = rawDriverScope;
      connectivityScope = rawConnectivityScope;
      gwAllocChecker = capabilities.GwAllocChecker === true;
      if (requestedScope === 'local' && driverScope === 'global') {
        throw new ImageEngineError(403, 'A global-scope network driver requires swarm scope');
      }
      networkScope = requestedScope ?? (driverScope === 'global' ? 'swarm' : 'local');
    }
    if (networkScope === 'swarm') {
      if (swarmState === 'locked') {throw new ImageEngineError(503, SWARM_LOCKED);}
      if (swarmState !== 'active') {throw new ImageEngineError(403, 'A swarm-scoped network requires an active swarm');}
    }
    const inherited = configFromName
      ? (await this.networkRecords()).find((network) => network.name === configFromName && network.configOnly)
      : undefined;
    if (configFromName && !inherited) {
      throw new ImageEngineError(404, 'Configuration network "' + configFromName + '" does not exist');
    }
    const enableIPv4 = inherited?.enableIPv4 ?? booleanValue(value, 'EnableIPv4', true);
    const enableIPv6 = inherited?.enableIPv6 ?? booleanValue(value, 'EnableIPv6', false);
    if (!enableIPv4 && !enableIPv6) {throw new ImageEngineError(400, 'Networks must enable IPv4 or IPv6');}
    const ingress = booleanValue(value, 'Ingress', false);
    if (ingress && driver !== 'overlay') {
      throw new ImageEngineError(400, 'Ingress networks require the overlay driver');
    }
    if (ingress && booleanValue(value, 'Attachable', false)) {
      throw new ImageEngineError(400, 'Ingress networks cannot be attachable');
    }
    if (driver === 'overlay' && (!enableIPv4 || enableIPv6)) {
      throw new ImageEngineError(501, 'Overlay networks currently require IPv4-only addressing');
    }
    if (ingress && isRootless()) {
      throw new ImageEngineError(501, 'Ingress networks require a rootful daemon');
    }
    const requestedOptions = stringRecord(value.Options);
    if (driver === 'overlay' && /^(?:true|1)$/i.test(requestedOptions.encrypted ?? '')) {
      throw new ImageEngineError(501, 'Encrypted overlay networks are not available');
    }
    const requestedIpamDriver = stringValue(asObject(value.IPAM), 'Driver') || 'default';
    if (requestedIpamDriver !== 'default') {throw new ImageEngineError(501, 'Only the default IPAM driver is available');}
    const requestedIpam = asObject(value.IPAM);
    if (requestedIpam.Config != null && !Array.isArray(requestedIpam.Config)) {
      throw new ImageEngineError(400, 'IPAM Config must be an array');
    }
    const requestedIpamConfigs = Array.isArray(requestedIpam.Config) ? requestedIpam.Config : [];
    if (!requestedIpamConfigs.every(isJsonObject)) {throw new ImageEngineError(400, 'IPAM Config entries must be objects');}
    if (configFromName && (value.EnableIPv4 === false || value.EnableIPv6 === true
      || Object.keys(stringRecord(value.Labels)).length > 0 || Object.keys(requestedOptions).length > 0
      || Object.keys(stringRecord(requestedIpam.Options)).length > 0 || requestedIpamConfigs.length > 0)) {
      throw new ImageEngineError(403, 'User-specified network configuration cannot be combined with ConfigFrom');
    }
    return this.withWriteLock(async () => {
      const networks = await this.networkRecords();
      const configFrom = configFromName
        ? networks.find((network) => network.name === configFromName && network.configOnly)
        : undefined;
      if (configFromName && !configFrom) {
        throw new ImageEngineError(404, 'Configuration network "' + configFromName + '" does not exist');
      }
      if (networks.some((network) => network.name === name)) {throw new ImageEngineError(409, 'network with name ' + name + ' already exists');}
      if (ingress && networks.some((network) => network.ingress)) {
        throw new ImageEngineError(409, 'An ingress network already exists in this swarm');
      }
      const ipamConfigs = configFrom ? networkIPAMPools(configFrom).map(ipamPoolConfig) : requestedIpamConfigs;
      const configuredPools = configFrom
        ? networkIPAMPools(configFrom).map((pool) => materializeIPAMPool(pool, configOnly))
        : ipamConfigs.map((item) => parseIPAMPool(item, configOnly));
      if (!enableIPv4 && configuredPools.some((pool) => pool.family === 4)) {
        throw new ImageEngineError(400, 'IPAM IPv4 subnet requires EnableIPv4');
      }
      if (!enableIPv6 && configuredPools.some((pool) => pool.family === 6)) {
        throw new ImageEngineError(400, 'IPAM IPv6 subnet requires EnableIPv6');
      }
      const id = randomBytes(32).toString('hex');
      const activeNetworks = networks.filter((network) => !network.configOnly);
      const pools = [...configuredPools];
      if (!configOnly && enableIPv4 && !pools.some((pool) => pool.family === 4)) {
        const automatic = driver === 'overlay' ? chooseSwarmSubnet(activeNetworks, swarmPools, ingress) : chooseSubnet(activeNetworks);
        pools.push({ family: 4, subnet: automatic.subnet, gateway: automatic.gateway, prefixLength: automatic.prefixLength, auxiliaryAddresses: {} });
      }
      if (!configOnly && enableIPv6 && !pools.some((pool) => pool.family === 6)) {
        const automatic = chooseSubnet6(activeNetworks, id);
        pools.push({ family: 6, subnet: automatic.subnet, gateway: automatic.gateway, prefixLength: automatic.prefixLength, auxiliaryAddresses: {} });
      }
      for (let index = 0; index < pools.length; index += 1) {
        const pool = pools[index]!;
        if (!configOnly && isRootless() && ipamPoolsOverlap(pool, ROOTLESS_TRANSPORT[pool.family])) {
          throw new ImageEngineError(409, 'IPAM subnet overlaps the rootless network transport');
        }
        if (pools.slice(index + 1).some((other) => ipamPoolsOverlap(pool, other))) {
          throw new ImageEngineError(400, 'IPAM pools on the same network cannot overlap');
        }
        if (!configOnly && activeNetworks.some((network) => networkIPAMPools(network).some((other) => ipamPoolsOverlap(pool, other)))) {
          throw new ImageEngineError(403, 'invalid pool request: Pool overlaps with other one on this address space');
        }
      }
      const subnet = pools.find((pool) => pool.family === 4);
      const subnet6 = pools.find((pool) => pool.family === 6);
      const options = configFrom?.options ?? requestedOptions;
      if (driver === 'overlay' && /^(?:true|1)$/i.test(options.encrypted ?? '')) {
        throw new ImageEngineError(501, 'Encrypted overlay networks are not available');
      }
      const bridgeName = configOnly ? '' : driver === 'overlay'
        ? 'dtsov' + id.slice(0, 8)
        : options['com.docker.network.bridge.name'] ?? 'dtsn' + id.slice(0, 8);
      if (!configOnly && !/^[A-Za-z0-9_.-]{1,15}$/.test(bridgeName)) {throw new ImageEngineError(400, 'Bridge name must be 1 to 15 safe characters');}
      if (!configOnly && networks.some((network) => network.bridgeName === bridgeName)) {
        throw new ImageEngineError(409, 'Network bridge name is already in use: ' + bridgeName);
      }
      const vxlanId = !configOnly && driver === 'overlay' ? chooseVxlanId(networks, id) : undefined;
      const storedOptions = vxlanId === undefined ? options : {
        ...options,
        'com.docker.network.driver.overlay.vxlanid_list': String(vxlanId),
      };
      const record: NetworkRecord = {
        id,
        name,
        createdAt: new Date().toISOString(),
        driver,
        ...(vxlanId !== undefined ? { vxlanId } : {}),
        ...(vxlanId !== undefined ? { vxlanPort: swarmDataPathPort } : {}),
        scope: configOnly ? 'local' : networkScope,
        connectivityScope: configOnly ? 'local' : connectivityScope,
        ipamDriver: configFrom?.ipamDriver ?? requestedIpamDriver,
        ...(configFrom?.ipamOptions ? { ipamOptions: configFrom.ipamOptions }
          : isJsonObject(requestedIpam.Options) ? { ipamOptions: stringRecord(requestedIpam.Options) } : {}),
        ipamPools: pools,
        subnet: subnet?.subnet ?? '',
        gateway: subnet?.gateway ?? '',
        prefixLength: subnet?.prefixLength ?? 0,
        ...(subnet6 ? {
          subnet6: subnet6.subnet,
          gateway6: subnet6.gateway,
          prefixLength6: subnet6.prefixLength,
        } : {}),
        bridgeName,
        internal: configOnly ? false : booleanValue(value, 'Internal', false),
        enableIPv4,
        enableIPv6,
        attachable: configOnly ? false : booleanValue(value, 'Attachable', false),
        ingress: configOnly ? false : ingress,
        configOnly,
        ...(configFromName ? { configFrom: configFromName } : {}),
        labels: configFrom?.labels ?? stringRecord(value.Labels),
        options: storedOptions,
      };
      if (!configOnly && driver !== 'bridge' && driver !== 'overlay') {
        const addressData = (family: 4 | 6): readonly Record<string, unknown>[] => pools.filter((pool) => pool.family === family).map((pool) => ({
          AddressSpace: 'LocalDefault',
          Pool: pool.subnet,
          Gateway: pool.gateway ? pool.gateway + '/' + pool.prefixLength : '',
          AuxAddresses: pool.auxiliaryAddresses,
        }));
        if (gwAllocChecker) {
          await this.requirePluginClient().callForCapability(driver, 'networkdriver', 'NetworkDriver.GwAllocCheck', { Options: options });
        }
        await this.requirePluginClient().callForCapability(driver, 'networkdriver', 'NetworkDriver.CreateNetwork', {
          NetworkID: id,
          IPv4Data: addressData(4),
          IPv6Data: addressData(6),
          Options: options,
        });
      }
      try {await this.writeNetwork(record);}
      catch (error) {
        if (!configOnly && driver !== 'bridge' && driver !== 'overlay') {
          await this.requirePluginClient().callForCapability(driver, 'networkdriver', 'NetworkDriver.DeleteNetwork', { NetworkID: id }).catch(() => undefined);
        }
        throw error;
      }
      await this.syncBridgeIsolation();
      return { Id: id, Warning: '' };
    });
  }

  async importSwarmNetwork(value: unknown, swarmDataPathPort: number, localNodeId: string): Promise<void> {
    if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Swarm network assignment must be a JSON object');}
    const id = stringValue(value, 'Id') ?? '';
    const name = stringValue(value, 'Name') ?? '';
    const driver = stringValue(value, 'Driver') ?? '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !name || value.Scope !== 'swarm') {
      throw new ImageEngineError(400, 'Swarm network assignment has an invalid identity or scope');
    }
    if (driver !== 'bridge' && driver !== 'overlay') {
      throw new ImageEngineError(501, 'Swarm network driver ' + driver + ' is not available on this node');
    }
    if (!Number.isSafeInteger(swarmDataPathPort) || swarmDataPathPort < 1 || swarmDataPathPort > 65535) {
      throw new ImageEngineError(400, 'Swarm network data path port is invalid');
    }
    const ipam = asObject(value.IPAM);
    if (ipam.Config !== undefined && !Array.isArray(ipam.Config)) {throw new ImageEngineError(400, 'Swarm network IPAM Config must be an array');}
    const configs = Array.isArray(ipam.Config) ? ipam.Config : [];
    if (!configs.every(isJsonObject)) {throw new ImageEngineError(400, 'Swarm network IPAM Config entries must be objects');}
    const pools = configs.map((config) => parseIPAMPool(config, false));
    for (let index = 0; index < pools.length; index += 1) {
      if (pools.slice(index + 1).some((other) => ipamPoolsOverlap(pools[index]!, other))) {
        throw new ImageEngineError(400, 'Swarm network IPAM pools cannot overlap');
      }
    }
    const subnet = pools.find((pool) => pool.family === 4);
    const subnet6 = pools.find((pool) => pool.family === 6);
    const options = stringRecord(value.Options);
    const rawVxlanId = Number(options['com.docker.network.driver.overlay.vxlanid_list']);
    if (driver === 'overlay' && (!Number.isSafeInteger(rawVxlanId) || rawVxlanId < 1 || rawVxlanId > 16_777_215)) {
      throw new ImageEngineError(400, 'Swarm overlay network assignment has an invalid VXLAN ID');
    }
    const peers: SwarmNetworkPeer[] = [];
    if (Array.isArray(value.Peers)) {
      for (const peerValue of value.Peers) {
        if (!isJsonObject(peerValue)) {continue;}
        const nodeId = typeof peerValue.NodeID === 'string' ? peerValue.NodeID : '';
        const address = typeof peerValue.IP === 'string' ? peerValue.IP : '';
        if (!nodeId || isIP(address) === 0 || nodeId === localNodeId || peers.some((peer) => peer.nodeId === nodeId || peer.address === address)) {continue;}
        peers.push({ nodeId, name: typeof peerValue.Name === 'string' ? peerValue.Name : nodeId, address });
      }
    }
    const bridgeName = driver === 'overlay'
      ? 'dtsov' + id.slice(0, 8)
      : options['com.docker.network.bridge.name'] ?? 'dtsn' + id.slice(0, 8);
    const record: NetworkRecord = {
      id,
      name,
      createdAt: typeof value.Created === 'string' ? value.Created : new Date().toISOString(),
      driver,
      ...(driver === 'overlay' ? { vxlanId: rawVxlanId, vxlanPort: swarmDataPathPort } : {}),
      scope: 'swarm',
      connectivityScope: driver === 'overlay' ? 'global' : 'local',
      ipamDriver: stringValue(ipam, 'Driver') ?? 'default',
      ...(isJsonObject(ipam.Options) ? { ipamOptions: stringRecord(ipam.Options) } : {}),
      ipamPools: pools,
      subnet: subnet?.subnet ?? '',
      gateway: subnet?.gateway ?? '',
      prefixLength: subnet?.prefixLength ?? 0,
      ...(subnet6 ? { subnet6: subnet6.subnet, gateway6: subnet6.gateway, prefixLength6: subnet6.prefixLength } : {}),
      bridgeName,
      internal: value.Internal === true,
      enableIPv4: value.EnableIPv4 !== false,
      enableIPv6: value.EnableIPv6 === true,
      attachable: value.Attachable === true,
      ingress: value.Ingress === true,
      configOnly: false,
      peers,
      reservedAddresses: Array.isArray(value.ReservedAddresses)
        ? [...new Set(value.ReservedAddresses.filter((address): address is string => typeof address === 'string' && isIP(address) !== 0))].sort()
        : [],
      routingTargets: normalizeSwarmNetworkRoutingTargets(value.RoutingTargets),
      labels: stringRecord(value.Labels),
      options,
    };
    if (!/^[A-Za-z0-9_.-]{1,15}$/.test(bridgeName)) {throw new ImageEngineError(400, 'Swarm network bridge name is invalid');}
    let importedNetwork = record;
    await this.withWriteLock(async () => {
      const networks = await this.networkRecords();
      const activeNetworks = networks.filter((network) => !network.configOnly && network.id !== id);
      if (pools.some((pool) => activeNetworks.some((network) => networkIPAMPools(network).some((other) => ipamPoolsOverlap(pool, other))))) {
        throw new ImageEngineError(409, 'Swarm network IPAM subnet overlaps an existing network');
      }
      const current = networks.find((network) => network.id === id);
      if (current) {
        if (current.name !== name || current.driver !== driver) {throw new ImageEngineError(409, 'Swarm network identity conflicts with a local network');}
        const reservedAddresses = record.reservedAddresses ?? [];
        const routingTargets = record.routingTargets ?? [];
        if (!isDeepStrictEqual(networkIPAMPools(current), pools)
          || !isDeepStrictEqual(current.peers ?? [], peers)
          || !isDeepStrictEqual(current.reservedAddresses ?? [], reservedAddresses)
          || !isDeepStrictEqual(current.routingTargets ?? [], routingTargets)) {
          importedNetwork = {
            ...current,
            ipamPools: pools,
            subnet: subnet?.subnet ?? '',
            gateway: subnet?.gateway ?? '',
            prefixLength: subnet?.prefixLength ?? 0,
            subnet6: subnet6?.subnet ?? '',
            gateway6: subnet6?.gateway ?? '',
            prefixLength6: subnet6?.prefixLength ?? 0,
            peers,
            reservedAddresses,
            routingTargets,
          };
          await this.writeNetwork(importedNetwork);
          if (driver === 'overlay' && !isDeepStrictEqual(current.peers ?? [], peers)) {await this.syncOverlayPeers(current, peers);}
        } else {
          importedNetwork = current;
        }
        return;
      }
      if (networks.some((network) => network.name === name)) {throw new ImageEngineError(409, 'Swarm network name conflicts with a local network: ' + name);}
      await this.writeNetwork(record);
    });
    await this.syncSwarmNetworkRoutes();
  }

  private async syncOverlayPeers(network: NetworkRecord, peers: readonly SwarmNetworkPeer[]): Promise<void> {
    if (network.driver !== 'overlay' || network.vxlanId === undefined || isRootless()) {return;}
    const vxlanName = overlayVxlanInterfaceName(network.id);
    const interfaceState = await runNetworkCommand('ip', ['link', 'show', 'dev', vxlanName], true);
    if (interfaceState.code !== 0) {return;}
    const current = await runNetworkCommand('bridge', ['fdb', 'show', 'dev', vxlanName], true);
    const present = (address: string): boolean => current.stdout.split('\n').some((line) => line.includes('dst ' + address));
    const nextAddresses = new Set(peers.map((peer) => peer.address));
    for (const peer of network.peers ?? []) {
      if (nextAddresses.has(peer.address)) {continue;}
      await runQuietly('bridge', ['fdb', 'del', '00:00:00:00:00:00', 'dev', vxlanName, 'dst', peer.address, 'port', String(network.vxlanPort ?? 4789), 'self']);
    }
    for (const peer of peers) {
      if (present(peer.address)) {continue;}
      await runQuietly('bridge', ['fdb', 'append', '00:00:00:00:00:00', 'dev', vxlanName, 'dst', peer.address, 'port', String(network.vxlanPort ?? 4789), 'self', 'static']);
    }
  }

  private async syncSwarmNetworkRoutes(): Promise<void> {
    const networks = (await this.networkRecords()).filter((network) => network.scope === 'swarm');
    const namespace = isRootless() ? await this.rootlessNamespaces.current() : undefined;
    // Without root the namespace exists as soon as a container uses it.
    if (isRootless() && !namespace) {return;}
    const fingerprint = JSON.stringify([namespace?.pid, networks.map((network) => ({
      id: network.id,
      driver: network.driver,
      bridgeName: network.bridgeName,
      gateway: network.gateway,
      gateway6: network.gateway6,
      subnet: network.subnet,
      subnet6: network.subnet6,
      ipamPools: networkIPAMPools(network),
      targets: network.routingTargets ?? [],
    }))]);
    if (fingerprint === this.swarmRouteFingerprint) {
      await this.syncBridgeIsolation();
      return;
    }

    const routable = networks.filter((network) => (network.driver === 'bridge' || network.driver === 'overlay')
      && (network.routingTargets?.length ?? 0) > 0);
    for (const network of routable) {
      await ensureSwarmNetworkBridge(networkRecordEndpoint(network), namespace);
    }
    await this.syncSwarmNetworkRules(networks, namespace?.pid);
    this.swarmRouteFingerprint = fingerprint;
    await this.syncBridgeIsolation();
  }

  private async syncBridgeIsolation(): Promise<void> {
    if (isRootless()) {return;}
    const networks = (await this.networkRecords()).filter((network) =>
      !network.configOnly && (network.driver === 'bridge' || network.driver === 'overlay') && Boolean(network.bridgeName));
    for (const family of [4, 6] as const) {
      const bridges = [...new Set(networks
        .filter((network) => networkIPAMPools(network).some((pool) => pool.family === family))
        .map((network) => network.bridgeName))];
      const command = family === 4 ? 'iptables' : 'ip6tables';
      await runQuietly(command, ['-t', 'filter', '-N', 'DTS-NET-ISO']);
      await runQuietly(command, ['-t', 'filter', '-F', 'DTS-NET-ISO']);
      await runQuietly(command, ['-t', 'filter', '-A', 'DTS-NET-ISO', '-m', 'conntrack', '--ctstate', 'DNAT', '-j', 'RETURN']);
      for (const source of bridges) {
        for (const destination of bridges) {
          if (source === destination) {continue;}
          await runQuietly(command, ['-t', 'filter', '-A', 'DTS-NET-ISO', '-i', source, '-o', destination, '-j', 'DROP']);
        }
      }
      await runQuietly(command, ['-t', 'filter', '-D', 'FORWARD', '-j', 'DTS-NET-ISO']);
      await runQuietly(command, ['-t', 'filter', '-I', 'FORWARD', '1', '-j', 'DTS-NET-ISO']);
    }
  }

  private async syncSwarmNetworkAddresses(
    network: NetworkRecord,
    activeIPv4: ReadonlySet<string>,
    activeIPv6: ReadonlySet<string>,
    namespacePid?: number,
  ): Promise<void> {
    const pools = networkIPAMPools(network);
    const gateways4 = new Set(pools.filter((pool) => pool.family === 4).map((pool) => pool.gateway).filter(Boolean));
    const gateways6 = new Set(pools.filter((pool) => pool.family === 6).map((pool) => normalizeIPAMAddress(pool.gateway)).filter(Boolean));
    const ipv4 = await runNetworkCommand(...inNetworkNamespace(namespacePid, 'ip', ['-o', '-4', 'address', 'show', 'dev', network.bridgeName, 'scope', 'global']), true).catch(() => undefined);
    for (const match of ipv4?.stdout.matchAll(/\binet\s+([0-9.]+\/\d+)/g) ?? []) {
      const cidr = match[1] ?? '';
      const address = cidr.split('/')[0] ?? '';
      if (address && !gateways4.has(address) && !activeIPv4.has(address)) {
        await runQuietly('ip', ['address', 'del', cidr, 'dev', network.bridgeName], namespacePid);
      }
    }
    const ipv6 = await runNetworkCommand(...inNetworkNamespace(namespacePid, 'ip', ['-o', '-6', 'address', 'show', 'dev', network.bridgeName, 'scope', 'global']), true).catch(() => undefined);
    for (const match of ipv6?.stdout.matchAll(/\binet6\s+([0-9a-f:]+\/\d+)/gi) ?? []) {
      const cidr = match[1] ?? '';
      const address = cidr.split('/')[0] ?? '';
      if (address && !gateways6.has(normalizeIPAMAddress(address)) && !activeIPv6.has(normalizeIPAMAddress(address))) {
        await runQuietly('ip', ['-6', 'address', 'del', cidr, 'dev', network.bridgeName], namespacePid);
      }
    }
    for (const address of activeIPv4) {
      if (pools.some((pool) => pool.family === 4 && isAddressInSubnet(address, pool.subnet))) {
        await runQuietly('ip', ['address', 'replace', address + '/32', 'dev', network.bridgeName], namespacePid);
      }
    }
    for (const address of activeIPv6) {
      if (pools.some((pool) => pool.family === 6 && isAddressInSubnet(address, pool.subnet))) {
        await runQuietly('ip', ['-6', 'address', 'replace', address + '/128', 'dev', network.bridgeName], namespacePid);
      }
    }
  }

  /** Spreads the connections to virtual addresses and published ports of services over their tasks. */
  private async syncSwarmNetworkRules(networks: readonly NetworkRecord[], namespacePid?: number): Promise<void> {
    const services: Record<4 | 6, string[][]> = { 4: [], 6: [] };
    const replies: Record<4 | 6, string[][]> = { 4: [], 6: [] };
    const backendsOfFamily: Record<4 | 6, Set<string>> = { 4: new Set(), 6: new Set() };
    for (const network of networks) {
      const pools = networkIPAMPools(network);
      const local = new Set((await this.containers.listForNetwork?.(network.id) ?? await this.containers.list())
        .flatMap((container) => networkAttachments(container.network, container.id))
        .filter((endpoint) => endpoint.networkId === network.id)
        .flatMap(endpointIPAMAddresses));
      for (const target of network.routingTargets ?? []) {
        const protocol = target.protocol?.toLowerCase() ?? '';
        const published = target.publishedPort && target.targetPort && ['tcp', 'udp', 'sctp'].includes(protocol);
        for (const family of [4, 6] as const) {
          const backends = [...new Set(target.backends ?? [])].filter((address) => isIP(address) === family);
          for (const backend of backends) {backendsOfFamily[family].add(backend);}
          const subnets = pools.filter((pool) => pool.family === family).map((pool) => pool.subnet);
          if (target.virtualIP && isIP(target.virtualIP) === family) {
            // Only the containers of a network reach its virtual addresses.
            for (const subnet of subnets) {appendSwarmDnatRules(services[family], ['-s', subnet, '-d', target.virtualIP], backends);}
          }
          // Without root the daemon itself listens on published ports.
          if (published && namespacePid === undefined) {
            appendSwarmDnatRules(services[family], ['-p', protocol, '-m', 'addrtype', '--dst-type', 'LOCAL', '-m', protocol, '--dport', String(target.publishedPort)],
              backends, target.targetPort);
          }
          // Containers on one bridge answer each other directly, past the translation of the address. The bridge must ask in their place.
          for (const backend of backends.filter((address) => local.has(address))) {
            for (const subnet of subnets) {
              replies[family].push(['-s', subnet, '-d', backend, '-o', network.bridgeName, '-m', 'conntrack', '--ctstate', 'DNAT', '-j', 'MASQUERADE']);
            }
          }
        }
      }
    }
    for (const family of [4, 6] as const) {
      if (!networks.some((network) => networkIPAMPools(network).some((pool) => pool.family === family)) && !this.swarmRuleFamilies.has(family)) {continue;}
      this.swarmRuleFamilies.add(family);
      const command = family === 4 ? 'iptables' : 'ip6tables';
      const forward = [...backendsOfFamily[family]].flatMap((backend) => [
        ['-d', backend, '-m', 'conntrack', '--ctstate', 'DNAT', '-j', 'ACCEPT'],
        ['-s', backend, '-m', 'conntrack', '--ctstate', 'DNAT', '--ctdir', 'REPLY', '-j', 'ACCEPT'],
      ]);
      const table = (name: string, chains: Readonly<Record<string, readonly (readonly string[])[]>>): string => ['*' + name,
        ...Object.keys(chains).map((chain) => ':' + chain + ' - [0:0]'),
        ...Object.entries(chains).flatMap(([chain, rules]) => [...new Set(rules.map((rule) => ['-A', chain, ...rule].join(' ')))]),
        'COMMIT', ''].join('\n');
      try {
        // All rules change at once, so that no new connection meets a missing one.
        await runNetworkCommand(...inNetworkNamespace(namespacePid, command + '-restore', ['-w', '--noflush']), false,
          table('nat', { 'DTS-SWARM-SVC': services[family], 'DTS-SWARM-MASQ': replies[family] }) + table('filter', { 'DTS-SWARM-FWD': forward }));
        for (const [name, chain, parent] of [['nat', 'DTS-SWARM-SVC', 'PREROUTING'], ['nat', 'DTS-SWARM-SVC', 'OUTPUT'],
          ['nat', 'DTS-SWARM-MASQ', 'POSTROUTING'], ['filter', 'DTS-SWARM-FWD', 'FORWARD']] as const) {
          await ensureRuleChainJump(command, name, chain, parent, namespacePid);
        }
      } catch (error) {
        console.error('Swarm services have no virtual IPv' + family + ' addresses:', error instanceof Error ? error.message : String(error));
      }
    }
    for (const network of networks) {
      const addresses = (network.routingTargets ?? []).flatMap((target) => target.virtualIP ? [target.virtualIP] : []);
      await this.syncSwarmNetworkAddresses(network, new Set(addresses.filter((address) => isIP(address) === 4)),
        new Set(addresses.filter((address) => isIP(address) === 6)), namespacePid);
    }
  }

  async removeNetwork(reference: string): Promise<void> {
    await this.withWriteLock(async () => {
      const network = await this.findNetwork(reference);
      if (network.name === 'bridge' || network.name === 'host' || network.name === 'none') {
        throw new ImageEngineError(403, network.name + ' is a pre-defined network and cannot be removed');
      }
      if (network.configOnly && (await this.networkRecords()).some((item) => item.configFrom === network.name)) {
        throw new ImageEngineError(409, 'Configuration network is in use: ' + network.name);
      }
      // A stopped container does not hold its network. It fails to start until it is connected to another one.
      const active = await this.attachedContainers(network);
      if (active.length > 0) {
        throw new ImageEngineError(403, 'error while removing network: network ' + network.name + ' has active endpoints ('
          + active.map((container) => 'name:' + JSON.stringify(container.name) + ' id:' + JSON.stringify(container.id.slice(0, 12))).join(', ') + ')');
      }
      if (!network.configOnly && network.driver !== 'bridge' && network.driver !== 'overlay') {
        await this.requirePluginClient().callForCapability(network.driver, 'networkdriver', 'NetworkDriver.DeleteNetwork', {
          NetworkID: network.id,
        });
      }
      await rm(this.recordPath(network.id), { force: true });
      await rm(join(this.recordsDirectory, network.id + '.leases.json'), { force: true });
      if (isRootless() && (network.driver === 'bridge' || network.driver === 'overlay')) {
        const namespace = await this.rootlessNamespaces.current();
        if (namespace) {await removeRootlessBridge(networkRecordEndpoint(network), namespace);}
        return;
      }
      for (const target of network.routingTargets ?? []) {
        if (target.virtualIP && isIP(target.virtualIP) === 4) {
          await runQuietly('ip', ['address', 'del', target.virtualIP + '/32', 'dev', network.bridgeName]);
        } else if (target.virtualIP && isIP(target.virtualIP) === 6) {
          await runQuietly('ip', ['-6', 'address', 'del', target.virtualIP + '/128', 'dev', network.bridgeName]);
        }
      }
      if ((network.driver === 'bridge' || network.driver === 'overlay') && !network.internal) {
        const pools = networkIPAMPools(network);
        for (const pool of pools) {
          const command = pool.family === 4 ? 'iptables' : 'ip6tables';
          await runQuietly(command, ['-t', 'nat', '-D', 'POSTROUTING', '-s', pool.subnet, '!', '-o', network.bridgeName, '-j', 'MASQUERADE']);
        }
        for (const family of [4, 6] as const) {
          if (!pools.some((pool) => pool.family === family)) {continue;}
          const command = family === 4 ? 'iptables' : 'ip6tables';
          await runQuietly(command, ['-D', 'FORWARD', '-i', network.bridgeName, '-j', 'ACCEPT']);
          await runQuietly(command, ['-D', 'FORWARD', '-o', network.bridgeName, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT']);
        }
      }
      if (network.driver === 'overlay') {
        await runQuietly('ip', ['link', 'del', overlayVxlanInterfaceName(network.id)]);
        await runQuietly('ip', ['link', 'del', network.bridgeName]);
      } else if (network.driver === 'bridge') {
        const generated = network.options['com.docker.network.bridge.name'] === undefined;
        if (generated || await isMarkedBridge(network.bridgeName)) {await runQuietly('ip', ['link', 'del', network.bridgeName]);}
      }
    });
    await this.syncSwarmNetworkRoutes();
  }

  async networkInUse(reference: string): Promise<boolean> {
    const network = await this.findNetwork(reference);
    if (network.ingress) {return true;}
    if (network.configOnly && (await this.networkRecords()).some((item) => item.configFrom === network.name)) {return true;}
    return (await this.attachedContainers(network)).length > 0;
  }

  async usesDriver(driver: string): Promise<boolean> {
    return (await this.networkRecords()).some((network) => network.driver === driver);
  }

  async leaveContainerEndpoints(containerId: string): Promise<void> {
    const container = await this.containers.get(containerId).catch(() => undefined);
    if (!container) {return;}
    const endpoints = networkAttachments(container.network, container.id);
    const defaultIPv4 = defaultNetworkAttachment(endpoints.filter((endpoint) => Boolean(endpoint.gateway)));
    const defaultIPv6 = defaultNetworkAttachment(endpoints.filter((endpoint) => Boolean(endpoint.ipv6Gateway)));
    for (const endpoint of endpoints) {
      if (!endpoint.driver || endpoint.driver === 'bridge' || endpoint.driver === 'overlay') {continue;}
      if (endpoint.endpointId === defaultIPv4?.endpointId || endpoint.endpointId === defaultIPv6?.endpointId) {
        await this.requirePluginClient().callForCapability(endpoint.driver, 'networkdriver', 'NetworkDriver.RevokeExternalConnectivity', {
          NetworkID: endpoint.networkId,
          EndpointID: endpoint.endpointId,
        }).catch((error: unknown) => {
          if (!(error instanceof ImageEngineError) || !error.message.includes('HTTP 404')) {throw error;}
        });
      }
      await this.requirePluginClient().callForCapability(endpoint.driver, 'networkdriver', 'NetworkDriver.Leave', {
        NetworkID: endpoint.networkId,
        EndpointID: endpoint.endpointId,
      });
    }
  }

  async allocateEndpoint(
    reference: string,
    interfaceName: string,
    config: unknown,
    containerConfig: JsonObject = {},
    hostConfig: JsonObject = {},
    existingPorts: ContainerNetwork['ports'] = {},
    swarmTaskReservation?: SwarmTaskNetworkReservation,
  ): Promise<ContainerNetworkEndpoint> {
    const network = await this.findNetwork(reference);
    if (network.configOnly) {throw new ImageEngineError(403, 'Cannot create an endpoint on a configuration-only network');}
    if (!isJsonObject(config)) {throw new ImageEngineError(400, 'EndpointConfig must be a JSON object');}
    const rootless = isRootless();
    if (rootless && network.driver !== 'bridge' && network.driver !== 'overlay') {
      throw new ImageEngineError(501, 'Network driver plugins require a rootful daemon');
    }
    if (network.driver !== 'bridge' && network.driver !== 'overlay' && !this.pluginClient) {
      throw new ImageEngineError(501, 'Network driver plugins are not available');
    }
    if (!/^eth(?:0|[1-9][0-9]*)$/.test(interfaceName)) {throw new ImageEngineError(400, 'Network interface name is invalid');}
    if (config.Aliases != null && (!Array.isArray(config.Aliases) || !config.Aliases.every((alias) => typeof alias === 'string'))) {
      throw new ImageEngineError(400, 'EndpointConfig.Aliases must be an array of strings');
    }
    const links = endpointLinks(config);
    const gatewayPriority = endpointGatewayPriority(config);
    const ipamConfig = asObject(config.IPAMConfig);
    const requestedAddress = stringValue(ipamConfig, 'IPv4Address') ?? '';
    const requestedAddress6 = stringValue(ipamConfig, 'IPv6Address') ?? '';
    if (requestedAddress && !network.enableIPv4) {throw new ImageEngineError(400, 'EndpointConfig IPv4Address requires an IPv4-enabled network');}
    if (requestedAddress6 && !network.enableIPv6) {throw new ImageEngineError(400, 'EndpointConfig IPv6Address requires an IPv6-enabled network');}
    const driverOptions = stringRecord(config.DriverOpts);
    const requestedMacAddress = stringValue(config, 'MacAddress') ?? '';
    if (requestedMacAddress && !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(requestedMacAddress)) {
      throw new ImageEngineError(400, 'EndpointConfig.MacAddress must be a six-byte MAC address');
    }
    const builtinDriver = network.driver === 'bridge' || network.driver === 'overlay';
    const pluginClient = builtinDriver ? undefined : this.requirePluginClient();
    const pluginSocketPath = pluginClient?.socketPathForCapability(network.driver, 'networkdriver');
    return this.withWriteLock(async () => {
      const leases = await this.readLeases(network.id);
      const currentAddresses = (await this.containers.listForNetwork?.(network.id) ?? await this.containers.list())
        .flatMap((container) => networkAttachments(container.network, container.id))
        .filter((endpoint) => endpoint.networkId === network.id)
        .flatMap(endpointIPAMAddresses);
      const pools = networkIPAMPools(network);
      const ipv4Pools = pools.filter((pool) => pool.family === 4);
      const ipv6Pools = pools.filter((pool) => pool.family === 6);
      const occupied = new Set([
        ...leases.addresses.map(normalizeIPAMAddress),
        ...currentAddresses.map(normalizeIPAMAddress),
        ...(network.reservedAddresses ?? []).map(normalizeIPAMAddress),
        ...pools.flatMap(ipamPoolAddresses),
      ]);
      const reservedIPv4 = [...new Set([...(swarmTaskReservation?.IPv4Addresses ?? []), ...(swarmTaskReservation?.IPv4Address ? [swarmTaskReservation.IPv4Address] : [])].map(normalizeIPAMAddress))];
      const reservedIPv6 = [...new Set([...(swarmTaskReservation?.IPv6Addresses ?? []), ...(swarmTaskReservation?.IPv6Address ? [swarmTaskReservation.IPv6Address] : [])].map(normalizeIPAMAddress))];
      for (const address of [...reservedIPv4, ...reservedIPv6]) {
        if (!currentAddresses.includes(address)) {occupied.delete(address);}
      }
      const occupiedBeforeAllocation = new Set(occupied);
      const ipv4Addresses = allocateAddressesFromPools(ipv4Pools, requestedAddress, occupied, 4, network.name, reservedIPv4);
      const ipv6Addresses = allocateAddressesFromPools(ipv6Pools, requestedAddress6, occupied, 6, network.name, reservedIPv6);
      const ipamAddresses: ContainerNetworkIPAMAddress[] = [...ipv4Addresses, ...ipv6Addresses];
      const primaryIPv4 = ipv4Addresses.find((assigned) => requestedAddress && assigned.address === normalizeIPAMAddress(requestedAddress)) ?? ipv4Addresses[0];
      const primaryIPv6 = ipv6Addresses.find((assigned) => requestedAddress6 && assigned.address === normalizeIPAMAddress(requestedAddress6)) ?? ipv6Addresses[0];
      const address = primaryIPv4?.address ?? '';
      const address6 = primaryIPv6?.address ?? '';
      const allocatedAddresses = ipamAddresses.map((assigned) => assigned.address);
      await this.writeLeases(network.id, { addresses: [...occupied] });
      const macAddress = requestedMacAddress || (address ? macAddressFromIPv4(address) : macAddressFromIPv6(address6));
      const endpoint: ContainerNetworkEndpoint = {
        endpointId: randomBytes(32).toString('hex'),
        interfaceName,
        ...(network.driver === 'overlay' ? {
          driver: 'overlay',
          vxlanId: network.vxlanId,
          vxlanPort: network.vxlanPort ?? 4789,
          peers: network.peers ?? [],
        } : {}),
        aliases: stringArray(config, 'Aliases'),
        links,
        gatewayPriority,
        networkName: network.name,
        internal: network.internal,
        ipAddress: address,
        ipv6Address: address6,
        gateway: primaryIPv4?.gateway ?? network.gateway,
        ipv6Gateway: primaryIPv6?.gateway ?? network.gateway6 ?? '',
        prefixLength: primaryIPv4?.prefixLength ?? network.prefixLength,
        ipv6PrefixLength: primaryIPv6?.prefixLength ?? network.prefixLength6 ?? 0,
        networkId: network.id,
        macAddress,
        bridgeName: network.bridgeName,
        subnet: primaryIPv4?.subnet ?? network.subnet,
        ipv6Subnet: primaryIPv6?.subnet ?? network.subnet6 ?? '',
        ipamPools: pools,
        ipamAddresses,
        rootless,
        ports: {},
        ...(isJsonObject(config.DriverOpts) ? { driverOptions } : {}),
        ...(isJsonObject(config.IPAMConfig) ? { ipamConfig: config.IPAMConfig } : {}),
      };
      if (builtinDriver) {return endpoint;}
      try {
        const response = await pluginClient!.callForCapability(network.driver, 'networkdriver', 'NetworkDriver.CreateEndpoint', {
          NetworkID: network.id,
          EndpointID: endpoint.endpointId,
          Options: driverOptions,
          Interface: {
            Address: address ? address + '/' + (ipv4Addresses[0]?.prefixLength ?? network.prefixLength) : '',
            AddressIPv6: address6 ? address6 + '/' + (ipv6Addresses[0]?.prefixLength ?? network.prefixLength6 ?? 0) : '',
            MacAddress: macAddress,
          },
        });
        const returnedInterface = asObject(response.Interface);
        if (['Address', 'AddressIPv6', 'MacAddress'].some((field) => stringValue(returnedInterface, field))) {
          throw new ImageEngineError(502, 'NetworkDriver.CreateEndpoint must return an empty Interface when the Engine supplied one');
        }
      } catch (error) {
        await pluginClient!.callForCapability(network.driver, 'networkdriver', 'NetworkDriver.DeleteEndpoint', {
          NetworkID: network.id,
          EndpointID: endpoint.endpointId,
        }).catch(() => undefined);
        if (allocatedAddresses.length > 0) {
          await this.writeLeases(network.id, { addresses: [...occupiedBeforeAllocation] }).catch(() => undefined);
        }
        throw error;
      }
      return { ...endpoint, driver: network.driver, pluginSocketPath: pluginSocketPath!, driverOptions };
    });
  }

  async releaseEndpoint(endpoint: ContainerNetworkEndpoint): Promise<void> {
    if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {
      await this.requirePluginClient().callForCapability(endpoint.driver, 'networkdriver', 'NetworkDriver.DeleteEndpoint', {
        NetworkID: endpoint.networkId,
        EndpointID: endpoint.endpointId,
      });
    }
    const addresses = new Set(endpointIPAMAddresses(endpoint));
    if ((endpoint.rootless && !endpoint.bridgeName) || addresses.size === 0) {return;}
    await this.withWriteLock(async () => {
      const leases = await this.readLeases(endpoint.networkId);
      await this.writeLeases(endpoint.networkId, { addresses: leases.addresses.filter((address) => !addresses.has(address)) });
    });
  }

  async allocate(
    id: string,
    config: JsonObject,
    hostConfig: JsonObject,
    networkingConfig: JsonObject,
    allowNonAttachableSwarmNetworks = false,
    swarmTaskNetworkReservations: Readonly<Record<string, SwarmTaskNetworkReservation>> = {},
  ): Promise<ContainerNetwork> {
    const endpointConfigs = asObject(networkingConfig.EndpointsConfig);
    const endpointNames = Object.keys(endpointConfigs);
    const requested = stringValue(hostConfig, 'NetworkMode') || (booleanValue(config, 'NetworkDisabled', false) ? 'none' : 'bridge');
    if (requested === 'host') {
      if (endpointNames.length > 0) {throw new ImageEngineError(400, 'Network endpoints cannot be configured with host networking');}
      return emptyNetwork('host');
    }
    if (requested === 'none') {
      if (endpointNames.length > 0) {throw new ImageEngineError(400, 'Network endpoints cannot be configured with disabled networking');}
      return emptyNetwork('none');
    }
    // The network of the other container is looked up at each start.
    if (requested.startsWith('container:')) {return emptyNetwork('container');}
    const endpointReferences = endpointNames.length > 0 ? [...endpointNames] : [requested === 'bridge' || requested === 'default' ? 'bridge' : requested];
    if (requested !== 'bridge' && requested !== 'default' && !endpointReferences.includes(requested)) {
      endpointReferences.unshift(requested);
    }
    for (const reference of endpointReferences) {
      const rawConfig = endpointConfigs[reference];
      if (rawConfig !== undefined && !isJsonObject(rawConfig)) {
        throw new ImageEngineError(400, 'EndpointConfig for ' + reference + ' must be a JSON object');
      }
    }
    const configs = endpointReferences.map((reference) => ({
      reference: reference === 'default' ? 'bridge' : reference,
      config: asObject(endpointConfigs[reference]),
    }));
    configs.sort((left, right) => endpointGatewayPriority(right.config) - endpointGatewayPriority(left.config)
      || (left.reference < right.reference ? -1 : left.reference > right.reference ? 1 : 0));
    const rootless = isRootless();
    for (const endpoint of configs) {
      const record = await this.findNetwork(endpoint.reference);
      if (record.configOnly) {throw new ImageEngineError(403, 'Cannot create an endpoint on a configuration-only network');}
      if (!allowNonAttachableSwarmNetworks && (record.scope === 'swarm' || record.scope === 'global') && !record.attachable) {
        throw new ImageEngineError(403, 'The swarm-scoped network is not attachable: ' + record.name);
      }
      if (record.driver !== 'bridge' && record.driver !== 'overlay') {
        if (rootless) {throw new ImageEngineError(501, 'Network driver plugins require a rootful daemon');}
        if (!this.pluginClient) {throw new ImageEngineError(501, 'Network driver plugins are not available');}
      }
    }
    const portBindings = await normalizePortBindings(config, hostConfig);
    const allocated: ContainerNetworkEndpoint[] = [];
    try {
      for (const [index, item] of configs.entries()) {
        const network = await this.findNetwork(item.reference);
        allocated.push(await this.allocateEndpoint(
          item.reference,
          'eth' + index,
          item.config,
          {},
          {},
          {},
          swarmTaskNetworkReservations[network.id],
        ));
      }
    } catch (error) {
      await Promise.all(allocated.map((endpoint) => this.releaseEndpoint(endpoint).catch(() => undefined)));
      throw error;
    }
    const [primary, ...secondaryEndpoints] = allocated;
    if (!primary) {throw new ImageEngineError(500, 'No network endpoint was allocated');}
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
      namespacePath: '',
      ports: portBindings,
      secondaryEndpoints,
    };
  }

  async release(network: ContainerNetwork): Promise<void> {
    const attachments = networkAttachments(network, '');
    if (attachments.length === 0) {return;}
    for (const endpoint of attachments) {
      if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {
        await this.requirePluginClient().callForCapability(endpoint.driver, 'networkdriver', 'NetworkDriver.DeleteEndpoint', {
          NetworkID: endpoint.networkId,
          EndpointID: endpoint.endpointId,
        });
      }
    }
    await this.withWriteLock(async () => {
      const byNetwork = new Map<string, Set<string>>();
      for (const endpoint of attachments) {
        if (endpoint.rootless && !endpoint.bridgeName) {continue;}
        const addresses = byNetwork.get(endpoint.networkId) ?? new Set<string>();
        for (const address of endpointIPAMAddresses(endpoint)) {addresses.add(address);}
        if (addresses.size === 0) {continue;}
        byNetwork.set(endpoint.networkId, addresses);
      }
      for (const [networkId, addresses] of byNetwork) {
        const leases = await this.readLeases(networkId);
        await this.writeLeases(networkId, { addresses: leases.addresses.filter((address) => !addresses.has(address)) });
      }
    });
  }

  async cleanupHostResources(id: string): Promise<void> {
    const container = await this.containers.get(id).catch(() => undefined);
    if (!container) {return;}
    if (container.network.mode !== 'bridge') {return;}
    if (container.network.rootless) {
      const pidPath = join(this.containers.dataRoot, 'containers', 'runtime-files', id, 'slirp.pid');
      if (container.network.rootlessNamespace) {
        const namespace = container.network.rootlessNamespace;
        for (const endpoint of networkAttachments(container.network, id)) {
          await removeSharedPortBindings(endpoint, namespace, pidPath).catch(() => undefined);
          await removeInterface(hostVethName(id, endpoint.interfaceName), namespace.pid).catch(() => undefined);
        }
        return;
      }
      await stopRootlessNetwork(pidPath);
      return;
    }
    for (const endpoint of networkAttachments(container.network, id)) {
      if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {continue;}
      await removeInterface(hostVethName(id, endpoint.interfaceName));
      await removePortBindings(endpoint);
    }
  }

  private async readLeases(networkId: string): Promise<LeaseFile> {
    const path = networkId === DEFAULT_BRIDGE_ID ? this.leasePath : join(this.recordsDirectory, networkId + '.leases.json');
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8')) as unknown;
      if (isJsonObject(parsed) && Array.isArray(parsed.addresses)
        && parsed.addresses.every((address) => typeof address === 'string')) {
        return { addresses: parsed.addresses };
      }
    } catch (error) {
      if (!isMissingFile(error)) {throw error;}
    }
    return { addresses: [] };
  }

  private async writeLeases(networkId: string, value: LeaseFile): Promise<void> {
    const path = networkId === DEFAULT_BRIDGE_ID ? this.leasePath : join(this.recordsDirectory, networkId + '.leases.json');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporaryPath = path + '.tmp-' + process.pid + '-' + randomUUID();
    try {
      await writeFile(temporaryPath, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }

  private async networkRecords(): Promise<readonly NetworkRecord[]> {
    const records: NetworkRecord[] = [...builtinNetworks(this.ipv6, this.startedAt)];
    let entries;
    try {entries = await readdir(this.recordsDirectory, { withFileTypes: true });}
    catch (error) {if (isMissingFile(error)) {return records;} throw error;}
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.leases.json')) {continue;}
      const value: unknown = JSON.parse(await readFile(join(this.recordsDirectory, entry.name), 'utf8')) as unknown;
      if (isNetworkRecord(value)) {records.push(value);}
    }
    return records.sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Returns the endpoints of a container in networks that were removed. */
  async missingEndpoints(container: StoredContainer): Promise<readonly ContainerNetworkEndpoint[]> {
    if (container.network.mode !== 'bridge') {return [];}
    const known = new Set((await this.networkRecords()).map((network) => network.id));
    return networkAttachments(container.network, container.id)
      .filter((endpoint) => endpoint.networkName !== 'bridge' && !known.has(endpoint.networkId));
  }

  private async findNetwork(reference: string): Promise<NetworkRecord> {
    const networks = await this.networkRecords();
    const exact = networks.find((network) => network.id === reference || publicNetworkId(network.id) === reference)
      ?? networks.find((network) => network.name === reference);
    if (exact) {return exact;}
    const matches = reference ? networks.filter((network) => publicNetworkId(network.id).startsWith(reference)) : [];
    if (matches.length === 1) {return matches[0]!;}
    if (matches.length > 1) {
      throw new ImageEngineError(400, 'network ' + reference + ' is ambiguous (' + matches.length + ' matches found based on ID prefix)');
    }
    throw new ImageEngineError(404, 'network ' + reference + ' not found');
  }

  private requirePluginClient(): NetworkPluginClient {
    if (!this.pluginClient) {throw new ImageEngineError(501, 'Network driver plugins are not available');}
    return this.pluginClient;
  }

  private recordPath(id: string): string {
    return join(this.recordsDirectory, id + '.json');
  }

  private async writeNetwork(record: NetworkRecord): Promise<void> {
    const path = this.recordPath(record.id);
    const temporaryPath = path + '.tmp-' + process.pid + '-' + randomUUID();
    await mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporaryPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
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

function allocateAddressesFromPools(
  pools: readonly NetworkIPAMPool[],
  requested: string,
  occupied: Set<string>,
  family: 4 | 6,
  networkName: string,
  reservedAddresses: readonly string[] = [],
): ContainerNetworkIPAMAddress[] {
  if (requested && isIP(requested) !== family) {
    throw new ImageEngineError(400, 'EndpointConfig.IPAMConfig.IPv' + family + 'Address must be an IPv' + family + ' address');
  }
  const normalizedRequested = requested ? normalizeIPAMAddress(requested) : '';
  if (normalizedRequested && !pools.some((pool) => isAddressInSubnet(normalizedRequested, pool.subnet))) {
    throw new ImageEngineError(400, 'invalid config for network ' + networkName
      + ': invalid endpoint settings:\nno configured subnet contains IP address ' + requested);
  }
  const preferred = [...new Set([normalizedRequested, ...reservedAddresses.map(normalizeIPAMAddress)].filter(Boolean))];
  return pools.map((pool) => {
    const requestedForPool = preferred.find((address) => isAddressInSubnet(address, pool.subnet));
    const address = requestedForPool
      ? validateRequestedPoolAddress(pool, requestedForPool, occupied)
      : nextPoolAddress(pool, occupied);
    occupied.add(address);
    return { family, address, subnet: pool.subnet, gateway: pool.gateway, prefixLength: pool.prefixLength };
  });
}

function validateRequestedPoolAddress(pool: NetworkIPAMPool, address: string, occupied: ReadonlySet<string>): string {
  if (!isAddressInSubnet(address, pool.subnet)) {
    throw new ImageEngineError(400, 'Requested IP address must be inside the network subnet');
  }
  if (pool.family === 4) {
    const parsed = parseSubnet(pool.subnet);
    const candidate = ipToNumber(address);
    const networkAddress = ipToNumber(parsed.networkAddress);
    const broadcastAddress = networkAddress + (2 ** (32 - pool.prefixLength)) - 1;
    if (candidate <= networkAddress || candidate >= broadcastAddress) {
      throw new ImageEngineError(400, 'Requested IPv4 address must be usable inside the network subnet');
    }
  } else {
    const parsed = parseSubnet6(pool.subnet);
    const candidate = ipv6ToNumber(address);
    const networkAddress = ipv6ToNumber(parsed.networkAddress);
    const lastAddress = networkAddress + ((1n << BigInt(128 - pool.prefixLength)) - 1n);
    if (candidate < networkAddress || candidate > lastAddress || (candidate === networkAddress && pool.prefixLength !== 127)) {
      throw new ImageEngineError(400, 'Requested IPv6 address must be usable inside the network subnet');
    }
  }
  if (ipamPoolAddresses(pool).some((reserved) => normalizeIPAMAddress(reserved) === address)) {
    throw new ImageEngineError(400, 'Requested address is reserved by the network IPAM configuration: ' + address);
  }
  if (occupied.has(address)) {throw new ImageEngineError(409, 'Requested IP address is already in use: ' + address);}
  return address;
}

function nextPoolAddress(pool: NetworkIPAMPool, occupied: ReadonlySet<string>): string {
  const range = pool.ipRange ?? pool.subnet;
  if (pool.family === 4) {
    const parsed = parseIPAMCidr(range, 4);
    const first = ipToNumber(parsed.networkAddress);
    const last = first + (2 ** (32 - parsed.prefixLength)) - 1;
    const firstOffset = parsed.prefixLength <= 30 ? 1 : 0;
    const lastUsable = parsed.prefixLength <= 30 ? last - 1 : last;
    for (let step = 0; step <= occupied.size + 2; step += 1) {
      const candidate = first + firstOffset + step;
      if (candidate > lastUsable) {break;}
      const address = numberToIp(candidate);
      if (!occupied.has(address)) {return address;}
    }
  } else {
    const parsed = parseIPAMCidr(range, 6);
    const first = ipv6ToNumber(parsed.networkAddress);
    const last = first + ((1n << BigInt(128 - parsed.prefixLength)) - 1n);
    const firstOffset = parsed.prefixLength >= 127 ? 0n : 1n;
    for (let step = 0n; step <= BigInt(occupied.size + 2); step += 1n) {
      const candidate = first + firstOffset + step;
      if (candidate > last) {break;}
      const address = numberToIPv6(candidate);
      if (!occupied.has(address)) {return address;}
    }
  }
  throw new ImageEngineError(507, 'IPAM pool has no free IPv' + pool.family + ' addresses');
}

function normalizeIPAMAddress(address: string): string {
  return isIP(address) === 6 ? numberToIPv6(ipv6ToNumber(address)) : address;
}

function endpointIPAMAddresses(endpoint: ContainerNetworkEndpoint): string[] {
  if (endpoint.ipamAddresses) {return endpoint.ipamAddresses.map((assigned) => assigned.address);}
  return [endpoint.ipAddress, endpoint.ipv6Address ?? ''].filter(Boolean);
}

function endpointGatewayPriority(config: JsonObject): number {
  const value = config.GwPriority;
  if (value === undefined) {return 0;}
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ImageEngineError(400, 'EndpointConfig.GwPriority must be an integer');
  }
  return value;
}

function parseIPAMPool(value: JsonObject, configOnly: boolean): NetworkIPAMPool {
  const subnetValue = stringValue(value, 'Subnet') ?? '';
  const family = isIP(subnetValue.split('/')[0] ?? '') as 4 | 6;
  if ((family !== 4 && family !== 6) || !subnetValue.includes('/')) {
    throw new ImageEngineError(400, 'IPAM subnet must use an IPv4 or IPv6 CIDR');
  }
  const gatewayValue = stringValue(value, 'Gateway') || undefined;
  const parsed = family === 4 ? parseSubnet(subnetValue, gatewayValue) : parseSubnet6(subnetValue, gatewayValue);
  const subnet = parsed.subnet;
  const requestedAddress = subnetValue.split('/')[0]!;
  if (normalizeIPAMAddress(requestedAddress) !== normalizeIPAMAddress(parsed.networkAddress)) {
    throw new ImageEngineError(400, 'invalid subnet ' + subnetValue + ': it should be ' + subnet);
  }
  const ipRangeValue = stringValue(value, 'IPRange');
  let ipRange: string | undefined;
  let ipRangePrefixLength: number | undefined;
  if (value.IPRange !== undefined && typeof value.IPRange !== 'string') {
    throw new ImageEngineError(400, 'IPAM IPRange must be a CIDR string');
  }
  if (ipRangeValue) {
    const rangeAddress = ipRangeValue.split('/')[0] ?? '';
    if (isIP(rangeAddress) !== family) {throw new ImageEngineError(400, 'IPAM IPRange must use the same address family as Subnet');}
    const range = parseIPAMCidr(ipRangeValue, family);
    if (!subnetContainsSubnet(subnet, range.subnet, family)) {
      throw new ImageEngineError(400, 'IPAM IPRange must be contained within Subnet');
    }
    ipRange = range.subnet;
    ipRangePrefixLength = range.prefixLength;
  }
  const rawAuxiliaryAddresses = value.AuxiliaryAddresses;
  if (rawAuxiliaryAddresses !== undefined && !isJsonObject(rawAuxiliaryAddresses)) {
    throw new ImageEngineError(400, 'IPAM AuxiliaryAddresses must be an object');
  }
  const auxiliaryAddresses: Record<string, string> = {};
  for (const [name, rawAddress] of Object.entries(asObject(rawAuxiliaryAddresses))) {
    if (typeof rawAddress !== 'string' || isIP(rawAddress) !== family || !isAddressInSubnet(rawAddress, subnet)) {
      throw new ImageEngineError(400, 'IPAM auxiliary addresses must be addresses inside their subnet');
    }
    auxiliaryAddresses[name] = family === 6 ? numberToIPv6(ipv6ToNumber(rawAddress)) : rawAddress;
  }
  if (gatewayValue && Object.values(auxiliaryAddresses).some((address) => normalizeIPAMAddress(address) === normalizeIPAMAddress(parsed.gateway))) {
    throw new ImageEngineError(400, 'IPAM gateway cannot also be an auxiliary address');
  }
  const gateway = configOnly && gatewayValue === undefined
    ? ''
    : gatewayValue ? parsed.gateway : chooseIPAMGateway(subnet, family, Object.values(auxiliaryAddresses));
  return {
    family,
    subnet,
    gateway,
    prefixLength: parsed.prefixLength,
    ...(ipRange && ipRangePrefixLength !== undefined ? { ipRange, ipRangePrefixLength } : {}),
    auxiliaryAddresses,
  };
}

function materializeIPAMPool(pool: NetworkIPAMPool, configOnly: boolean): NetworkIPAMPool {
  if (configOnly) {return pool;}
  const parsed = pool.family === 4 ? parseSubnet(pool.subnet, pool.gateway || undefined) : parseSubnet6(pool.subnet, pool.gateway || undefined);
  const gateway = pool.gateway || chooseIPAMGateway(parsed.subnet, pool.family, Object.values(pool.auxiliaryAddresses));
  if (Object.values(pool.auxiliaryAddresses).some((address) => normalizeIPAMAddress(address) === normalizeIPAMAddress(gateway))) {
    throw new ImageEngineError(400, 'IPAM gateway cannot also be an auxiliary address');
  }
  return { ...pool, subnet: parsed.subnet, gateway, prefixLength: parsed.prefixLength };
}

function chooseIPAMGateway(subnet: string, family: 4 | 6, auxiliaryAddresses: readonly string[]): string {
  const unavailable = new Set(auxiliaryAddresses.map(normalizeIPAMAddress));
  if (family === 4) {
    const parsed = parseSubnet(subnet);
    const first = ipToNumber(parsed.networkAddress);
    const last = first + (2 ** (32 - parsed.prefixLength)) - 1;
    for (let candidate = first + 1; candidate < last; candidate += 1) {
      const address = numberToIp(candidate);
      if (!unavailable.has(address)) {return address;}
    }
  } else {
    const parsed = parseSubnet6(subnet);
    const first = ipv6ToNumber(parsed.networkAddress);
    const last = first + ((1n << BigInt(128 - parsed.prefixLength)) - 1n);
    if (!unavailable.has(normalizeIPAMAddress(parsed.gateway))) {return parsed.gateway;}
    const firstOffset = parsed.prefixLength === 127 ? 0n : 1n;
    for (let step = 0n; first + firstOffset + step <= last; step += 1n) {
      const address = numberToIPv6(first + firstOffset + step);
      if (!unavailable.has(address)) {return address;}
    }
  }
  throw new ImageEngineError(400, 'IPAM subnet has no available gateway address');
}

function ipamPoolConfig(pool: NetworkIPAMPool): JsonObject {
  return {
    Subnet: pool.subnet,
    ...(pool.ipRange ? { IPRange: pool.ipRange } : {}),
    ...(pool.gateway ? { Gateway: pool.gateway } : {}),
    ...(Object.keys(pool.auxiliaryAddresses).length > 0 ? { AuxiliaryAddresses: pool.auxiliaryAddresses } : {}),
  };
}

function networkIPAMPools(network: NetworkRecord): readonly NetworkIPAMPool[] {
  if (network.ipamPools) {return network.ipamPools;}
  return [
    ...(network.subnet ? [{ family: 4 as const, subnet: network.subnet, gateway: network.gateway, prefixLength: network.prefixLength, auxiliaryAddresses: {} }] : []),
    ...(network.subnet6 ? [{ family: 6 as const, subnet: network.subnet6, gateway: network.gateway6 ?? '', prefixLength: network.prefixLength6 ?? 0, auxiliaryAddresses: {} }] : []),
  ];
}

function subnetContainsSubnet(parent: string, child: string, family: 4 | 6): boolean {
  const parentParsed = parseIPAMCidr(parent, family);
  const childParsed = parseIPAMCidr(child, family);
  if (family === 4) {
    const parentStart = ipToNumber(parentParsed.networkAddress);
    const childStart = ipToNumber(childParsed.networkAddress);
    const parentEnd = parentStart + (2 ** (32 - parentParsed.prefixLength)) - 1;
    const childEnd = childStart + (2 ** (32 - childParsed.prefixLength)) - 1;
    return childStart >= parentStart && childEnd <= parentEnd;
  }
  const parentStart = ipv6ToNumber(parentParsed.networkAddress);
  const childStart = ipv6ToNumber(childParsed.networkAddress);
  const parentEnd = parentStart + ((1n << BigInt(128 - parentParsed.prefixLength)) - 1n);
  const childEnd = childStart + ((1n << BigInt(128 - childParsed.prefixLength)) - 1n);
  return childStart >= parentStart && childEnd <= parentEnd;
}

function ipamPoolsOverlap(left: NetworkIPAMPool, right: NetworkIPAMPool): boolean {
  if (left.family !== right.family) {return false;}
  return left.family === 4
    ? subnetsOverlap(parseSubnet(left.subnet), parseSubnet(right.subnet))
    : subnetsOverlap6(parseSubnet6(left.subnet), parseSubnet6(right.subnet));
}

function ipamPoolAddresses(pool: NetworkIPAMPool): readonly string[] {
  return [pool.gateway, ...Object.values(pool.auxiliaryAddresses)].filter(Boolean);
}


function chooseSubnet(networks: readonly NetworkRecord[]): Readonly<{ subnet: string; gateway: string; prefixLength: number; networkAddress: string }> {
  for (let third = 0; third <= 255; third += 1) {
    const candidate = '172.20.' + third + '.0/24';
    const parsed = parseSubnet(candidate);
    if (!networks.some((network) => networkIPAMPools(network).some((pool) => pool.family === 4 && ipamPoolsOverlap(
      { ...pool, family: 4 }, { family: 4, subnet: parsed.subnet, gateway: parsed.gateway, prefixLength: parsed.prefixLength, auxiliaryAddresses: {} },
    )))) {return parsed;}
  }
  throw new ImageEngineError(507, 'No automatic bridge subnet is available');
}

/** The networks that connect a rootless container to the outside. */
const ROOTLESS_TRANSPORT = {
  4: { family: 4, subnet: '10.0.2.0/24', gateway: '', prefixLength: 24, auxiliaryAddresses: {} },
  6: { family: 6, subnet: 'fd00::/64', gateway: '', prefixLength: 64, auxiliaryAddresses: {} },
} as const;

/** All nodes use the network, so its addresses come from the pools of the swarm. The first subnet is for the ingress network. */
function chooseSwarmSubnet(networks: readonly NetworkRecord[], { pools, prefixLength }: SwarmAddressPools, ingress: boolean): ReturnType<typeof parseSubnet> {
  const occupied = [...networks.flatMap(networkIPAMPools).filter((pool) => pool.family === 4), ...(isRootless() ? [ROOTLESS_TRANSPORT[4]] : [])];
  let isFirst = true;
  for (const pool of pools.filter((value) => isIP(value.split('/')[0]!) === 4)) {
    const { networkAddress, prefixLength: poolLength } = parseSubnet(pool);
    for (let index = 0; index < 2 ** (prefixLength - poolLength); index += 1) {
      const candidate = parseSubnet(numberToIp(ipToNumber(networkAddress) + index * 2 ** (32 - prefixLength)) + '/' + prefixLength);
      const reserved = isFirst && !ingress;
      isFirst = false;
      if (!reserved && !occupied.some((other) => ipamPoolsOverlap(other, { ...ROOTLESS_TRANSPORT[4], ...candidate }))) {return candidate;}
    }
  }
  throw new ImageEngineError(400, 'rpc error: code = InvalidArgument desc = could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network');
}

function chooseSubnet6(networks: readonly NetworkRecord[], networkId: string): ReturnType<typeof parseSubnet6> {
  const baseId = BigInt('0x' + networkId.slice(0, 10));
  const idMask = (1n << 40n) - 1n;
  for (let offset = 0n; offset < 1024n; offset += 1n) {
    const globalId = ((baseId + offset) & idMask).toString(16).padStart(10, '0');
    const candidate = 'fd' + globalId.slice(0, 2) + ':' + globalId.slice(2, 6) + ':' + globalId.slice(6, 10) + '::/64';
    const parsed = parseSubnet6(candidate);
    if (!networks.some((network) => networkIPAMPools(network).some((pool) => pool.family === 6 && ipamPoolsOverlap(
      { ...pool, family: 6 }, { family: 6, subnet: parsed.subnet, gateway: parsed.gateway, prefixLength: parsed.prefixLength, auxiliaryAddresses: {} },
    )))) {return parsed;}
  }
  throw new ImageEngineError(507, 'No automatic IPv6 bridge subnet is available');
}

function parseSubnet(value: string, gatewayValue?: string): Readonly<{ subnet: string; gateway: string; prefixLength: number; networkAddress: string }> {
  const [addressValue, prefixValue, extra] = value.split('/');
  if (!addressValue || !prefixValue || extra !== undefined || isIP(addressValue) !== 4) {
    throw new ImageEngineError(400, 'IPAM subnet must be an IPv4 CIDR');
  }
  const prefixLength = Number(prefixValue);
  if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > 30) {throw new ImageEngineError(400, 'IPAM subnet prefix must be between 1 and 30');}
  const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
  const networkAddress = (ipToNumber(addressValue) & mask) >>> 0;
  const broadcastAddress = (networkAddress | (~mask >>> 0)) >>> 0;
  const gateway = gatewayValue ?? numberToIp(networkAddress + 1);
  if (isIP(gateway) !== 4) {throw new ImageEngineError(400, 'IPAM gateway must be an IPv4 address');}
  const gatewayAddress = ipToNumber(gateway);
  if (gatewayAddress <= networkAddress || gatewayAddress >= broadcastAddress) {
    throw new ImageEngineError(400, 'IPAM gateway must be inside the subnet and cannot use the network or broadcast address');
  }
  return { subnet: numberToIp(networkAddress) + '/' + prefixLength, gateway, prefixLength, networkAddress: numberToIp(networkAddress) };
}

function parseSubnet6(value: string, gatewayValue?: string): Readonly<{ subnet: string; gateway: string; prefixLength: number; networkAddress: string }> {
  const [addressValue, prefixValue, extra] = value.split('/');
  if (!addressValue || !prefixValue || extra !== undefined || isIP(addressValue) !== 6) {
    throw new ImageEngineError(400, 'IPAM subnet must be an IPv6 CIDR');
  }
  const prefixLength = Number(prefixValue);
  if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > 127) {
    throw new ImageEngineError(400, 'IPAM IPv6 subnet prefix must be between 1 and 127');
  }
  const hostBits = BigInt(128 - prefixLength);
  const networkAddress = (ipv6ToNumber(addressValue) >> hostBits) << hostBits;
  const lastAddress = networkAddress + ((1n << hostBits) - 1n);
  const normalizedNetworkAddress = numberToIPv6(networkAddress);
  const gateway = gatewayValue ? numberToIPv6(ipv6ToNumber(gatewayValue)) : numberToIPv6(networkAddress + 1n);
  if (isIP(gatewayValue ?? gateway) !== 6) {throw new ImageEngineError(400, 'IPAM IPv6 gateway must be an IPv6 address');}
  const gatewayAddress = ipv6ToNumber(gateway);
  const pointToPointSubnet = prefixLength === 127;
  if (gatewayAddress < networkAddress || gatewayAddress > lastAddress
    || (!pointToPointSubnet && gatewayAddress === networkAddress)) {
    throw new ImageEngineError(400, 'IPAM IPv6 gateway must be inside the subnet and cannot use its subnet-router address');
  }
  return {
    subnet: normalizedNetworkAddress + '/' + prefixLength,
    gateway,
    prefixLength,
    networkAddress: normalizedNetworkAddress,
  };
}

function parseIPAMCidr(value: string, family: 4 | 6): Readonly<{ subnet: string; prefixLength: number; networkAddress: string }> {
  const [addressValue, prefixValue, extra] = value.split('/');
  if (!addressValue || !prefixValue || extra !== undefined || isIP(addressValue) !== family) {
    throw new ImageEngineError(400, 'IPAM CIDR must use the expected address family');
  }
  const prefixLength = Number(prefixValue);
  if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > (family === 4 ? 32 : 128)) {
    throw new ImageEngineError(400, 'IPAM CIDR prefix is invalid');
  }
  if (family === 4) {
    const mask = prefixLength === 32 ? 0xffffffff : (0xffffffff << (32 - prefixLength)) >>> 0;
    const networkAddress = (ipToNumber(addressValue) & mask) >>> 0;
    const normalized = numberToIp(networkAddress);
    return { subnet: normalized + '/' + prefixLength, prefixLength, networkAddress: normalized };
  }
  const hostBits = BigInt(128 - prefixLength);
  const networkAddress = (ipv6ToNumber(addressValue) >> hostBits) << hostBits;
  const normalized = numberToIPv6(networkAddress);
  return { subnet: normalized + '/' + prefixLength, prefixLength, networkAddress: normalized };
}

function subnetsOverlap(left: ReturnType<typeof parseSubnet>, right: ReturnType<typeof parseSubnet>): boolean {
  const leftStart = ipToNumber(left.networkAddress);
  const rightStart = ipToNumber(right.networkAddress);
  const leftEnd = leftStart + (2 ** (32 - left.prefixLength)) - 1;
  const rightEnd = rightStart + (2 ** (32 - right.prefixLength)) - 1;
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

function subnetsOverlap6(left: ReturnType<typeof parseSubnet6>, right: ReturnType<typeof parseSubnet6>): boolean {
  const leftStart = ipv6ToNumber(left.networkAddress);
  const rightStart = ipv6ToNumber(right.networkAddress);
  const leftEnd = leftStart + ((1n << BigInt(128 - left.prefixLength)) - 1n);
  const rightEnd = rightStart + ((1n << BigInt(128 - right.prefixLength)) - 1n);
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

function ipv6ToNumber(value: string): bigint {
  if (isIP(value) !== 6) {throw new ImageEngineError(400, 'IPv6 address is invalid: ' + value);}
  let normalized = value.toLowerCase();
  if (normalized.includes('.')) {
    const separator = normalized.lastIndexOf(':');
    const ipv4 = normalized.slice(separator + 1);
    const ipv4Number = ipToNumber(ipv4);
    normalized = normalized.slice(0, separator) + ':' + ((ipv4Number >>> 16) & 0xffff).toString(16) + ':' + (ipv4Number & 0xffff).toString(16);
  }
  const [leftText, rightText, extra] = normalized.split('::');
  if (extra !== undefined) {throw new ImageEngineError(400, 'IPv6 address is invalid: ' + value);}
  const left = leftText ? leftText.split(':') : [];
  const right = rightText ? rightText.split(':') : [];
  const gap = 8 - left.length - right.length;
  if ((normalized.includes('::') && gap < 1) || (!normalized.includes('::') && gap !== 0)) {
    throw new ImageEngineError(400, 'IPv6 address is invalid: ' + value);
  }
  const groups = [...left, ...Array.from({ length: gap }, () => '0'), ...right];
  return groups.reduce((address, group) => (address << 16n) | BigInt(parseInt(group, 16)), 0n);
}

function numberToIPv6(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, index) => Number((value >> BigInt((7 - index) * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLength = 1;
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {index += 1; continue;}
    let end = index + 1;
    while (end < groups.length && groups[end] === 0) {end += 1;}
    if (end - index > bestLength) {bestStart = index; bestLength = end - index;}
    index = end;
  }
  if (bestStart < 0) {return groups.map((group) => group.toString(16)).join(':');}
  const left = groups.slice(0, bestStart).map((group) => group.toString(16)).join(':');
  const right = groups.slice(bestStart + bestLength).map((group) => group.toString(16)).join(':');
  return left + '::' + right;
}

function macAddressFromIPv4(address: string): string {
  const octets = address.split('.').map(Number);
  return '02:42:' + octets.map((part) => part.toString(16).padStart(2, '0')).join(':');
}

function macAddressFromIPv6(address: string): string {
  const lower = Number(ipv6ToNumber(address) & 0xffffffffn).toString(16).padStart(8, '0');
  return '02:42:' + lower.match(/.{2}/g)!.join(':');
}

function ipToNumber(value: string): number {
  return value.split('.').reduce((total, part) => ((total << 8) | Number(part)) >>> 0, 0);
}

function numberToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

/** Address of the host side of the default bridge, which `host-gateway` stands for. */
export const DEFAULT_BRIDGE_GATEWAY = '172.31.0.1';

function builtinNetworks(ipv6Enabled: boolean, createdAt: string): readonly NetworkRecord[] {
  const bridgeSubnet = parseSubnet('172.31.0.0/16', DEFAULT_BRIDGE_GATEWAY);
  const bridgeSubnet6 = ipv6Enabled
    ? parseSubnet6('fd00:dead:beef::/64')
    : undefined;
  return [
    {
      id: DEFAULT_BRIDGE_ID, name: 'bridge', createdAt, driver: 'bridge', subnet: bridgeSubnet.subnet,
      ...(bridgeSubnet6 ? { subnet6: bridgeSubnet6.subnet, gateway6: bridgeSubnet6.gateway, prefixLength6: bridgeSubnet6.prefixLength } : {}),
      gateway: bridgeSubnet.gateway, prefixLength: bridgeSubnet.prefixLength, bridgeName: 'dtsbr0', internal: false,
      enableIPv4: true, enableIPv6: Boolean(bridgeSubnet6), attachable: false, ingress: false, configOnly: false,
      labels: {}, options: { 'com.docker.network.bridge.default_bridge': 'true', 'com.docker.network.bridge.enable_icc': 'true',
        'com.docker.network.bridge.enable_ip_masquerade': 'true', 'com.docker.network.bridge.host_binding_ipv4': '0.0.0.0',
        'com.docker.network.bridge.name': 'dtsbr0', 'com.docker.network.driver.mtu': '1500' },
    },
    {
      id: 'host', name: 'host', createdAt, driver: 'host', subnet: '', gateway: '', prefixLength: 0, bridgeName: '',
      internal: false, enableIPv4: true, enableIPv6: false, attachable: false, ingress: false, configOnly: false, labels: {}, options: {},
    },
    {
      id: 'none', name: 'none', createdAt, driver: 'null', subnet: '', gateway: '', prefixLength: 0, bridgeName: '',
      internal: false, enableIPv4: true, enableIPv6: false, attachable: false, ingress: false, configOnly: false, labels: {}, options: {},
    },
  ];
}

function chooseVxlanId(networks: readonly NetworkRecord[], id: string): number {
  const used = new Set(networks.flatMap((network) => network.vxlanId === undefined ? [] : [network.vxlanId]));
  let candidate = (Number.parseInt(id.slice(0, 6), 16) % 16_777_215) + 1;
  while (used.has(candidate)) {candidate = candidate % 16_777_215 + 1;}
  return candidate;
}

function networkApiObject(network: NetworkRecord): Record<string, unknown> {
  const pools = networkIPAMPools(network);
  return {
    Name: network.name,
    Id: publicNetworkId(network.id),
    Created: network.createdAt,
    Scope: network.scope === 'global' ? 'swarm' : network.scope ?? 'local',
    Driver: network.driver,
    EnableIPv4: network.enableIPv4,
    EnableIPv6: network.enableIPv6,
    Internal: network.internal,
    Attachable: network.attachable,
    Ingress: network.ingress,
    ConfigFrom: { Network: network.configFrom ?? '' },
    ConfigOnly: network.configOnly,
    IPAM: {
      Driver: network.ipamDriver ?? 'default',
      Options: network.ipamOptions ?? null,
      Config: pools.length ? pools.map(ipamPoolConfig) : null,
    },
    Options: network.options,
    Labels: network.labels,
    ...(network.driver === 'overlay' ? { Peers: (network.peers ?? []).map((peer) => ({ Name: peer.name, IP: peer.address, NodeID: peer.nodeId })) } : {}),
  };
}

function networkMember(network: NetworkRecord, container: StoredContainer): Record<string, string> {
  const endpoint = networkAttachments(container.network, container.id).find((item) => item.networkId === network.id);
  return {
    Name: container.name,
    EndpointID: endpoint?.endpointId ?? builtinEndpointId(container),
    MacAddress: endpoint?.macAddress ?? '',
    IPv4Address: endpoint?.ipAddress ? endpoint.ipAddress + '/' + endpoint.prefixLength : '',
    IPv6Address: endpoint?.ipv6Address ? endpoint.ipv6Address + '/' + (endpoint.ipv6PrefixLength ?? 0) : '',
  };
}

/** Counts the addresses of each subnet that are taken, and those that containers can still get. */
function poolUsage(pools: readonly NetworkIPAMPool[], leases: readonly string[]): Record<string, unknown> {
  if (!pools.length) {return {};}
  return { Subnets: Object.fromEntries(pools.map((pool) => {
    const [first, last] = subnetBounds(pool.subnet, pool.family);
    const [rangeFirst, rangeLast] = subnetBounds(pool.ipRange ?? pool.subnet, pool.family);
    // The first address stands for the subnet itself, and the last one of an IPv4 subnet is for broadcasts.
    const taken = new Set([first, ...(pool.family === 4 ? [last] : []), ...[...leases, ...ipamPoolAddresses(pool)]
      .filter((address) => isIP(address) === pool.family).map((address) => addressNumber(address, pool.family))
      .filter((address) => address >= first && address <= last)]);
    const free = rangeLast - rangeFirst + 1n - BigInt([...taken].filter((address) => address >= rangeFirst && address <= rangeLast).length);
    return [pool.subnet, { IPsInUse: taken.size, DynamicIPsAvailable: jsonInteger(free < MAX_UINT64 ? free : MAX_UINT64) }];
  })) };
}

const MAX_UINT64 = (1n << 64n) - 1n;

/** JSON can hold integers that a JavaScript number cannot. */
function jsonInteger(value: bigint): unknown {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON(String(value));
}

function addressNumber(address: string, family: 4 | 6): bigint {
  return family === 4 ? BigInt(ipToNumber(address)) : ipv6ToNumber(address);
}

function subnetBounds(subnet: string, family: 4 | 6): readonly [bigint, bigint] {
  const [address = '', prefix] = subnet.split('/');
  const hostBits = BigInt((family === 4 ? 32 : 128) - Number(prefix));
  const first = (addressNumber(address, family) >> hostBits) << hostBits;
  return [first, first + (1n << hostBits) - 1n];
}

function isNetworkRecord(value: unknown): value is NetworkRecord {
  return isJsonObject(value) && typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.createdAt === 'string' && typeof value.driver === 'string' && typeof value.subnet === 'string'
    && (value.scope === undefined || value.scope === 'local' || value.scope === 'swarm' || value.scope === 'global')
    && (value.connectivityScope === undefined || value.connectivityScope === 'local' || value.connectivityScope === 'global')
    && (value.ipamDriver === undefined || typeof value.ipamDriver === 'string')
    && (value.ipamOptions === undefined || isJsonObject(value.ipamOptions))
    && (value.configFrom === undefined || typeof value.configFrom === 'string')
    && (value.vxlanId === undefined || (typeof value.vxlanId === 'number' && Number.isSafeInteger(value.vxlanId)
      && value.vxlanId > 0 && value.vxlanId <= 16_777_215))
    && (value.vxlanPort === undefined || (typeof value.vxlanPort === 'number' && Number.isSafeInteger(value.vxlanPort)
      && value.vxlanPort > 0 && value.vxlanPort <= 65535))
    && typeof value.gateway === 'string' && typeof value.prefixLength === 'number' && typeof value.bridgeName === 'string'
    && typeof value.internal === 'boolean' && typeof value.enableIPv4 === 'boolean' && typeof value.enableIPv6 === 'boolean'
    && typeof value.attachable === 'boolean' && typeof value.ingress === 'boolean' && typeof value.configOnly === 'boolean'
    && (value.subnet6 === undefined || typeof value.subnet6 === 'string')
    && (value.gateway6 === undefined || typeof value.gateway6 === 'string')
    && (value.prefixLength6 === undefined || typeof value.prefixLength6 === 'number')
    && (value.ipamPools === undefined || (Array.isArray(value.ipamPools) && value.ipamPools.every(isNetworkIPAMPool)))
    && (value.peers === undefined || (Array.isArray(value.peers) && value.peers.every((peer) => isJsonObject(peer)
      && typeof peer.nodeId === 'string' && typeof peer.name === 'string' && typeof peer.address === 'string')))
    && (value.reservedAddresses === undefined || (Array.isArray(value.reservedAddresses)
      && value.reservedAddresses.every((address) => typeof address === 'string' && isIP(address) !== 0)))
    && isJsonObject(value.labels) && isJsonObject(value.options);
}

function isNetworkIPAMPool(value: unknown): value is NetworkIPAMPool {
  return isJsonObject(value) && (value.family === 4 || value.family === 6)
    && typeof value.subnet === 'string' && typeof value.gateway === 'string'
    && typeof value.prefixLength === 'number'
    && (value.ipRange === undefined || typeof value.ipRange === 'string')
    && (value.ipRangePrefixLength === undefined || typeof value.ipRangePrefixLength === 'number')
    && isJsonObject(value.auxiliaryAddresses)
    && Object.values(value.auxiliaryAddresses).every((address) => typeof address === 'string');
}

function emptyNetwork(mode: 'host' | 'none' | 'container'): ContainerNetwork {
  return {
    mode,
    networkName: mode,
    internal: false,
    ipAddress: '',
    gateway: '',
    prefixLength: 0,
    networkId: mode,
    macAddress: '',
    bridgeName: '',
    subnet: '',
    rootless: false,
    namespacePath: '',
    ports: {},
  };
}

function asObject(value: unknown): JsonObject {
  return isJsonObject(value) ? { ...value } : {};
}

function stringValue(value: JsonObject, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}

function stringArray(value: JsonObject, key: string): readonly string[] {
  const result = value[key];
  return Array.isArray(result) && result.every((item) => typeof item === 'string') ? result : [];
}

function endpointLinks(config: JsonObject): readonly string[] {
  if (config.Links != null && (!Array.isArray(config.Links) || !config.Links.every((link) => typeof link === 'string'))) {
    throw new ImageEngineError(400, 'EndpointConfig.Links must be an array of strings');
  }
  const links = stringArray(config, 'Links');
  for (const link of links) {parseEndpointLink(link);}
  return links;
}

export function parseEndpointLink(value: string): Readonly<{ reference: string; alias: string }> {
  if (value === '') {throw new ImageEngineError(400, 'empty string specified for links');}
  const parts = value.split(':');
  if (parts.length > 2) {throw new ImageEngineError(400, 'bad format for links: ' + value);}
  if (parts.length === 1) {return { reference: value, alias: value };}
  const reference = parts[0] ?? '';
  const rawAlias = parts[1] ?? '';
  if (reference.startsWith('/')) {
    return { reference: reference.slice(1), alias: rawAlias.split('/').at(-1) ?? '' };
  }
  return { reference, alias: rawAlias };
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (!isJsonObject(value)) {return {};}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function normalizeSwarmNetworkRoutingTargets(value: unknown): readonly SwarmNetworkRoutingTarget[] {
  if (!Array.isArray(value)) {return [];}
  const targets: SwarmNetworkRoutingTarget[] = [];
  for (const item of value) {
    if (!isJsonObject(item)) {continue;}
    const virtualIP = typeof item.virtualIP === 'string' && isIP(item.virtualIP) !== 0 ? item.virtualIP : undefined;
    const backends = Array.isArray(item.backends)
      ? [...new Set(item.backends.filter((address): address is string => typeof address === 'string' && isIP(address) !== 0))].sort()
      : [];
    const publishedPort = Number.isSafeInteger(item.publishedPort) && Number(item.publishedPort) >= 1 && Number(item.publishedPort) <= 65535
      ? Number(item.publishedPort)
      : undefined;
    const targetPort = Number.isSafeInteger(item.targetPort) && Number(item.targetPort) >= 1 && Number(item.targetPort) <= 65535
      ? Number(item.targetPort)
      : undefined;
    const protocol = typeof item.protocol === 'string' && ['tcp', 'udp', 'sctp'].includes(item.protocol.toLowerCase())
      ? item.protocol.toLowerCase()
      : undefined;
    if (!virtualIP && (publishedPort === undefined || targetPort === undefined || protocol === undefined)) {continue;}
    targets.push({
      ...(virtualIP ? { virtualIP } : {}),
      backends,
      ...(publishedPort !== undefined ? { publishedPort } : {}),
      ...(targetPort !== undefined ? { targetPort } : {}),
      ...(protocol ? { protocol } : {}),
    });
  }
  return targets.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function networkRecordEndpoint(network: NetworkRecord): ContainerNetworkEndpoint {
  return {
    endpointId: network.id,
    interfaceName: 'eth0',
    driver: network.driver,
    ...(network.vxlanId !== undefined ? { vxlanId: network.vxlanId } : {}),
    ...(network.vxlanPort !== undefined ? { vxlanPort: network.vxlanPort } : {}),
    peers: network.peers ?? [],
    aliases: [],
    links: [],
    gatewayPriority: 0,
    networkName: network.name,
    internal: network.internal,
    ipAddress: '',
    ipv6Address: '',
    gateway: network.gateway,
    ipv6Gateway: network.gateway6 ?? '',
    prefixLength: network.prefixLength,
    ipv6PrefixLength: network.prefixLength6 ?? 0,
    networkId: network.id,
    macAddress: '',
    bridgeName: network.bridgeName,
    subnet: network.subnet,
    ipv6Subnet: network.subnet6 ?? '',
    ipamPools: networkIPAMPools(network),
    rootless: false,
    ports: {},
  };
}

async function ensureRuleChainJump(command: string, table: 'nat' | 'filter', chain: string, parent: string, namespacePid?: number): Promise<void> {
  const present = await runNetworkCommand(...inNetworkNamespace(namespacePid, command, ['-w', '-t', table, '-C', parent, '-j', chain]), true);
  if (present.code !== 0) {await runNetworkCommand(...inNetworkNamespace(namespacePid, command, ['-w', '-t', table, '-I', parent, '1', '-j', chain]));}
}

function inNetworkNamespace(pid: number | undefined, command: string, args: readonly string[]): [string, readonly string[]] {
  return pid === undefined ? [command, args] : ['nsenter', ['--target', String(pid), '--net', command, ...args]];
}

function appendSwarmDnatRules(
  rules: string[][],
  match: readonly string[],
  backends: readonly string[],
  targetPort?: number,
): void {
  for (let index = 0; index < backends.length; index += 1) {
    const backend = backends[index];
    if (!backend) {continue;}
    const destination = targetPort === undefined ? backend : isIP(backend) === 6
      ? '[' + backend + ']:' + targetPort
      : backend + ':' + targetPort;
    const selection = index < backends.length - 1
      ? ['-m', 'statistic', '--mode', 'random', '--probability', String(1 / (backends.length - index))]
      : [];
    rules.push([...match, ...selection, '-j', 'DNAT', '--to-destination', destination]);
  }
}

function isAddressInSubnet(address: string, subnet: string): boolean {
  try {
    if (isIP(address) === 4) {
      const parsed = parseSubnet(subnet);
      const candidate = ipToNumber(address);
      const first = ipToNumber(parsed.networkAddress);
      return candidate >= first && candidate <= first + (2 ** (32 - parsed.prefixLength)) - 1;
    }
    if (isIP(address) === 6) {
      const parsed = parseSubnet6(subnet);
      const candidate = ipv6ToNumber(address);
      const first = ipv6ToNumber(parsed.networkAddress);
      return candidate >= first && candidate <= first + ((1n << BigInt(128 - parsed.prefixLength)) - 1n);
    }
  } catch {return false;}
  return false;
}

function booleanValue(value: JsonObject, key: string, fallback: boolean): boolean {
  return typeof value[key] === 'boolean' ? value[key] as boolean : fallback;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function isMarkedBridge(name: string): Promise<boolean> {
  const shown = await runNetworkCommand('ip', ['link', 'show', 'dev', name], true).catch(() => undefined);
  return shown !== undefined && shown.stdout.split('\n').some((line) => line.trim() === 'alias ' + BRIDGE_MARK);
}

async function runQuietly(command: string, args: readonly string[], namespacePid?: number): Promise<void> {
  await runNetworkCommand(...inNetworkNamespace(namespacePid, command, args), true).catch(() => undefined);
}

async function removePortBindings(endpoint: ContainerNetworkEndpoint): Promise<void> {
  for (const [containerPort, bindings] of Object.entries(endpoint.ports)) {
    const [portValue, protocolValue] = containerPort.split('/');
    const protocol = protocolValue ?? 'tcp';
    for (const binding of bindings) {
      const ipv6 = isIP(binding.HostIp) === 6 || binding.HostIp === '::';
      const address = ipv6 ? endpoint.ipv6Address : endpoint.ipAddress;
      if (!address) {continue;}
      const command = ipv6 ? 'ip6tables' : 'iptables';
      const base = ['-p', protocol];
      if (binding.HostIp !== '0.0.0.0' && binding.HostIp !== '::') {base.push('-d', binding.HostIp);}
      base.push('--dport', binding.HostPort, '-j', 'DNAT', '--to-destination', ipv6 ? '[' + address + ']:' + portValue : address + ':' + portValue);
      await runQuietly(command, ['-t', 'nat', '-D', 'PREROUTING', '-m', 'addrtype', '--dst-type', 'LOCAL', ...base]);
      await runQuietly(command, ['-t', 'nat', '-D', 'OUTPUT', '-m', 'addrtype', '--dst-type', 'LOCAL', ...base]);
      await runQuietly(command, ['-t', 'nat', '-D', 'PREROUTING', ...base]);
      await runQuietly(command, ['-t', 'nat', '-D', 'OUTPUT', ...base]);
      await runQuietly(command, ['-D', 'FORWARD', '-p', protocol, '-d', address, '--dport', String(portValue), '-j', 'ACCEPT']);
    }
  }
}
