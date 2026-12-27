import { type OciImageConfiguration, type StoredImage } from '../images/types.js';

export type JsonObject = Record<string, unknown>;
export type SwarmNetworkPeer = Readonly<{ nodeId: string; name: string; address: string }>;
export type ContainerNetworkIPAMAddress = Readonly<{
  family: 4 | 6;
  address: string;
  subnet: string;
  gateway: string;
  prefixLength: number;
}>;
export type ContainerNetworkIPAMPool = Readonly<{
  family: 4 | 6;
  subnet: string;
  gateway: string;
  prefixLength: number;
  ipRange?: string;
  ipRangePrefixLength?: number;
  auxiliaryAddresses: Readonly<Record<string, string>>;
}>;

export type ContainerNetworkEndpoint = Readonly<{
  endpointId: string;
  interfaceName: string;
  driver?: string;
  vxlanId?: number;
  vxlanPort?: number;
  peers?: readonly SwarmNetworkPeer[];
  pluginSocketPath?: string;
  driverOptions?: JsonObject;
  /** The addresses that the client asked for. */
  ipamConfig?: JsonObject;
  aliases: readonly string[];
  links: readonly string[];
  gatewayPriority: number;
  networkName: string;
  internal: boolean;
  ipAddress: string;
  ipv6Address?: string;
  gateway: string;
  ipv6Gateway?: string;
  prefixLength: number;
  ipv6PrefixLength?: number;
  networkId: string;
  macAddress: string;
  bridgeName: string;
  subnet: string;
  ipv6Subnet?: string;
  ipamPools?: readonly ContainerNetworkIPAMPool[];
  ipamAddresses?: readonly ContainerNetworkIPAMAddress[];
  rootless: boolean;
  ports: Readonly<Record<string, readonly Readonly<{ HostIp: string; HostPort: string }>[]>>;
}>;

export type ContainerNetwork = Readonly<{
  mode: 'bridge' | 'host' | 'none' | 'container';
  networkName: string;
  internal: boolean;
  ipAddress: string;
  ipv6Address?: string;
  gateway: string;
  ipv6Gateway?: string;
  prefixLength: number;
  ipv6PrefixLength?: number;
  networkId: string;
  macAddress: string;
  bridgeName: string;
  subnet: string;
  ipv6Subnet?: string;
  ipamPools?: readonly ContainerNetworkIPAMPool[];
  ipamAddresses?: readonly ContainerNetworkIPAMAddress[];
  rootless: boolean;
  rootlessNamespace?: Readonly<{ pid: number; directory: string }>;
  namespacePath: string;
  ports: Readonly<Record<string, readonly Readonly<{ HostIp: string; HostPort: string }>[]>>;
  endpointId?: string;
  aliases?: readonly string[];
  links?: readonly string[];
  gatewayPriority?: number;
  interfaceName?: string;
  driver?: string;
  vxlanId?: number;
  vxlanPort?: number;
  peers?: readonly SwarmNetworkPeer[];
  pluginSocketPath?: string;
  driverOptions?: JsonObject;
  /** The addresses that the client asked for. */
  ipamConfig?: JsonObject;
  secondaryEndpoints?: readonly ContainerNetworkEndpoint[];
}>;

export type ContainerLink = Readonly<{
  targetId: string;
  alias: string;
}>;

export function networkAttachments(network: ContainerNetwork, containerId: string): readonly ContainerNetworkEndpoint[] {
  if (network.mode !== 'bridge' || !network.networkId) {return [];}
  return [
    {
      endpointId: network.endpointId ?? containerId.slice(0, 64),
      gatewayPriority: network.gatewayPriority ?? 0,
      interfaceName: network.interfaceName ?? 'eth0',
      driver: network.driver ?? 'bridge',
      ...(network.vxlanId !== undefined ? { vxlanId: network.vxlanId } : {}),
      ...(network.vxlanPort !== undefined ? { vxlanPort: network.vxlanPort } : {}),
      ...(network.peers ? { peers: network.peers } : {}),
      ...(network.pluginSocketPath ? { pluginSocketPath: network.pluginSocketPath } : {}),
      ...(network.driverOptions ? { driverOptions: network.driverOptions } : {}),
      ...(network.ipamConfig ? { ipamConfig: network.ipamConfig } : {}),
      aliases: network.aliases ?? [],
      links: network.links ?? [],
      networkName: network.networkName,
      internal: network.internal,
      ipAddress: network.ipAddress,
      ipv6Address: network.ipv6Address ?? '',
      gateway: network.gateway,
      ipv6Gateway: network.ipv6Gateway ?? '',
      prefixLength: network.prefixLength,
      ipv6PrefixLength: network.ipv6PrefixLength ?? 0,
      networkId: network.networkId,
      macAddress: network.macAddress,
      bridgeName: network.bridgeName,
      subnet: network.subnet,
      ipv6Subnet: network.ipv6Subnet ?? '',
      ...(network.ipamPools ? { ipamPools: network.ipamPools } : {}),
      ...(network.ipamAddresses ? { ipamAddresses: network.ipamAddresses } : {}),
      rootless: network.rootless,
      ports: network.ports,
    },
    ...(network.secondaryEndpoints ?? []).map((endpoint) => ({
      ...endpoint,
      links: endpoint.links ?? [],
      gatewayPriority: endpoint.gatewayPriority ?? 0,
    })),
  ];
}

export function overlayVxlanInterfaceName(networkId: string): string {
  return 'dtsvx' + networkId.slice(0, 8);
}

export function defaultNetworkAttachment(endpoints: readonly ContainerNetworkEndpoint[]): ContainerNetworkEndpoint | undefined {
  return [...endpoints].sort((left, right) => (right.gatewayPriority ?? 0) - (left.gatewayPriority ?? 0)
    || (left.networkName < right.networkName ? -1 : left.networkName > right.networkName ? 1 : 0))[0];
}

export function defaultGatewayAttachment(
  endpoints: readonly ContainerNetworkEndpoint[],
  family: 4 | 6,
): ContainerNetworkEndpoint | undefined {
  return defaultNetworkAttachment(endpoints.filter((endpoint) => !endpoint.internal
    && (family === 4 ? Boolean(endpoint.gateway) : Boolean(endpoint.ipv6Gateway))));
}

export type ContainerMount = Readonly<{
  type: 'bind' | 'volume' | 'tmpfs' | 'image';
  name: string;
  imageId?: string;
  source: string;
  destination: string;
  driver: string;
  mode: string;
  readWrite: boolean;
  propagation: string;
  anonymous: boolean;
  pluginSubpath?: string;
  tmpfsOptions?: Readonly<Record<string, unknown>>;
}>;

export type ContainerHealthStatus = 'starting' | 'healthy' | 'unhealthy';

export type ContainerHealthResult = Readonly<{
  start: string;
  end: string;
  exitCode: number;
  output: string;
}>;

export type ContainerHealth = Readonly<{
  status: ContainerHealthStatus;
  failingStreak: number;
  log: readonly ContainerHealthResult[];
  probeSucceeded?: boolean;
}>;

export type ContainerState = Readonly<{
  status: 'created' | 'running' | 'paused' | 'restarting' | 'exited' | 'dead';
  running: boolean;
  paused: boolean;
  restarting: boolean;
  oomKilled: boolean;
  dead: boolean;
  pid: number;
  exitCode: number;
  error: string;
  startedAt: string;
  finishedAt: string;
  restartCount?: number;
  manuallyStopped?: boolean;
  restartAfterDaemonShutdown?: boolean;
  health?: ContainerHealth;
}>;

export type StoredContainer = Readonly<{
  id: string;
  name: string;
  createdAt: string;
  /** Runs a command of a build. Clients do not see it, and it does not outlive the daemon. */
  hidden?: true;
  swarmTask?: boolean;
  logPluginRead?: boolean;
  imageReference: string;
  imageId: string;
  imageConfig: OciImageConfiguration;
  imageSnapshot?: StoredImage;
  path: string;
  args: readonly string[];
  config: JsonObject;
  hostConfig: JsonObject;
  networkingConfig: JsonObject;
  links: readonly ContainerLink[];
  network: ContainerNetwork;
  mounts: readonly ContainerMount[];
  swarmFileDirectory?: string;
  bundlePath: string;
  rootfsPath: string;
  snapshotter?: 'containerd-native';
  stdoutPath: string;
  stderrPath: string;
  runtimeLogPath: string;
  pidPath: string;
  state: ContainerState;
}>;

export function initialContainerState(): ContainerState {
  return {
    status: 'created',
    running: false,
    paused: false,
    restarting: false,
    oomKilled: false,
    dead: false,
    pid: 0,
    exitCode: 0,
    error: '',
    startedAt: '0001-01-01T00:00:00Z',
    finishedAt: '0001-01-01T00:00:00Z',
    restartCount: 0,
    manuallyStopped: false,
  };
}
