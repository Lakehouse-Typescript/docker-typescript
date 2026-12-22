import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { createServer, isIP, type Server } from 'node:net';
import { ImageEngineError } from '../images/errors.js';
import { type StoredContainer } from './types.js';

type Binding = Readonly<{ address: string; port: number; protocol: string; family: number }>;
type Socket = Server | DatagramSocket;
type Claim = { bindings: Binding[]; sockets: Socket[]; ready: Promise<void> };

export class PublishedPorts {
  private readonly claims = new Map<string, Claim>();

  async claim(container: StoredContainer, restoring = false): Promise<void> {
    if (this.claims.has(container.id)) {return this.claims.get(container.id)!.ready;}
    const bindings: Binding[] = [];
    for (const [port, entries] of Object.entries(container.network.ports ?? {})) {
      const protocol = port.split('/')[1] ?? 'tcp';
      for (const entry of entries) {
        const binding = { address: entry.HostIp, port: Number(entry.HostPort), protocol, family: isIP(entry.HostIp) };
        if ([...bindings, ...[...this.claims.values()].flatMap((claim) => claim.bindings)].some((other) => overlaps(binding, other))) {
          throw portInUse(binding);
        }
        bindings.push(binding);
      }
    }
    if (!bindings.length) {return;}
    const claim: Claim = { bindings, sockets: [], ready: Promise.resolve() };
    this.claims.set(container.id, claim);
    claim.ready = (async () => {
      try {
        for (const binding of bindings) {
          if (binding.protocol !== 'tcp' && binding.protocol !== 'udp') {continue;}
          // Rootless forwarding owns the host socket. Check availability before
          // starting it, and retain the in-memory reservation while it runs.
          if (container.network.rootless && restoring) {continue;}
          const socket = await bind(binding);
          if (container.network.rootless) {await closeSocket(socket);}
          else {claim.sockets.push(socket);}
        }
      } catch (error) {
        await Promise.all(claim.sockets.map(closeSocket));
        if (this.claims.get(container.id) === claim) {this.claims.delete(container.id);}
        throw error;
      }
    })();
    await claim.ready;
  }

  async release(id: string): Promise<void> {
    const claim = this.claims.get(id);
    if (!claim) {return;}
    await claim.ready.catch(() => undefined);
    await Promise.all(claim.sockets.map(closeSocket));
    claim.sockets.length = 0;
    if (this.claims.get(id) === claim) {this.claims.delete(id);}
  }

  async close(): Promise<void> {
    await Promise.all([...this.claims.keys()].map((id) => this.release(id)));
  }
}

function overlaps(left: Binding, right: Binding): boolean {
  const wildcard = (address: string): boolean => address === '0.0.0.0' || address === '::';
  return left.protocol === right.protocol && left.port === right.port && left.family === right.family
    && (left.address === right.address || wildcard(left.address) || wildcard(right.address));
}

function portInUse(binding: Binding): ImageEngineError {
  return new ImageEngineError(500, 'Bind for ' + binding.address + ':' + binding.port + ' failed: port is already allocated');
}

async function bind(binding: Binding): Promise<Socket> {
  try {
    if (binding.protocol === 'tcp') {
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: binding.address, port: binding.port, ipv6Only: true }, () => {server.off('error', reject); resolve();});
      });
      server.on('error', () => undefined);
      server.unref();
      return server;
    }
    const socket = createSocket(binding.family === 6 ? 'udp6' : 'udp4');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(binding.port, binding.address, () => {socket.off('error', reject); resolve();});
    });
    socket.on('error', () => undefined);
    socket.unref();
    return socket;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {throw portInUse(binding);}
    throw new ImageEngineError(500, 'Could not bind ' + binding.address + ':' + binding.port + ': ' + String(error), { cause: error });
  }
}

async function closeSocket(socket: Socket): Promise<void> {
  await new Promise<void>((resolve) => {
    try {socket.close(() => resolve());} catch {resolve();}
  });
}
