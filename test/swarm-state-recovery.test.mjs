import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377',
    Spec: { Orchestration: { TaskHistoryRetentionLimit: 1 } } });
  return { root, swarm, nodeId, path: join(root, 'swarm', 'state.json') };
}

test('Swarm restart restores missing endpoint allocations and bounds old task history', async (t) => {
  const { root, swarm, path } = await fixture(t);
  const { ID } = await swarm.createService({ Name: 'web',
    TaskTemplate: { ContainerSpec: { Image: 'example' }, RestartPolicy: { Condition: 'none' } },
    Mode: { Replicated: { Replicas: 1 } }, EndpointSpec: { Ports: [{ TargetPort: 80 }] } });
  const [task] = await swarm.scheduleService(ID);
  const state = JSON.parse(await readFile(path, 'utf8'));
  const service = state.services.find((item) => item.id === ID);
  delete service.allocatedEndpointPorts;
  const stored = state.tasks.find((item) => item.id === task.ID);
  delete stored.attempt;
  for (let index = 0; index < 4; index++) {
    state.tasks.push({ ...stored, id: 'old-' + index, version: index + 1, desiredState: 'shutdown',
      status: { State: 'complete', Timestamp: '2020-01-01T00:00:00Z' } });
  }
  await writeFile(path, JSON.stringify(state));
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  await restarted.reconcileTasks();
  const restored = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(restored.services[0].allocatedEndpointPorts[0].PublishedPort >= 30000);
  assert.deepEqual(restored.tasks.map((item) => item.id), [task.ID]);
  assert.ok((await restarted.inspectService(ID)).Endpoint.Ports[0].PublishedPort >= 30000);
  await restarted.initialize();
  await restarted.reconcileTasks();
  assert.equal((await restarted.listTasks({})).length, 1);
});

test('Task history keeps the attempts that the restart policy counts', async (t) => {
  const { root, swarm, path } = await fixture(t);
  const { ID } = await swarm.createService({ Name: 'retry', Mode: { Replicated: { Replicas: 1 } },
    TaskTemplate: { ContainerSpec: { Image: 'example' }, RestartPolicy: { Condition: 'on-failure', Delay: 0, MaxAttempts: 2 } } });
  const [task] = await swarm.scheduleService(ID);
  const state = JSON.parse(await readFile(path, 'utf8'));
  const stored = state.tasks.find((item) => item.id === task.ID);
  for (const minute of [1, 2, 3, 4]) {
    state.tasks.push({ ...stored, id: 'history-' + minute, desiredState: 'shutdown', createdAt: '2020-01-01T00:0' + minute + ':00Z',
      status: { State: 'failed', Timestamp: '2020-01-01T00:0' + minute + ':30Z' } });
  }
  await writeFile(path, JSON.stringify(state));
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  await restarted.reconcileTasks();
  // The limit of this swarm is one task for each replica, but two attempts need the history of three.
  assert.deepEqual((await restarted.listTasks({ service: [ID] })).map((item) => item.ID).sort(), [task.ID, 'history-3', 'history-4'].sort());
});

test('Swarm startup reports malformed persisted state and leaves it intact', async (t) => {
  const { root, path } = await fixture(t);
  const original = await readFile(path, 'utf8');
  const valid = JSON.parse(original);
  for (const contents of ['{', 'null', JSON.stringify({ ...valid, node: null }),
    JSON.stringify({ ...valid, configs: [{}] }), JSON.stringify({ ...valid, secrets: [{}] }),
    JSON.stringify({ ...valid, services: [{}] }), JSON.stringify({ ...valid, tasks: [{}] }),
    JSON.stringify({ ...valid, remoteNodes: [{}] })]) {
    await writeFile(path, contents);
    const restarted = new SwarmEngine(root, defaultEngineConfig());
    await assert.rejects(restarted.initialize(), { statusCode: 500 });
    assert.equal(await readFile(path, 'utf8'), contents);
  }
  await writeFile(path, original);
});

test('Swarm startup restores missing manager security material', async (t) => {
  const { root, path } = await fixture(t);
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.rootCACert = '';
  state.rootCAKey = '';
  state.managerCertificate = 'expired or malformed certificate';
  await writeFile(path, JSON.stringify(state));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  const repaired = JSON.parse(await readFile(path, 'utf8'));
  assert.match(repaired.rootCACert, /BEGIN CERTIFICATE/);
  assert.match(repaired.rootCAKey, /BEGIN PRIVATE KEY/);
  assert.match(repaired.workerJoinToken, /^SWMTKN-1-/);
  assert.match(repaired.managerJoinToken, /^SWMTKN-1-/);
  assert.match(repaired.managerCertificate, /BEGIN CERTIFICATE/);
  assert.match(repaired.managerPrivateKey, /BEGIN PRIVATE KEY/);

  const stableState = await readFile(path, 'utf8');
  await restarted.initialize();
  assert.equal(await readFile(path, 'utf8'), stableState);
});

test('Swarm node changes enforce versions and retain valid settings', async (t) => {
  const { swarm, nodeId } = await fixture(t);
  const node = await swarm.inspectNode(nodeId);
  for (const spec of [null, { Role: 'invalid' }, { Role: 'worker' }, { Availability: 'invalid' },
    { Name: '' }, { Labels: { invalid: 1 } }]) {
    await assert.rejects(swarm.updateNode(nodeId, node.Version.Index, spec), { statusCode: 400 });
  }
  await assert.rejects(swarm.updateNode('missing', node.Version.Index, {}), { statusCode: 404 });
  await swarm.updateNode(nodeId, node.Version.Index, { Name: '  manager  ', Availability: 'pause', Labels: { zone: 'west' } });
  const updated = await swarm.inspectNode(nodeId);
  assert.equal(updated.Description.Hostname.length > 0, true);
  assert.equal(updated.Spec.Name, 'manager');
  assert.equal(updated.Spec.Availability, 'pause');
  assert.equal((await swarm.listNodes({ 'node.label': ['zone=west'] })).length, 1);
  await assert.rejects(swarm.removeNode('missing', true), { statusCode: 404 });
  for (const force of [false, true]) {
    await assert.rejects(swarm.removeNode(nodeId, force), { statusCode: 400, message: 'rpc error: code = FailedPrecondition desc = node ' + nodeId
      + ' is a cluster manager and is a member of the raft cluster. It must be demoted to worker before removal' });
  }
  assert.equal((await swarm.inspectNode('manager')).ID, nodeId);
});
