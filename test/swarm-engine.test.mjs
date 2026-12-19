import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

async function createSwarm(t, spec = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377', Spec: spec });
  return { swarm, root, nodeId };
}

function service(name, extra = {}) {
  return {
    Name: name,
    TaskTemplate: {
      ContainerSpec: { Image: 'example:latest', ...extra },
      RestartPolicy: { Condition: 'on-failure', Delay: 0, MaxAttempts: 1 },
    },
    Mode: { Replicated: { Replicas: 2 } },
  };
}

test('Swarm validates initialization and inactive operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-inactive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  assert.equal((await swarm.info()).swarm.LocalNodeState, 'inactive');
  assert.equal(await swarm.clusterInfoOrNull(), null);
  await assert.rejects(swarm.inspect(), { statusCode: 503 });
  await assert.rejects(swarm.listServices({}, false), { statusCode: 503 });
  await assert.rejects(swarm.unlock({}), { statusCode: 400 });
  await assert.rejects(swarm.unlock({ UnlockKey: 'invalid' }), { statusCode: 503 });
  for (const body of [
    null,
    { ForceNewCluster: 'yes' },
    { ListenAddr: '[invalid]:2377' },
    { AdvertiseAddr: '127.0.0.1:70000' },
    { DataPathAddr: 'invalid address' },
    { DataPathPort: 100 },
    { SubnetSize: 30 },
    { DefaultAddrPool: ['not-a-cidr'] },
    { Spec: [] },
  ]) {
    await assert.rejects(swarm.init(body), { statusCode: 400 });
  }
  for (const body of [null, {}, { JoinToken: 'token', RemoteAddrs: [] }]) {
    await assert.rejects(swarm.join(body), { statusCode: 400 });
  }
});

test('Swarm resources retain their data and protect service references', async (t) => {
  const { swarm, root } = await createSwarm(t);
  const data = Buffer.from('sample data').toString('base64');
  for (const create of [
    (value) => swarm.createSecret(value),
    (value) => swarm.createConfig(value),
  ]) {
    for (const value of [
      { Name: 'empty' },
      { Name: 'invalid.', Data: data },
      { Name: '_invalid', Data: data },
      { Name: 'invalid', Data: 'not base64!' },
      { Name: 'invalid', Data: data, Labels: { bad: 1 } },
    ]) {
      await assert.rejects(create(value), { statusCode: 400 });
    }
  }
  await assert.rejects(swarm.createSecret({ Name: 'large', Data: Buffer.alloc(500 * 1024).toString('base64') }), { statusCode: 400 });
  await assert.rejects(swarm.createConfig({ Name: 'large', Data: Buffer.alloc(1000 * 1024).toString('base64') }), { statusCode: 400 });
  const { Id: secretId } = await swarm.createSecret({ Name: 'token', Data: data, Labels: { env: 'dev' } });
  const { Id: configId } = await swarm.createConfig({ Name: 'settings', Data: data, Labels: { env: 'dev' } });
  await assert.rejects(swarm.createSecret({ Name: 'token', Data: data }), { statusCode: 409 });
  await assert.rejects(swarm.createConfig({ Name: 'settings', Data: data }), { statusCode: 409 });
  const secret = await swarm.inspectSecret(secretId);
  const config = await swarm.inspectConfig(configId);
  assert.equal(secret.Spec.Data, undefined);
  assert.equal(config.Spec.Data, data);
  assert.equal((await swarm.secretData('token')).toString(), 'sample data');
  assert.equal((await swarm.configData(configId)).toString(), 'sample data');
  assert.doesNotMatch(await readFile(join(root, 'swarm', 'state.json'), 'utf8'), /sample data/);
  assert.equal((await swarm.listSecrets({ label: ['env=dev'] })).length, 1);
  assert.equal((await swarm.listSecrets({ names: ['other'] })).length, 0);
  assert.equal((await swarm.listConfigs({ name: ['sett'] })).length, 1);
  await assert.rejects(swarm.listConfigs({ unknown: ['x'] }), { statusCode: 400 });
  await assert.rejects(swarm.updateSecret(secretId, 0, { Labels: {} }), { statusCode: 409 });
  await assert.rejects(swarm.updateConfig(configId, config.Version.Index, { Data: 'YQ==' }), { statusCode: 400 });
  await swarm.updateSecret(secretId, secret.Version.Index, { Labels: { env: 'prod' } });
  await swarm.updateConfig(configId, config.Version.Index, { Labels: { env: 'prod' } });
  assert.equal((await swarm.listSecrets({ label: ['env=prod'] })).length, 1);
  assert.equal((await swarm.listConfigs({ label: ['env=prod'] })).length, 1);

  const references = {
    Secrets: [{ SecretID: secretId, SecretName: 'token', File: { Name: 'token' } }],
    Configs: [{ ConfigID: configId, ConfigName: 'settings', File: { Name: 'settings' } }],
  };
  await assert.rejects(swarm.createService(service('missing', { Configs: [{ ConfigID: 'missing', ConfigName: 'settings' }] })), { statusCode: 400 });
  await assert.rejects(swarm.createService(service('invalid', { Secrets: [{}] })), { statusCode: 400 });
  const { ID: serviceId } = await swarm.createService(service('app', references));
  await assert.rejects(swarm.removeSecret(secretId), { statusCode: 409 });
  await assert.rejects(swarm.removeConfig(configId), { statusCode: 400 });
  const inspected = await swarm.inspectService(serviceId);
  await swarm.updateService(serviceId, inspected.Version.Index, service('app'), false);
  await swarm.removeSecret(secretId);
  await swarm.removeConfig(configId);
  const updated = await swarm.inspectService(serviceId);
  await assert.rejects(swarm.updateService(serviceId, updated.Version.Index, {}, true), { statusCode: 400 });
  await swarm.removeService(serviceId);
  await assert.rejects(swarm.inspectConfig(configId), { statusCode: 404 });
});

test('Swarm schedules, retries, and replaces service tasks', async (t) => {
  const { swarm, nodeId } = await createSwarm(t);
  const { ID: serviceId } = await swarm.createService(service('workers'));
  const tasks = await swarm.reconcileTasks();
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((task) => task.NodeID === nodeId && task.Status.State === 'assigned'));
  assert.equal(await swarm.claimTask(tasks[0].ID), true);
  assert.equal(await swarm.claimTask(tasks[0].ID), false);
  await assert.rejects(swarm.updateTaskRuntime(tasks[0].ID, { state: 'running', message: 'started' }, 'other'), { statusCode: 403 });
  await swarm.updateTaskRuntime(tasks[0].ID, { state: 'running', message: 'started', containerId: 'container-a', pid: 42 }, nodeId);
  await assert.rejects(swarm.updateTaskRuntime(tasks[0].ID, { state: 'preparing', message: 'old' }, nodeId), { statusCode: 409 });
  await swarm.updateTaskRuntime(tasks[0].ID, { state: 'failed', message: 'failed', exitCode: 1 }, nodeId);
  const retries = await swarm.reconcileTasks(Date.now() + 1000);
  assert.equal(retries.length, 1);
  await swarm.updateTaskRuntime(retries[0].ID, { state: 'failed', message: 'failed again' }, nodeId);
  assert.equal((await swarm.reconcileTasks(Date.now() + 2000)).length, 0);
  assert.equal((await swarm.listTasks({ service: [serviceId], 'task-state': ['failed'] })).length, 2);
  assert.equal(await swarm.taskContainerId(tasks[0].ID), 'container-a');
  const inspected = await swarm.inspectService(serviceId, true);
  assert.equal(inspected.Spec.Mode.Replicated.Replicas, 2);
  assert.equal((await swarm.listServices({ name: ['workers'] }, true)).length, 1);
  await assert.rejects(swarm.updateService(serviceId, 0, service('workers'), false), { statusCode: 409 });
  await swarm.updateService(serviceId, inspected.Version.Index, { ...service('workers'), Mode: { Replicated: { Replicas: 1 } } }, false);
  const replacement = await swarm.reconcileTasks();
  assert.equal(replacement.length, 1);
  await swarm.updateTaskRuntime(replacement[0].ID, { state: 'running', message: 'started', containerId: 'container-b' }, nodeId);
  assert.deepEqual(await swarm.removeService(serviceId), ['container-a', 'container-b']);
  assert.equal((await swarm.listServices({}, false)).length, 0);
});

test('Swarm reconciles pending tasks when a node becomes available', async (t) => {
  const { swarm, nodeId } = await createSwarm(t);
  const node = await swarm.inspectNode(nodeId);
  await swarm.updateNode(nodeId, node.Version.Index, { Availability: 'drain', Labels: { zone: 'one' } });
  assert.equal((await swarm.listNodes({ 'node.label': ['zone=one'], role: ['manager'] })).length, 1);
  await assert.rejects(swarm.listNodes({ role: ['invalid'] }), { statusCode: 400 });
  await assert.rejects(swarm.updateNode(nodeId, 0, {}), { statusCode: 409 });
  await swarm.createService({ ...service('pending'), Mode: { Replicated: { Replicas: 1 } } });
  const [task] = await swarm.reconcileTasks();
  assert.equal(task.Status.State, 'pending');
  const drained = await swarm.inspectNode(nodeId);
  await swarm.updateNode(nodeId, drained.Version.Index, { Availability: 'active' });
  assert.equal((await swarm.reconcileTasks()).length, 0);
  assert.equal((await swarm.inspectTask(task.ID)).Status.State, 'assigned');
  await assert.rejects(swarm.leave(false), { statusCode: 409 });
  await swarm.leave(true);
  assert.equal((await swarm.info()).swarm.LocalNodeState, 'inactive');
});

test('Swarm jobs respect concurrency and completed slots', async (t) => {
  const { swarm, nodeId } = await createSwarm(t);
  await swarm.createService({ ...service('job'), Mode: { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 2 } } });
  const [first] = await swarm.reconcileTasks();
  assert.equal(first.Status.State, 'assigned');
  assert.equal((await swarm.reconcileTasks()).length, 0);
  await swarm.updateTaskRuntime(first.ID, { state: 'complete', message: 'finished' }, nodeId);
  const [second] = await swarm.reconcileTasks();
  await swarm.updateTaskRuntime(second.ID, { state: 'complete', message: 'finished' }, nodeId);
  assert.equal((await swarm.reconcileTasks()).length, 0);
});

test('Swarm auto-lock persists and unlocks the manager state', async (t) => {
  const { swarm, root } = await createSwarm(t, { EncryptionConfig: { AutoLockManagers: true } });
  const { UnlockKey } = await swarm.unlockKey();
  const stored = JSON.parse(await readFile(join(root, 'swarm', 'state.json'), 'utf8'));
  assert.equal(stored.format, 'aes-256-gcm');
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  assert.equal((await restarted.info()).swarm.LocalNodeState, 'locked');
  await assert.rejects(restarted.unlock({ UnlockKey: 'wrong' }), { statusCode: 403 });
  await restarted.unlock({ UnlockKey });
  assert.equal((await restarted.info()).swarm.LocalNodeState, 'active');
  const cluster = await restarted.inspect();
  await restarted.update(cluster.Version.Index, cluster.Spec, {
    rotateWorkerToken: true, rotateManagerToken: true, rotateManagerUnlockKey: true,
  });
  assert.notEqual((await restarted.unlockKey()).UnlockKey, UnlockKey);
});

test('Service specifications validate runtime, scheduling, networking and restart settings', async (t) => {
  const { swarm } = await createSwarm(t);
  const base = { Name: 'app', TaskTemplate: { ContainerSpec: { Image: 'example' } } };
  const template = (value) => ({ ...base, TaskTemplate: value });
  const invalid = [
    [null, 400], [{ ...base, Name: '' }, 400], [{ ...base, Labels: { bad: 1 } }, 400],
    [{ ...base, TaskTemplate: null }, 400], [template({ Runtime: '' }), 400], [template({ Runtime: 'unknown' }), 501],
    [template({ Runtime: 'plugin', ContainerSpec: {}, PluginSpec: { Remote: 'example' } }), 400],
    [template({ Runtime: 'plugin' }), 400], [template({ Runtime: 'plugin', PluginSpec: { Remote: '' } }), 400],
    [template({ Runtime: 'plugin', PluginSpec: { Remote: 'example', Name: 1 } }), 400],
    [template({ Runtime: 'plugin', PluginSpec: { Remote: 'example', Disabled: 'true' } }), 400],
    [template({ Runtime: 'plugin', PluginSpec: { Remote: 'example', PluginPrivilege: [{ Name: 'x', Value: [1] }] } }), 400],
    [template({ PluginSpec: {}, ContainerSpec: { Image: 'example' } }), 400], [template({}), 400],
    [template({ ContainerSpec: { Image: ' ' } }), 400],
    ...['Command', 'Args', 'Env', 'Groups', 'Hosts', 'CapabilityAdd', 'CapabilityDrop'].map((field) =>
      [template({ ContainerSpec: { Image: 'example', [field]: [1] } }), 400]),
    ...[null, { Condition: 'bad' }, { Delay: -1 }, { MaxAttempts: 1.5 }, { Window: '1' }].map((policy) =>
      [template({ ContainerSpec: { Image: 'example' }, RestartPolicy: policy }), 400]),
    ...[null, {}, { Replicated: {}, Global: {} }, { Replicated: { Replicas: -1 } },
      { Replicated: { Replicas: 1001 } }, { ReplicatedJob: { MaxConcurrent: 0 } },
      { ReplicatedJob: { TotalCompletions: -1 } }].map((Mode) => [{ ...base, Mode }, 400]),
    ...[null, { Mode: 'bad' }, { Mode: 'dnsrr', Ports: [{ TargetPort: 80 }] }, { Ports: [null] },
      { Ports: [{ TargetPort: 0 }] }, { Ports: [{ TargetPort: 80, PublishedPort: 65536 }] },
      { Ports: [{ TargetPort: 80, Protocol: 'bad' }] }, { Ports: [{ TargetPort: 80, PublishMode: 'bad' }] }]
      .map((EndpointSpec) => [{ ...base, EndpointSpec }, 400]),
    ...[null, [null], [{ Target: '' }], [{ Target: 'net', Aliases: [1] }], [{ Target: 'net', DriverOpts: { key: 1 } }]]
      .map((Networks) => [{ ...base, Networks }, 400]),
  ];
  for (const [spec, statusCode] of invalid) {
    await assert.rejects(swarm.createService(spec), { statusCode }, JSON.stringify(spec));
  }
  assert.deepEqual(await swarm.listServices({}, false), []);
  const plugin = await swarm.createService({ Name: 'plugin', TaskTemplate: { Runtime: 'plugin',
    PluginSpec: { Remote: 'example:latest', Name: 'example', Disabled: true,
      PluginPrivilege: [{ Name: 'cap', Value: ['value'] }] } }, Mode: { Global: {} } });
  assert.equal((await swarm.inspectService(plugin.ID)).Spec.TaskTemplate.PluginSpec.Disabled, true);
  const { ID } = await swarm.createService({ ...base, Networks: [{ Target: ' host ' }], Mode: { ReplicatedJob: {} } });
  const inspected = await swarm.inspectService(ID);
  assert.equal(inspected.Spec.Networks[0].Target, 'host');
  assert.deepEqual(inspected.Spec.Mode.ReplicatedJob, { MaxConcurrent: 1, TotalCompletions: 1 });
  await assert.rejects(swarm.updateService(ID, inspected.Version.Index, {}, true), { statusCode: 400 });
});
