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
    const datagram = createSocket('udp6');
    try {
      datagram.send('udp message', udpHostPort, '::1');
      assert.equal((await once(datagram, 'message'))[0].toString(), 'udp message');
    } finally {datagram.close();}
    await proxies.stop(container.id);
    await once(client, 'close');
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

test('Rootless UDP proxy replaces a flow when its forwarded port changes', { timeout: 10000 }, async (t) => {
  let reservation;
  try {reservation = await udpPort('::1');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {
      t.skip('IPv6 loopback is unavailable');
      return;
    }
    throw error;
  }
  const hostPort = reservation.address().port;
  reservation.close();

  const root = await mkdtemp(join(tmpdir(), 'docker-ts-proxy-dynamic-'));
  const runtime = join(root, 'runtime');
  await mkdir(runtime);
  const forwardsPath = join(runtime, 'shared-forwards.json');
  const first = await udpPort('127.0.0.1');
  const second = await udpPort('127.0.0.1');
  first.on('message', (_message, peer) => first.send('first target', peer.port, peer.address));
  second.on('message', (_message, peer) => second.send('second target', peer.port, peer.address));
  const proxies = new RootlessPortProxies();
  const container = { id: 'dynamic', pidPath: join(runtime, 'container.pid'), network: {
    rootlessNamespace: { pid: 1 }, ports: { '53/udp': [{ HostIp: '::1', HostPort: String(hostPort) }] },
  } };
  const datagram = createSocket('udp6');
  try {
    await writeFile(forwardsPath, JSON.stringify([
      { protocol: 'udp', proxy: { hostIp: '::1', hostPort, loopbackPort: first.address().port } },
    ]));
    await proxies.start(container);
    const sendAndReceive = async () => {
      const reply = once(datagram, 'message');
      datagram.send('request', hostPort, '::1');
      return (await reply)[0].toString();
    };
    assert.equal(await sendAndReceive(), 'first target');

    await writeFile(forwardsPath, JSON.stringify([
      { protocol: 'udp', proxy: { hostIp: '::1', hostPort, loopbackPort: second.address().port } },
    ]));
    assert.equal(await sendAndReceive(), 'second target');
  } finally {
    datagram.close();
    await proxies.stop(container.id);
    first.close();
    second.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Rootless proxy ignores unmanaged and unsupported port mappings', async () => {
  const proxies = new RootlessPortProxies();
  await proxies.start({ id: 'unmanaged', network: { ports: {
    '80/tcp': [{ HostIp: '::1', HostPort: '12345' }],
  } } });
  await proxies.start({ id: 'unsupported', pidPath: '/tmp/container.pid', network: {
    rootlessNamespace: { pid: 1 }, ports: {
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '12345' }],
      '53/sctp': [{ HostIp: '::1', HostPort: '12346' }],
    },
  } });
  await proxies.stop('missing');
});

test('Rootless TCP proxy closes clients when forwarding state is unavailable', { timeout: 10000 }, async (t) => {
  let reservation;
  try {reservation = await tcpPort('::1');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {t.skip('IPv6 loopback is unavailable'); return;}
    throw error;
  }
  const hostPort = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-proxy-unready-'));
  const runtime = join(root, 'runtime');
  await mkdir(runtime);
  await writeFile(join(runtime, 'shared-forwards.json'), '[]');
  const proxies = new RootlessPortProxies();
  t.after(async () => {await proxies.stop('fixture'); await rm(root, { recursive: true, force: true });});
  await proxies.start({ id: 'fixture', pidPath: join(runtime, 'container.pid'), network: {
    rootlessNamespace: { pid: 1 }, ports: { '80/tcp': [{ HostIp: '::1', HostPort: String(hostPort) }] },
  } });
  const client = createConnection({ host: '::1', port: hostPort });
  client.on('error', () => undefined);
  await once(client, 'close');
});

test('Rootless TCP proxy skips clients that disconnect before forwarding state loads', { timeout: 10000 }, async (t) => {
  let reservation;
  try {reservation = await tcpPort('::1');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {t.skip('IPv6 loopback is unavailable'); return;}
    throw error;
  }
  const hostPort = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-proxy-early-close-'));
  const runtime = join(root, 'runtime');
  await mkdir(runtime);
  await writeFile(join(runtime, 'shared-forwards.json'), JSON.stringify([
    { protocol: 'tcp', proxy: { hostIp: '::1', hostPort, loopbackPort: 65534 } },
  ]));
  const proxies = new RootlessPortProxies();
  t.after(async () => {await proxies.stop('fixture'); await rm(root, { recursive: true, force: true });});
  await proxies.start({ id: 'fixture', pidPath: join(runtime, 'container.pid'), network: {
    rootlessNamespace: { pid: 1 }, ports: { '80/tcp': [{ HostIp: '::1', HostPort: String(hostPort) }] },
  } });
  const client = createConnection({ host: '::1', port: hostPort });
  client.once('connect', () => client.destroy());
  client.on('error', () => undefined);
  await once(client, 'close');
});

test('Rootless UDP proxy closes its first listener when a later binding fails', { timeout: 10000 }, async (t) => {
  let reservation;
  try {reservation = await udpPort('::1');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {t.skip('IPv6 loopback is unavailable'); return;}
    throw error;
  }
  const hostPort = reservation.address().port;
  reservation.close();
  const proxies = new RootlessPortProxies();
  await assert.rejects(proxies.start({ id: 'fixture', pidPath: '/tmp/container.pid', network: {
    rootlessNamespace: { pid: 1 }, ports: {
      '53/udp': [{ HostIp: '::1', HostPort: String(hostPort) }],
      '54/udp': [{ HostIp: '::1', HostPort: String(hostPort) }],
    },
  } }), { code: 'EADDRINUSE' });
  const rebound = createSocket('udp6');
  rebound.bind(hostPort, '::1');
  await once(rebound, 'listening');
  rebound.close();
});
