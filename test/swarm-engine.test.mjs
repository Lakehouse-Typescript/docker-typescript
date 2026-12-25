import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createCertificateSigningRequest } from '../dist/swarm/certificates.js';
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
    { AdvertiseAddr: 1 },
    { AdvertiseAddr: '::1' },
    { AdvertiseAddr: '127.0.0.1:70000' },
    { DataPathAddr: 1 },
    { DataPathAddr: ' ' },
    { DataPathAddr: 'invalid address' },
    { DataPathPort: 100 },
    { DataPathPort: 65536 },
    { SubnetSize: 30 },
    { DefaultAddrPool: ['not-a-cidr'] },
    { DefaultAddrPool: ['10.77.0.0/30'] },
    { DefaultAddrPool: ['10.77.0.0/16'], SubnetSize: 30 },
    { Spec: [] },
  ]) {
    await assert.rejects(swarm.init(body), { statusCode: 400 });
  }
  for (const body of [null, {}, { JoinToken: 'token', RemoteAddrs: [] }]) {
    await assert.rejects(swarm.join(body), { statusCode: 400 });
  }
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  assert.equal(typeof nodeId, 'string');
  await assert.rejects(swarm.init({ AdvertiseAddr: '127.0.0.1:2377' }), { statusCode: 503 });
  await assert.rejects(swarm.join({ JoinToken: 'token', RemoteAddrs: ['127.0.0.1:2377'] }), { statusCode: 503 });
  const cluster = await swarm.inspect();
  const updateOptions = { rotateWorkerToken: false, rotateManagerToken: false, rotateManagerUnlockKey: false };
  await assert.rejects(swarm.update(cluster.Version.Index, null, updateOptions), { statusCode: 400 });
  for (const spec of [
    { ...cluster.Spec, Name: ' ' },
    { ...cluster.Spec, Labels: { invalid: 1 } },
    { ...cluster.Spec, EncryptionConfig: { AutoLockManagers: 'true' } },
  ]) {
    await assert.rejects(swarm.update(cluster.Version.Index, spec, updateOptions), { statusCode: 400 });
  }

  const racingSwarm = new SwarmEngine(root, defaultEngineConfig());
  const readState = racingSwarm.readState.bind(racingSwarm);
  let reads = 0;
  racingSwarm.readState = async () => ++reads === 1 ? undefined : readState();
  await assert.rejects(racingSwarm.init({ AdvertiseAddr: '127.0.0.1:2377' }), { statusCode: 503 });
  assert.equal(reads, 2);
});

test('Swarm manager TLS state is repaired when its certificate expires', async (t) => {
  const { swarm, root } = await createSwarm(t);
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.managerCertificate = 'malformed certificate';
  await writeFile(statePath, JSON.stringify(state));
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  assert.equal(await restarted.renewManagerCertificateIfNeeded(), true);
  assert.notEqual(JSON.parse(await readFile(statePath, 'utf8')).managerCertificate, 'malformed certificate');

  const missingIdentity = JSON.parse(await readFile(statePath, 'utf8'));
  delete missingIdentity.managerCertificate;
  delete missingIdentity.managerPrivateKey;
  await writeFile(statePath, JSON.stringify(missingIdentity));
  const missing = new SwarmEngine(root, defaultEngineConfig());
  await assert.rejects(missing.controlConfiguration(), { statusCode: 503 });
});

test('Swarm dispatcher skips malformed and empty task resource references', async (t) => {
  const { swarm, root, nodeId } = await createSwarm(t);
  const created = await swarm.createService(service('resource-references'));
  await swarm.scheduleService(created.ID);
  const path = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.tasks[0].spec.ContainerSpec.Secrets = 'malformed';
  state.tasks[0].spec.ContainerSpec.Configs = [null, {}, { ConfigID: '', ConfigName: '' }];
  await writeFile(path, JSON.stringify(state));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  const [assignment] = await restarted.dispatcherAssignments(nodeId);
  assert.deepEqual(assignment.resources, []);
});

test('Swarm managers issue certificates and track node sessions by role', async (t) => {
  const { swarm, root, nodeId } = await createSwarm(t);
  const cluster = await swarm.inspect();
  const managerConfig = await swarm.controlConfiguration();
  assert.equal(managerConfig.nodeId, nodeId);
  assert.equal(await swarm.workerControlConfiguration(), undefined);
  await assert.rejects(swarm.updateWorkerIdentity('certificate', 'private key'), { statusCode: 503 });
  assert.equal(await swarm.renewManagerCertificateIfNeeded(), false);

  const workerRequest = await createCertificateSigningRequest();
  await assert.rejects(swarm.issueNodeCertificate({ csr: workerRequest.csr, token: 'invalid', availability: 0 }), { statusCode: 400 });
  await assert.rejects(swarm.issueNodeCertificate({ csr: workerRequest.csr, token: cluster.JoinTokens.Worker, availability: 3 }), { statusCode: 400 });
  await assert.rejects(swarm.issueNodeCertificate({ csr: Buffer.from('invalid CSR'), token: cluster.JoinTokens.Worker, availability: 0 }), { statusCode: 400 });

  const worker = await swarm.issueNodeCertificate({ csr: workerRequest.csr, token: cluster.JoinTokens.Worker, availability: 1 });
  assert.equal(worker.role, 'worker');
  const joined = await swarm.inspectNode(worker.nodeId);
  assert.deepEqual([joined.Status.State, joined.Description.Hostname, joined.Spec.Name], ['unknown', '', undefined]);
  const workerCertificate = await swarm.nodeCertificateStatus(worker.nodeId);
  assert.equal(workerCertificate.certificate.role, 0);
  assert.equal(Buffer.from(workerCertificate.certificate.csr).toString(), workerRequest.csr.toString());
  assert.equal((await swarm.getRemoteNode(worker.nodeId)).role, 'worker');
  const workerNode = await swarm.dispatcherNode(worker.nodeId, null, '192.0.2.5:2377');
  assert.equal(workerNode.spec.availability, 1);
  assert.deepEqual(workerNode.description, {});
  await assert.rejects(swarm.issueNodeCertificate({ csr: workerRequest.csr, token: cluster.JoinTokens.Worker, availability: 0,
    renewal: { nodeId: worker.nodeId, role: 'manager' } }), { statusCode: 400 });

  const managerRequest = await createCertificateSigningRequest();
  const manager = await swarm.issueNodeCertificate({ csr: managerRequest.csr, token: cluster.JoinTokens.Manager, availability: 2 });
  assert.equal(manager.role, 'manager');
  const managerCertificate = await swarm.nodeCertificateStatus(manager.nodeId);
  assert.equal(managerCertificate.certificate.role, 1);
  const managerNode = await swarm.dispatcherNode(manager.nodeId, { hostname: 'manager-two' }, '192.0.2.6:2377');
  assert.equal(managerNode.role, 1);
  assert.equal(managerNode.spec.availability, 2);
  assert.equal(managerNode.spec.annotations.name, manager.nodeId);
  await assert.rejects(swarm.nodeCertificateStatus('missing'), { statusCode: 404 });
  await assert.rejects(swarm.dispatcherNode('missing', {}, ''), { statusCode: 404 });
  await assert.rejects(swarm.registerNodeSession('missing', {}, ''), { statusCode: 404 });
  assert.equal(await swarm.getRemoteNode('missing'), undefined);
  await swarm.markNodeDisconnected('missing');
  await swarm.markNodeDisconnected(manager.nodeId);

  await swarm.registerNodeSession(manager.nodeId, { hostname: '  manager-two  ', platform: { os: 'linux' } }, '192.0.2.6:2377');
  assert.equal((await swarm.inspectNode(manager.nodeId)).ManagerStatus.Reachability, 'reachable');
  assert.equal((await swarm.dispatcherNode(manager.nodeId, undefined, '')).spec.annotations.name, 'manager-two');
  await swarm.markNodeDisconnected(manager.nodeId);
  let saved = JSON.parse(await readFile(join(root, 'swarm', 'state.json'), 'utf8'));
  const downNode = saved.remoteNodes.find((node) => node.id === manager.nodeId);
  assert.equal(downNode.status, 'down');
  const downVersion = downNode.version;
  await swarm.markNodeDisconnected(manager.nodeId);
  saved = JSON.parse(await readFile(join(root, 'swarm', 'state.json'), 'utf8'));
  assert.equal(saved.remoteNodes.find((node) => node.id === manager.nodeId).version, downVersion);

  const renewalRequest = await createCertificateSigningRequest();
  const renewed = await swarm.issueNodeCertificate({ csr: renewalRequest.csr, token: 'not-needed', availability: 0,
    renewal: { nodeId: manager.nodeId, role: 'manager' } });
  assert.deepEqual(renewed, manager);
  assert.equal((await swarm.dispatcherNode(manager.nodeId, {}, '')).spec.availability, 2);

  const workerState = JSON.parse(await readFile(join(root, 'swarm', 'state.json'), 'utf8'));
  workerState.node.spec.Role = 'worker';
  workerState.nodeCertificate = renewalRequest.csr.toString();
  workerState.nodePrivateKey = renewalRequest.privateKey;
  workerState.remoteAddrs = ['192.0.2.1:2377'];
  await writeFile(join(root, 'swarm', 'state.json'), JSON.stringify(workerState));
  const workerSwarm = new SwarmEngine(root, defaultEngineConfig());
  assert.equal(await workerSwarm.controlConfiguration(), undefined);
  assert.equal((await workerSwarm.workerControlConfiguration()).nodeId, nodeId);
  assert.equal((await workerSwarm.workerControlConfiguration()).remoteAddrs[0], '192.0.2.1:2377');
  assert.equal(await workerSwarm.renewManagerCertificateIfNeeded(), false);
  await assert.rejects(workerSwarm.issueNodeCertificate({ csr: workerRequest.csr, token: '', availability: 0 }), { statusCode: 503 });
  await workerSwarm.updateWorkerIdentity('replacement certificate', 'replacement key');
  assert.equal((await workerSwarm.workerControlConfiguration()).certificate, 'replacement certificate');

  workerState.nodeCertificate = undefined;
  workerState.nodePrivateKey = undefined;
  workerState.rootCACert = '';
  workerState.remoteAddrs = [];
  await writeFile(join(root, 'swarm', 'state.json'), JSON.stringify(workerState));
  const workerWithoutIdentity = new SwarmEngine(root, defaultEngineConfig());
  await assert.rejects(workerWithoutIdentity.workerControlConfiguration(), { statusCode: 503 });
});

test('Removing an active worker fails its assigned tasks only when forced', async (t) => {
  const { swarm } = await createSwarm(t);
  const cluster = await swarm.inspect();
  const request = await createCertificateSigningRequest();
  const worker = await swarm.issueNodeCertificate({ csr: request.csr, token: cluster.JoinTokens.Worker, availability: 0 });
  await swarm.registerNodeSession(worker.nodeId, { hostname: 'worker' }, '192.0.2.20:2377');
  const { ID: serviceId } = await swarm.createService(service('worker-task'));
  const [task] = await swarm.scheduleService(serviceId);
  await swarm.inspect();
  const storedTask = swarm.unlockedState.tasks.find((item) => item.id === task.ID);
  storedTask.nodeId = worker.nodeId;
  storedTask.status.State = 'starting';

  await assert.rejects(swarm.removeNode(worker.nodeId, false), { statusCode: 400 });
  await swarm.removeNode(worker.nodeId, true);
  assert.equal((await swarm.inspectTask(task.ID)).Status.State, 'orphaned');
  assert.equal((await swarm.getRemoteNode(worker.nodeId)), undefined);
});

test('Swarm inspection rejects ambiguous service, task and resource prefixes', async (t) => {
  const { swarm } = await createSwarm(t);
  const { ID: serviceId } = await swarm.createService(service('first'));
  await swarm.createService(service('second'));
  const [firstTask, secondTask] = await swarm.scheduleService(serviceId);
  const secret = Buffer.from('data').toString('base64');
  const { Id: secretId } = await swarm.createSecret({ Name: 'first-secret', Data: secret });
  await swarm.createSecret({ Name: 'second-secret', Data: secret });
  await swarm.inspect();
  const state = swarm.unlockedState;
  state.services.find((item) => item.spec.Name === 'second').id = serviceId + '-second';
  state.tasks.find((item) => item.id === secondTask.ID).id = firstTask.ID + '-second';
  state.secrets.find((item) => item.spec.Name === 'second-secret').id = secretId + '-second';

  await assert.rejects(swarm.inspectService(serviceId.slice(0, 8)), { statusCode: 400, message: / is ambiguous \(2 matches found\)$/ });
  await assert.rejects(swarm.inspectTask(firstTask.ID.slice(0, 8)), { statusCode: 400, message: / is ambiguous \(2 matches found\)$/ });
  await assert.rejects(swarm.inspectSecret(secretId.slice(0, 8)), { statusCode: 400, message: / is ambiguous \(2 matches found\)$/ });
  // An exact ID or name counts before the beginning of an ID.
  assert.equal((await swarm.inspectService(serviceId)).Spec.Name, 'first');
  assert.equal((await swarm.inspectTask(firstTask.ID)).ID, firstTask.ID);
  assert.equal((await swarm.inspectTask(firstTask.Name)).ID, firstTask.ID);
  await swarm.createService(service(serviceId.slice(0, 8)));
  assert.equal((await swarm.inspectService(serviceId.slice(0, 8))).Spec.Name, serviceId.slice(0, 8));
});

test('Swarm resources retain their data and protect service references', async (t) => {
  const { swarm, root } = await createSwarm(t);
  const data = Buffer.from('sample data').toString('base64');
  for (const create of [
    (value) => swarm.createSecret(value),
    (value) => swarm.createConfig(value),
  ]) {
    for (const value of [
      null,
      { Name: 'empty' },
      { Name: 'invalid.', Data: data },
      { Name: '_invalid', Data: data },
      { Name: 'invalid', Data: 'not base64!' },
      { Name: 'invalid', Data: data, Labels: { bad: 1 } },
      { Name: 'invalid', Data: data, Templating: { Name: '', Options: {} } },
      { Name: 'invalid', Data: data, Templating: { Name: 'template', Options: { key: 1 } } },
    ]) {
      await assert.rejects(create(value), { statusCode: 400 });
    }
  }
  await assert.rejects(swarm.createSecret({ Name: 'driver-data', Data: data, Driver: { Name: 'external' } }), { statusCode: 400 });
  const { Id: externalSecretId } = await swarm.createSecret({ Name: 'external', Driver: { Name: 'external', Options: {} } });
  await assert.rejects(swarm.secretData(externalSecretId), { statusCode: 501 });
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
  await assert.rejects(swarm.updateSecret(secretId, secret.Version.Index, null), { statusCode: 400 });
  await assert.rejects(swarm.updateSecret(secretId, secret.Version.Index, { Data: 'b3RoZXI=' }),
    { statusCode: 400, message: 'rpc error: code = InvalidArgument desc = only updates to Labels are allowed' });
  await assert.rejects(swarm.updateConfig(configId, config.Version.Index, null), { statusCode: 400 });
  await assert.rejects(swarm.updateConfig(configId, config.Version.Index - 1, { Labels: {} }), { statusCode: 409 });
  await assert.rejects(swarm.updateConfig(configId, config.Version.Index, { Data: 'YQ==' }), { statusCode: 400 });
  // "docker stack deploy" sends the data again.
  await swarm.updateSecret(secretId, secret.Version.Index, { Data: data, Labels: { env: 'prod' } });
  await swarm.updateConfig(configId, config.Version.Index, { Data: null, Labels: { env: 'prod' } });
  assert.equal((await swarm.listSecrets({ label: ['env=prod'] })).length, 1);
  assert.equal((await swarm.listConfigs({ label: ['env=prod'] })).length, 1);

  const references = {
    Secrets: [{ SecretID: secretId, SecretName: 'token', File: { Name: 'token' } }],
    Configs: [{ ConfigID: configId, ConfigName: 'settings', File: { Name: 'settings' } }],
  };
  await assert.rejects(swarm.createService(service('missing', { Configs: [{ ConfigID: 'missing', ConfigName: 'settings' }] })), { statusCode: 400 });
  await assert.rejects(swarm.createService(service('invalid', { Secrets: [{}] })), { statusCode: 400 });
  const { ID: serviceId } = await swarm.createService(service('app', references));
  await assert.rejects(swarm.createService(service('app')), { statusCode: 409 });
  const { ID: otherServiceId } = await swarm.createService(service('other'));
  const otherService = await swarm.inspectService(otherServiceId);
  await assert.rejects(swarm.updateService(otherServiceId, otherService.Version.Index, service('app')), { statusCode: 501 });
  await swarm.removeService(otherServiceId);
  await assert.rejects(swarm.removeSecret(secretId), { statusCode: 400, message: /secret 'token' is in use by the following service: app$/ });
  await assert.rejects(swarm.removeConfig(configId), { statusCode: 400, message: /config 'settings' is in use by the following service: app$/ });
  const inspected = await swarm.inspectService(serviceId);
  await swarm.updateService(serviceId, inspected.Version.Index, service('app'), false);
  await swarm.removeSecret(secretId);
  await swarm.removeConfig(configId);
  await swarm.removeSecret(externalSecretId);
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
  await assert.rejects(swarm.updateTaskRuntime(tasks[0].ID, { state: 'shutdown', message: 'shutdown' }, nodeId), { statusCode: 409 });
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
  // One replica gave up, so the other one is enough.
  await swarm.updateService(serviceId, inspected.Version.Index, { ...service('workers'), Mode: { Replicated: { Replicas: 1 } } });
  assert.deepEqual(await swarm.reconcileTasks(), []);
  const scaled = await swarm.inspectService(serviceId);
  const changed = { ...scaled.Spec, TaskTemplate: { ...scaled.Spec.TaskTemplate, ForceUpdate: 1 } };
  await swarm.updateService(serviceId, scaled.Version.Index, changed);
  const [replacement] = await swarm.reconcileTasks();
  assert.deepEqual([replacement.Slot, replacement.DesiredState], [tasks[1].Slot, 'ready']);
  await assert.rejects(swarm.updateTaskRuntime(replacement.ID, { state: 'running', message: 'started' }, nodeId), { statusCode: 409 });
  await swarm.updateTaskRuntime(tasks[1].ID, { state: 'shutdown', message: 'shutdown' }, nodeId);
  await swarm.reconcileTasks();
  await swarm.updateTaskRuntime(replacement.ID, { state: 'running', message: 'started', containerId: 'container-b' }, nodeId);
  assert.equal((await swarm.listTasks({ '_up-to-date': ['true'], 'desired-state': ['running'] })).length, 1);
  await swarm.removeService(serviceId);
  assert.deepEqual((await swarm.listTasks({})).map((task) => [task.ID, task.DesiredState]), [[replacement.ID, 'remove']]);
  await swarm.updateTaskRuntime(replacement.ID, { state: 'shutdown', message: 'shutdown' }, nodeId);
  await swarm.reconcileTasks();
  assert.deepEqual(await swarm.listTasks({}), []);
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
  await assert.rejects(swarm.leave(false), { statusCode: 503 });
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

test('Swarm reconciliation honors non-retry policies and skips excessive job concurrency', async (t) => {
  const { swarm, nodeId } = await createSwarm(t);
  const noRestart = await swarm.createService({
    ...service('no-restart'),
    TaskTemplate: { ...service('no-restart').TaskTemplate, RestartPolicy: { Condition: 'none', Delay: 0 } },
    Mode: { Replicated: { Replicas: 1 } },
  });
  const [first] = await swarm.reconcileTasks();
  await swarm.updateTaskRuntime(first.ID, { state: 'failed', message: 'failed', exitCode: 1 }, nodeId);
  assert.deepEqual(await swarm.reconcileTasks(Date.now() + 1000), []);

  const onFailure = await swarm.createService({
    ...service('clean-exit'),
    TaskTemplate: { ...service('clean-exit').TaskTemplate, RestartPolicy: { Condition: 'on-failure', Delay: 0 } },
    Mode: { Replicated: { Replicas: 1 } },
  });
  const [second] = await swarm.scheduleService(onFailure.ID);
  await swarm.updateTaskRuntime(second.ID, { state: 'complete', message: 'finished', exitCode: 0 }, nodeId);
  assert.deepEqual(await swarm.reconcileTasks(Date.now() + 1000), []);
  assert.equal(typeof noRestart.ID, 'string');

  await swarm.createService({ ...service('excessive-job'), Mode: { ReplicatedJob: { MaxConcurrent: 1001, TotalCompletions: 0 } } });
  assert.deepEqual(await swarm.reconcileTasks(), []);
});

test('A service without a name gets one', async (t) => {
  const { swarm } = await createSwarm(t);
  const { Name: _name, ...unnamed } = service('unused');
  const names = [];
  for (const spec of [unnamed, { ...unnamed, Name: '' }]) {
    const { ID } = await swarm.createService(spec);
    names.push((await swarm.inspectService(ID)).Spec.Name);
  }
  assert.ok(names.every((name) => /^[a-z]+_[a-z]+_\d+$/.test(name)), names.join());
  assert.notEqual(names[0], names[1]);
});

test('Swarm auto-lock persists and unlocks the manager state', async (t) => {
  const { swarm, root } = await createSwarm(t, { EncryptionConfig: { AutoLockManagers: true } });
  const { UnlockKey } = await swarm.unlockKey();
  const stored = JSON.parse(await readFile(join(root, 'swarm', 'state.json'), 'utf8'));
  assert.equal(stored.format, 'aes-256-gcm');
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  assert.equal((await restarted.info()).swarm.LocalNodeState, 'locked');
  await assert.rejects(restarted.unlock({ UnlockKey: 'wrong' }), { statusCode: 401, message: 'swarm could not be unlocked: invalid key provided' });
  for (const call of [() => restarted.listServices({}, false), () => restarted.createService({}), () => restarted.createSecret({}), () => restarted.createConfig({})]) {
    await assert.rejects(call(), { statusCode: 503, message: /^Swarm is encrypted and needs to be unlocked/ });
  }
  await assert.rejects(restarted.leave(false), { statusCode: 503, message: /^Swarm is encrypted and locked\./ });
  let changes = 0;
  restarted.onChange(() => {changes += 1;});
  await restarted.unlock({ UnlockKey });
  assert.equal(changes, 1, 'the tasks go on');
  await assert.rejects(restarted.unlock({ UnlockKey }), { statusCode: 409, message: 'swarm is not locked' });
  assert.equal((await restarted.info()).swarm.LocalNodeState, 'active');
  const cluster = await restarted.inspect();
  await restarted.update(cluster.Version.Index, cluster.Spec, {
    rotateWorkerToken: true, rotateManagerToken: true, rotateManagerUnlockKey: true,
  });
  assert.notEqual((await restarted.unlockKey()).UnlockKey, UnlockKey);

  // Who has lost the key can still leave.
  const lost = new SwarmEngine(root, defaultEngineConfig());
  await lost.initialize();
  assert.equal((await lost.info()).swarm.LocalNodeState, 'locked');
  await lost.leave(true);
  assert.equal((await lost.info()).swarm.LocalNodeState, 'inactive');
  await assert.rejects(lost.leave(true), { statusCode: 503, message: 'This node is not part of a swarm' });
});

test('Service specifications validate runtime, scheduling, networking and restart settings', async (t) => {
  const { swarm } = await createSwarm(t);
  const base = { Name: 'app', TaskTemplate: {
    ContainerSpec: { Image: 'example', Labels: { role: 'api' } }, Networks: [],
  } };
  const template = (value) => ({ ...base, TaskTemplate: value });
  const invalid = [
    [null, 400], [{ ...base, Name: 'a b' }, 400], [{ ...base, Name: 1 }, 400], [{ ...base, Labels: { bad: 1 } }, 400],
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
    ...[null, {}, { Replicated: {}, Global: {} }, { Replicated: null }, { Replicated: { Replicas: -1 } },
      { Replicated: { Replicas: 1001 } }, { ReplicatedJob: { MaxConcurrent: 0 } },
      { ReplicatedJob: { TotalCompletions: -1 } }].map((Mode) => [{ ...base, Mode }, 400]),
    ...[[], { Mode: 'bad' }, { Mode: 'dnsrr', Ports: [{ TargetPort: 80 }] }, { Ports: [null] },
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
  assert.deepEqual(inspected.Spec.TaskTemplate.ContainerSpec.Labels, { role: 'api' });
  assert.deepEqual(inspected.Spec.TaskTemplate.Networks, []);
  assert.deepEqual(inspected.Spec.Mode.ReplicatedJob, { MaxConcurrent: 1, TotalCompletions: 1 });
  await assert.rejects(swarm.updateService(ID, inspected.Version.Index, {}, true), { statusCode: 400 });
});
