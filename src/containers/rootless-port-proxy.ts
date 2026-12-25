import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { createConnection, createServer, isIPv6, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { rootlessProxyTargets } from './network-hook.js';
import { type StoredContainer } from './types.js';

type Binding = Readonly<{ hostIp: string; hostPort: number; protocol: 'tcp' | 'udp' }>;
export type PortProxy = { close: () => Promise<void> };

export class RootlessPortProxies {
  private readonly active = new Map<string, PortProxy[]>();

  async start(container: StoredContainer): Promise<void> {
    if (!container.network.rootlessNamespace) {return;}
    await this.stop(container.id);
    const bindings: Binding[] = [];
    for (const [port, entries] of Object.entries(container.network.ports)) {
      const protocol = port.split('/')[1];
      if (protocol !== 'tcp' && protocol !== 'udp') {continue;}
      for (const entry of entries) {
        if (entry.HostIp.includes(':')) {
          bindings.push({ hostIp: entry.HostIp, hostPort: Number(entry.HostPort), protocol });
        }
      }
    }
    if (!bindings.length) {return;}
    const proxies: PortProxy[] = [];
    const path = join(dirname(container.pidPath), 'slirp.pid');
    try {
      for (const binding of bindings) {
        const target = async (): Promise<number> => {
          const forwards = await rootlessProxyTargets(path);
          const forward = forwards.find((item) => item.protocol === binding.protocol
            && item.proxy?.hostIp === binding.hostIp && item.proxy.hostPort === binding.hostPort);
          if (!forward?.proxy) {throw new Error('Rootless port forwarding is not ready');}
          return forward.proxy.loopbackPort;
        };
        proxies.push(binding.protocol === 'tcp' ? await tcpProxy(binding, target) : await udpProxy(binding, target));
      }
      this.active.set(container.id, proxies);
    } catch (error) {
      await Promise.all(proxies.map((proxy) => proxy.close()));
      throw error;
    }
  }

  async stop(id: string): Promise<void> {
    const proxies = this.active.get(id);
    if (!proxies) {return;}
    this.active.delete(id);
    await Promise.all(proxies.map((proxy) => proxy.close()));
  }
}

/** Passes the connections of a host port on to the loopback port that `target` returns for each one. */
export async function tcpProxy(binding: Binding, target: () => Promise<number>): Promise<PortProxy> {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    void target().then((port) => {
      if (client.destroyed) {return;}
      const upstream = createConnection({ host: '127.0.0.1', port });
      sockets.add(upstream);
      upstream.once('close', () => {
        sockets.delete(upstream);
        if (!upstream.readableEnded) {client.destroy();}
      });
      upstream.on('error', () => {upstream.destroy(); client.destroy();});
      client.once('close', () => upstream.destroy());
      client.pipe(upstream).pipe(client);
    }).catch(() => client.destroy());
  });
  await listen(server, binding);
  return { close: async () => {
    for (const socket of sockets) {socket.destroy();}
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } };
}

async function listen(server: Server, binding: Binding): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: binding.hostIp, port: binding.hostPort, ipv6Only: true }, () => {
      server.off('error', reject);
      server.on('error', () => undefined);
      resolve();
    });
  });
}

/** Does the same for datagrams. `target` gets the port that the sender used last, if there is one. */
export async function udpProxy(binding: Binding, target: (current?: number) => Promise<number>): Promise<PortProxy> {
  const listener = isIPv6(binding.hostIp) ? createSocket({ type: 'udp6', ipv6Only: true }) : createSocket('udp4');
  const flows = new Map<string, { socket: DatagramSocket; port: number; timer: NodeJS.Timeout }>();
  let closed = false;
  const remove = (key: string): void => {
    const flow = flows.get(key);
    if (!flow) {return;}
    flows.delete(key);
    clearTimeout(flow.timer);
    try {flow.socket.close();} catch { /* The socket may already be closed. */ }
  };
  listener.on('message', (message, peer) => {
    const key = peer.address + '%' + peer.port;
    void target(flows.get(key)?.port).then((port) => {
      if (closed) {return;}
      let flow = flows.get(key);
      if (flow && flow.port !== port) {remove(key); flow = undefined;}
      if (!flow) {
        if (flows.size >= 4096) {return;}
        const socket = createSocket('udp4');
        const timer = setTimeout(() => remove(key), 30_000);
        timer.unref();
        flow = { socket, port, timer };
        flows.set(key, flow);
        socket.on('error', () => remove(key));
        socket.on('message', (reply) => {
          if (!closed) {listener.send(reply, peer.port, peer.address, () => undefined);}
        });
      }
      flow.timer.refresh();
      flow.socket.send(message, port, '127.0.0.1', () => undefined);
    }).catch(() => undefined);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.bind(binding.hostPort, binding.hostIp, () => {
        listener.off('error', reject);
        listener.on('error', () => undefined);
        resolve();
      });
    });
  } catch (error) {
    try {listener.close();} catch { /* Binding failed before the socket opened. */ }
    throw error;
  }
  return { close: async () => {
    closed = true;
    for (const key of flows.keys()) {remove(key);}
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  } };
}
