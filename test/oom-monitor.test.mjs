import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { containerOomEventPath, monitorOomEvents, oomKillCount, waitForOomHook } from '../dist/containers/oom-monitor.js';
import { OOM_HOOK_PID, OOM_HOOK_READY } from '../dist/containers/oom-hook.js';
import { retainedOomSlice, SystemdOomTracker } from '../dist/containers/systemd-oom.js';
import { RuncRuntime } from '../dist/containers/runtime.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';

test('falls back to the original cgroup when the D-Bus socket is missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dbus-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const address = 'unix:path=' + join(root, 'missing.sock');
  for (const key of ['DBUS_SESSION_BUS_ADDRESS', 'DBUS_SYSTEM_BUS_ADDRESS']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) {delete process.env[key];}
      else {process.env[key] = previous;}
    });
    process.env[key] = address;
  }
  const tracker = new SystemdOomTracker();
  t.after(() => tracker.close());
  const id = 'a'.repeat(64);
  const group = 'system.slice:docker:' + id;
  assert.equal(await tracker.prepare(group, id), group);
  assert.equal(await tracker.prepare(group, id), group);
});

test('selects only the container memory cgroup and reads kill counts', () => {
  assert.equal(containerOomEventPath({ unified: '/cg/docker-abc.scope', controllers: {} }, 'abc'), '/cg/docker-abc.scope/memory.events');
  assert.equal(containerOomEventPath({ controllers: { memory: '/cg/abc' } }, 'abc'), '/cg/abc/memory.oom_control');
  assert.equal(containerOomEventPath({ unified: '/cg/shared', controllers: {} }, 'abc'), undefined);
  assert.equal(oomKillCount('oom 4\noom_kill 0\noom_group_kill 2\n'), 0);
  assert.equal(oomKillCount('oom_kill_disable 0\nunder_oom 0\noom_kill 3\n'), 3);
  assert.equal(oomKillCount('oom 4\noom_group_kill 2\n'), undefined);
  assert.equal(oomKillCount('oom_kill invalid\n'), undefined);
});

test('reports a kernel OOM once and supports a final check', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'memory.events');
  await writeFile(path, 'oom 0\noom_kill 0\n');
  let reports = 0;
  const monitor = await monitorOomEvents(path, () => {reports++;});
  t.after(() => monitor.close());
  assert.equal(await monitor.check(), false);
  await writeFile(path, 'oom 1\noom_kill 1\n');
  assert.equal(await monitor.check(), true);
  assert.equal(await monitor.check(), true);
  assert.equal(reports, 1);
});

test('attaches the OOM monitor before releasing the runtime hook', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oom-hook-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const attached = [];
  const waiting = waitForOomHook(root, async (pid) => {
    attached.push(pid);
    await assert.rejects(writeFile(join(root, OOM_HOOK_READY), '', { flag: 'r+' }));
  }, controller.signal);
  await writeFile(join(root, OOM_HOOK_PID), '123');
  await waiting;
  assert.deepEqual(attached, [123]);
  await writeFile(join(root, OOM_HOOK_READY), '');
  controller.abort();
  await waitForOomHook(root, async () => {throw new Error('Unexpected attachment');}, controller.signal);
});

test('retains systemd scope OOM counts until the scope exits', async () => {
  const calls = [];
  let reads = 0;
  const tracker = new SystemdOomTracker();
  tracker.bus = async () => ({ invoke: async ({ member, body }) => {
    calls.push([member, ...body]);
    if (member === 'GetUnit') return '/org/freedesktop/systemd1/unit/docker_2dabc_2escope';
    if (member === 'Get') {
      if (body[1] === 'ActiveState') return 'active';
      return ++reads < 3 ? 0n : 1n;
    }
  } });
  assert.equal(await tracker.open('../invalid.scope'), undefined);
  const scope = await tracker.open('docker-abc.scope');
  assert.ok(scope);
  assert.equal(await scope.check(), false);
  assert.equal(await scope.check(true), true);
  scope.close();
  scope.close();
  assert.deepEqual(calls.filter(([member]) => member === 'UnrefUnit'), [['UnrefUnit', 'docker-abc.scope']]);
});

test('releases systemd references when OOM accounting is unavailable', async () => {
  const calls = [];
  const tracker = new SystemdOomTracker();
  tracker.bus = async () => ({ invoke: async ({ member }) => {
    calls.push(member);
    if (member === 'GetUnit') return '/org/freedesktop/systemd1/unit/docker_2dabc_2escope';
    if (member === 'Get') return (1n << 64n) - 1n;
  } });
  assert.equal(await tracker.open('docker-abc.scope'), undefined);
  assert.deepEqual(calls, ['RefUnit', 'GetUnit', 'Get', 'UnrefUnit']);
});

test('recognizes only the dedicated slice for the matching container', () => {
  const id = 'a'.repeat(64);
  const slice = 'user-docker_oom' + id + '.slice';
  assert.equal(retainedOomSlice(slice + ':docker:' + id, id), slice);
  assert.equal(retainedOomSlice('docker_oom' + id + '.slice:docker:' + id, id), 'docker_oom' + id + '.slice');
  for (const group of [slice + ':other:' + id, slice + ':docker:' + 'b'.repeat(64),
    '../' + slice + ':docker:' + id, 'user.slice:docker:' + id]) {
    assert.equal(retainedOomSlice(group, id), undefined);
  }
});

test('keeps the original scope on modern systemd or when slice creation fails', async () => {
  const id = 'a'.repeat(64), group = 'user.slice:docker:' + id;
  const tracker = new SystemdOomTracker();
  tracker.managerVersion = async () => 259;
  tracker.bus = async () => {throw new Error('Unexpected bus access');};
  assert.equal(await tracker.prepare(group, id), group);
  assert.equal(await tracker.prepare('/cgroup/' + id, id), '/cgroup/' + id);
  tracker.managerVersion = async () => 257;
  tracker.hasMemoryController = async () => true;
  const calls = [];
  tracker.bus = async () => ({});
  tracker.managerCall = async (_bus, member) => {calls.push(member); throw new Error('Unavailable');};
  assert.equal(await tracker.prepare(group, id), group);
  assert.deepEqual(calls, ['StopUnit', 'StartUnit']);
});

test('keeps the original scope when the memory controller is unavailable', async () => {
  const id = 'a'.repeat(64), group = 'system.slice:docker:' + id;
  const tracker = new SystemdOomTracker();
  let connections = 0;
  tracker.managerVersion = async () => 257;
  tracker.hasMemoryController = async () => false;
  tracker.bus = async () => {connections++; throw new Error('Unexpected bus access');};
  assert.equal(await tracker.prepare(group, id), group);
  assert.equal(connections, 0);
});

test('records OOM on exit once and leaves ordinary SIGKILL unmarked', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oom-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const startedAt = new Date().toISOString();
  const record = (id) => ({
    id, name: id, createdAt: startedAt, imageReference: 'image', imageId: 'image', imageConfig: {},
    bundlePath: '/bundle', rootfsPath: '/rootfs', stdoutPath: '/stdout', stderrPath: '/stderr',
    runtimeLogPath: '/runtime', pidPath: '/pid', config: {}, hostConfig: {}, networkingConfig: {},
    network: {}, mounts: [], args: [], links: [],
    state: { ...initialContainerState(), status: 'running', running: true, pid: 123, startedAt },
  });
  await store.create(record('oom'));
  await store.create(record('signal'));
  const reports = [];
  const runtime = new RuncRuntime(store, {}, undefined, undefined, undefined, (container) => reports.push(container.id));
  let closed = false;
  runtime.oomMonitors.set('oom', Promise.resolve({ check: async () => true, close: () => {closed = true;} }));
  await runtime.onExit('oom', 137, null, startedAt);
  await runtime.onExit('signal', 137, null, startedAt);
  await runtime.recordContainerOom('oom', startedAt);
  await runtime.recordContainerOom('signal', 'previous start');
  assert.equal(closed, true);
  assert.equal((await store.get('oom')).state.oomKilled, true);
  assert.equal((await store.get('signal')).state.oomKilled, false);
  assert.deepEqual(reports, ['oom']);
});
