import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig, parseListenTarget } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';

function ping(socketPath) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/_ping' }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve([response.statusCode, Buffer.concat(chunks).toString()]));
    });
    req.once('error', reject);
    req.end();
  });
}

test('Listener configuration validates Unix and TCP targets', async () => {
  assert.deepEqual(parseListenTarget('unix:///tmp/engine.sock'), { kind: 'unix', path: '/tmp/engine.sock' });
  assert.deepEqual(parseListenTarget('tcp://[::1]:2376'), { kind: 'tcp', host: '::1', port: 2376 });
  for (const host of ['unix://relative', 'tcp://', 'tcp://localhost', 'tcp://localhost:0',
    'tcp://localhost:99999', 'tcp://localhost:2376/path', 'tcp://localhost:2376?query', 'http://localhost']) {
    assert.throws(() => parseListenTarget(host), TypeError);
  }
  const config = defaultEngineConfig();
  await assert.rejects(startEngine({ ...config, host: 'tcp://127.0.0.1:2376' }), /mutual TLS/);
  await assert.rejects(startEngine({ ...config, host: 'unix:///tmp/engine.sock',
    tls: { caCertPath: 'unused', certPath: 'unused', keyPath: 'unused' } }), /TCP listener/);
});

test('Startup reports unsupported host platforms', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'darwin' });
    await assert.rejects(startEngine(defaultEngineConfig()), /requires a Linux host/);
  } finally {Object.defineProperty(process, 'platform', descriptor);}
});

test('Listener collisions leave the active engine available and close is idempotent', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-'));
  const socket = join(root, 'nested', 'engine.sock');
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const config = { ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot: join(root, 'first'), cdiSpecDirs: [] };
  engine = await startEngine(config);
  assert.deepEqual(await ping(socket), [200, 'OK']);
  let rejectedUpgradeDestroyed = false;
  engine.server.emit('upgrade', {}, { destroy() {rejectedUpgradeDestroyed = true;} }, Buffer.alloc(0));
  assert.equal(rejectedUpgradeDestroyed, true);
  await assert.rejects(startEngine({ ...config, dataRoot: join(root, 'second') }), { code: 'EADDRINUSE' });
  assert.deepEqual(await ping(socket), [200, 'OK']);
  await Promise.all([engine.close(), engine.close()]);
  await assert.rejects(access(socket), { code: 'ENOENT' });
  engine = undefined;
});

test('Closing an engine drains an active local connection', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-drain-'));
  const socket = join(root, 'engine.sock');
  let engine;
  let connection;
  t.after(async () => {connection?.destroy(); await engine?.close(); await rm(root, { recursive: true, force: true });});
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket,
    dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  connection = createConnection(socket);
  await once(connection, 'connect');
  const closing = engine.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  connection.destroy();
  await closing;
  engine = undefined;
  await assert.rejects(access(socket), { code: 'ENOENT' });
});

test('Closing an engine destroys a connection that does not drain', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-stuck-'));
  const socketPath = join(root, 'engine.sock');
  let engine;
  let connection;
  t.after(async () => {connection?.destroy(); await engine?.close(); await rm(root, { recursive: true, force: true });});
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath,
    dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  connection = createConnection(socketPath);
  await once(connection, 'connect');
  const connectionClosed = once(connection, 'close');
  const closing = engine.close();
  await connectionClosed;
  await closing;
  engine = undefined;
  assert.equal(connection.destroyed, true);
  await assert.rejects(access(socketPath), { code: 'ENOENT' });
});

test('Closing an engine preserves a replacement listener path', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-replace-'));
  const socket = join(root, 'engine.sock');
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket,
    dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  await unlink(socket);
  await writeFile(socket, 'replacement');
  await engine.close();
  engine = undefined;
  assert.equal(await readFile(socket, 'utf8'), 'replacement');
});

test('Closing an engine tolerates a removed listener path', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-removed-'));
  const socket = join(root, 'engine.sock');
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket,
    dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  await unlink(socket);
  await engine.close();
  engine = undefined;
  await assert.rejects(access(socket), { code: 'ENOENT' });
});

test('Long Unix listener paths use a short temporary binding', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-long-'));
  const directory = join(root, 'a'.repeat(106 - Buffer.byteLength(root) - 1));
  const socket = join(directory, 's');
  const key = '.dts-' + createHash('sha256').update('s').digest('hex') + '.key';
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  await mkdir(directory);
  const config = { ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot: join(root, 'data'), cdiSpecDirs: [] };
  assert.equal(Buffer.byteLength(socket), 108);
  engine = await startEngine(config);
  assert.deepEqual(await ping(socket), [200, 'OK']);
  assert.deepEqual((await readdir(directory)).sort(), [key, 's']);
  assert.equal((await stat(join(directory, key))).mode & 0o077, 0);
  await engine.close();
  engine = undefined;
  assert.deepEqual(await readdir(directory), [key]);
  await assert.rejects(startEngine({ ...config, host: 'unix://' + socket + 'x' }), { code: 'EINVAL' });
});

test('Startup preserves containerd-backed records until the snapshotter is configured', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-snapshotter-'));
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  const store = new ContainerStore(dataRoot);
  await store.initialize();
  const record = await store.create({ id: 'container', name: 'container', createdAt: new Date().toISOString(),
    imageReference: 'example:latest', imageId: 'image', imageConfig: {}, path: '', args: [], config: {}, hostConfig: {},
    networkingConfig: {}, network: {}, mounts: [], links: [], bundlePath: join(root, 'bundle'), rootfsPath: join(root, 'rootfs'),
    stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'), runtimeLogPath: join(root, 'runtime'),
    pidPath: join(root, 'pid'), snapshotter: 'containerd-native', state: initialContainerState() });
  const config = { ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] };
  await assert.rejects(startEngine(config), /Existing containers require the configured containerd snapshotter/);
  assert.deepEqual(await store.get(record.id), record);
  await assert.rejects(access(socket), { code: 'ENOENT' });
  await store.remove(record.id);
  engine = await startEngine(config);
  assert.deepEqual(await ping(socket), [200, 'OK']);
});

test('Startup cleans up when persisted Swarm state cannot be read', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-server-invalid-swarm-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  await mkdir(join(dataRoot, 'swarm'), { recursive: true });
  await writeFile(join(dataRoot, 'swarm', 'state.json'), '{');
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] };
  await assert.rejects(startEngine(config), /Could not read swarm metadata/);
  await assert.rejects(access(socket), { code: 'ENOENT' });
});
