import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answerDnsPacket, hasEmbeddedDns, NetworkDnsManager, networkDnsStatePath } from '../dist/containers/network-dns.js';

function container(id, name, networkId, networkName, ipAddress, extra = {}) {
  return { id, name, config: {}, hostConfig: { Dns: ['127.0.0.1'] }, state: { running: false },
    network: { mode: 'bridge', networkId, networkName, ipAddress, ipv6Address: '', rootless: true, bridgeName: '',
      gateway: '', prefixLength: 24, macAddress: '', subnet: '', namespacePath: '', ports: {}, aliases: [], links: [], ...extra } };
}

function query(name, type = 1, dnsClass = 1) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = name.split('.').map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
  const fields = Buffer.alloc(5);
  fields.writeUInt16BE(type, 1);
  fields.writeUInt16BE(dnsClass, 3);
  return Buffer.concat([header, ...labels, fields]);
}

test('Embedded DNS records respect network isolation, aliases and swarm records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = container('1111111111111111', 'web', 'app-id', 'app', '172.28.50.2',
    { aliases: ['frontend'], links: ['db:database', 'db:invalid alias'] });
  const second = container('2222222222222222', 'db', 'app-id', 'app', '172.28.50.3', { ipv6Address: 'fd42::3' });
  const other = container('3333333333333333', 'private', 'other-id', 'other', '172.28.51.2');
  second.state.running = true;
  other.state.running = true;
  const store = { dataRoot: root, async list() {return [first, second, other];} };
  const dns = new NetworkDnsManager(store);
  assert.equal(hasEmbeddedDns(first.network, first.id), false);
  await dns.updateSwarmNetworkDnsRecords([{ networkId: 'app-id', name: 'Service.', ipv4: ['172.28.50.9', 'invalid'], ipv6: ['fd42::9'] },
    { networkId: 'other-id', name: 'hidden', ipv4: ['172.28.51.9'] },
    { networkId: 'app-id', name: 'malformed', ipv4: ['invalid'], ipv6: 'not-an-array' },
    { networkId: 12, name: 'missing-network', ipv4: ['172.28.50.10'] },
    { networkId: 'app-id', name: 'invalid name', ipv4: ['172.28.50.11'] }]);
  const path = networkDnsStatePath(store, first.id);
  let state = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(state.records.frontend.ipv4, ['172.28.50.2']);
  assert.deepEqual(state.records.database, { ipv4: ['172.28.50.3'], ipv6: ['fd42::3'] });
  assert.deepEqual(state.records['service.app'], { ipv4: ['172.28.50.9'], ipv6: ['fd42::9'] });
  assert.equal(state.records.private, undefined);
  assert.equal(state.records.hidden, undefined);
  assert.deepEqual(state.upstreams, ['127.0.0.1']);
  await dns.updateSwarmNetworkDnsRecordsForNetwork('app-id', []);
  state = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(state.records.service, undefined);
  const replacement = { ...first, config: { Hostname: 'new-host', Labels: { 'com.docker.swarm.task.id': 'task' } } };
  await dns.refreshAll(first.id, replacement);
  state = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(state.records['new-host']);
  assert.equal(state.records.frontend, undefined);
});

test('DNS answers IPv4, IPv6 and reverse queries and rejects malformed packets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-wire-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, 'state.json');
  await writeFile(statePath, JSON.stringify({ records: {
    web: { ipv4: ['172.28.50.2'], ipv6: ['fd42::2', '::ffff:192.0.2.1'] },
    invalid: { ipv4: ['not-an-ip'], ipv6: ['also-not-an-ip'] },
  }, upstreams: [] }));
  const ipv4 = await answerDnsPacket(query('WEB'), statePath);
  assert.equal(ipv4.readUInt16BE(0), 0x1234);
  assert.equal(ipv4.readUInt16BE(6), 1);
  assert.deepEqual([...ipv4.subarray(-4)], [172, 28, 50, 2]);
  const ipv6 = await answerDnsPacket(query('web', 28), statePath);
  assert.equal(ipv6.readUInt16BE(6), 2);
  assert.deepEqual([...ipv6.subarray(-4)], [192, 0, 2, 1]);
  assert.equal((await answerDnsPacket(query('invalid'), statePath)).readUInt16BE(6), 0);
  assert.equal((await answerDnsPacket(query('invalid', 28), statePath)).readUInt16BE(6), 0);
  const ptr = await answerDnsPacket(query('2.50.28.172.in-addr.arpa', 12), statePath);
  assert.equal(ptr.readUInt16BE(6), 1);
  assert.equal(ptr.subarray(-5).toString('hex'), '0377656200');
  const malformedPtr = await answerDnsPacket(query('invalid.in-addr.arpa', 12), statePath);
  assert.equal(malformedPtr.readUInt16BE(2) & 15, 2);
  assert.equal((await answerDnsPacket(query('999.1.1.1.in-addr.arpa', 12), statePath)).readUInt16BE(2) & 15, 2);
  const unknown = await answerDnsPacket(query('unknown'), statePath);
  assert.equal(unknown.readUInt16BE(2) & 15, 2);
  const invalidClass = await answerDnsPacket(query('web', 1, 3), statePath);
  assert.equal(invalidClass.readUInt16BE(2) & 15, 1);
  const malformed = await answerDnsPacket(Buffer.from([0x12, 0x34]), statePath);
  assert.equal(malformed.length, 12);
  assert.equal(malformed.readUInt16BE(2) & 15, 1);
  const truncatedName = Buffer.alloc(17);
  truncatedName.writeUInt16BE(1, 4);
  truncatedName[12] = 4;
  truncatedName.write('test', 13, 'ascii');
  assert.equal((await answerDnsPacket(truncatedName, statePath)).readUInt16BE(2) & 15, 1);
  const invalidLabel = Buffer.alloc(17);
  invalidLabel.writeUInt16BE(1, 4);
  invalidLabel[12] = 0x40;
  assert.equal((await answerDnsPacket(invalidLabel, statePath)).readUInt16BE(2) & 15, 1);
  const loop = Buffer.alloc(18);
  loop.writeUInt16BE(1, 4);
  loop[12] = 0xc0;
  loop[13] = 12;
  assert.equal((await answerDnsPacket(loop, statePath)).readUInt16BE(2) & 15, 1);
});

test('DNS forwarding retries failed upstreams and preserves negative answers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-forward-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, 'state.json');
  await writeFile(statePath, JSON.stringify({ records: {}, upstreams: ['invalid', '127.0.0.2', '::1', '127.0.0.3'] }));
  const original = dgram.createSocket;
  const calls = [];
  let closed = 0;
  let finalStatus = 3;
  let failSend = false;
  dgram.createSocket = (family) => {
    const socket = new EventEmitter();
    socket.close = () => {closed += 1;};
    socket.send = (packet, port, address, callback) => {
      calls.push([family, port, address]);
      queueMicrotask(() => {
        if (failSend) {
          const error = new Error('send failed');
          callback(error);
          socket.emit('error', error);
          return;
        }
        if (address === '127.0.0.2') {socket.emit('error', new Error('unavailable')); return;}
        const response = Buffer.from(packet);
        response.writeUInt16BE(0x8080 | (address === '::1' ? finalStatus : 0), 2);
        socket.emit('message', response);
      });
    };
    return socket;
  };
  syncBuiltinESMExports();
  try {
    const response = await answerDnsPacket(query('missing.example'), statePath);
    assert.equal(response.readUInt16BE(2) & 15, 3);
    assert.deepEqual(calls, [['udp4', 53, '127.0.0.2'], ['udp6', 53, '::1']]);
    assert.equal(closed, 2);

    calls.length = 0;
    finalStatus = 2;
    const retried = await answerDnsPacket(query('available.example'), statePath);
    assert.equal(retried.readUInt16BE(2) & 15, 0);
    assert.deepEqual(calls, [['udp4', 53, '127.0.0.2'], ['udp6', 53, '::1'], ['udp4', 53, '127.0.0.3']]);
    assert.equal(closed, 5);

    await writeFile(statePath, JSON.stringify({ records: {}, upstreams: ['invalid'] }));
    const failed = await answerDnsPacket(query('unavailable.example'), statePath);
    assert.equal(failed.readUInt16BE(2) & 15, 2);

    calls.length = 0;
    failSend = true;
    await writeFile(statePath, '{');
    const invalidState = await answerDnsPacket(query('invalid-state.example'), statePath);
    assert.equal(invalidState.readUInt16BE(2) & 15, 2);
    assert.deepEqual(calls, [['udp4', 53, '1.1.1.1']]);
  } finally {
    dgram.createSocket = original;
    syncBuiltinESMExports();
  }
});

test('DNS refresh handles per-network records, duplicate names and secondary links', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-records-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = container('1111111111111111', 'client', 'a-id', 'alpha', '172.28.1.2', {
    links: ['db:store'], secondaryEndpoints: [{
      endpointId: 'b', networkId: 'b-id', networkName: 'beta', ipAddress: '172.28.2.2',
      aliases: [], links: ['db:store'], ipv6Address: 'fd42:2::2',
    }],
  });
  const db = container('2222222222222222', 'db', 'a-id', 'alpha', '172.28.1.3', {
    secondaryEndpoints: [{ endpointId: 'c', networkId: 'b-id', networkName: 'beta',
      ipAddress: '172.28.2.3', ipv6Address: 'fd42:2::3', aliases: [], links: [] }],
  });
  db.state.running = true;
  const store = { dataRoot: root, async list() {return [first, db];} };
  const dns = new NetworkDnsManager(store);
  await Promise.all([
    dns.updateSwarmNetworkDnsRecordsForNetwork('a-id', [
      { name: 'WEB.', ipv4: ['172.28.1.9', '172.28.1.9'], ipv6: [] },
      { name: 'invalid name', ipv4: ['172.28.1.8'] },
      { name: 'empty', ipv4: ['bad'] },
    ]),
    dns.updateSwarmNetworkDnsRecordsForNetwork('b-id', [{ name: 'worker', ipv6: ['fd42:2::9'] }]),
  ]);
  const path = networkDnsStatePath(store, first.id);
  let state = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(state.records.store.ipv4, ['172.28.1.3']);
  assert.deepEqual(state.records['store.beta'], { ipv4: ['172.28.2.3'], ipv6: ['fd42:2::3'] });
  assert.deepEqual(state.records.web.ipv4, ['172.28.1.9']);
  assert.deepEqual(state.records['worker.beta'].ipv6, ['fd42:2::9']);
  assert.equal(state.records['invalid name'], undefined);
  await dns.updateSwarmNetworkDnsRecordsForNetwork('a-id', []);
  state = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(state.records.web, undefined);
  assert.ok(state.records.worker);
  await dns.stop(first.id);
});

test('DNS refresh falls back to usable host resolvers when configured servers are invalid', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-upstreams-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = container('1111111111111111', 'empty-dns', 'bridge-id', 'bridge', '172.28.1.2');
  empty.hostConfig = { Dns: 'not-an-array' };
  const invalid = container('2222222222222222', 'invalid-dns', 'bridge-id', 'bridge', '172.28.1.3');
  invalid.hostConfig = { Dns: ['invalid', '127.0.0.11', '::1'] };
  const dns = new NetworkDnsManager({ dataRoot: root, async list() {return [empty, invalid];} });
  await dns.refreshAll();
  for (const item of [empty, invalid]) {
    const state = JSON.parse(await readFile(networkDnsStatePath({ dataRoot: root }, item.id), 'utf8'));
    assert.ok(state.upstreams.length > 0);
    assert.ok(state.upstreams.every((address) => /^(?:\d{1,3}\.){3}\d{1,3}$|:/.test(address)));
  }
});
