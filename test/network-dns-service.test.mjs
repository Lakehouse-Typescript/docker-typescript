import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { answerNetworkDnsRequest, requestNetworkDns, startContainerNetworkDns, stopContainerNetworkDns } from '../dist/containers/network-dns.js';

const servicePath = new URL('../dist/containers/network-dns.js', import.meta.url).pathname;

async function waitForFile(path, child) {
  for (let count = 0; count < 200; count += 1) {
    try {
      const value = await readFile(path, 'utf8');
      if (value.trim()) {return value;}
    } catch {}
    if (child.exitCode !== null || child.signalCode !== null) {throw new Error('DNS service stopped before readiness');}
    await delay(25);
  }
  throw new Error('DNS service did not become ready');
}

function query(type) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1234, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const fields = Buffer.alloc(5);
  fields.writeUInt16BE(type, 1);
  fields.writeUInt16BE(1, 3);
  return Buffer.concat([header, Buffer.from([3]), Buffer.from('web'), fields]);
}

test('Embedded DNS serves UDP and framed TCP on loopback', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-service-'));
  const state = join(root, 'state.json');
  const ready = join(root, 'ready');
  const preload = join(root, 'loopback.mjs');
  await writeFile(state, JSON.stringify({ records: { web: { ipv4: ['172.28.1.2'], ipv6: ['fd42::2'] } }, upstreams: [] }));
  await writeFile(preload, `
import dgram from 'node:dgram';
import net from 'node:net';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const createSocket = dgram.createSocket;
dgram.createSocket = (...args) => {
  const socket = createSocket(...args);
  const bind = socket.bind;
  socket.bind = function(...options) {
    const callback = options.at(-1);
    return bind.call(socket, 0, '127.0.0.1', () => {
      writeFileSync(process.env.DNS_TEST_DIR + '/udp-port', String(socket.address().port));
      callback();
    });
  };
  return socket;
};
const createServer = net.createServer;
net.createServer = (...args) => {
  const server = createServer(...args);
  const listen = server.listen;
  server.listen = function(...options) {
    const callback = options.at(-1);
    return listen.call(server, 0, '127.0.0.1', () => {
      writeFileSync(process.env.DNS_TEST_DIR + '/tcp-port', String(server.address().port));
      callback();
    });
  };
  return server;
};
syncBuiltinESMExports();
`);
  const child = spawn(process.execPath, ['--import', preload, servicePath, state, ready], {
    env: { ...process.env, DNS_TEST_DIR: root }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {stderr += chunk;});
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(await waitForFile(ready, child), String(child.pid), stderr);
  const udpPort = Number(await readFile(join(root, 'udp-port'), 'utf8'));
  const tcpPort = Number(await readFile(join(root, 'tcp-port'), 'utf8'));
  const udp = createSocket('udp4');
  t.after(() => udp.close());
  const received = once(udp, 'message', { signal: AbortSignal.timeout(5000) });
  udp.send(query(1), udpPort, '127.0.0.1');
  const [answer] = await received;
  assert.equal(answer.readUInt16BE(6), 1);
  assert.deepEqual([...answer.subarray(-4)], [172, 28, 1, 2]);

  const tcp = connect(tcpPort, '127.0.0.1');
  t.after(() => tcp.destroy());
  await once(tcp, 'connect');
  const frames = [];
  let pending = Buffer.alloc(0);
  const replies = new Promise((resolve, reject) => {
    tcp.on('error', reject);
    tcp.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2 && pending.length >= pending.readUInt16BE(0) + 2) {
        const length = pending.readUInt16BE(0);
        frames.push(pending.subarray(2, length + 2));
        pending = pending.subarray(length + 2);
      }
      if (frames.length === 2) {resolve();}
    });
  });
  const framed = (packet) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(packet.length);
    return Buffer.concat([length, packet]);
  };
  const first = framed(query(28));
  tcp.write(first.subarray(0, 3));
  await delay(10);
  tcp.write(Buffer.concat([first.subarray(3), framed(query(1))]));
  await Promise.race([replies, delay(5000, undefined, { ref: false }).then(() => {throw new Error('TCP DNS timed out');})]);
  assert.equal(frames[0].readUInt16BE(6), 1);
  assert.equal(frames[0].subarray(-16).toString('hex'), 'fd420000000000000000000000000002');
  assert.deepEqual([...frames[1].subarray(-4)], [172, 28, 1, 2]);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null], stderr);
  await assert.rejects(stat(ready), { code: 'ENOENT' });
});

test('DNS service reports startup failures and missing arguments', async (t) => {
  const missing = spawn(process.execPath, [servicePath], { stdio: ['ignore', 'ignore', 'pipe'] });
  let missingError = '';
  missing.stderr.on('data', (chunk) => {missingError += chunk;});
  assert.deepEqual(await once(missing, 'close'), [2, null]);
  assert.match(missingError, /requires state and ready paths/);

  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-service-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = join(root, 'startup-error.mjs');
  await writeFile(preload, `
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
dgram.createSocket = () => { throw new Error('simulated DNS socket failure'); };
syncBuiltinESMExports();
`);
  const child = spawn(process.execPath, ['--import', preload, servicePath, join(root, 'state.json'), join(root, 'ready')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let startupError = '';
  child.stderr.on('data', (chunk) => {startupError += chunk;});
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.match(startupError, /simulated DNS socket failure/);
});

test('DNS service startup reuses its own process and cleans up failed starts', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-start-'));
  const previousPath = process.env.PATH;
  const previousScript = process.env.DNS_TEST_SCRIPT;
  const previousFailure = process.env.DNS_TEST_FAILURE;
  const previousExit = process.env.DNS_TEST_EXIT;
  const previousNoReady = process.env.DNS_TEST_NO_READY;
  const pidPath = join(root, 'service.pid');
  const statePath = join(root, 'service.json');
  const script = join(root, 'network-dns.js');
  const nsenter = join(root, 'nsenter');
  await writeFile(statePath, '{}');
  await writeFile(script, `
import { writeFileSync } from 'node:fs';
if (process.env.DNS_TEST_EXIT === 'yes') process.exit(0);
if (process.env.DNS_TEST_NO_READY !== 'yes') writeFileSync(process.argv[3], String(process.pid));
const timer = setInterval(() => {}, 1000);
process.once('SIGTERM', () => {clearInterval(timer); process.exit(0);});
`);
  await writeFile(nsenter, `#!/bin/sh
case "$*" in
  *" ip address "*|*" ip link "*)
    [ -z "$DNS_TEST_FAILURE" ] && exit 0
    echo 'simulated command failure' >&2
    exit 1 ;;
esac
while [ "$1" != "$DNS_TEST_NODE" ] && [ "$#" -gt 0 ]; do shift; done
shift
shift
exec "$DNS_TEST_NODE" "$DNS_TEST_SCRIPT" "$@"
`);
  await chmod(nsenter, 0o700);
  const previousNode = process.env.DNS_TEST_NODE;
  process.env.PATH = root;
  process.env.DNS_TEST_SCRIPT = script;
  process.env.DNS_TEST_NODE = process.execPath;
  delete process.env.DNS_TEST_FAILURE;
  t.after(async () => {
    await stopContainerNetworkDns(pidPath);
    for (const [key, value] of Object.entries({ PATH: previousPath, DNS_TEST_SCRIPT: previousScript,
      DNS_TEST_FAILURE: previousFailure, DNS_TEST_NODE: previousNode })) {
      if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
    }
    for (const [key, value] of Object.entries({ DNS_TEST_EXIT: previousExit, DNS_TEST_NO_READY: previousNoReady })) {
      if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
    }
    await rm(root, { recursive: true, force: true });
  });
  await startContainerNetworkDns(process.pid, statePath, pidPath);
  const pid = await readFile(pidPath, 'utf8');
  await startContainerNetworkDns(process.pid, statePath, pidPath);
  assert.equal(await readFile(pidPath, 'utf8'), pid);
  await stopContainerNetworkDns(pidPath);
  await assert.rejects(stat(pidPath), { code: 'ENOENT' });

  // The network hook of a rootless container asks for the service and starts the container once it runs.
  const answered = answerNetworkDnsRequest(statePath, pidPath, new AbortController().signal);
  await requestNetworkDns(pidPath);
  assert.ok(Number(await readFile(pidPath, 'utf8')) > 0);
  await answered;
  await stopContainerNetworkDns(pidPath);

  await writeFile(pidPath, String(process.pid));
  await startContainerNetworkDns(process.pid, statePath, pidPath);
  const replacementPid = Number(await readFile(pidPath, 'utf8'));
  assert.notEqual(replacementPid, process.pid);
  await stopContainerNetworkDns(pidPath);

  process.env.DNS_TEST_FAILURE = 'yes';
  await assert.rejects(startContainerNetworkDns(process.pid, statePath, pidPath), /simulated command failure/);

  delete process.env.DNS_TEST_FAILURE;
  process.env.DNS_TEST_EXIT = 'yes';
  await assert.rejects(startContainerNetworkDns(process.pid, statePath, pidPath), /exited during startup/);
  await assert.rejects(stat(pidPath), { code: 'ENOENT' });

  delete process.env.DNS_TEST_EXIT;
  process.env.DNS_TEST_NO_READY = 'yes';
  await assert.rejects(startContainerNetworkDns(process.pid, statePath, pidPath), /did not become ready/);
  await delay(50);
  await assert.rejects(stat(pidPath), { code: 'ENOENT' });
});

test('DNS startup rejects a helper process without a PID', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-no-pid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const originalSpawn = childProcess.spawn;
  let calls = 0;
  childProcess.spawn = () => {
    calls += 1;
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.unref = () => undefined;
    if (calls < 3) {
      queueMicrotask(() => child.emit('close', 0));
    } else {
      child.pid = undefined;
      queueMicrotask(() => child.emit('spawn'));
    }
    return child;
  };
  syncBuiltinESMExports();
  try {
    const pidPath = join(root, 'network-dns.pid');
    await assert.rejects(startContainerNetworkDns(1234, join(root, 'network-dns.json'), pidPath),
      /Could not start the container DNS service/);
    assert.equal(calls, 3);
    await assert.rejects(stat(pidPath), { code: 'ENOENT' });
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});

test('A container start does not wait forever for the DNS service', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dns-request-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pidPath = join(root, 'service.pid');
  const pending = requestNetworkDns(pidPath, 60);
  let requested;
  for (let count = 0; count < 100 && !requested; count += 1) {requested = await readFile(pidPath + '.request', 'utf8').catch(() => undefined);}
  assert.equal(requested, String(process.pid));
  await pending;
  await assert.rejects(stat(pidPath + '.request'), { code: 'ENOENT' });

  const controller = new AbortController();
  const answer = answerNetworkDnsRequest(join(root, 'service.json'), pidPath, controller.signal);
  controller.abort();
  await answer;
});
