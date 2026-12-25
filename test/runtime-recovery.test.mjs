import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { RuncRuntime } from '../dist/containers/runtime.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';
import { ImageEngineError } from '../dist/images/errors.js';

function record(root, id) {
  return { id, name: id, createdAt: new Date().toISOString(), imageReference: 'fixture:latest', imageId: 'image',
    imageConfig: {}, bundlePath: join(root, id, 'bundle'), rootfsPath: join(root, id, 'rootfs'),
    stdoutPath: join(root, id, 'stdout'), stderrPath: join(root, id, 'stderr'), runtimeLogPath: join(root, id, 'runtime'),
    pidPath: join(root, id, 'pid'), config: {}, hostConfig: { LogConfig: { Type: 'none' } }, networkingConfig: {},
    network: { mode: 'host', ports: {} }, mounts: [], args: [], links: [], state: initialContainerState() };
}

async function fixture(t, script) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, 'runtime');
  const status = join(root, 'status');
  const commands = join(root, 'commands');
  await writeFile(binary, '#!/bin/sh\nprintf "%s\\n" "$*" >> "' + commands + '"\n' + script(status));
  await chmod(binary, 0o700);
  const store = new ContainerStore(root);
  await store.initialize();
  const container = record(root, 'example');
  await mkdir(join(root, container.id));
  await store.create(container);
  return { root, binary, status, commands, store, container };
}

test('Runtime launch errors preserve diagnostics and release resources', { timeout: 10000 }, async (t) => {
  const { binary, store, container } = await fixture(t, () => [
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = --log ]; then shift; printf \'{"level":"error","msg":"fixture startup failed"}\\n\' > "$1"; fi',
    '  shift',
    'done',
    'exit 2',
  ].join('\n'));
  const runtime = new RuncRuntime(store, { binary });
  const calls = [];
  runtime.deleteRuntimeState = async () => {};
  runtime.portProxies.start = async (current) => {calls.push('start:' + current.id);};
  runtime.portProxies.stop = async (id) => {calls.push('stop:' + id);};
  await assert.rejects(runtime.start(container), (error) => error.statusCode === 500 && /fixture startup failed/.test(error.message));
  assert.equal(calls[0], 'start:example');
  assert.ok(calls.length >= 2 && calls.slice(1).every((call) => call === 'stop:example'));
  assert.equal(runtime.isStarting(container.id), false);
  await runtime.exits.get(container.id);
  assert.equal((await store.get(container.id)).state.running, false);
  const missing = new RuncRuntime(store, { binary: binary + '-missing' });
  missing.deleteRuntimeState = async () => {};
  await assert.rejects(missing.start(container), (error) => error.statusCode === 500 && error.cause?.code === 'ENOENT');
});

test('Runtime recovers observed state and escalates a timed-out stop', { timeout: 10000 }, async (t) => {
  const { root, binary, status, commands, store, container } = await fixture(t, (path) => [
    'case " $* " in',
    '  *" state "*) /bin/cat "' + path + '" ;;',
    '  *" kill "*" SIGKILL "*) printf \'{"status":"stopped","pid":0}\' > "' + path + '" ;;',
    'esac',
  ].join('\n'));
  await mkdir(join(root, 'runc', container.id), { recursive: true });
  const running = { ...container, state: { ...container.state, status: 'running', running: true, pid: 123,
    startedAt: new Date().toISOString() } };
  await store.save(running);
  await writeFile(status, JSON.stringify({ status: 'paused', pid: 123 }));
  const signals = [];
  const exits = [];
  const runtime = new RuncRuntime(store, { binary }, async (id) => {exits.push(id);}, undefined,
    (_current, signal) => signals.push(signal));
  const paused = await runtime.refreshState(container.id);
  assert.equal(paused.state.paused, true);
  const stopped = await runtime.stop(paused, 'SIGTERM', 0);
  assert.equal(stopped.state.running, false);
  assert.equal(stopped.state.exitCode, 255);
  assert.deepEqual(exits, ['example']);
  assert.ok(signals.includes(15));
  assert.ok(signals.includes(9));
  const output = await readFile(commands, 'utf8');
  assert.match(output, /kill example SIGTERM/);
  assert.match(output, /resume example/);
  assert.match(output, /kill example SIGKILL/);
  await writeFile(status, 'not json');
  assert.equal((await runtime.refreshState(container.id)).state.running, false);
});

test('Failed restarts and cancellation leave a stable container state', { timeout: 10000 }, async (t) => {
  const { binary, store, container } = await fixture(t, () => 'exit 0');
  const runtime = new RuncRuntime(store, { binary });
  await store.save({ ...container, hostConfig: { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 1 } },
    state: { ...container.state, status: 'running', running: true, pid: 123, startedAt: new Date().toISOString() } });
  runtime.start = async () => {throw new Error('fixture restart failed');};
  await runtime.onExit(container.id, 1, null);
  assert.equal((await store.get(container.id)).state.restarting, true);
  await delay(180);
  const failed = await store.get(container.id);
  assert.equal(failed.state.status, 'exited');
  assert.match(failed.state.error, /fixture restart failed/);
  assert.equal(failed.state.restartCount, 1);
  await store.update(container.id, (current) => ({ ...current, state: { ...current.state, status: 'restarting', restarting: true } }));
  const controller = new AbortController();
  const pending = runtime.restartAfterDelay(container.id, 60000, 1, controller);
  controller.abort();
  await pending;
  const stopped = await runtime.stop(await store.get(container.id));
  assert.equal(stopped.state.restarting, false);
  assert.equal(stopped.state.manuallyStopped, true);
});

test('Signals resume paused containers only for the configured stop signal', { timeout: 10000 }, async (t) => {
  const { binary, commands, store, container } = await fixture(t, () => 'exit 0');
  const paused = { ...container, config: { StopSignal: 'SIGUSR1' }, state: { ...container.state,
    status: 'paused', running: true, paused: true, pid: 123, startedAt: new Date().toISOString() } };
  await store.save(paused);
  const signals = [];
  const runtime = new RuncRuntime(store, { binary }, undefined, undefined, (_current, signal) => signals.push(signal));
  await runtime.signal(paused, 'SIGTERM');
  assert.equal((await store.get(container.id)).state.paused, true);
  await runtime.signal(await store.get(container.id), 'SIGUSR1');
  assert.equal((await store.get(container.id)).state.paused, false);
  assert.deepEqual(signals, [15, 10]);
  const output = await readFile(commands, 'utf8');
  assert.match(output, /kill example SIGTERM/);
  assert.match(output, /kill example SIGUSR1/);
  assert.match(output, /resume example/);
  await assert.rejects(runtime.resize(container, 20, 80), { statusCode: 409 });
  await assert.rejects(runtime.resize({ ...container, config: { Tty: true } }, 20, 80), { statusCode: 409 });
});

test('Waiting for a recovered container observes exit and propagates runtime errors', { timeout: 10000 }, async (t) => {
  const { binary, store, container } = await fixture(t, () => 'exit 0');
  const runtime = new RuncRuntime(store, { binary });
  let calls = 0;
  runtime.refreshState = async () => ({ state: { running: calls++ === 0 } });
  await runtime.waitAfterKill(container.id);
  assert.equal(calls, 2);
  runtime.refreshState = async () => {throw new ImageEngineError(404, 'removed');};
  await runtime.waitAfterKill(container.id);
  runtime.refreshState = async () => {throw new Error('runtime unavailable');};
  await assert.rejects(runtime.waitAfterKill(container.id), /runtime unavailable/);
});

test('Resource updates retain the bundle when the runtime configuration cannot be read', async (t) => {
  const { binary, store, container } = await fixture(t, () => 'exit 0');
  const runtime = new RuncRuntime(store, { binary });
  await mkdir(container.bundlePath, { recursive: true });
  await assert.rejects(runtime.updateResources(container, {}, []), /Could not read/);
  const path = join(container.bundlePath, 'config.json');
  for (const value of ['{', '{}']) {
    await writeFile(path, value);
    await assert.rejects(runtime.updateResources(container, {}, []));
    assert.equal(await readFile(path, 'utf8'), value);
  }
});

test('Resource updates apply live changes and preserve the bundle on failure', async (t) => {
  const { binary, store, container } = await fixture(t, () => 'exit 0');
  const runtime = new RuncRuntime(store, { binary });
  await mkdir(container.bundlePath, { recursive: true });
  const path = join(container.bundlePath, 'config.json');
  await writeFile(path, JSON.stringify({ ociVersion: '1.0.2', linux: { namespaces: [] } }));
  const running = { ...container, state: { ...container.state, running: true, status: 'running' } };
  const config = { Memory: 1048576, MemoryReservation: 0, CpuShares: 1024, CpuQuota: 0, PidsLimit: 0 };
  const fields = ['Memory', 'MemoryReservation', 'CpuShares', 'CpuQuota', 'PidsLimit'];
  const calls = [];
  runtime.runRunc = async (args) => {
    calls.push({ args: args.slice(0, 3), resources: JSON.parse(await readFile(args[3], 'utf8')) });
  };
  await runtime.updateResources(running, config, fields);
  assert.deepEqual(calls, [{ args: ['update', container.id, '--resources'], resources: {
    memory: { limit: 1048576, reservation: 0 }, cpu: { shares: 1024, quota: 0 }, pids: { limit: 0 },
  } }]);
  const saved = await readFile(path, 'utf8');
  const bundle = JSON.parse(saved);
  assert.equal(bundle.ociVersion, '1.0.2');
  assert.deepEqual(bundle.linux.namespaces, []);
  assert.equal(bundle.linux.resources.memory.limit, 1048576);
  assert.equal(bundle.linux.resources.cpu.shares, 1024);
  assert.deepEqual(await readdir(container.bundlePath), ['config.json']);
  runtime.runRunc = async () => {throw new Error('runtime update failed');};
  await assert.rejects(runtime.updateResources(running, { Memory: 2097152 }, ['Memory']), /runtime update failed/);
  assert.equal(await readFile(path, 'utf8'), saved);
  assert.deepEqual(await readdir(container.bundlePath), ['config.json']);
  await runtime.updateResources(container, { Memory: 2097152 }, ['Memory']);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).linux.resources.memory.limit, 2097152);
});
