import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RootlessPortProxies } from '../dist/containers/rootless-port-proxy.js';

async function udp(host, prefix) {
  const socket = createSocket(host === '::1' ? 'udp6' : 'udp4');
  socket.bind(0, host);
  await once(socket, 'listening');
  if (prefix) {socket.on('message', (data, peer) => socket.send(Buffer.concat([Buffer.from(prefix), data]), peer.port, peer.address));}
  return socket;
}

test('Rootless UDP proxies follow target changes for an existing client', { timeout: 10000 }, async (t) => {
  let reservation;
  try {reservation = await udp('::1');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {t.skip('IPv6 loopback is unavailable'); return;}
    throw error;
  }
  const hostPort = reservation.address().port;
  reservation.close();
  const first = await udp('127.0.0.1', 'first:');
  const second = await udp('127.0.0.1', 'second:');
  const client = await udp('::1');
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-proxy-lifecycle-'));
  const proxies = new RootlessPortProxies();
  t.after(async () => {
    await proxies.stop('fixture');
    first.close(); second.close(); client.close();
    await rm(root, { recursive: true, force: true });
  });
  const runtime = join(root, 'runtime');
  await mkdir(runtime);
  const forwards = (port) => writeFile(join(runtime, 'shared-forwards.json'), JSON.stringify([
    { protocol: 'udp', proxy: { hostIp: '::1', hostPort, loopbackPort: port } },
  ]));
  await forwards(first.address().port);
  await proxies.start({ id: 'fixture', pidPath: join(runtime, 'container.pid'), network: {
    rootlessNamespace: { pid: 1, directory: root }, ports: { '53/udp': [{ HostIp: '::1', HostPort: String(hostPort) }] },
  } });
  const exchange = async () => {
    const reply = once(client, 'message');
    client.send('hello', hostPort, '::1');
    return (await reply)[0].toString();
  };
  assert.equal(await exchange(), 'first:hello');
  await forwards(second.address().port);
  assert.equal(await exchange(), 'second:hello');
});

test('Rootless proxy startup releases earlier listeners when a binding fails', { timeout: 10000 }, async (t) => {
  const probe = createServer();
  try {probe.listen(0, '::1'); await once(probe, 'listening');}
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) {t.skip('IPv6 loopback is unavailable'); return;}
    throw error;
  }
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const proxies = new RootlessPortProxies();
  t.after(() => proxies.stop('fixture'));
  const binding = [{ HostIp: '::1', HostPort: String(port) }];
  await assert.rejects(proxies.start({ id: 'fixture', pidPath: '/tmp/container.pid', network: {
    rootlessNamespace: { pid: 1 }, ports: { '80/tcp': binding, '81/tcp': binding },
  } }), { code: 'EADDRINUSE' });
  const rebound = createServer();
  rebound.listen(port, '::1');
  await once(rebound, 'listening');
  await new Promise((resolve) => rebound.close(resolve));
});
