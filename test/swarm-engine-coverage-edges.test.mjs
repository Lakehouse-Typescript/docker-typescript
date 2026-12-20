import assert from 'node:assert/strict';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createCertificateSigningRequest } from '../dist/swarm/certificates.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

async function createSwarm(t, spec = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377', Spec: spec });
  return { swarm, root, nodeId };
}

function service(name, extra = {}) {
  return {
    Name: name,
    Labels: { team: 'platform' },
    TaskTemplate: {
      ContainerSpec: { Image: 'example:latest', Labels: { component: 'api' }, ...extra },
      RestartPolicy: { Condition: 'on-failure', Delay: 0, MaxAttempts: 1 },
    },
    Mode: { Replicated: { Replicas: 1 } },
  };
}

test('Swarm node renewal, registration, placement and filters cover remote node state', async (t) => {
  const { swarm } = await createSwarm(t);
  await assert.rejects(swarm.init({ AdvertiseAddr: '127.0.0.1:2377' }), { statusCode: 503 });
  await assert.rejects(swarm.join({ JoinToken: 'unused', RemoteAddrs: ['127.0.0.1:2377'] }), { statusCode: 503 });
  const cluster = await swarm.inspect();
  const request = await createCertificateSigningRequest();
  const issued = await swarm.issueNodeCertificate({
    csr: request.csr,
    token: cluster.JoinTokens.Worker,
    availability: 0,
  });
  const renewed = await swarm.issueNodeCertificate({
    csr: request.csr,
    token: 'unused-for-renewal',
    availability: 0,
    renewal: { nodeId: issued.nodeId, role: 'worker' },
  });
  assert.deepEqual(renewed, issued);
  await swarm.registerNodeSession(issued.nodeId, {
    hostname: 'worker-a',
    platform: { os: 'linux', architecture: 'x86_64' },
    resources: { nanoCpus: 500, memoryBytes: 2048 },
    engine: { engineVersion: 'test-engine', labels: { rack: 'east' }, plugins: [{ type: 'volume', name: 'local' }, null] },
  }, '192.0.2.20:2377');
  const remote = await swarm.inspectNode(issued.nodeId);
  await swarm.updateNode(issued.nodeId, remote.Version.Index, {
    Name: 'worker-a', Labels: { zone: 'east' }, Role: 'worker', Availability: 'active',
  });

  const matching = await swarm.listNodes({
    id: [issued.nodeId.slice(0, 8)],
    name: ['worker-'],
    role: ['WORKER'],
    membership: ['ACCEPTED'],
    label: ['rack=east'],
    'node.label': ['zone=east'],
  });
  assert.deepEqual(matching.map((node) => node.ID), [issued.nodeId]);
  assert.deepEqual(await swarm.listNodes({ name: ['absent'] }), []);
  assert.deepEqual(await swarm.listNodes({ membership: ['pending'] }), []);
  await assert.rejects(swarm.listNodes({ role: ['manager-ish'] }), { statusCode: 400 });

  const placed = await swarm.createService({
    ...service('remote-placement'),
    TaskTemplate: {
      ...service('remote-placement').TaskTemplate,
      Placement: { Constraints: ['node.role == worker', 'node.labels.zone == east', 'engine.labels.rack == east'] },
    },
  });
  const [task] = await swarm.scheduleService(placed.ID);
  assert.equal(task.NodeID, issued.nodeId);

  const unschedulable = await swarm.createService({
    ...service('unknown-placement'),
    TaskTemplate: {
      ...service('unknown-placement').TaskTemplate,
      Placement: { Constraints: ['node.unknown == value'] },
    },
  });
  const [pending] = await swarm.scheduleService(unschedulable.ID);
  assert.equal(pending.Status.State, 'pending');
});

test('Concurrent Swarm initialization allows only one first manager', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-init-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();

  const readState = swarm.readState.bind(swarm);
  let initialReads = 0;
  let releaseInitialReads;
  const initialReadsReady = new Promise((resolve) => {releaseInitialReads = resolve;});
  swarm.readState = async () => {
    if (initialReads < 2) {
      initialReads += 1;
      if (initialReads === 2) {releaseInitialReads();}
      await initialReadsReady;
      return undefined;
    }
    return await readState();
  };
  const results = await Promise.allSettled([
    swarm.init({ AdvertiseAddr: '127.0.0.1:2377' }),
    swarm.init({ AdvertiseAddr: '127.0.0.1:2378' }),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = results.find(({ status }) => status === 'rejected');
  assert.equal(rejected?.reason?.statusCode, 503);
});

test('Swarm scheduling tolerates malformed stored mode and placement fields', async (t) => {
  const { swarm } = await createSwarm(t);
  const fallback = await swarm.createService(service('fallback-mode'));
  const blocked = await swarm.createService(service('invalid-placement'));
  const fallbackRecord = swarm.unlockedState.services.find(({ id }) => id === fallback.ID);
  const blockedRecord = swarm.unlockedState.services.find(({ id }) => id === blocked.ID);
  fallbackRecord.spec.Mode = {};
  blockedRecord.spec.TaskTemplate.Placement = { Constraints: 'invalid' };

  const tasks = await swarm.scheduleService(fallback.ID);
  assert.equal(tasks.filter(({ ServiceID }) => ServiceID === fallback.ID).length, 1);
  const blockedTasks = await swarm.scheduleService(blocked.ID);
  assert.equal(blockedTasks.some(({ Status }) => Status.State === 'assigned'), false);
});

test('Swarm secret removal skips malformed references in stored services and tasks', async (t) => {
  const { swarm } = await createSwarm(t);
  const { Id: secretId } = await swarm.createSecret({ Name: 'unused-secret', Data: Buffer.from('value').toString('base64') });
  const { ID: serviceId } = await swarm.createService(service('malformed-secret-reference'));
  await swarm.scheduleService(serviceId);
  const serviceRecord = swarm.unlockedState.services.find(({ id }) => id === serviceId);
  const taskRecord = swarm.unlockedState.tasks.find(({ serviceId: id }) => id === serviceId);
  serviceRecord.spec.TaskTemplate.ContainerSpec.Secrets = [null];
  taskRecord.spec.ContainerSpec.Secrets = [null];

  await swarm.removeSecret(secretId);
  await assert.rejects(swarm.inspectSecret(secretId), { statusCode: 404 });
});

test('Swarm resource filters, malformed references and encrypted secret errors are handled', async (t) => {
  const { swarm, root, nodeId } = await createSwarm(t);
  const created = await swarm.createService(service('filtered-service'));
  const [task] = await swarm.scheduleService(created.ID);
  assert.equal((await swarm.listServices({ mode: [], name: ['filtered'] }, false)).length, 1);
  assert.equal((await swarm.listServices({ name: [] }, false)).length, 1);
  assert.equal((await swarm.listTasks({ id: [] })).length, 1);
  assert.deepEqual(await swarm.listServices({ mode: ['replicated-job'] }, false), []);
  const tasks = await swarm.listTasks({
    service: [created.ID.slice(0, 8)],
    node: [nodeId],
    label: ['component=api'],
    'desired-state': ['running'],
    'task-state': ['assigned'],
  });
  assert.deepEqual(tasks.map((value) => value.ID), [task.ID]);
  assert.deepEqual(await swarm.listTasks({ name: ['absent'] }), []);

  await assert.rejects(swarm.createSecret({ Name: 'noncanonical', Data: 'AB==' }), { statusCode: 400 });
  const secret = await swarm.createSecret({ Name: 'encrypted', Data: Buffer.from('private').toString('base64') });
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.tasks[0].serviceId = 'orphaned-service-reference';
  state.secrets[0].encryptedData.tag = Buffer.alloc(16).toString('base64url');
  await writeFile(statePath, JSON.stringify(state));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  assert.deepEqual(await restarted.dispatcherAssignments(nodeId), []);
  await assert.rejects(restarted.secretData(secret.Id), { statusCode: 500 });
});

test('Swarm encrypted resources reject persisted keys with an invalid shape', async (t) => {
  const { swarm, root } = await createSwarm(t);
  const secret = await swarm.createSecret({ Name: 'key-shape', Data: Buffer.from('value').toString('base64') });
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.secretKey = 'invalid-key';
  await writeFile(statePath, JSON.stringify(state));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await assert.rejects(restarted.secretData(secret.Id), { statusCode: 500 });
  await assert.rejects(restarted.createSecret({ Name: 'cannot-encrypt', Data: Buffer.from('value').toString('base64') }),
    { statusCode: 500 });
});

test('Swarm initialization accepts bracketed IPv6 advertise addresses and worker state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-ipv6-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  await swarm.init({ AdvertiseAddr: '[2001:db8::10]:2377' });
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.dataPathAddr, '2001:db8::10');
  state.node.spec.Role = 'worker';
  await writeFile(statePath, JSON.stringify(state));
  const worker = new SwarmEngine(root, defaultEngineConfig());
  await worker.initialize();
  assert.equal((await worker.readState()).node.spec.Role, 'worker');
});

test('Swarm address reservation skips unsupported and unconfigured networks', async (t) => {
  const { swarm } = await createSwarm(t);
  const created = await swarm.createService(service('network-skips'));
  const [task] = await swarm.scheduleService(created.ID);
  const networks = [
    { Scope: 'local', Driver: 'bridge', Id: 'local-network', IPAM: { Config: [{ Subnet: '192.0.2.0/24' }] } },
    { Scope: 'swarm', Driver: 'macvlan', Id: 'unsupported-driver', IPAM: { Config: [{ Subnet: '192.0.2.0/24' }] } },
    { Scope: 'swarm', Driver: 'overlay', Id: 'no-pools', IPAM: { Config: 'invalid' } },
    { Scope: 'swarm', Driver: 'overlay', IPAM: { Config: [{ Subnet: '192.0.2.0/24' }] } },
  ];
  assert.deepEqual(await swarm.reserveTaskNetworkAddresses(task.ID, networks), {});
  assert.deepEqual(await swarm.reserveServiceNetworkVirtualIPs(created.ID, networks), {});
});

test('Swarm task reservations honor dual-stack ranges and auxiliary addresses', async (t) => {
  const { swarm } = await createSwarm(t);
  const firstService = await swarm.createService(service('dual-stack-first'));
  const [firstTask] = await swarm.scheduleService(firstService.ID);
  const secondService = await swarm.createService(service('dual-stack-second'));
  const [secondTask] = await swarm.scheduleService(secondService.ID);
  const networks = [{ Scope: 'swarm', Driver: 'overlay', Id: 'dual-stack', Name: 'dual-stack', IPAM: { Config: [
    { Subnet: '198.51.100.0/29', IPRange: '198.51.100.0/29', Gateway: '198.51.100.1',
      AuxiliaryAddresses: { reserved: '198.51.100.2', ignored: 1 } },
    { Subnet: '2001:db8:1::/120', IPRange: '2001:db8:1::/120', Gateway: '2001:db8:1::1',
      AuxiliaryAddresses: { reserved: '2001:db8:1::2' } },
  ] } }];

  const first = await swarm.reserveTaskNetworkAddresses(firstTask.ID, networks);
  assert.equal(first['dual-stack'].IPv4Address, '198.51.100.3');
  assert.equal(first['dual-stack'].IPv6Address, '2001:db8:1::3');
  const second = await swarm.reserveTaskNetworkAddresses(secondTask.ID, networks);
  assert.equal(second['dual-stack'].IPv4Address, '198.51.100.4');
  assert.equal(second['dual-stack'].IPv6Address, '2001:db8:1::4');

  const storedSecond = swarm.unlockedState.tasks.find((task) => task.id === secondTask.ID);
  storedSecond.networkReservations = { 'dual-stack': { IPv4Address: 'invalid', IPv6Address: 'invalid' } };
  const recovered = await swarm.reserveTaskNetworkAddresses(secondTask.ID, networks);
  assert.equal(recovered['dual-stack'].IPv4Address, '198.51.100.4');
  assert.equal(recovered['dual-stack'].IPv6Address, '2001:db8:1::4');

  await assert.rejects(swarm.reserveTaskNetworkAddresses(firstTask.ID, [{ Scope: 'swarm', Driver: 'overlay', Id: 'invalid-v6',
    IPAM: { Config: [{ Subnet: '2001:db8:2::/120', Gateway: '2001:db8:2::invalid' }] } }]), { statusCode: 400 });
});

test('Swarm unlock rejects authenticated payloads with an invalid state shape', async (t) => {
  const { root } = await createSwarm(t, { EncryptionConfig: { AutoLockManagers: true } });
  const statePath = join(root, 'swarm', 'state.json');
  const encrypted = JSON.parse(await readFile(statePath, 'utf8'));
  const unlockKey = 'coverage-test-unlock-key';
  const salt = Buffer.from(encrypted.salt, 'base64url');
  const key = pbkdf2Sync(unlockKey, salt, encrypted.iterations, 32, 'sha256');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  encrypted.iv = iv.toString('base64url');
  encrypted.ciphertext = Buffer.concat([cipher.update('null', 'utf8'), cipher.final()]).toString('base64url');
  encrypted.tag = cipher.getAuthTag().toString('base64url');
  await writeFile(statePath, JSON.stringify(encrypted));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  await assert.rejects(restarted.unlock({ UnlockKey: unlockKey }), { statusCode: 403 });
});

test('Swarm task runtime updates reject stale worker state and preserve reported ports', async (t) => {
  const { swarm, nodeId } = await createSwarm(t);
  const created = await swarm.createService(service('runtime-updates'));
  const [task] = await swarm.scheduleService(created.ID);

  await assert.rejects(swarm.updateTaskRuntime(task.ID, { state: 'preparing', message: 'wrong worker' }, 'other-node'),
    { statusCode: 403 });
  await swarm.updateTaskRuntime(task.ID, {
    state: 'running', message: 'started', containerId: 'container-1', pid: 42, exitCode: 0,
    portStatus: { Ports: [{ TargetPort: 8080 }] },
  }, nodeId);
  await assert.rejects(swarm.updateTaskRuntime(task.ID, { state: 'assigned', message: 'stale worker update' }, nodeId),
    { statusCode: 409 });

  await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'healthy' }, nodeId);
  const updated = await swarm.inspectTask(task.ID);
  assert.equal(await swarm.taskContainerId(task.ID), 'container-1');
  assert.deepEqual(updated.Status.PortStatus, { Ports: [{ TargetPort: 8080 }] });
  assert.deepEqual(updated.Status.ContainerStatus, { ContainerID: 'container-1' });

  await swarm.removeService(created.ID);
  await assert.rejects(swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'late worker update' }, nodeId),
    { statusCode: 409 });
});

test('Swarm service resources validate references and allocate published ports', async (t) => {
  const { swarm } = await createSwarm(t);
  const secret = await swarm.createSecret({ Name: 'service-secret', Data: Buffer.from('secret').toString('base64') });
  const config = await swarm.createConfig({ Name: 'service-config', Data: Buffer.from('config').toString('base64') });

  let invalidResourceIndex = 0;
  for (const containerSpec of [
    { Image: 'example', Secrets: 'invalid' },
    { Image: 'example', Secrets: [null] },
    { Image: 'example', Secrets: [{ SecretID: secret.Id, SecretName: 'missing' }] },
    { Image: 'example', Configs: 'invalid' },
    { Image: 'example', Configs: [{}] },
    { Image: 'example', Configs: [{ ConfigID: 'missing', ConfigName: 'service-config' }] },
  ]) {
    await assert.rejects(swarm.createService({
      Name: 'invalid-resource-' + invalidResourceIndex++,
      TaskTemplate: { ContainerSpec: containerSpec },
    }), { statusCode: 400 });
  }

  const created = await swarm.createService({
    ...service('resource-backed'),
    TaskTemplate: {
      ...service('resource-backed').TaskTemplate,
      ContainerSpec: {
        Image: 'example',
        Secrets: [{ SecretID: secret.Id, SecretName: 'service-secret' }],
        Configs: [{ ConfigID: config.Id, ConfigName: 'service-config' }],
      },
    },
    EndpointSpec: { Ports: [{ TargetPort: 8080 }] },
  });
  const inspected = await swarm.inspectService(created.ID);
  const [port] = inspected.Endpoint.Ports;
  assert.ok(port.PublishedPort >= 30000 && port.PublishedPort <= 32767);
  await swarm.updateService(created.ID, inspected.Version.Index, {
    ...inspected.Spec,
    EndpointSpec: { ...inspected.Spec.EndpointSpec, Ports: [{ ...port, PublishedPort: 0 }] },
  }, false);
  const updated = await swarm.inspectService(created.ID);
  assert.equal(updated.Endpoint.Ports[0].PublishedPort, port.PublishedPort);
  await assert.rejects(swarm.createService({
    ...service('conflicting-port'),
    EndpointSpec: { Ports: [{ TargetPort: 8081, PublishedPort: port.PublishedPort }] },
  }), { statusCode: 409 });
  await assert.rejects(swarm.removeSecret(secret.Id), { statusCode: 409 });
});

test('Swarm resource drivers remain immutable and external secrets cannot be read locally', async (t) => {
  const { swarm } = await createSwarm(t);
  const config = await swarm.createConfig({ Name: 'templated-config', Data: Buffer.from('config').toString('base64'),
    Templating: { Name: 'example', Options: { mode: 'copy' } } });
  const inspected = await swarm.inspectConfig(config.Id);
  await swarm.updateConfig(config.Id, inspected.Version.Index, {
    Templating: inspected.Spec.Templating,
    Labels: { updated: 'yes' },
  });
  const updated = await swarm.inspectConfig(config.Id);
  assert.deepEqual(updated.Spec.Templating, { Name: 'example', Options: { mode: 'copy' } });
  await assert.rejects(swarm.updateConfig(config.Id, updated.Version.Index, {
    Templating: { Name: 'different', Options: { mode: 'copy' } },
  }), { statusCode: 400 });

  const secret = await swarm.createSecret({ Name: 'external-secret', Data: '',
    Driver: { Name: 'example', Options: { scope: 'external' } } });
  await assert.rejects(swarm.secretData(secret.Id), { statusCode: 501 });
  assert.equal((await swarm.listConfigs({ name: [] })).length, 1);
  assert.equal((await swarm.listSecrets({ name: [] })).length, 1);
});

test('Swarm state restores omitted optional fields and manager TLS descriptions', async (t) => {
  const { swarm, root, nodeId } = await createSwarm(t);
  const created = await swarm.createService(service('legacy-state'));
  const [task] = await swarm.scheduleService(created.ID);
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  delete state.index;
  state.version = 4;
  state.node.version = 7;
  delete state.remoteAddrs;
  delete state.secretKey;
  delete state.configs;
  delete state.secrets;
  delete state.remoteNodes;
  delete state.rootCAKey;
  delete state.managerCertificate;
  delete state.managerPrivateKey;
  delete state.tasks[0].attempt;
  await writeFile(statePath, JSON.stringify(state));

  const restarted = new SwarmEngine(root, defaultEngineConfig());
  const nodes = await restarted.listNodes({});
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].ID, nodeId);
  assert.match(nodes[0].Description.TLSInfo.TrustRoot, /BEGIN CERTIFICATE/);
  assert.equal((await restarted.inspectTask(task.ID)).ID, task.ID);
  const config = await restarted.createConfig({ Name: 'restored-config', Data: Buffer.from('ok').toString('base64') });
  assert.equal(typeof config.Id, 'string');
  const restoredState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(restoredState.index, 8);
  assert.equal(restoredState.tasks[0].attempt, 0);
  assert.equal(restoredState.remoteAddrs.length, 0);
  assert.equal(restoredState.configs.length, 1);
  assert.equal(restoredState.secrets.length, 0);
  assert.equal(restoredState.remoteNodes.length, 0);
});

test('Swarm state rejects malformed resource driver metadata', async (t) => {
  const { root, swarm } = await createSwarm(t);
  await swarm.createSecret({ Name: 'driver-shape', Data: '', Driver: { Name: 'external', Options: { mode: 'read' } } });
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.secrets[0].spec.Driver.Options.mode = 1;
  await writeFile(statePath, JSON.stringify(state));
  await assert.rejects(new SwarmEngine(root, defaultEngineConfig()).initialize(), { statusCode: 500 });
});

test('Swarm rejects oversized jobs and schedules bounded replicated-job work', async (t) => {
  const { swarm } = await createSwarm(t);
  await assert.rejects(swarm.createService({ ...service('excessive-replicas'), Mode: { Replicated: { Replicas: 1001 } } }),
    { statusCode: 400 });
  await assert.rejects(swarm.createService({
    ...service('excessive-concurrency'),
    Mode: { ReplicatedJob: { MaxConcurrent: 1001, TotalCompletions: 1001 } },
  }), { statusCode: 400 });
  const bounded = await swarm.createService({
    ...service('bounded-concurrency'),
    Mode: { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 1001 } },
  });
  assert.equal((await swarm.scheduleService(bounded.ID)).length, 1);
});

test('Swarm initialization rejects a state file with a non-object root', async (t) => {
  const { root } = await createSwarm(t);
  await writeFile(join(root, 'swarm', 'state.json'), '[]');
  await assert.rejects(new SwarmEngine(root, defaultEngineConfig()).initialize(), { statusCode: 500 });
});

test('Swarm scheduling and reconciliation bound corrupted persisted service limits', async (t) => {
  const { root, swarm } = await createSwarm(t);
  const replicated = await swarm.createService(service('persisted-replicas'));
  const job = await swarm.createService({ ...service('persisted-job'),
    Mode: { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 1 } } });
  const statePath = join(root, 'swarm', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.services.find((value) => value.id === replicated.ID).spec.Mode.Replicated.Replicas = 1001;
  state.services.find((value) => value.id === job.ID).spec.Mode.ReplicatedJob.MaxConcurrent = 1001;
  state.services.find((value) => value.id === job.ID).spec.Mode.ReplicatedJob.TotalCompletions = 1001;
  await writeFile(statePath, JSON.stringify(state));
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await assert.rejects(restarted.scheduleService(replicated.ID), { statusCode: 400 });
  assert.deepEqual(await restarted.reconcileTasks(), []);
});
