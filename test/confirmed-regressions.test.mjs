import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateContainerConfiguration } from '../dist/containers/config-validation.js';
import { resolveInitBinary } from '../dist/containers/init-binary.js';
import { driverLogPath, encodeDriverLog, encodeJsonLogBatch, encodeLocalLogBatch } from '../dist/containers/log-format.js';
import { listLogSegments, LogFiles } from '../dist/containers/log-storage.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { NetworkDnsManager, networkDnsStatePath } from '../dist/containers/network-dns.js';
import { PublishedPorts } from '../dist/containers/published-ports.js';
import { cleanupOrphanedContainerFiles } from '../dist/containers/recovery.js';
import { RuncRuntime } from '../dist/containers/runtime.js';
import { ContainerStore } from '../dist/containers/store.js';
import { lockDataRoot } from '../dist/daemon/data-root-lock.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

const id = (n) => n.toString(16).padStart(64, '0');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function record(n, name = 'container-' + n) {
  return { id: id(n), name, createdAt: '2026-01-01T00:00:00.000Z', imageReference: 'example:latest',
    imageId: 'sha256:' + id(n), imageConfig: {}, bundlePath: '/bundle/' + id(n), rootfsPath: '/rootfs/' + id(n),
    stdoutPath: '/stdout/' + id(n), stderrPath: '/stderr/' + id(n), runtimeLogPath: '/runtime/' + id(n),
    pidPath: '/pid/' + id(n), config: {}, hostConfig: {}, networkingConfig: {}, network: {}, mounts: [], args: [], links: [], state: {} };
}

const write = (stream, data) => new Promise((resolve, reject) => stream.write(data, (error) => error ? reject(error) : resolve()));
const closeServer = (server) => new Promise((resolve) => server.close(resolve));

test('Exact names take precedence over ID prefixes while ambiguous prefixes still fail', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  const prefix = 'c8' + '1'.repeat(62);
  const other = 'c8' + '2'.repeat(62);
  await store.save({ ...record(1, 'first'), id: prefix });
  await store.save({ ...record(2, 'second'), id: other });
  await store.save(record(3, 'c8'));
  assert.equal((await store.get('c8')).id, id(3));
  assert.equal((await store.get('/c8')).id, id(3));
  assert.equal((await store.get(prefix)).id, prefix);
  await assert.rejects(store.get('c'), { statusCode: 400, message: 'multiple IDs found with provided prefix: c' });
  await store.remove('c8');
  await assert.rejects(store.get('c8'), { statusCode: 400, message: 'multiple IDs found with provided prefix: c8' });
});

test('Damaged records are quarantined and orphan cleanup preserves their resources', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  await store.save(record(1));
  await writeFile(join(store.containersDirectory, id(2) + '.json'), '{');
  await writeFile(join(store.containersDirectory, id(3) + '.json'), '{}');
  const runtimeFiles = join(root, 'containers', 'runtime-files');
  for (const directory of [store.rootfsDirectory, store.bundlesDirectory, runtimeFiles]) {
    await mkdir(directory, { recursive: true });
    for (const n of [1, 2, 3, 4]) {await mkdir(join(directory, id(n))); }
  }
  await writeFile(join(store.rootfsDirectory, id(4) + '.ownership.json'), '{}');
  await symlink(join(root, 'native'), join(store.rootfsDirectory, id(5)));
  await writeFile(join(store.rootfsDirectory, id(5) + '.ownership.json'), '{}');
  assert.deepEqual((await store.list()).map(({ id: value }) => value), [id(1)]);
  assert.deepEqual([...await store.retainedIds()].sort(), [id(1), id(2), id(3)]);
  assert.equal((await readdir(join(root, 'containers', 'quarantine'))).length, 2);
  await cleanupOrphanedContainerFiles(store, false);
  for (const directory of [store.rootfsDirectory, store.bundlesDirectory, runtimeFiles]) {
    for (const n of [1, 2, 3]) {await access(join(directory, id(n))); }
    await assert.rejects(access(join(directory, id(4))), { code: 'ENOENT' });
  }
  await assert.rejects(access(join(store.rootfsDirectory, id(4) + '.ownership.json')), { code: 'ENOENT' });
  await access(join(store.rootfsDirectory, id(5) + '.ownership.json'));
  await cleanupOrphanedContainerFiles(store, true);
  await assert.rejects(access(join(store.rootfsDirectory, id(5) + '.ownership.json')), { code: 'ENOENT' });
});

test('Data root locks exclude other processes and are released on process exit', async (t) => {
  const root = await fixture(t);
  const moduleUrl = new URL('../dist/daemon/data-root-lock.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'import { lockDataRoot } from ' + JSON.stringify(moduleUrl) + '; await lockDataRoot(process.argv[1]); console.log("locked"); setInterval(() => {}, 1000);', root],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {if (child.exitCode === null && child.signalCode === null) {child.kill('SIGKILL');} });
  const exited = once(child, 'exit');
  const [ready] = await once(child.stdout, 'data');
  assert.match(ready.toString(), /locked/);
  await assert.rejects(lockDataRoot(root), /already in use/);
  const other = await lockDataRoot(join(root, 'other'));
  await other.close();
  child.kill('SIGKILL');
  await exited;
  const lock = await lockDataRoot(root);
  await assert.rejects(lockDataRoot(root), /already in use/);
  await lock.close();
  await (await lockDataRoot(root)).close();
});

test('Published TCP and UDP ports reject conflicts and are released', async (t) => {
  const ports = new PublishedPorts();
  t.after(() => ports.close());
  const tcp = createServer();
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const tcpPort = tcp.address().port;
  const udp = createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  const udpPort = udp.address().port;
  const container = (n, protocol, port, address = '127.0.0.1') => ({
    id: id(n), network: { rootless: false, ports: { ['80/' + protocol]: [{ HostIp: address, HostPort: String(port) }] } },
  });
  try {
    await assert.rejects(ports.claim(container(1, 'tcp', tcpPort)), { statusCode: 500, message: /already allocated/ });
    await assert.rejects(ports.claim(container(2, 'udp', udpPort)), { statusCode: 500, message: /already allocated/ });
  } finally {
    await closeServer(tcp);
    await closeServer(udp);
  }
  await ports.claim(container(1, 'tcp', tcpPort));
  await ports.claim(container(2, 'udp', udpPort));
  await assert.rejects(ports.claim(container(3, 'tcp', tcpPort, '0.0.0.0')), { statusCode: 500 });
  await ports.release(id(1));
  await ports.claim(container(3, 'tcp', tcpPort, '0.0.0.0'));
  await ports.release(id(3));
  await ports.release(id(2));
});

for (const driver of ['json-file', 'local']) {
  test(driver + ' batches writes, keeps stream order and preserves binary bytes', async (t) => {
    const root = await fixture(t);
    const paths = { stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
    const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: driver });
    let writes = 0;
    const handle = writer.handles.driver;
    const originalWrite = handle.writeFile.bind(handle);
    handle.writeFile = async (...args) => {writes++; return originalWrite(...args);};
    const lines = Buffer.from('hello\n'.repeat(5000));
    await write(writer.stdout, lines);
    assert.equal(writes, 1);
    const files = await LogFiles.open(paths);
    t.after(() => files.close());
    await readLogBatch(paths, [], files);
    const binary = Buffer.from([0xff, 0xfe, 0x0a]);
    await write(writer.stderr, binary);
    await write(writer.stdout, 'part');
    await write(writer.stdout, 'ial\n');
    await writer.close();
    assert.deepEqual((await readLogBatch(paths, [1, 2], files)).map(({ stream, content }) => [stream, content]),
      [[2, binary], [1, Buffer.from('partial\n')]]);
    const [segment] = await listLogSegments(paths);
    assert.equal((await readFile(segment.stdoutPath)).length, 0);
    assert.equal((await readFile(segment.stderrPath)).length, 0);
    assert.ok((await readFile(driverLogPath(segment, driver))).length > lines.length);
    const reopened = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: driver });
    await write(reopened.stdout, 'after\n');
    await reopened.close();
    assert.deepEqual((await readLogBatch(paths, [1, 2], files)).map(({ content }) => content), [Buffer.from('after\n')]);
  });
}

test('Container configuration rejects malformed commands, environment and host settings', () => {
  for (const config of [
    { Cmd: 'echo' }, { Entrypoint: ['ok', null] }, { Env: [null, 5, {}] }, { Shell: 1 },
    { HostConfig: [] }, { HostConfig: { CapAdd: ['MADE_UP'] } }, { HostConfig: { CapDrop: [null] } },
    { HostConfig: { Dns: ['invalid'] } }, { HostConfig: { DnsSearch: ['bad value'] } },
    { HostConfig: { DnsOptions: [1] } }, { HostConfig: { CpuShares: 2 ** 53 } }, { HostConfig: { Init: 'true' } },
  ]) {assert.throws(() => validateContainerConfiguration(config), { statusCode: 400 });}
  assert.doesNotThrow(() => validateContainerConfiguration({ Cmd: ['echo'], Env: ['A=b', 'REMOVE'],
    HostConfig: { CapAdd: ['NET_ADMIN', 'ALL'], CapDrop: ['CAP_CHOWN'], Dns: ['127.0.0.1', '::1'], CpuShares: 512, Init: true } }));
});

test('Batch log encoders match individual records', () => {
  const time = 1700000000000;
  const attributes = { z: 'last', a: 'quoted"value' };
  const lines = [Buffer.from('hello\n'), Buffer.from('🌍\n'), Buffer.from('\n')];
  for (const type of ['json-file', 'local']) {
    const config = { type };
    const expected = Buffer.concat(lines.map((line) => encodeDriverLog(config, 2, line, time, attributes)));
    const batch = (type === 'json-file' ? encodeJsonLogBatch : encodeLocalLogBatch)(2, Buffer.concat(lines), time, attributes);
    assert.deepEqual(batch, expected);
  }
  for (const text of ['\n', 'one\n\nthree\n', 'tab\tquote"slash\\\r\n', 'control\u0000\n']) {
    const attrs = { tag: '$& $1' };
    const records = text.slice(0, -1).split('\n').map((line) =>
      encodeDriverLog({ type: 'json-file' }, 1, Buffer.from(line + '\n'), time, attrs));
    assert.deepEqual(encodeJsonLogBatch(1, Buffer.from(text), time, attrs), Buffer.concat(records));
  }
  assert.equal(encodeJsonLogBatch(1, Buffer.from([0xff, 0x0a]), time, {}), undefined);
  assert.equal(encodeLocalLogBatch(1, Buffer.from('partial'), time, {}), undefined);
  assert.equal(encodeLocalLogBatch(1, Buffer.from('x'.repeat(16384) + '\n'), time, {}), undefined);
});

test('Init is included in the OCI process and mounted read-only', async (t) => {
  const root = await fixture(t);
  const init = join(root, 'init');
  await writeFile(init, '#!/bin/sh\n');
  await chmod(init, 0o700);
  assert.equal(await resolveInitBinary(init), init);
  await assert.rejects(resolveInitBinary(join(root, 'missing')), { statusCode: 500 });
  const runtime = new RuncRuntime({ dataRoot: root }, { initPath: init });
  const container = { ...record(1), rootfsPath: join(root, 'rootfs'), bundlePath: join(root, 'bundle'),
    pidPath: join(root, 'run', 'pid'), path: '/app', args: ['arg'], hostConfig: { Init: true },
    network: { mode: 'none', namespacePath: '', networkId: 'none', ports: {} } };
  await mkdir(container.rootfsPath);
  await runtime.createBundle(container);
  const spec = JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8'));
  assert.deepEqual(spec.process.args, ['/dev/init', '--', '/app', 'arg']);
  assert.ok(spec.mounts.some((mount) => mount.destination === '/dev/init' && mount.source === init && mount.options.includes('ro')));
});

test('DNS refresh ignores stopped containers and default bridge endpoints', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  const bridge = { mode: 'bridge', networkId: 'default', networkName: 'bridge', rootless: false, ports: {} };
  const custom = { ...bridge, networkId: 'custom', networkName: 'app', ipAddress: '172.28.1.2' };
  const records = Array.from({ length: 200 }, (_, index) => ({
    ...record(index + 1), network: custom, state: { running: false },
  }));
  records[0] = { ...records[0], network: bridge, state: { running: true } };
  for (let offset = 0; offset < records.length; offset += 32) {
    await Promise.all(records.slice(offset, offset + 32).map((item) =>
      writeFile(join(store.containersDirectory, item.id + '.json'), JSON.stringify(item))));
  }
  const dns = new NetworkDnsManager(store, { runningOnly: true });
  await dns.refreshAll();
  const path = networkDnsStatePath(store, id(1));
  await assert.rejects(access(path), { code: 'ENOENT' });
  assert.equal((await store.listActive()).length, 1);
  assert.equal((await store.listForNetwork('default')).length, 1);
  await dns.refreshAll(id(2));
  await access(networkDnsStatePath(store, id(2)));
  await assert.rejects(access(networkDnsStatePath(store, id(3))), { code: 'ENOENT' });
});
