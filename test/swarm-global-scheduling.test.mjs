import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-global-scheduling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const initial = new SwarmEngine(root, config);
  await initial.initialize();
  const local = await initial.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const path = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  const timestamp = new Date().toISOString();
  const node = (id, status) => ({ id, role: 'worker', availability: 'active', name: id, labels: {},
    version: 1, createdAt: timestamp, updatedAt: timestamp, csr: '', certificate: '', status, address: '' });
  state.remoteNodes = [node('worker-a', 'ready'), node('worker-b', 'down')];
  await writeFile(path, JSON.stringify(state));
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  return { swarm, local };
}

async function setAvailability(swarm, id, availability) {
  const node = await swarm.inspectNode(id);
  await swarm.updateNode(id, node.Version.Index, { Availability: availability });
}

test('Global services reconcile each node independently as membership changes', async (t) => {
  const { swarm, local } = await fixture(t);
  const { ID } = await swarm.createService({ Name: 'global', Mode: { Global: {} }, TaskTemplate: {
    ContainerSpec: { Image: 'example' }, RestartPolicy: { Condition: 'any', Delay: 0 },
  } });
  const first = await swarm.reconcileTasks();
  assert.deepEqual(first.map((task) => task.NodeID).sort(), [local, 'worker-a'].sort());
  for (const task of first) {await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started' }, task.NodeID);}
  await setAvailability(swarm, local, 'pause');
  await swarm.registerNodeSession('worker-b', { hostname: 'worker-b' }, '127.0.0.2');
  const [joined] = await swarm.reconcileTasks();
  assert.equal(joined.NodeID, 'worker-b');
  assert.equal((await swarm.inspectTask(first.find((task) => task.NodeID === local).ID)).Status.State, 'running');
  await swarm.updateTaskRuntime(joined.ID, { state: 'running', message: 'started' }, 'worker-b');
  await setAvailability(swarm, 'worker-a', 'drain');
  assert.deepEqual(await swarm.reconcileTasks(), []);
  assert.equal((await swarm.inspectTask(first.find((task) => task.NodeID === 'worker-a').ID)).DesiredState, 'shutdown');
  await swarm.markNodeDisconnected('worker-b');
  assert.deepEqual(await swarm.reconcileTasks(), []);
  await swarm.registerNodeSession('worker-b', { hostname: 'worker-b' }, '127.0.0.2');
  const [retry] = await swarm.reconcileTasks();
  assert.equal(retry.NodeID, 'worker-b');
  assert.equal(retry.Slot, joined.Slot);
  await setAvailability(swarm, local, 'active');
  assert.deepEqual(await swarm.reconcileTasks(), []);
  const active = (await swarm.listTasks({ service: [ID], 'desired-state': ['running'] }))
    .filter((task) => ['assigned', 'running'].includes(task.Status.State));
  assert.deepEqual(active.map((task) => task.NodeID).sort(), [local, 'worker-b'].sort());
});

test('Placement constraints select nodes by role, labels and platform', async (t) => {
  const { swarm, local } = await fixture(t);
  const manager = await swarm.inspectNode(local);
  await swarm.updateNode(local, manager.Version.Index, { Labels: { zone: 'west' } });
  const worker = await swarm.inspectNode('worker-a');
  await swarm.updateNode('worker-a', worker.Version.Index, { Labels: { zone: 'east' } });
  await swarm.registerNodeSession('worker-a', { hostname: 'worker-a',
    platform: { os: 'linux', architecture: 'aarch64' }, engine: { labels: { pool: 'batch' } } }, '127.0.0.2');
  for (const [name, constraints, expected] of [
    ['manager', ['node.role==manager', 'node.labels.zone==west'], [local]],
    ['worker', ['node.role==worker', 'node.platform.os==linux', 'node.platform.arch==aarch64'], ['worker-a']],
    ['pool', ['engine.labels.pool==batch', 'node.labels.zone!=west'], ['worker-a']],
    ['hostname', ['node.hostname==worker-a'], ['worker-a']],
    ['unmatched', ['node.labels.zone==north'], []],
  ]) {
    const { ID } = await swarm.createService({ Name: name, Mode: { Global: {} }, TaskTemplate: {
      ContainerSpec: { Image: 'example' }, Placement: { Constraints: constraints },
    } });
    const tasks = await swarm.reconcileTasks();
    assert.deepEqual(tasks.map((task) => task.NodeID).sort(), expected.sort(), name);
    await swarm.removeService(ID);
  }
});

test('Global jobs run once on each eligible node, including newly joined nodes', async (t) => {
  const { swarm, local } = await fixture(t);
  const { ID } = await swarm.createService({ Name: 'global-job', Mode: { GlobalJob: {} },
    TaskTemplate: { ContainerSpec: { Image: 'example' }, RestartPolicy: { Condition: 'any', Delay: 0 } } });
  const first = await swarm.reconcileTasks();
  for (const task of first) {await swarm.updateTaskRuntime(task.ID,
    { state: 'complete', message: 'finished', desiredState: 'complete', exitCode: 0 }, task.NodeID);}
  await setAvailability(swarm, local, 'pause');
  await swarm.registerNodeSession('worker-b', { hostname: 'worker-b' }, '127.0.0.2');
  const [joined] = await swarm.reconcileTasks();
  assert.equal(joined.NodeID, 'worker-b');
  await swarm.updateTaskRuntime(joined.ID, { state: 'complete', message: 'finished', desiredState: 'complete', exitCode: 0 }, 'worker-b');
  await setAvailability(swarm, local, 'active');
  assert.deepEqual(await swarm.reconcileTasks(), []);
  assert.equal((await swarm.listTasks({ service: [ID], 'task-state': ['complete'] })).length, 3);
});

test('Updating completed jobs starts a new iteration for both job modes', async (t) => {
  const { swarm } = await fixture(t);
  for (const mode of [{ ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 2 } }, { GlobalJob: {} }]) {
    const spec = { Name: Object.keys(mode)[0].toLowerCase(), Mode: mode,
      TaskTemplate: { ContainerSpec: { Image: 'example' }, RestartPolicy: { Condition: 'any', Delay: 0 } } };
    const { ID } = await swarm.createService(spec);
    let tasks = await swarm.reconcileTasks();
    const first = [];
    while (tasks.length) {
      for (const task of tasks) {
        first.push(task);
        await swarm.updateTaskRuntime(task.ID, { state: 'complete', message: 'finished', desiredState: 'complete' }, task.NodeID);
      }
      tasks = await swarm.reconcileTasks();
    }
    assert.equal(first.length, 2);
    const service = await swarm.inspectService(ID);
    await swarm.updateService(ID, service.Version.Index, { ...spec, TaskTemplate: { ...spec.TaskTemplate, ForceUpdate: 1 } }, false);
    const next = await swarm.reconcileTasks();
    assert.ok(next.length > 0);
    assert.ok(next.every((task) => task.JobIteration.Index > first[0].JobIteration.Index));
    assert.ok(next.every((task) => !first.some((previous) => previous.ID === task.ID)));
    await swarm.removeService(ID);
  }
});
