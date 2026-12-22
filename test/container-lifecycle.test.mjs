import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { ContainerEngine, swarmFileDirectoryPrefix } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { normalizeSignal, RuncRuntime } from '../dist/containers/runtime.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { initialContainerState } from '../dist/containers/types.js';
import { createEngineRequestHandler } from '../dist/daemon/routes.js';
import { configureContainerNetwork, stopRootlessNetwork } from '../dist/containers/network-hook.js';
import { settleBeforeTimeout } from '../dist/containers/timeout.js';

function record(name) {
  return {
    id: name, name, createdAt: new Date().toISOString(), imageReference: 'example:latest', imageId: 'image',
    imageConfig: {}, bundlePath: '/bundle', rootfsPath: '/rootfs', stdoutPath: '/stdout', stderrPath: '/stderr',
    runtimeLogPath: '/runtime', pidPath: '/pid', config: {}, hostConfig: {}, networkingConfig: {}, network: {},
    mounts: [], args: [], links: [], state: initialContainerState(),
  };
}

test('bounded waits preserve results and failures', async () => {
  assert.equal(await settleBeforeTimeout(Promise.resolve('done'), 60_000), 'done');
  assert.equal(await settleBeforeTimeout(new Promise(() => {}), 1), null);
  await assert.rejects(settleBeforeTimeout(Promise.reject(new Error('failed')), 60_000), /failed/);
});

test('Linux signal names and numbers follow Engine validation', () => {
  assert.equal(normalizeSignal('SIGCLD'), 'SIGCHLD');
  assert.equal(normalizeSignal('IOT'), 'SIGABRT');
  assert.equal(normalizeSignal('SIGPOLL'), 'SIGIO');
  assert.equal(normalizeSignal('SIGRTMIN+3'), '37');
  assert.equal(normalizeSignal('RTMAX-14'), '50');
  assert.equal(normalizeSignal('64'), '64');
  for (const value of ['0', '32', '33', '65', '999', 'RTMIN+16', 'RTMAX-15', 'RTMIN-1', 'unknown']) {
    assert.throws(() => normalizeSignal(value), { statusCode: 400 });
  }
});

test('stopping or killing a paused container resumes it after sending the signal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-paused-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('paused');
  container.state = { ...container.state, status: 'paused', running: true, paused: true };
  await store.create(container);
  const signals = [];
  const runtime = new RuncRuntime(store, {}, undefined, undefined, (_, signal) => signals.push(signal));
  const commands = [];
  runtime.runRunc = async (args) => {commands.push(args);};
  await runtime.signal(container, '15');
  assert.deepEqual(commands, [['kill', 'paused', '15'], ['resume', 'paused']]);
  assert.deepEqual(signals, [15]);
  assert.equal((await store.get('paused')).state.paused, false);
  assert.equal(runtime.stopRequested.has('paused'), true);
  await store.update('paused', (current) => ({ ...current, state: { ...current.state, status: 'paused', paused: true } }));
  commands.length = 0;
  runtime.children.set('paused', { exited: Promise.resolve({ code: 0 }), handled: Promise.resolve(true) });
  runtime.refreshState = (id) => store.get(id);
  await runtime.stop(await store.get('paused'), 'SIGTERM', 1);
  assert.deepEqual(commands, [['kill', 'paused', 'SIGTERM'], ['resume', 'paused']]);
  assert.deepEqual(signals, [15, 15]);
});

test('state inspection waits for an exit already being recorded', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-exit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('exiting');
  container.state = { ...container.state, status: 'running', running: true, pid: 123, startedAt: new Date().toISOString() };
  await store.create(container);
  let release;
  let exits = 0;
  const runtime = new RuncRuntime(store, {}, async () => {exits++;});
  runtime.portProxies.stop = () => new Promise((resolve) => {release = resolve;});
  runtime.startContainer = async (current) => current;
  const exiting = runtime.onExit(container.id, 7, null, container.state.startedAt);
  const inspecting = runtime.refreshState(container.id);
  const starting = runtime.start(container);
  release();
  await exiting;
  const current = await inspecting;
  assert.equal(current.state.status, 'exited');
  assert.equal(current.state.exitCode, 7);
  assert.equal((await starting).state.status, 'exited');
  assert.equal(exits, 1);
});

test('custom signals preserve restart behavior until the configured stop signal is sent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-signals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('running');
  container.config = { StopSignal: 'SIGUSR1' };
  container.state = { ...container.state, status: 'running', running: true };
  await store.create(container);
  const runtime = new RuncRuntime(store);
  runtime.runRunc = async () => {};
  await runtime.signal(container, 'SIGUSR2');
  assert.equal(runtime.stopRequested.has('running'), false);
  await runtime.signal(await store.get('running'), '10');
  assert.equal(runtime.stopRequested.has('running'), true);
});

test('stopping an already stopped container returns not modified', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-stopped-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  await store.create(record('stopped'));
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  await assert.rejects(engine.stop('stopped'), { statusCode: 304 });
});

test('stop validates signals before changing health checks and handles a pending start', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-start-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('starting');
  container.config = { StopSignal: 'SIGUSR1' };
  container.state = { ...container.state, status: 'running', running: true };
  await store.create(container);
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  let healthStops = 0;
  let stopSignal;
  engine.healthchecks.stop = async () => {healthStops++;};
  engine.runtime.stop = async (_, signal) => {stopSignal = signal;};
  engine.networkDns.refreshAll = async () => {};
  await assert.rejects(engine.stop('starting', 'invalid'), { statusCode: 400 });
  await assert.rejects(engine.restart('starting', 'invalid'), { statusCode: 400 });
  assert.equal(healthStops, 0);
  await store.update('starting', (current) => ({ ...current, state: initialContainerState() }));
  engine.runtime.starting.set('starting', Promise.resolve(container));
  await engine.stop('starting', '');
  assert.equal(healthStops, 1);
  assert.equal(stopSignal, 'SIGUSR1');
});

test('manual restart cancels an automatic restart that is waiting to run', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('restarting');
  container.state = { ...container.state, status: 'restarting', restarting: true };
  await store.create(container);
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  const delay = new AbortController();
  engine.runtime.restartDelays.set(container.id, delay);
  engine.runtime.start = async (current) => {
    assert.equal(delay.signal.aborted, true);
    assert.equal(current.state.status, 'exited');
    return current;
  };
  engine.networkDns.refreshAll = async () => {};
  await engine.restart(container.id);
});

test('reconciliation restores eligible containers, logs failures, and stops cleanly', async (t) => {
  const failed = record('failed-start');
  failed.state.restartAfterDaemonShutdown = true;
  const eligible = record('eligible-start');
  eligible.state.restartAfterDaemonShutdown = true;
  const alreadyRunning = record('already-running');
  alreadyRunning.state = { ...alreadyRunning.state, running: true, restartAfterDaemonShutdown: true };
  const ordinary = record('ordinary');
  const store = { dataRoot: '/unused', async list() {return [failed, eligible, alreadyRunning, ordinary];} };
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  engine.runtime.reconcileUnsupervised = async () => {};
  let cancelled = false;
  let healthchecksStopped = false;
  engine.runtime.cancelPendingRestarts = () => {cancelled = true;};
  engine.healthchecks.shutdown = async () => {healthchecksStopped = true;};
  const started = [];
  let releaseStart;
  const startGate = new Promise((resolve) => {releaseStart = resolve;});
  engine.start = async (id) => {
    started.push(id);
    if (id === failed.id) {throw new Error('recovery failed');}
    await startGate;
  };
  const errors = [];
  const originalError = console.error;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let tick;
  globalThis.setInterval = (callback) => {tick = callback; return { unref() {} };};
  globalThis.clearInterval = () => {};
  console.error = (...args) => {errors.push(args);};
  try {
    const stop = engine.startReconciliation();
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    const stopping = stop();
    tick();
    releaseStart();
    await stopping;

    const broken = new ContainerEngine({ setContainerImages() {} }, store);
    broken.runtime.reconcileUnsupervised = async () => {throw new Error('reconcile failed');};
    broken.runtime.cancelPendingRestarts = () => {};
    broken.healthchecks.shutdown = async () => {};
    await broken.startReconciliation()();
  } finally {
    console.error = originalError;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
  assert.deepEqual(started, ['failed-start', 'eligible-start']);
  assert.match(errors[0]?.[0], /Container startup recovery failed/);
  assert.match(errors[1]?.[0], /Container reconciliation failed/);
  assert.equal(cancelled, true);
  assert.equal(healthchecksStopped, true);
});

test('container initialization removes orphaned Swarm file directories and keeps active ones', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-file-cleanup-'));
  const prefix = swarmFileDirectoryPrefix(root);
  const orphan = prefix + 'orphan';
  const active = prefix + 'active';
  t.after(async () => {
    await Promise.all([rm(orphan, { recursive: true, force: true }), rm(active, { recursive: true, force: true }),
      rm(root, { recursive: true, force: true })]);
  });
  await mkdir(orphan);
  await mkdir(active);
  await writeFile(join(orphan, 'stale'), 'stale');
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record('active-files');
  container.swarmFileDirectory = active;
  await store.create(container);
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  await engine.initialize();
  await assert.rejects(access(orphan), { code: 'ENOENT' });
  await access(join(active, '.'));
});

test('container waits release subscriptions on cancellation and retain the final exit code', async () => {
  const container = record('example');
  const events = new EngineEventBus();
  const store = { dataRoot: '/unused', get: async () => container };
  const engine = new ContainerEngine({ setContainerImages() {} }, store, { events });
  const controller = new AbortController();
  const cancelled = engine.wait(container.id, 'next-exit', controller.signal);
  controller.abort(new Error('cancelled'));
  await assert.rejects(cancelled, /cancelled/);
  assert.equal(events.listenerCount, 0);

  const removed = engine.wait(container.id, 'removed');
  await Promise.resolve();
  events.emit('container', 'die', container.id, { exitCode: '42' });
  events.emit('container', 'destroy', container.id, { exitCode: '42' });
  assert.deepEqual(await removed, { StatusCode: 42, Error: null });
  assert.equal(events.listenerCount, 0);
});

test('wait acknowledges the subscription before the container exits', async () => {
  const container = record('example');
  const events = new EngineEventBus();
  const engine = new ContainerEngine({ setContainerImages() {} }, { dataRoot: '/unused', get: async () => container }, { events });
  const server = createServer(createEngineRequestHandler({}, {}, {}, engine, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await new Promise((resolve, reject) => {
      const client = request({
        host: '127.0.0.1', port: server.address().port, method: 'POST',
        path: '/containers/example/wait?condition=next-exit', signal: AbortSignal.timeout(3000),
      }, resolve);
      client.once('error', reject);
      client.end();
    });
    assert.equal(response.statusCode, 200);
    events.emit('container', 'die', container.id, { exitCode: '7' });
    const chunks = [];
    for await (const chunk of response) {chunks.push(chunk);}
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { StatusCode: 7, Error: null });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Container shutdown persists restart policy recovery and logs failed stops', async (t) => {
  const running = (name, policy) => {
    const container = record(name);
    container.hostConfig.RestartPolicy = { Name: policy };
    container.state = { ...container.state, status: 'running', running: true };
    return container;
  };
  let records = [running('auto', 'always'), running('ordinary', 'no'), running('failed', 'unless-stopped')];
  const containers = {
    dataRoot: '/unused',
    async list() {return records;},
    async update(id, update) {
      records = records.map((container) => container.id === id ? update(container) : container);
    },
  };
  const engine = new ContainerEngine({ setContainerImages() {} }, containers);
  const failures = [];
  const namespaces = [];
  t.mock.method(console, 'error', (...args) => {failures.push(args);});
  engine.stop = async (id) => {
    records = records.map((container) => container.id === id
      ? { ...container, state: { ...container.state, status: 'exited', running: false } } : container);
    if (id === 'failed') {throw new Error('stop failed');}
  };
  engine.runtime.shutdownRootlessNamespace = async () => {namespaces.push('shutdown');};

  await engine.shutdown();
  assert.equal(records.find((container) => container.id === 'auto').state.restartAfterDaemonShutdown, true);
  assert.equal(records.find((container) => container.id === 'auto').state.manuallyStopped, false);
  assert.equal(records.find((container) => container.id === 'ordinary').state.restartAfterDaemonShutdown, undefined);
  assert.equal(records.find((container) => container.id === 'failed').state.restartAfterDaemonShutdown, undefined);
  assert.equal(failures.length, 1);
  assert.deepEqual(namespaces, ['shutdown']);
});

test('Plugin usage checks include volume, network and logging drivers', async () => {
  const pluginContainer = record('plugin-logger');
  pluginContainer.hostConfig.LogConfig = { Type: 'logger' };
  let records = [pluginContainer];
  let volumeInUse = false;
  let networkInUse = false;
  const containers = { dataRoot: '/unused', async list() {return records;} };
  const engine = new ContainerEngine({ setContainerImages() {} }, containers);
  engine.volumes.usesDriver = async () => volumeInUse;
  engine.networks.usesDriver = async () => networkInUse;
  engine.logPlugins = { canonicalName(reference) {
    if (reference === 'missing') {throw new Error('plugin is unavailable');}
    return reference;
  } };

  volumeInUse = true;
  assert.equal(await engine.isPluginInUse('logger'), true);
  volumeInUse = false;
  networkInUse = true;
  assert.equal(await engine.isPluginInUse('logger'), true);
  networkInUse = false;
  assert.equal(await engine.isPluginInUse('logger'), true);
  pluginContainer.hostConfig.LogConfig = { Type: 'missing' };
  assert.equal(await engine.isPluginInUse('missing'), false);
  pluginContainer.hostConfig.LogConfig = { Type: 'json-file' };
  assert.equal(await engine.isPluginInUse('logger'), false);
  records = [];
  assert.equal(await engine.isPluginInUse('logger'), false);
});

test('Container waits return exited status and reject a pre-aborted signal', async () => {
  const container = record('stopped');
  container.state = { ...container.state, status: 'exited', running: false, exitCode: 23 };
  const events = new EngineEventBus();
  const engine = new ContainerEngine({ setContainerImages() {} }, { dataRoot: '/unused', get: async () => container }, { events });
  let ready = false;
  assert.deepEqual(await engine.wait(container.id, 'not-running', undefined, () => {ready = true;}), {
    StatusCode: 23, Error: null,
  });
  assert.equal(ready, true);

  const controller = new AbortController();
  controller.abort(new Error('cancelled before wait'));
  await assert.rejects(engine.wait(container.id, 'next-exit', controller.signal), /cancelled before wait/);
  assert.equal(events.listenerCount, 0);
});

test('concurrent renames reserve a container name once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rename-'));
  try {
    const store = new ContainerStore(root);
    await store.initialize();
    await store.create(record('first'));
    await store.create(record('second'));
    const results = await Promise.allSettled([store.rename('first', 'shared'), store.rename('second', 'shared')]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await store.list()).filter((container) => container.name === 'shared').length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('listing tolerates a container removed after the directory scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-list-'));
  try {
    const store = new ContainerStore(root);
    await store.initialize();
    await store.create(record('removed'));
    await store.create(record('retained'));
    const reopened = new ContainerStore(root);
    const readRecord = reopened.readRecord.bind(reopened);
    reopened.readRecord = async (path) => {
      if (path.endsWith('/removed.json')) {await rm(path);}
      return readRecord(path);
    };
    assert.deepEqual((await reopened.list()).map((container) => container.id), ['retained']);
    await assert.rejects(reopened.get('removed'), { statusCode: 404 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recovery records an unsupervised exit once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-recovery-'));
  try {
    const binary = join(root, 'runc');
    await writeFile(binary, '#!/bin/sh\nprintf \'{"status":"stopped","pid":0}\\n\'\n', { mode: 0o700 });
    const store = new ContainerStore(root);
    await store.initialize();
    const container = record('recovered');
    container.state = { ...container.state, status: 'running', running: true, pid: 123, startedAt: new Date().toISOString() };
    await store.create(container);
    let exits = 0;
    const runtime = new RuncRuntime(store, { binary }, async () => {exits += 1;});
    await Promise.all([runtime.refreshState(container.id), runtime.refreshState(container.id)]);
    const recovered = await store.get(container.id);
    assert.equal(recovered.state.status, 'exited');
    assert.equal(recovered.state.exitCode, 255);
    assert.equal(exits, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('daemon startup restores only previously started always-policy containers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-policy-'));
  try {
    const store = new ContainerStore(root);
    await store.initialize();
    for (const [name, policy, startedAt] of [
      ['always', 'always', new Date().toISOString()],
      ['unless', 'unless-stopped', new Date().toISOString()],
      ['new', 'always', '0001-01-01T00:00:00Z'],
    ]) {
      const container = record(name);
      container.hostConfig = { RestartPolicy: { Name: policy } };
      container.state = { ...container.state, status: 'exited', manuallyStopped: true, startedAt };
      await store.create(container);
    }
    const engine = new ContainerEngine({ setContainerImages() {} }, store);
    await engine.initialize();
    assert.equal((await store.get('always')).state.restartAfterDaemonShutdown, true);
    assert.equal((await store.get('unless')).state.restartAfterDaemonShutdown, undefined);
    assert.equal((await store.get('new')).state.restartAfterDaemonShutdown, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rootless networking uses a short socket path and cleans it up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-slirp-test-'));
  const previousPath = process.env.PATH;
  const runtime = join(root, 'long-data-root-'.repeat(8));
  const pidPath = join(runtime, 'slirp.pid');
  let socketPath;
  try {
    await mkdir(runtime);
    await writeFile(join(root, 'slirp4netns'), `#!${process.execPath}
const net = require('node:net');
const fs = require('node:fs');
const path = process.argv.find((arg) => arg.startsWith('--api-socket=')).slice('--api-socket='.length);
const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  socket.resume();
  socket.on('end', () => socket.end('{}'));
});
server.listen(path, () => fs.writeSync(3, '1'));
process.on('SIGTERM', () => process.exit(0));
`, { mode: 0o700 });
    process.env.PATH = root + ':' + previousPath;
    await configureContainerNetwork({ id: 'example', pid: 2147483646, bundle: root }, {
      mode: 'bridge', rootless: true, ipAddress: '10.0.2.100', ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '12345' }] },
      slirpPidPath: pidPath,
    });
    socketPath = await readFile(pidPath + '.socket-path', 'utf8');
    assert.ok(Buffer.byteLength(socketPath) < 108);
    await access(socketPath);
  } finally {
    process.env.PATH = previousPath;
    await stopRootlessNetwork(pidPath);
    if (socketPath) {await assert.rejects(access(socketPath));}
    await rm(root, { recursive: true, force: true });
  }
});
