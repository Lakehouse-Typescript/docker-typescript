import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RootlessPortProxies } from '../dist/containers/rootless-port-proxy.js';

async function tcpPort(host, handler = (socket) => socket.end()) {
  const server = createServer(handler);
  server.listen(0, host);
  await once(server, 'listening');
  return server;
}

async function udpPort(host) {
  const socket = createSocket(host === '::1' ? 'udp6' : 'udp4');
  socket.bind(0, host);
  await once(socket, 'listening');
  return socket;
}

test('IPv6 host proxies forward TCP and UDP and release their listeners', async (t) => {
  let tcpReservation;
  let udpReservation;
  try {
    tcpReservation = await tcpPort('::1');
    udpReservation = await udpPort('::1');
  } catch (error) {
    if (tcpReservation) {await new Promise((resolve) => tcpReservation.close(resolve));}
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {
      t.skip('IPv6 loopback is unavailable');
      return;
    }
    throw error;
  }
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-proxy-'));
  const proxies = new RootlessPortProxies();
  const tcp = await tcpPort('127.0.0.1', (socket) => socket.pipe(socket));
  const udp = await udpPort('127.0.0.1');
  udp.on('message', (message, peer) => udp.send(message, peer.port, peer.address));
  const tcpHostPort = tcpReservation.address().port;
  const udpHostPort = udpReservation.address().port;
  await new Promise((resolve) => tcpReservation.close(resolve));
  udpReservation.close();
  try {
    const runtime = join(root, 'runtime');
    await mkdir(runtime);
    await writeFile(join(runtime, 'shared-forwards.json'), JSON.stringify([
      { protocol: 'tcp', proxy: { hostIp: '::1', hostPort: tcpHostPort, loopbackPort: tcp.address().port } },
      { protocol: 'udp', proxy: { hostIp: '::1', hostPort: udpHostPort, loopbackPort: udp.address().port } },
    ]));
    const container = {
      id: 'fixture', pidPath: join(runtime, 'container.pid'),
      network: { rootlessNamespace: { pid: 1, directory: root }, ports: {
        '80/tcp': [{ HostIp: '::1', HostPort: String(tcpHostPort) }],
        '53/udp': [{ HostIp: '::1', HostPort: String(udpHostPort) }],
      } },
    };
    await proxies.start(container);
    const client = createConnection({ host: '::1', port: tcpHostPort });
    await once(client, 'connect');
    client.write('tcp message');
    assert.equal((await once(client, 'data'))[0].toString(), 'tcp message');
    client.destroy();
    const datagram = createSocket('udp6');
    try {
      datagram.send('udp message', udpHostPort, '::1');
      assert.equal((await once(datagram, 'message'))[0].toString(), 'udp message');
    } finally {datagram.close();}
    await proxies.stop(container.id);
    const rebound = createServer();
    rebound.listen(tcpHostPort, '::1');
    await once(rebound, 'listening');
    await new Promise((resolve) => rebound.close(resolve));
  } finally {
    await proxies.stop('fixture');
    await new Promise((resolve) => tcp.close(resolve));
    udp.close();
    await rm(root, { recursive: true, force: true });
  }
});
