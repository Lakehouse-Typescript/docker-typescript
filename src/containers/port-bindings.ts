import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer, isIP, Server, type AddressInfo } from 'node:net';
import { isRootless } from '../engine/privileges.js';
import { ImageEngineError } from '../images/errors.js';
import { isJsonObject } from './store.js';
import type { JsonObject } from './types.js';

type PortBinding = Readonly<{ HostIp: string; HostPort: string }>;

/** Reads which ports of the host lead to a new container, and chooses those that the client left open. */
export async function normalizePortBindings(config: JsonObject, hostConfig: JsonObject): Promise<Readonly<Record<string, readonly PortBinding[]>>> {
  const exposed = hostConfig.PublishAllPorts === true ? Object.keys(isJsonObject(config.ExposedPorts) ? config.ExposedPorts : {}) : [];
  const requested: JsonObject = { ...Object.fromEntries(exposed.map((port) => [port, [{}]])), ...isJsonObject(hostConfig.PortBindings) ? hostConfig.PortBindings : {} };
  // Without an address a port is open on both kinds. The rootless forwarder reaches IPv4 containers from either.
  const everywhere = isRootless() && await listensOnIPv6() ? ['0.0.0.0', '::'] : ['0.0.0.0'];
  const result: Record<string, readonly PortBinding[]> = {};
  const taken = new Set<string>();
  for (const [containerPort, rawBindings] of Object.entries(requested)) {
    const protocol = containerPort.split('/')[1] === 'udp' ? 'udp' : 'tcp';
    const bindings: PortBinding[] = [];
    for (const raw of Array.isArray(rawBindings) ? rawBindings : []) {
      const entry = isJsonObject(raw) ? raw : {};
      const hostIp = typeof entry.HostIp === 'string' ? entry.HostIp : '';
      const addresses = hostIp ? [hostIp] : everywhere;
      const wanted = typeof entry.HostPort === 'string' && entry.HostPort ? entry.HostPort : '0';
      const range = /^(\d+)-(\d+)$/.exec(wanted);
      const [first, last] = range ? [Number(range[1]), Number(range[2])] : [Number(wanted), Number(wanted)];
      validatePort(containerPort, addresses[0]!, first, last);
      if (isRootless() && containerPort.endsWith('/sctp')) {
        throw new ImageEngineError(400, 'Rootless port publishing supports TCP and UDP');
      }
      const isTaken = (port: number): boolean => addresses.some((address) => taken.has([protocol, address, port].join(' ')));
      const hostPort = first === last && first ? first : await findFreePort(protocol, addresses, first, last, isTaken);
      for (const address of addresses) {
        taken.add([protocol, address, hostPort].join(' '));
        bindings.push({ HostIp: address, HostPort: String(hostPort) });
      }
    }
    result[containerPort] = bindings;
  }
  return result;
}

/** Finds a port in the range that is free on all addresses, or any free port when the range starts at 0. */
async function findFreePort(protocol: 'tcp' | 'udp', addresses: readonly string[], first: number, last: number,
  isTaken: (port: number) => boolean): Promise<number> {
  for (let attempt = 0; attempt < (first ? last - first + 1 : 100); attempt += 1) {
    const port = await reservePort(protocol, addresses[0]!, first ? first + attempt : 0).catch((error: unknown) => {
      if (first && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {return undefined;}
      throw error;
    });
    if (port === undefined || isTaken(port)) {continue;}
    const others = await Promise.all(addresses.slice(1).map((address) => reservePort(protocol, address, port).then(() => true, () => false)));
    if (others.every(Boolean)) {return port;}
  }
  throw new ImageEngineError(500, 'failed to bind host port: all ports are allocated' + (first ? ' in the range ' + first + '-' + last : ''));
}

/** Checks that a port is free, and returns the number that the kernel chose for the port 0. */
async function reservePort(protocol: 'tcp' | 'udp', host: string, port: number): Promise<number> {
  const socket = protocol === 'tcp' ? createServer() : createSocket({ type: host.includes(':') ? 'udp6' : 'udp4', ipv6Only: host.includes(':') });
  const listening = once(socket, 'listening');
  if (socket instanceof Server) {socket.listen({ host, port, ipv6Only: true });} else {socket.bind(port, host);}
  await listening;
  const address = socket.address() as AddressInfo;
  await new Promise<void>((resolve) => {socket.close(() => resolve());});
  return address.port;
}

let ipv6Listener: Promise<boolean> | undefined;

function listensOnIPv6(): Promise<boolean> {
  return ipv6Listener ??= reservePort('tcp', '::', 0).then(() => true, () => false);
}

function validatePort(containerPort: string, hostIp: string, first: number, last: number): void {
  if (!/^\d+\/(tcp|udp|sctp)$/.test(containerPort) || !Number.isInteger(first) || first > last || last > 65535 || (!first && last)) {
    throw new ImageEngineError(400, 'Port bindings must use a valid container port and host port');
  }
  if (hostIp !== '0.0.0.0' && hostIp !== '::' && !isIP(hostIp)) {
    throw new ImageEngineError(400, 'HostIp must be an IPv4 or IPv6 address');
  }
}
