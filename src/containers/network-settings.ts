import { createHash } from 'node:crypto';
import { defaultNetworkAttachment, networkAttachments, type ContainerNetworkEndpoint, type StoredContainer } from './types.js';
import { publicNetworkId } from './network-ids.js';

type Published = Readonly<Record<string, readonly Readonly<{ HostIp: string; HostPort: string }>[] | null>>;

/** `NetworkSettings` of a container as `docker inspect` shows it. A container has addresses and ports only while it runs. */
export function networkSettings(container: StoredContainer): Record<string, unknown> {
  const { network, state } = container;
  const attachments = networkAttachments(network, container.id);
  const active = state.running ? defaultNetworkAttachment(attachments) ?? attachments[0] : undefined;
  const others = (family: 4 | 6, address: string | undefined): readonly Record<string, unknown>[] | null => {
    const addresses = active?.ipamAddresses?.filter((assigned) => assigned.family === family && assigned.address !== address)
      .map((assigned) => ({ Addr: assigned.address, PrefixLen: assigned.prefixLength }));
    return addresses?.length ? addresses : null;
  };
  return {
    Bridge: active?.bridgeName ?? '',
    SandboxID: state.running && network.mode !== 'container' ? digest(container.id + state.startedAt) : '',
    HairpinMode: false,
    LinkLocalIPv6Address: '',
    LinkLocalIPv6PrefixLen: 0,
    Ports: containerPorts(container),
    SandboxKey: state.running && network.mode !== 'container' && state.pid > 0 ? '/proc/' + state.pid + '/ns/net' : '',
    SecondaryIPAddresses: others(4, active?.ipAddress),
    SecondaryIPv6Addresses: others(6, active?.ipv6Address),
    ...addressFields(active),
    Networks: networks(container, attachments, (endpoint) => ({
      Links: endpoint.links.length ? endpoint.links : null,
      Aliases: endpoint.aliases.length ? endpoint.aliases : null,
      DriverOpts: endpoint.driverOptions ?? null,
      DNSNames: endpoint.networkName === 'bridge' || !hasStarted(container) ? null : [...new Set([
        container.name, ...endpoint.aliases, container.id.slice(0, 12), String(container.config.Hostname ?? ''),
      ].filter(Boolean))],
    })),
  };
}

/** The shorter form in the list of containers. */
export function networkSummary(container: StoredContainer): Record<string, unknown> {
  return { Networks: networks(container, networkAttachments(container.network, container.id),
    () => ({ Links: null, Aliases: null, DriverOpts: null, DNSNames: null })) };
}

/** The ports of a running container. An exposed port that is not published has no addresses. */
export function containerPorts(container: StoredContainer): Published {
  if (!container.state.running || container.network.mode !== 'bridge') {return {};}
  const exposed = container.config.ExposedPorts;
  return { ...Object.fromEntries(Object.keys(typeof exposed === 'object' && exposed ? exposed : {}).map((port) => [port, null])), ...container.network.ports };
}

/** The ports in the form of the list of containers. */
export function portSummary(container: StoredContainer): readonly Record<string, unknown>[] {
  return Object.entries(containerPorts(container)).flatMap(([port, bindings]) => {
    const [number, protocol = 'tcp'] = port.split('/');
    const common = { PrivatePort: Number(number), Type: protocol };
    return bindings?.length ? bindings.map(({ HostIp, HostPort }) => ({ IP: HostIp, ...common, PublicPort: Number(HostPort) })) : [common];
  });
}

/** A container that uses the network of the host or none has an endpoint without an address. */
export function builtinEndpointId(container: StoredContainer): string {
  return digest(container.id + container.network.mode);
}

function networks(container: StoredContainer, attachments: readonly ContainerNetworkEndpoint[],
  details: (endpoint: ContainerNetworkEndpoint) => Record<string, unknown>): Record<string, unknown> {
  const { network, state } = container;
  if (network.mode === 'container') {return {};}
  if (network.mode !== 'bridge') {
    return { [network.mode]: { IPAMConfig: null, Links: null, Aliases: null, DriverOpts: null, DNSNames: null, GwPriority: 0,
      NetworkID: hasStarted(container) ? publicNetworkId(network.mode) : '', ...addressFields(undefined),
      EndpointID: state.running ? builtinEndpointId(container) : '' } };
  }
  return Object.fromEntries(attachments.map((endpoint) => [endpoint.networkName, {
    IPAMConfig: endpoint.ipamConfig ? structuredClone(endpoint.ipamConfig) : null, ...details(endpoint), GwPriority: endpoint.gatewayPriority ?? 0,
    NetworkID: hasStarted(container) ? publicNetworkId(endpoint.networkId) : '', ...addressFields(state.running ? endpoint : undefined),
  }]));
}

function addressFields(endpoint: ContainerNetworkEndpoint | undefined): Record<string, unknown> {
  return {
    EndpointID: endpoint?.endpointId ?? '',
    Gateway: endpoint?.gateway ?? '',
    IPAddress: endpoint?.ipAddress ?? '',
    IPPrefixLen: endpoint?.prefixLength ?? 0,
    IPv6Gateway: endpoint?.ipv6Gateway ?? '',
    GlobalIPv6Address: endpoint?.ipv6Address ?? '',
    GlobalIPv6PrefixLen: endpoint?.ipv6PrefixLength ?? 0,
    MacAddress: endpoint?.macAddress ?? '',
  };
}

function hasStarted(container: StoredContainer): boolean {
  return Date.parse(container.state.startedAt) > 0;
}

function digest(text: string): string {return createHash('sha256').update(text).digest('hex');}
