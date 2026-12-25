import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { mkdtemp, open, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultGatewayAttachment, networkAttachments, overlayVxlanInterfaceName, type ContainerNetwork, type ContainerNetworkEndpoint } from './types.js';
import { hasEmbeddedDns, startContainerNetworkDns, stopContainerNetworkDns } from './network-dns.js';
import { callPluginSocket } from '../plugins/client.js';
import { networkNamespaceArgs } from './namespace-command.js';

type RootlessNamespaceReference = NonNullable<ContainerNetwork['rootlessNamespace']>;
type HookState = Readonly<{ id: string; pid: number; bundle: string }>;
type NetworkPlan = ContainerNetwork & Readonly<{
  containerId: string;
  slirpPidPath: string;
  dnsStatePath?: string;
  dnsPidPath?: string;
}>;

const enableLoopbackProgram = `
import fcntl, socket, struct
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    request = struct.pack('16sH22x', b'lo', 0)
    current = fcntl.ioctl(sock, 0x8913, request)
    flags = struct.unpack_from('H', current, 16)[0]
    if not flags & 1:
        fcntl.ioctl(sock, 0x8914, struct.pack('16sH22x', b'lo', flags | 1))
`;

async function enableLoopback(pid: number): Promise<void> {
  await run('nsenter', ['--target', String(pid), '--net', process.env.PYTHON ?? 'python3', '-c', enableLoopbackProgram]);
}

export async function configureContainerNetwork(state: HookState, plan: NetworkPlan): Promise<void> {
  const namespace = plan.rootlessNamespace;
  if (plan.mode === 'none') {
    await stopContainerNetworkDns(dnsPidPath(plan));
    await enableLoopback(state.pid);
    return;
  }
  if (plan.mode !== 'bridge') {return;}
  if (plan.rootless && !namespace) {
    if ((plan.secondaryEndpoints?.length ?? 0) > 0) {throw new Error('Rootless networking supports one network endpoint');}
    await stopContainerNetworkDns(dnsPidPath(plan));
    await startSlirp(state.pid, plan);
    return;
  }
  const endpoints = networkAttachments(plan, plan.containerId);
  await run('nsenter', ['--target', String(state.pid), '--net', 'ip', 'link', 'set', 'lo', 'up']);
  const defaultEndpointIPv4 = defaultGatewayAttachment(endpoints, 4);
  const defaultEndpointIPv6 = defaultGatewayAttachment(endpoints, 6);
  const updatedEndpoints: ContainerNetworkEndpoint[] = [];
  for (const endpoint of endpoints) {
    const defaultIPv4Route = endpoint.endpointId === defaultEndpointIPv4?.endpointId;
    const defaultIPv6Route = endpoint.endpointId === defaultEndpointIPv6?.endpointId;
    if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {
      updatedEndpoints.push(await configurePluginEndpoint(state.pid, endpoint, defaultIPv4Route, defaultIPv6Route));
    } else {
      await configureBridgeEndpoint(plan.containerId, state.pid, endpoint, defaultIPv4Route, defaultIPv6Route, namespace);
      updatedEndpoints.push(endpoint);
    }
  }
  await persistPluginEndpoints(state.bundle, plan, updatedEndpoints);
  if (namespace && endpoints[0] && Object.keys(endpoints[0].ports).length > 0) {
    await configureSharedPortBindings(endpoints[0], namespace, plan.slirpPidPath);
  }
  if (hasEmbeddedDns(plan, plan.containerId)) {
    await startContainerNetworkDns(state.pid, dnsStatePath(plan), dnsPidPath(plan));
  } else {
    await stopContainerNetworkDns(dnsPidPath(plan));
  }
}

function dnsStatePath(plan: NetworkPlan): string {
  return plan.dnsStatePath ?? plan.slirpPidPath.replace(/slirp\.pid$/, 'network-dns.json');
}

function dnsPidPath(plan: NetworkPlan): string {
  return plan.dnsPidPath ?? dnsStatePath(plan).replace(/network-dns\.json$/, 'network-dns.pid');
}

export async function connectContainerEndpoint(
  containerId: string,
  pid: number,
  endpoint: ContainerNetworkEndpoint,
  defaultIPv4Route: boolean,
  defaultIPv6Route = defaultIPv4Route,
  slirpPidPath?: string,
  namespace?: ContainerNetwork['rootlessNamespace'],
): Promise<ContainerNetworkEndpoint> {
  if (endpoint.rootless && !namespace) {
    if (!slirpPidPath) {throw new Error('slirp4netns pid path is missing for rootless networking');}
    await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'set', 'lo', 'up']);
    await startSlirp(pid, {
      ipAddress: endpoint.ipAddress,
      ...(endpoint.ipv6Address !== undefined ? { ipv6Address: endpoint.ipv6Address } : {}),
      ...(endpoint.ipv6Gateway !== undefined ? { ipv6Gateway: endpoint.ipv6Gateway } : {}),
      ...(endpoint.ipv6PrefixLength !== undefined ? { ipv6PrefixLength: endpoint.ipv6PrefixLength } : {}),
      ports: endpoint.ports,
      slirpPidPath,
    });
    return endpoint;
  }
  if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {
    return configurePluginEndpoint(pid, endpoint, defaultIPv4Route, defaultIPv6Route);
  }
  await configureBridgeEndpoint(containerId, pid, endpoint, defaultIPv4Route, defaultIPv6Route, namespace);
  if (namespace && slirpPidPath && Object.keys(endpoint.ports).length > 0) {
    await configureSharedPortBindings(endpoint, namespace, slirpPidPath);
  }
  return endpoint;
}

export async function disconnectContainerEndpoint(
  pid: number,
  endpoint: ContainerNetworkEndpoint,
  removeDefaultRoute: boolean,
  replacement?: ContainerNetworkEndpoint,
  portBindingReplacement?: ContainerNetworkEndpoint,
  removeDefaultIPv6Route = removeDefaultRoute,
  replacementIPv6?: ContainerNetworkEndpoint,
  slirpPidPath?: string,
  namespace?: ContainerNetwork['rootlessNamespace'],
): Promise<void> {
  if (endpoint.rootless && !namespace) {
    if (!slirpPidPath) {throw new Error('slirp4netns pid path is missing for rootless networking');}
    await stopRootlessNetwork(slirpPidPath, pid);
    return;
  }
  if (endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay') {
    if (removeDefaultRoute || removeDefaultIPv6Route) {
      await callNetworkDriverOptional(endpoint, 'NetworkDriver.RevokeExternalConnectivity', {
        NetworkID: endpoint.networkId,
        EndpointID: endpoint.endpointId,
      });
    }
    await callNetworkDriver(endpoint, 'NetworkDriver.Leave', {
      NetworkID: endpoint.networkId,
      EndpointID: endpoint.endpointId,
    });
  }
  if (removeDefaultRoute && endpoint.gateway) {
    await run('nsenter', ['--target', String(pid), '--net', 'ip', 'route', 'del', 'default', 'via', endpoint.gateway, 'dev', endpoint.interfaceName], true);
  }
  if (removeDefaultIPv6Route && endpoint.ipv6Gateway) {
    await run('nsenter', ['--target', String(pid), '--net', 'ip', '-6', 'route', 'del', 'default', 'via', endpoint.ipv6Gateway, 'dev', endpoint.interfaceName], true);
  }
  await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'del', endpoint.interfaceName], true);
  if (replacement?.gateway) {
    await run('nsenter', ['--target', String(pid), '--net', 'ip', 'route', 'replace', 'default', 'via', replacement.gateway, 'dev', replacement.interfaceName]);
  }
  if (replacementIPv6?.ipv6Gateway) {
    await run('nsenter', ['--target', String(pid), '--net', 'ip', '-6', 'route', 'replace', 'default', 'via', replacementIPv6.ipv6Gateway, 'dev', replacementIPv6.interfaceName]);
  }
  if (namespace && slirpPidPath) {
    await removeSharedPortBindings(endpoint, namespace, slirpPidPath);
    if (portBindingReplacement) {await configureSharedPortBindings(portBindingReplacement, namespace, slirpPidPath);}
  } else {
    if (portBindingReplacement) {await configurePortBindings(portBindingReplacement);}
    await removePortBindings(endpoint);
  }
}

async function configureBridgeEndpoint(
  containerId: string,
  pid: number,
  endpoint: ContainerNetworkEndpoint,
  defaultIPv4Route: boolean,
  defaultIPv6Route = defaultIPv4Route,
  namespace?: ContainerNetwork['rootlessNamespace'],
): Promise<void> {
  if (namespace) {await ensureRootlessBridge(endpoint, namespace);}
  else {await ensureBridge(endpoint);}
  const hostName = hostVethName(containerId, endpoint.interfaceName);
  const peerName = peerVethName(containerId, endpoint.interfaceName);
  try {
    await runIpBatch(namespace?.pid, [
      ['link', 'add', hostName, 'type', 'veth', 'peer', 'name', peerName],
      ['link', 'set', hostName, 'master', endpoint.bridgeName],
      ['link', 'set', hostName, 'up'],
      ['link', 'set', peerName, 'netns', String(pid)],
    ]);
  } catch (error) {
    if (namespace) {await runInRootlessNamespace(namespace.pid, 'ip', ['link', 'del', hostName], true);}
    else {await run('ip', ['link', 'del', hostName], true);}
    throw error;
  }
  const ipamAddresses = endpoint.ipamAddresses ?? [
    ...(endpoint.ipAddress ? [{ family: 4 as const, address: endpoint.ipAddress, prefixLength: endpoint.prefixLength }] : []),
    ...(endpoint.ipv6Address ? [{ family: 6 as const, address: endpoint.ipv6Address, prefixLength: endpoint.ipv6PrefixLength ?? 0 }] : []),
  ];
  const device = endpoint.interfaceName;
  await runIpBatch(pid, [
    ['link', 'set', peerName, 'name', device],
    ...ipamAddresses.map(({ family, address, prefixLength }) => ['address', 'add', address + '/' + prefixLength,
      ...(family === 6 ? [] : prefixLength < 31 ? ['broadcast', '+'] : []), 'dev', device, ...(family === 6 ? ['nodad'] : [])]),
    ['link', 'set', device, 'address', endpoint.macAddress],
    ['link', 'set', device, 'up'],
    ['link', 'set', 'lo', 'up'],
    ...(defaultIPv4Route && endpoint.gateway ? [['route', 'replace', 'default', 'via', endpoint.gateway, 'dev', device]] : []),
    ...(defaultIPv6Route && endpoint.ipv6Gateway ? [['route', 'replace', '::/0', 'via', endpoint.ipv6Gateway, 'dev', device]] : []),
  ]);
  if (!namespace) {await configurePortBindings(endpoint);}
}

async function configurePluginEndpoint(
  pid: number,
  endpoint: ContainerNetworkEndpoint,
  defaultIPv4Route: boolean,
  defaultIPv6Route: boolean,
): Promise<ContainerNetworkEndpoint> {
  if (!endpoint.pluginSocketPath) {throw new Error('Network plugin socket path is missing for ' + endpoint.networkName);}
  const response = await callNetworkDriver(endpoint, 'NetworkDriver.Join', {
    NetworkID: endpoint.networkId,
    EndpointID: endpoint.endpointId,
    SandboxKey: '/proc/' + pid + '/ns/net',
    Options: endpoint.driverOptions ?? {},
  });
  let targetName = endpoint.interfaceName;
  let moved = false;
  try {
    const interfaceInfo = asObject(response.InterfaceName);
    const sourceName = stringValue(interfaceInfo, 'SrcName') ?? '';
    const destinationName = stringValue(interfaceInfo, 'DstName') ?? '';
    const destinationPrefix = stringValue(interfaceInfo, 'DstPrefix') ?? '';
    if (!validInterfaceName(sourceName)) {throw new Error('NetworkDriver.Join returned an invalid source interface name');}
    targetName = destinationName || (destinationPrefix ? destinationPrefix + interfaceSuffix(endpoint.interfaceName) : endpoint.interfaceName);
    if (!validInterfaceName(targetName)) {throw new Error('NetworkDriver.Join returned an invalid destination interface name');}
    await run('ip', ['link', 'set', sourceName, 'netns', String(pid)]);
    moved = true;
    if (sourceName !== targetName) {
      await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'set', sourceName, 'name', targetName]);
    }
    await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'set', targetName, 'up']);
    for (const assigned of endpoint.ipamAddresses ?? []) {
      if (assigned.address === endpoint.ipAddress || assigned.address === endpoint.ipv6Address) {continue;}
      const familyArgs = assigned.family === 4 ? [] : ['-6'];
      await run('nsenter', ['--target', String(pid), '--net', 'ip', ...familyArgs, 'address', 'replace', assigned.address + '/' + assigned.prefixLength, 'dev', targetName]);
    }
    const gateway = optionalIpAddress(response.Gateway, 4) ?? endpoint.gateway;
    const gateway6 = optionalIpAddress(response.GatewayIPv6, 6) ?? endpoint.ipv6Gateway ?? '';
    if (defaultIPv4Route && gateway) {
      await run('nsenter', ['--target', String(pid), '--net', 'ip', 'route', 'replace', 'default', 'via', gateway, 'dev', targetName]);
    }
    if (defaultIPv6Route && gateway6) {
      await run('nsenter', ['--target', String(pid), '--net', 'ip', '-6', 'route', 'replace', 'default', 'via', gateway6, 'dev', targetName]);
    }
    const routes = Array.isArray(response.StaticRoutes) ? response.StaticRoutes : [];
    for (const routeValue of routes) {
      const route = asObject(routeValue);
      const destination = stringValue(route, 'Destination') ?? '';
      const routeType = route.RouteType;
      const nextHop = stringValue(route, 'NextHop') ?? '';
      if (!validRouteDestination(destination) || (routeType !== 0 && routeType !== 1)
        || (routeType === 0 && !isIpAddress(nextHop)) || (routeType === 1 && nextHop !== '')) {
        throw new Error('NetworkDriver.Join returned an invalid static route');
      }
      const isIPv6 = destination.split('/')[0]!.includes(':');
      const args = ['--target', String(pid), '--net', 'ip', ...(isIPv6 ? ['-6'] : []), 'route', 'replace', destination];
      if (routeType === 0) {args.push('via', nextHop);}
      args.push('dev', targetName);
      await run('nsenter', args);
    }
    if (defaultIPv4Route || defaultIPv6Route) {
      await callNetworkDriverOptional(endpoint, 'NetworkDriver.ProgramExternalConnectivity', {
        NetworkID: endpoint.networkId,
        EndpointID: endpoint.endpointId,
        Options: endpoint.driverOptions ?? {},
      });
    }
    return { ...endpoint, interfaceName: targetName, gateway, ipv6Gateway: gateway6 };
  } catch (error) {
    await callNetworkDriverOptional(endpoint, 'NetworkDriver.RevokeExternalConnectivity', {
      NetworkID: endpoint.networkId,
      EndpointID: endpoint.endpointId,
    }).catch(() => undefined);
    await callNetworkDriver(endpoint, 'NetworkDriver.Leave', {
      NetworkID: endpoint.networkId,
      EndpointID: endpoint.endpointId,
    }).catch(() => undefined);
    if (moved) {await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'del', targetName], true).catch(() => undefined);}
    throw error;
  }
}

async function callNetworkDriver(
  endpoint: ContainerNetworkEndpoint,
  method: string,
  payload: unknown,
): Promise<Record<string, unknown>> {
  if (!endpoint.pluginSocketPath) {throw new Error('Network plugin socket path is missing for ' + endpoint.networkName);}
  const response = await callPluginSocket(endpoint.pluginSocketPath, method, payload);
  if (typeof response.Err === 'string' && response.Err) {throw new Error(response.Err);}
  return response;
}

async function callNetworkDriverOptional(
  endpoint: ContainerNetworkEndpoint,
  method: string,
  payload: unknown,
): Promise<Record<string, unknown>> {
  try {return await callNetworkDriver(endpoint, method, payload);}
  catch (error) {
    if (error instanceof Error && error.message.includes('HTTP 404')) {return {};}
    throw error;
  }
}

async function persistPluginEndpoints(
  bundle: string,
  plan: NetworkPlan,
  endpoints: readonly ContainerNetworkEndpoint[],
): Promise<void> {
  if (!endpoints.some((endpoint) => endpoint.driver && endpoint.driver !== 'bridge' && endpoint.driver !== 'overlay')) {return;}
  const endpointsById = new Map(endpoints.map((endpoint) => [endpoint.endpointId, endpoint]));
  const primaryId = plan.endpointId ?? plan.containerId.slice(0, 64);
  const primary = endpointsById.get(primaryId);
  const updated = {
    ...plan,
    ...(primary ? { interfaceName: primary.interfaceName, gateway: primary.gateway, ipv6Gateway: primary.ipv6Gateway } : {}),
    secondaryEndpoints: (plan.secondaryEndpoints ?? []).map((endpoint) => {
      const updatedEndpoint = endpointsById.get(endpoint.endpointId);
      return updatedEndpoint
        ? { ...endpoint, interfaceName: updatedEndpoint.interfaceName, gateway: updatedEndpoint.gateway, ipv6Gateway: updatedEndpoint.ipv6Gateway }
        : endpoint;
    }),
  };
  await writeFile(join(bundle, 'network-plan.json'), JSON.stringify(updated), { mode: 0o600 });
}

function interfaceSuffix(name: string): string {
  return /^eth[0-9]+$/.test(name) ? name.slice(3) : '0';
}

function validInterfaceName(name: string): boolean {
  return /^[A-Za-z0-9_.-]{1,15}$/.test(name);
}

function validRouteDestination(value: string): boolean {
  const [address, prefix, extra] = value.split('/');
  if (!address || prefix === undefined || extra !== undefined || !/^\d{1,3}$/.test(prefix)) {return false;}
  const version = address.includes(':') ? 6 : 4;
  const prefixValue = Number(prefix);
  return isIpAddress(address) && (version === 4 ? prefixValue <= 32 : prefixValue <= 128);
}

function optionalIpAddress(value: unknown, version: 4 | 6): string | undefined {
  if (value === undefined || value === null || value === '') {return undefined;}
  if (typeof value !== 'string' || isIP(value) !== version) {throw new Error('NetworkDriver.Join returned an invalid gateway');}
  return value;
}

function isIpAddress(value: string): boolean {
  return isIP(value) !== 0;
}

/** Marks the bridges that the daemon made. A network can also use one that the user made, which must outlive it. */
export const BRIDGE_MARK = 'docker-typescript';

async function ensureBridge(plan: ContainerNetworkEndpoint): Promise<void> {
  const exists = await run('ip', ['link', 'show', 'dev', plan.bridgeName], true);
  if (exists.code !== 0) {
    await run('ip', ['link', 'add', plan.bridgeName, 'type', 'bridge']);
    await run('ip', ['link', 'set', 'dev', plan.bridgeName, 'alias', BRIDGE_MARK]);
  }
  if (plan.vxlanId !== undefined) {
    const vxlanName = overlayVxlanInterfaceName(plan.networkId);
    const vxlanExists = await run('ip', ['link', 'show', 'dev', vxlanName], true);
    if (vxlanExists.code !== 0) {
      await run('ip', ['link', 'add', vxlanName, 'type', 'vxlan', 'id', String(plan.vxlanId), 'dstport', String(plan.vxlanPort ?? 4789), 'nolearning']);
    } else {
      const details = await run('ip', ['-details', 'link', 'show', 'dev', vxlanName]);
      if (!new RegExp('vxlan id\\s+' + plan.vxlanId + '(?:\\s|$)').test(details.stdout)) {
        throw new Error('Overlay VXLAN interface has a conflicting VNI: ' + vxlanName);
      }
    }
    await run('ip', ['link', 'set', vxlanName, 'master', plan.bridgeName]);
    await run('ip', ['link', 'set', vxlanName, 'up']);
    const forwardingEntries = await run('bridge', ['fdb', 'show', 'dev', vxlanName], true);
    for (const peer of plan.peers ?? []) {
      if (forwardingEntries.stdout.split('\n').some((line) => line.includes('dst ' + peer.address))) {continue;}
      await run('bridge', ['fdb', 'append', '00:00:00:00:00:00', 'dev', vxlanName, 'dst', peer.address,
        'port', String(plan.vxlanPort ?? 4789), 'self', 'static']);
    }
  }
  const ipamPools = plan.ipamPools ?? [
    ...(plan.subnet ? [{ family: 4 as const, subnet: plan.subnet, gateway: plan.gateway, prefixLength: plan.prefixLength, auxiliaryAddresses: {} }] : []),
    ...(plan.ipv6Subnet ? [{ family: 6 as const, subnet: plan.ipv6Subnet, gateway: plan.ipv6Gateway ?? '', prefixLength: plan.ipv6PrefixLength ?? 0, auxiliaryAddresses: {} }] : []),
  ];
  for (const pool of ipamPools) {
    if (!pool.gateway) {continue;}
    const args = pool.family === 4 ? ['address'] : ['-6', 'address'];
    await run('ip', [...args, 'replace', pool.gateway + '/' + pool.prefixLength, 'dev', plan.bridgeName]);
  }
  await run('ip', ['link', 'set', plan.bridgeName, 'up']);
  if (ipamPools.some((pool) => pool.family === 4 && pool.gateway)) {await run('sysctl', ['-w', 'net.ipv4.ip_forward=1']);}
  if (ipamPools.some((pool) => pool.family === 6 && pool.gateway) && !plan.internal) {await run('sysctl', ['-w', 'net.ipv6.conf.all.forwarding=1']);}
  const ipv4Pools = ipamPools.filter((pool) => pool.family === 4);
  const ipv6Pools = ipamPools.filter((pool) => pool.family === 6);
  const hasIPv4LoopbackBinding = Object.values(plan.ports).some((bindings) =>
    bindings.some((binding) => binding.HostIp === '0.0.0.0' || binding.HostIp === '127.0.0.1'));
  if (hasIPv4LoopbackBinding) {
    await run('sysctl', ['-w', 'net/ipv4/conf/' + plan.bridgeName + '/route_localnet=1']);
  }
  if (!plan.internal && ipv4Pools.length > 0) {
    await ensureIptables('iptables', ['-C', 'FORWARD', '-i', plan.bridgeName, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-i', plan.bridgeName, '-j', 'ACCEPT']);
    await ensureIptables('iptables', ['-C', 'FORWARD', '-o', plan.bridgeName, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT'], ['-A', 'FORWARD', '-o', plan.bridgeName, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT']);
    for (const pool of ipv4Pools) {
      await ensureIptables('iptables', ['-t', 'nat', '-C', 'POSTROUTING', '-s', pool.subnet, '!', '-o', plan.bridgeName, '-j', 'MASQUERADE'], ['-t', 'nat', '-A', 'POSTROUTING', '-s', pool.subnet, '!', '-o', plan.bridgeName, '-j', 'MASQUERADE']);
    }
  }
  if (!plan.internal && ipv6Pools.length > 0) {
    await ensureIptables('ip6tables', ['-C', 'FORWARD', '-i', plan.bridgeName, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-i', plan.bridgeName, '-j', 'ACCEPT']);
    await ensureIptables('ip6tables', ['-C', 'FORWARD', '-o', plan.bridgeName, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT'], ['-A', 'FORWARD', '-o', plan.bridgeName, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT']);
    for (const pool of ipv6Pools) {
      await ensureIptables('ip6tables', ['-t', 'nat', '-C', 'POSTROUTING', '-s', pool.subnet, '!', '-o', plan.bridgeName, '-j', 'MASQUERADE'], ['-t', 'nat', '-A', 'POSTROUTING', '-s', pool.subnet, '!', '-o', plan.bridgeName, '-j', 'MASQUERADE']);
    }
  }
}

function runInRootlessNamespace(pid: number, command: string, args: readonly string[], allowFailure = false) {
  return run('nsenter', ['--target', String(pid), '--net', command, ...args], allowFailure);
}

/** Deletes a network interface if it still exists. The kernel already removes it together with the namespace of its container. */
export async function removeInterface(name: string, namespacePid?: number): Promise<void> {
  if (await hasInterface(name, namespacePid) === false) {return;}
  if (namespacePid === undefined) {await run('ip', ['link', 'del', name], true);}
  else {await runInRootlessNamespace(namespacePid, 'ip', ['link', 'del', name], true);}
}

/** Returns undefined if the namespace cannot be inspected. */
async function hasInterface(name: string, namespacePid?: number): Promise<boolean | undefined> {
  const devices = await readFile('/proc/' + (namespacePid ?? 'self') + '/net/dev', 'utf8').catch(() => undefined);
  return devices?.split('\n').some((line) => line.trimStart().startsWith(name + ':'));
}

function rootlessBridgeMarker(directory: string, bridge: string): string {
  return join(directory, 'bridge-' + createHash('sha256').update(bridge).digest('hex').slice(0, 16) + '.json');
}

async function ensureRootlessBridge(endpoint: ContainerNetworkEndpoint, namespace: RootlessNamespaceReference): Promise<void> {
  const { pid } = namespace;
  const execute = (command: string, args: readonly string[], allowFailure = false) =>
    runInRootlessNamespace(pid, command, args, allowFailure);
  const bridge = endpoint.bridgeName;
  // Every container of a network needs the same bridge and rules, so a complete setup is recorded.
  const marker = rootlessBridgeMarker(namespace.directory, bridge);
  const setup = JSON.stringify([await readlink('/proc/' + pid + '/ns/net').catch(() => ''), bridge, endpoint.internal,
    endpoint.ipamPools ?? [endpoint.subnet, endpoint.gateway, endpoint.prefixLength, endpoint.ipv6Subnet, endpoint.ipv6Gateway, endpoint.ipv6PrefixLength]]);
  if (await hasInterface(bridge, pid) && await readFile(marker, 'utf8').catch(() => '') === setup) {return;}
  if ((await execute('ip', ['link', 'show', 'dev', bridge], true)).code !== 0) {
    const created = await execute('ip', ['link', 'add', bridge, 'type', 'bridge'], true);
    if (created.code !== 0 && (await execute('ip', ['link', 'show', 'dev', bridge], true)).code !== 0) {
      throw new Error('Could not create rootless bridge ' + bridge + ': ' + created.stderr.trim());
    }
  }
  const pools = endpoint.ipamPools ?? [
    ...(endpoint.subnet ? [{ family: 4 as const, subnet: endpoint.subnet, gateway: endpoint.gateway, prefixLength: endpoint.prefixLength }] : []),
    ...(endpoint.ipv6Subnet ? [{ family: 6 as const, subnet: endpoint.ipv6Subnet, gateway: endpoint.ipv6Gateway ?? '', prefixLength: endpoint.ipv6PrefixLength ?? 0 }] : []),
  ];
  for (const pool of pools) {
    if (!pool.gateway) {continue;}
    await execute('ip', [...(pool.family === 6 ? ['-6'] : []), 'address', 'replace',
      pool.gateway + '/' + pool.prefixLength, 'dev', bridge, ...(pool.family === 6 ? ['nodad'] : [])]);
  }
  await execute('ip', ['link', 'set', bridge, 'up']);
  const ensureRule = async (command: string, table: string | undefined, chain: string, rule: readonly string[]): Promise<void> => {
    const prefix = ['-w', ...(table ? ['-t', table] : [])];
    if ((await execute(command, [...prefix, '-C', chain, ...rule], true)).code !== 0) {
      await execute(command, [...prefix, '-A', chain, ...rule]);
    }
  };
  for (const family of [4, 6]) {
    const familyPools = pools.filter((pool) => pool.family === family);
    if (!familyPools.length) {continue;}
    const command = family === 4 ? 'iptables' : 'ip6tables';
    await ensureRule(command, undefined, 'FORWARD', ['-i', bridge, '-o', bridge, '-j', 'ACCEPT']);
    if (!endpoint.internal) {
      await ensureRule(command, undefined, 'FORWARD', ['-i', bridge, '-o', 'tap0', '-j', 'ACCEPT']);
      await ensureRule(command, undefined, 'FORWARD', ['-i', 'tap0', '-o', bridge, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT']);
      for (const pool of familyPools) {
        if (pool.subnet) {await ensureRule(command, 'nat', 'POSTROUTING', ['-s', pool.subnet, '-o', 'tap0', '-j', 'MASQUERADE']);}
      }
    }
  }
  await writeFile(marker, setup, { mode: 0o600 });
}

export async function removeRootlessBridge(endpoint: ContainerNetworkEndpoint, namespace: RootlessNamespaceReference): Promise<void> {
  const { pid } = namespace;
  await rm(rootlessBridgeMarker(namespace.directory, endpoint.bridgeName), { force: true });
  // Without the bridge, no container has used this network.
  if (await hasInterface(endpoint.bridgeName, pid) === false) {return;}
  const execute = (command: string, args: readonly string[]) => runInRootlessNamespace(pid, command, args, true);
  const pools = endpoint.ipamPools ?? [
    ...(endpoint.subnet ? [{ family: 4, subnet: endpoint.subnet }] : []),
    ...(endpoint.ipv6Subnet ? [{ family: 6, subnet: endpoint.ipv6Subnet }] : []),
  ];
  for (const family of [4, 6]) {
    const familyPools = pools.filter((pool) => pool.family === family);
    if (!familyPools.length) {continue;}
    const command = family === 4 ? 'iptables' : 'ip6tables';
    await execute(command, ['-w', '-D', 'FORWARD', '-i', endpoint.bridgeName, '-o', endpoint.bridgeName, '-j', 'ACCEPT']);
    if (!endpoint.internal) {
      await execute(command, ['-w', '-D', 'FORWARD', '-i', endpoint.bridgeName, '-o', 'tap0', '-j', 'ACCEPT']);
      await execute(command, ['-w', '-D', 'FORWARD', '-i', 'tap0', '-o', endpoint.bridgeName, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT']);
      for (const pool of familyPools) {
        await execute(command, ['-w', '-t', 'nat', '-D', 'POSTROUTING', '-s', pool.subnet, '-o', 'tap0', '-j', 'MASQUERADE']);
      }
    }
  }
  await execute('ip', ['link', 'del', endpoint.bridgeName]);
}

type SharedForward = Readonly<{
  endpointId: string;
  protocol: 'tcp' | 'udp';
  relayPort: number;
  address: string;
  containerPort: number;
  proxy?: Readonly<{ hostIp: string; hostPort: number; loopbackPort: number }>;
}>;

function sharedForwardPath(slirpPidPath: string): string {
  return join(dirname(slirpPidPath), 'shared-forwards.json');
}

async function readSharedForwards(slirpPidPath: string): Promise<SharedForward[]> {
  const value = await readFile(sharedForwardPath(slirpPidPath), 'utf8').catch(() => '[]');
  return JSON.parse(value) as SharedForward[];
}

async function writeSharedForwards(slirpPidPath: string, forwards: readonly SharedForward[]): Promise<void> {
  const path = sharedForwardPath(slirpPidPath);
  const temporary = path + '.tmp-' + process.pid + '-' + randomInt(0, 0x7fffffff);
  try {
    await writeFile(temporary, JSON.stringify(forwards), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {await rm(temporary, { force: true });}
}

export async function rootlessProxyTargets(slirpPidPath: string): Promise<readonly SharedForward[]> {
  return (await readSharedForwards(slirpPidPath)).filter((forward) => forward.proxy !== undefined);
}

async function configureSharedPortBindings(
  endpoint: ContainerNetworkEndpoint,
  namespace: RootlessNamespaceReference,
  slirpPidPath: string,
): Promise<void> {
  const socket = (await readFile(join(namespace.directory, 'slirp.pid.socket-path'), 'utf8')).trim();
  const forwards = await readSharedForwards(slirpPidPath);
  try {
    for (const [port, bindings] of Object.entries(endpoint.ports)) {
      const [portText, protocol] = port.split('/');
      if (protocol !== 'tcp' && protocol !== 'udp') {throw new Error('Rootless networking publishes TCP and UDP ports');}
      for (const binding of bindings) {
        if (!endpoint.ipAddress) {throw new Error('Rootless port publishing requires an IPv4 container network');}
        let relayPort = 0;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const candidate = randomInt(40000, 60000);
          try {
            const reservation = await open(join(namespace.directory, 'forward-' + protocol + '-' + candidate), 'wx', 0o600);
            await reservation.close();
            relayPort = candidate;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
          }
        }
        if (!relayPort) {throw new Error('Could not reserve a rootless forwarding port');}
        let forward: SharedForward = {
          endpointId: endpoint.endpointId, protocol, relayPort, address: endpoint.ipAddress, containerPort: Number(portText),
        };
        if (binding.HostIp.includes(':')) {
          let loopbackPort = 0;
          let failure: unknown;
          for (let attempt = 0; attempt < 10; attempt += 1) {
            const candidate = randomInt(40000, 60000);
            try {
              await slirpApi(socket, { execute: 'add_hostfwd', arguments: {
                proto: protocol, host_addr: '127.0.0.1', host_port: candidate, guest_addr: '10.0.2.100', guest_port: relayPort,
              } });
              loopbackPort = candidate;
              break;
            } catch (error) {failure = error;}
          }
          if (!loopbackPort) {throw failure ?? new Error('Could not allocate a loopback forwarding port');}
          forward = { ...forward, proxy: { hostIp: binding.HostIp, hostPort: Number(binding.HostPort), loopbackPort } };
        }
        forwards.push(forward);
        await writeSharedForwards(slirpPidPath, forwards);
        if (!forward.proxy) {await slirpApi(socket, {
          execute: 'add_hostfwd',
          arguments: {
            proto: protocol, host_addr: binding.HostIp, host_port: Number(binding.HostPort),
            guest_addr: '10.0.2.100', guest_port: relayPort,
          },
        });}
        const destination = endpoint.ipAddress + ':' + portText;
        await runInRootlessNamespace(namespace.pid, 'iptables', [
          '-w', '-t', 'nat', '-A', 'PREROUTING', '-i', 'tap0', '-p', protocol,
          '--dport', String(relayPort), '-j', 'DNAT', '--to-destination', destination,
        ]);
        await runInRootlessNamespace(namespace.pid, 'iptables', [
          '-w', '-A', 'FORWARD', '-i', 'tap0', '-o', endpoint.bridgeName, '-p', protocol,
          '-d', endpoint.ipAddress, '--dport', String(portText), '-j', 'ACCEPT',
        ]);
      }
    }
  } catch (error) {
    await removeSharedPortBindings(endpoint, namespace, slirpPidPath).catch(() => undefined);
    throw error;
  }
}

export async function removeSharedPortBindings(
  endpoint: ContainerNetworkEndpoint,
  namespace: RootlessNamespaceReference,
  slirpPidPath: string,
): Promise<void> {
  const forwards = await readSharedForwards(slirpPidPath);
  const removing = forwards.filter((forward) => forward.endpointId === endpoint.endpointId);
  if (removing.length === 0) {return;}
  const socket = (await readFile(join(namespace.directory, 'slirp.pid.socket-path'), 'utf8').catch(() => '')).trim();
  const listed = socket ? await slirpApi(socket, { execute: 'list_hostfwd' }).catch(() => undefined) : undefined;
  const entries = isRecord(listed) && Array.isArray(listed.entries) ? listed.entries : [];
  for (const forward of removing) {
    const entry = entries.find((item: unknown) => isRecord(item) && item.proto === forward.protocol
      && item.guest_port === forward.relayPort && item.guest_addr === '10.0.2.100');
    if (socket && isRecord(entry) && typeof entry.id === 'number') {
      await slirpApi(socket, { execute: 'remove_hostfwd', arguments: { id: entry.id } });
    }
    await runInRootlessNamespace(namespace.pid, 'iptables', [
      '-w', '-t', 'nat', '-D', 'PREROUTING', '-i', 'tap0', '-p', forward.protocol,
      '--dport', String(forward.relayPort), '-j', 'DNAT', '--to-destination', forward.address + ':' + forward.containerPort,
    ], true);
    await runInRootlessNamespace(namespace.pid, 'iptables', [
      '-w', '-D', 'FORWARD', '-i', 'tap0', '-o', endpoint.bridgeName, '-p', forward.protocol,
      '-d', forward.address, '--dport', String(forward.containerPort), '-j', 'ACCEPT',
    ], true);
    await rm(join(namespace.directory, 'forward-' + forward.protocol + '-' + forward.relayPort), { force: true });
  }
  const remaining = forwards.filter((forward) => forward.endpointId !== endpoint.endpointId);
  if (remaining.length) {await writeSharedForwards(slirpPidPath, remaining);}
  else {await rm(sharedForwardPath(slirpPidPath), { force: true });}
}

export async function ensureSwarmNetworkBridge(plan: ContainerNetworkEndpoint, namespace?: RootlessNamespaceReference): Promise<void> {
  if (namespace) {await ensureRootlessBridge(plan, namespace);}
  else {await ensureBridge(plan);}
}

async function configurePortBindings(plan: ContainerNetworkEndpoint): Promise<void> {
  for (const [containerPort, bindings] of Object.entries(plan.ports)) {
    const [portValue, protocolValue] = containerPort.split('/');
    const protocol = protocolValue ?? 'tcp';
    for (const binding of bindings) {
      const ipv6 = binding.HostIp === '::' || isIPv6Address(binding.HostIp);
      const address = ipv6 ? plan.ipv6Address : plan.ipAddress;
      if (!address) {throw new Error('Published port address family is not enabled on network ' + plan.networkName);}
      const command = ipv6 ? 'ip6tables' : 'iptables';
      const base = ['-p', protocol];
      if (binding.HostIp !== '0.0.0.0' && binding.HostIp !== '::') {base.push('-d', binding.HostIp);}
      base.push('--dport', binding.HostPort, '-j', 'DNAT', '--to-destination', ipv6 ? '[' + address + ']:' + portValue : address + ':' + portValue);
      const localBase = ['-m', 'addrtype', '--dst-type', 'LOCAL', ...base];
      await run(command, ['-t', 'nat', '-D', 'PREROUTING', ...base], true);
      await run(command, ['-t', 'nat', '-D', 'OUTPUT', ...base], true);
      await ensureIptables(command, ['-t', 'nat', '-C', 'PREROUTING', ...localBase], ['-t', 'nat', '-A', 'PREROUTING', ...localBase]);
      await ensureIptables(command, ['-t', 'nat', '-C', 'OUTPUT', ...localBase], ['-t', 'nat', '-A', 'OUTPUT', ...localBase]);
      await ensureIptables(command, ['-C', 'FORWARD', '-p', protocol, '-d', address, '--dport', String(portValue), '-j', 'ACCEPT'], ['-A', 'FORWARD', '-p', protocol, '-d', address, '--dport', String(portValue), '-j', 'ACCEPT']);
      if (!ipv6 && (binding.HostIp === '0.0.0.0' || binding.HostIp === '127.0.0.1')) {
        const loopbackMasquerade = ['-s', '127.0.0.1/32', '-o', plan.bridgeName, '-p', protocol,
          '-d', address, '--dport', String(portValue), '-j', 'MASQUERADE'];
        await ensureIptables(command, ['-t', 'nat', '-C', 'POSTROUTING', ...loopbackMasquerade],
          ['-t', 'nat', '-A', 'POSTROUTING', ...loopbackMasquerade]);
      }
    }
  }
}

async function removePortBindings(endpoint: ContainerNetworkEndpoint): Promise<void> {
  for (const [containerPort, bindings] of Object.entries(endpoint.ports)) {
    const [portValue, protocolValue] = containerPort.split('/');
    const protocol = protocolValue ?? 'tcp';
    for (const binding of bindings) {
      const ipv6 = binding.HostIp === '::' || isIPv6Address(binding.HostIp);
      const address = ipv6 ? endpoint.ipv6Address : endpoint.ipAddress;
      if (!address) {continue;}
      const command = ipv6 ? 'ip6tables' : 'iptables';
      const base = ['-p', protocol];
      if (binding.HostIp !== '0.0.0.0' && binding.HostIp !== '::') {base.push('-d', binding.HostIp);}
      base.push('--dport', binding.HostPort, '-j', 'DNAT', '--to-destination', ipv6 ? '[' + address + ']:' + portValue : address + ':' + portValue);
      await run(command, ['-t', 'nat', '-D', 'PREROUTING', '-m', 'addrtype', '--dst-type', 'LOCAL', ...base], true);
      await run(command, ['-t', 'nat', '-D', 'OUTPUT', '-m', 'addrtype', '--dst-type', 'LOCAL', ...base], true);
      await run(command, ['-t', 'nat', '-D', 'PREROUTING', ...base], true);
      await run(command, ['-t', 'nat', '-D', 'OUTPUT', ...base], true);
      await run(command, ['-D', 'FORWARD', '-p', protocol, '-d', address, '--dport', String(portValue), '-j', 'ACCEPT'], true);
      if (!ipv6 && (binding.HostIp === '0.0.0.0' || binding.HostIp === '127.0.0.1')) {
        await run(command, ['-t', 'nat', '-D', 'POSTROUTING', '-s', '127.0.0.1/32', '-o', endpoint.bridgeName,
          '-p', protocol, '-d', address, '--dport', String(portValue), '-j', 'MASQUERADE'], true);
      }
    }
  }
}

export function hostVethName(containerId: string, interfaceName: string): string {
  if (interfaceName === 'eth0') {return 'v' + containerId.slice(0, 13);}
  return 'w' + createHash('sha256').update(containerId + '\0' + interfaceName).digest('hex').slice(0, 13);
}

function peerVethName(containerId: string, interfaceName: string): string {
  return 'p' + hostVethName(containerId, interfaceName).slice(1);
}

type SlirpNetworkPlan = Pick<NetworkPlan, 'ipAddress' | 'ipv6Address' | 'ipv6Gateway' | 'ipv6PrefixLength' | 'ports' | 'slirpPidPath'>;

export async function startSlirp(pid: number, plan: SlirpNetworkPlan, allowHostLoopback = false): Promise<void> {
  // Unix socket paths have a small platform limit even when the data root is long.
  const socketDirectory = await mkdtemp('/tmp/docker-ts-slirp-');
  const apiSocket = join(socketDirectory, 'api.sock');
  const socketPathFile = plan.slirpPidPath + '.socket-path';
  const args = ['--configure', '--mtu=65520', ...(!allowHostLoopback ? ['--disable-host-loopback'] : []), '--ready-fd=3'];
  if ((process.getuid?.() ?? 0) !== 0) {args.push('--userns-path=/proc/' + pid + '/ns/user');}
  if (plan.ipv6Address) {args.push('--enable-ipv6');}
  args.push('--api-socket=' + apiSocket, String(pid), 'tap0');
  const logPath = join(dirname(plan.slirpPidPath), 'slirp.log');
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await writeFile(socketPathFile, apiSocket, { mode: 0o600 });
    const log = await open(logPath, 'w', 0o600);
    try {
      child = spawn('slirp4netns', args, { detached: true, stdio: ['ignore', 'ignore', log.fd, 'pipe'] });
      const spawned = new Promise<void>((resolveSpawn, reject) => {
        child!.once('error', reject);
        child!.once('spawn', () => {child!.off('error', reject); resolveSpawn();});
      });
      await spawned;
    } finally {await log.close();}
    child.unref();
    if (child.pid) {await writeFile(plan.slirpPidPath, String(child.pid), { mode: 0o600 });}
    await waitForSlirpReady(child, logPath);
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const details = (await readFile(logPath, 'utf8').catch(() => '')).trim();
        throw new Error('slirp4netns exited before configuring container networking' + (details ? ': ' + details : ''));
      }
      try {
        await slirpApi(apiSocket, { execute: 'list_hostfwd' });
        ready = true;
        break;
      } catch {
        await delay(25);
      }
    }
    if (!ready) {throw new Error('slirp4netns API socket did not become ready');}
    if (plan.ipv6Address && plan.ipv6Gateway) {
      await run('nsenter', [
        '--target', String(pid), '--net', 'ip', '-6', 'addr', 'replace',
        plan.ipv6Address + '/' + (plan.ipv6PrefixLength ?? 64), 'dev', 'tap0',
      ]);
      await run('nsenter', [
        '--target', String(pid), '--net', 'ip', '-6', 'route', 'replace', 'default',
        'via', plan.ipv6Gateway, 'dev', 'tap0',
      ]);
    }
    for (const [containerPort, bindings] of Object.entries(plan.ports)) {
      const [portText, protocol] = containerPort.split('/');
      if (protocol !== 'tcp' && protocol !== 'udp') {throw new Error('slirp4netns publishes TCP and UDP ports');}
      for (const binding of bindings) {
        if (binding.HostIp.includes(':')) {throw new Error('slirp4netns port publishing requires an IPv4 HostIp');}
        await slirpApi(apiSocket, {
          execute: 'add_hostfwd',
          arguments: {
            proto: protocol,
            host_addr: binding.HostIp,
            host_port: Number(binding.HostPort),
            guest_addr: plan.ipAddress,
            guest_port: Number(portText),
          },
        });
      }
    }
  } catch (error) {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
    await stopRootlessNetwork(plan.slirpPidPath, pid).catch(() => undefined);
    await rm(socketDirectory, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(logPath, { force: true });
  }
}

async function waitForSlirpReady(child: ReturnType<typeof spawn>, logPath: string): Promise<void> {
  const ready = child.stdio[3];
  if (!ready) {throw new Error('slirp4netns readiness pipe is unavailable');}
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('slirp4netns did not become ready')), 5_000);
    const onReady = (): void => finish();
    const onExit = (): void => finish(new Error('slirp4netns exited before becoming ready'));
    const onError = (error: Error): void => finish(error);
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      ready.off('data', onReady);
      ready.off('end', onExit);
      child.off('exit', onExit);
      child.off('error', onError);
      ready.destroy();
      error ? reject(error) : resolve();
    };
    ready.once('data', onReady);
    ready.once('end', onExit);
    child.once('exit', onExit);
    child.once('error', onError);
    if (child.exitCode !== null || child.signalCode !== null) {onExit();}
  }).catch(async (error: unknown) => {
    const details = (await readFile(logPath, 'utf8').catch(() => '')).trim();
    throw new Error(errorMessage(error) + (details ? ': ' + details : ''));
  });
}

export async function stopRootlessNetwork(slirpPidPath: string, namespacePid?: number): Promise<void> {
  let helperPid = 0;
  try {helperPid = Number((await readFile(slirpPidPath, 'utf8')).trim());}
  catch {helperPid = 0;}
  const socketPathFile = slirpPidPath + '.socket-path';
  const savedSocket = await readFile(socketPathFile, 'utf8').catch(() => '');
  const temporarySocket = /^\/tmp\/docker-ts-slirp-[A-Za-z0-9]{6}\/api\.sock$/.test(savedSocket) ? savedSocket : undefined;
  const apiSocket = temporarySocket ?? join(dirname(slirpPidPath), 'slirp.sock');
  if (Number.isSafeInteger(helperPid) && helperPid > 1 && helperPid !== process.pid) {
    let commandLine = '';
    try {commandLine = (await readFile('/proc/' + helperPid + '/cmdline')).toString('utf8').replaceAll('\0', ' ');}
    catch {commandLine = '';}
    if (commandLine.includes('slirp4netns') && commandLine.includes(apiSocket)) {
      try {process.kill(helperPid, 'SIGTERM');}
      catch (error) {if (!isProcessGone(error)) {throw error;}}
      for (let attempt = 0; attempt < 40 && await processExists(helperPid); attempt += 1) {await delay(25);}
      if (await processExists(helperPid)) {
        try {process.kill(helperPid, 'SIGKILL');}
        catch (error) {if (!isProcessGone(error)) {throw error;}}
        for (let attempt = 0; attempt < 40 && await processExists(helperPid); attempt += 1) {await delay(25);}
      }
    }
  }
  if (namespacePid !== undefined && Number.isSafeInteger(namespacePid) && namespacePid > 1) {
    await run('nsenter', ['--target', String(namespacePid), '--net', 'ip', 'link', 'del', 'tap0'], true).catch(() => undefined);
  }
  await Promise.all([
    rm(slirpPidPath, { force: true }), rm(socketPathFile, { force: true }),
    temporarySocket ? rm(dirname(temporarySocket), { recursive: true, force: true }) : rm(apiSocket, { force: true }),
  ]);
}

function isProcessGone(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ESRCH';
}

async function processExists(pid: number): Promise<boolean> {
  try {process.kill(pid, 0); return true;}
  catch (error) {if (isProcessGone(error)) {return false;} throw error;}
}

/** Sends a request to slirp4netns. It takes one at a time and refuses a connection while it works on another. */
export async function slirpApi(path: string, value: Readonly<Record<string, unknown>>): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {return await slirpRequest(path, value);}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN' || attempt >= 200) {throw error;}
      await delay(10);
    }
  }
}

function slirpRequest(path: string, value: Readonly<Record<string, unknown>>): Promise<unknown> {
  return new Promise((resolveResponse, reject) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('slirp4netns API request timed out')));
    socket.once('connect', () => socket.end(JSON.stringify(value)));
    socket.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        const response: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (isRecord(response) && isRecord(response.error)) {
          throw new Error(typeof response.error.desc === 'string' ? response.error.desc : 'slirp4netns API request failed');
        }
        resolveResponse(response);
      } catch (error) {reject(error);}
    });
  });
}

async function ensureIptables(command: string, checkArgs: readonly string[], addArgs: readonly string[]): Promise<void> {
  const check = await run(command, checkArgs, true);
  if (check.code !== 0) {await run(command, addArgs);}
}

function isIPv6Address(value: string): boolean {
  return value.includes(':');
}

/** Runs several ip commands in the network namespace of a process. One process for all of them starts a container faster. */
async function runIpBatch(pid: number | undefined, commands: readonly (readonly string[])[]): Promise<void> {
  const invalid = commands.flat().find((word) => !/^[\w.:/+@-]+$/.test(word));
  if (invalid !== undefined) {throw new Error('Invalid network setting: ' + invalid);}
  const input = commands.map((words) => words.join(' ') + '\n').join('');
  if (pid === undefined) {await run('ip', ['-batch', '-'], false, input);}
  else {await run('nsenter', ['--target', String(pid), '--net', 'ip', '-batch', '-'], false, input);}
}

async function run(command: string, args: readonly string[], allowFailure = false, input?: string): Promise<Readonly<{ code: number; stdout: string; stderr: string }>> {
  if (command === 'nsenter' && args.includes('--target') && args.includes('--net')) {
    args = await networkNamespaceArgs(args);
  }
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', reject);
    // The exit code reports a command that ended before it read its input.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
    child.once('close', (code) => {
      const result = {
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      };
      if (result.code === 0 || allowFailure) {resolveResult(result);}
      else {reject(new Error(command + ' ' + args.join(' ') + ' failed: ' + result.stderr.trim()));}
    });
  });
}

export { run as runNetworkCommand };

async function readStateAndConfigure(): Promise<void> {
  const input: Buffer[] = [];
  for await (const chunk of process.stdin) {input.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
  await configureBundleNetwork(JSON.parse(Buffer.concat(input).toString('utf8')) as HookState);
}

/** Configures the network of a starting container from the plan in its bundle. */
export async function configureBundleNetwork(state: HookState): Promise<void> {
  const plan = JSON.parse(await readFile(join(state.bundle, 'network-plan.json'), 'utf8')) as NetworkPlan;
  await configureContainerNetwork(state, plan);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void readStateAndConfigure().catch((error: unknown) => {
    process.stderr.write('network hook: ' + errorMessage(error) + '\n');
    process.exitCode = 1;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringValue(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}
