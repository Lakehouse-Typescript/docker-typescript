import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { requestJoinCertificate, renewWorkerCertificate } from '../dist/swarm/client.js';
import { SwarmControlServer } from '../dist/swarm/control-server.js';
import { SwarmEngine } from '../dist/swarm/engine.js';
import { SwarmWorkerAgent } from '../dist/swarm/worker-agent.js';

async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check) {
  const deadline = Date.now() + 15000;
  do {
    if (await check()) {return;}
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the Swarm state');
}

test('Swarm control RPCs handle inactive managers and unauthenticated dispatchers', async (t) => {
  const taskUpdates = [];
  const disconnected = [];
  let managerIdentity;
  let nodeStatusError;
  const swarm = {
    async controlConfiguration() {return managerIdentity;},
    async nodeCertificateStatus(nodeId) {
      if (nodeStatusError) {throw nodeStatusError;}
      return { certificate: { nodeId } };
    },
    async updateTaskRuntime(...args) {taskUpdates.push(args);},
    async markNodeDisconnected(nodeId) {disconnected.push(nodeId);},
    async registerNodeSession() {},
    async dispatcherNode(nodeId) {return { id: nodeId };},
    async dispatcherNetworkPeers() {return { peers: [], dataPathPort: 4789 };},
    async dispatcherAssignments() {return [{ task: { ID: 'task-one', Version: { Index: 3 }, NodeID: 'node-one',
      ServiceID: 'service-one', Name: 'task-name', DesiredState: 'running', Labels: { task: 'label' },
      Spec: { Runtime: 'plugin', ContainerSpec: { Image: 'example:latest', Env: ['MODE=worker'] } },
      Status: { State: 'running', Message: 'running', ContainerStatus: { ContainerID: 'container-one', PID: 42, ExitCode: 0 } } },
      service: { Spec: { Name: 'service-name', Labels: { app: 'sample' } } } }];},
    async reserveTaskNetworkAddresses() {return {};},
    async dispatcherNetworkReservations() {return {};},
    async dispatcherNetworkDnsRecords() {return [];},
    async issueNodeCertificate({ token }) {
      if (token !== 'valid') {throw Object.assign(new Error('invalid join token'), { code: 7 });}
      return { nodeId: 'node-one' };
    },
  };
  const control = new SwarmControlServer(swarm, {});
  const unary = (handler, request) => new Promise((resolve) => handler({ request, getAuthContext() {return {};} },
    (error, response) => resolve({ error, response })));
  const stream = (handler, request = {}) => new Promise((resolve) => handler({
    request,
    getAuthContext() {return {};},
    getPeer() {return '';},
    write() {},
    destroy(error) {resolve(error);},
  }));

  await control.stop();
  const root = await unary(control.caImplementation().getRootCaCertificate, {});
  assert.equal(root.error.code, 14);
  await control.startIfActive();
  const nodeCA = control.nodeCAImplementation();
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {
    return { sslPeerCertificate: { raw: Buffer.from('certificate') } };
  } }), undefined);
  const status = await unary(nodeCA.nodeCertificateStatus, { nodeId: 'node-one' });
  assert.deepEqual(status.response, { status: { state: 3, err: '' }, certificate: { nodeId: 'node-one' } });
  for (const [statusCode, code] of [[400, 3], [403, 7], [404, 5], [409, 9], [503, 14]]) {
    nodeStatusError = new ImageEngineError(statusCode, 'status unavailable');
    assert.equal((await unary(nodeCA.nodeCertificateStatus, { nodeId: 'node-one' })).error.code, code);
  }
  nodeStatusError = undefined;
  const issue = await unary(nodeCA.issueNodeCertificate, { csr: Buffer.from('csr'), token: 'invalid' });
  assert.equal(issue.error.code, 7);
  const issued = await unary(nodeCA.issueNodeCertificate, { csr: Buffer.from('csr'), token: 'valid' });
  assert.deepEqual(issued.response, { nodeId: 'node-one', nodeMembership: 1 });

  const dispatcher = control.dispatcherImplementation();
  assert.equal((await unary(dispatcher.heartbeat, { sessionId: 'missing' })).error.code, 16);
  assert.equal((await unary(dispatcher.heartbeat, { sessionId: 42 })).error.code, 16);
  assert.equal((await unary(dispatcher.updateTaskStatus, { sessionId: 'missing', updates: [] })).error.code, 16);
  assert.equal((await stream(dispatcher.session)).code, 16);
  assert.equal((await stream(dispatcher.assignments, { sessionId: 'missing' })).code, 16);
  assert.equal((await stream(dispatcher.tasks, { sessionId: 'missing' })).code, 16);

  const session = { nodeId: 'node-one', role: 'worker', certificateFingerprint: 'fingerprint', lastHeartbeatAt: Date.now() };
  control.sessions.set('active', session);
  control.authenticateDispatcherCall = async () => session;
  control.syncManagerNetworkPeers = async () => [];
  assert.equal((await stream(dispatcher.session, { description: {} })).code, 14);
  const heartbeat = await unary(dispatcher.heartbeat, { sessionId: 'active' });
  assert.deepEqual(heartbeat.response, { period: { seconds: 5, nanos: 0 } });
  const taskStream = await new Promise((resolve) => dispatcher.tasks({ request: { sessionId: 'active' },
    getAuthContext() {return {};}, write(value) {resolve(value);}, destroy(error) {resolve({ error });},
  }));
  assert.deepEqual(taskStream, { tasks: [] });
  const invalidState = await unary(dispatcher.updateTaskStatus, { sessionId: 'active', updates: [
    { taskId: 'task-one', status: { state: -1 } },
  ] });
  assert.equal(invalidState.error.code, 3);
  const invalidStateType = await unary(dispatcher.updateTaskStatus, { sessionId: 'active', updates: [
    { taskId: 'task-one', status: { state: 'running' } },
  ] });
  assert.equal(invalidStateType.error.code, 3);
  const invalidPayload = await unary(dispatcher.updateTaskStatus, { sessionId: 'active', updates: [
    { taskId: 'task-one', status: { state: 512, runtimePayload: Buffer.from('{') } },
  ] });
  assert.equal(invalidPayload.error.code, 3);
  const runtimePayload = Buffer.from(JSON.stringify({ portStatus: { Ports: [] },
    networksAttachments: [{ network: 'overlay' }, null] }));
  const updated = await unary(dispatcher.updateTaskStatus, { sessionId: 'active', updates: [{ taskId: 'task-one', status: {
    state: 512, message: 'running', err: 'none', container: { containerId: 'container-one', pid: 42, exitCode: 0 }, runtimePayload,
  } }] });
  assert.deepEqual(updated.response, {});
  assert.deepEqual(taskUpdates, [['task-one', { state: 'running', message: 'running', error: 'none', containerId: 'container-one',
    pid: 42, exitCode: 0, portStatus: { Ports: [] }, networksAttachments: [{ network: 'overlay' }] }, 'node-one']]);
  let assignmentTick;
  t.mock.method(globalThis, 'setInterval', (callback) => {
    assignmentTick = callback;
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});
  let closeAssignments;
  let assignmentWrites = 0;
  const assignment = await new Promise((resolve) => dispatcher.assignments({ request: { sessionId: 'active' },
    getAuthContext() {return {};},
    once(event, callback) {if (event === 'close') {closeAssignments = callback;}},
    write(value) {assignmentWrites++; resolve(value);},
    destroy(error) {resolve({ error });},
  }));
  assert.equal(assignment.changes[0].assignment.task.id, 'task-one');
  assert.equal(assignment.changes[0].assignment.task.spec.container.image, 'example:latest');
  assert.equal(assignment.changes[0].assignment.task.serviceAnnotations.name, 'service-name');
  await delay(0);
  assignmentTick();
  await delay(0);
  assert.equal(assignmentWrites, 1);
  closeAssignments();
  assignmentTick();
  assert.equal(assignmentWrites, 1);
  control.authenticateDispatcherCall = async () => ({ ...session, nodeId: 'different-node' });
  assert.equal((await unary(dispatcher.heartbeat, { sessionId: 'active' })).error.code, 16);
  assert.equal(control.sessions.has('active'), false);
  control.authenticateDispatcherCall = async () => session;

  control.sessions.clear();
  managerIdentity = { nodeId: 'manager', clusterId: 'cluster', advertiseAddr: '127.0.0.1:2377', rootCACert: 'root' };
  const openSession = () => new Promise((resolve) => {
    const listeners = new Map();
    dispatcher.session({ request: { description: { name: 'worker' } }, getAuthContext() {return {};},
      getPeer() {return 'ipv4:192.0.2.10:5000';},
      once(event, callback) {listeners.set(event, callback);},
      write(value) {resolve({ value, close() {listeners.get('close')?.();} });},
      destroy(error) {resolve({ error });},
    });
  });
  const firstSession = await openSession();
  const secondSession = await openSession();
  assert.equal(firstSession.value.node.id, 'node-one');
  assert.equal(firstSession.value.managers[0].peer.addr, '127.0.0.1:2377');
  firstSession.close();
  await delay(0);
  assert.deepEqual(disconnected, []);
  secondSession.close();
  await delay(0);
  assert.deepEqual(disconnected, ['node-one']);
  const markNodeDisconnected = swarm.markNodeDisconnected;
  swarm.markNodeDisconnected = async () => {throw new Error('disconnect failed');};
  const disconnectLogs = [];
  const originalConsoleError = console.error;
  console.error = (...args) => disconnectLogs.push(args);
  try {
    const failedSession = await openSession();
    failedSession.close();
    await delay(0);
  } finally {
    console.error = originalConsoleError;
    swarm.markNodeDisconnected = markNodeDisconnected;
  }
  assert.match(disconnectLogs[0][1], /disconnect failed/);

  disconnected.length = 0;
  control.sessions.set('stale', { ...session, lastHeartbeatAt: 0 });
  control.sessions.set('fresh', { ...session, lastHeartbeatAt: Date.now() });
  await control.expireSessions();
  assert.deepEqual(disconnected, []);
  control.sessions.get('fresh').lastHeartbeatAt = 0;
  await control.expireSessions();
  assert.deepEqual(disconnected, ['node-one']);
  control.sessions.set('expiry-error', { ...session, lastHeartbeatAt: 0 });
  const restoreMarkBeforeExpiry = swarm.markNodeDisconnected;
  swarm.markNodeDisconnected = async () => {throw new Error('expiry update failed');};
  const expiryLogs = [];
  const consoleErrorBeforeExpiry = console.error;
  console.error = (...args) => expiryLogs.push(args);
  try {await control.expireSessions();}
  finally {
    console.error = consoleErrorBeforeExpiry;
    swarm.markNodeDisconnected = restoreMarkBeforeExpiry;
  }
  assert.match(expiryLogs[0][1], /expiry update failed/);
  control.sessions.set('shutdown-session', { ...session, nodeId: 'shutdown-node' });
  control.server = { tryShutdown(callback) {callback();}, forceShutdown() {} };
  const restoreMarkNodeDisconnected = swarm.markNodeDisconnected;
  swarm.markNodeDisconnected = async () => {throw new Error('shutdown update failed');};
  const shutdownLogs = [];
  const consoleErrorBeforeShutdown = console.error;
  console.error = (...args) => shutdownLogs.push(args);
  try {await control.stop();}
  finally {
    console.error = consoleErrorBeforeShutdown;
    swarm.markNodeDisconnected = restoreMarkNodeDisconnected;
  }
  assert.match(shutdownLogs[0][1], /shutdown update failed/);

  control.server = {};
  let renewalCalls = 0;
  swarm.renewManagerCertificateIfNeeded = async () => {renewalCalls++; throw new Error('renewal failed');};
  const logged = [];
  const restoreError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    await control.renewManagerCertificate();
    assert.equal(control.renewingCertificate, false);
    control.renewingCertificate = true;
    await control.renewManagerCertificate();
    assert.equal(renewalCalls, 1);
  } finally {
    control.renewingCertificate = false;
    control.server = undefined;
    console.error = restoreError;
  }
  assert.equal(logged.length, 1);
});

test('A worker joins, receives a task, reports its status and renews its certificate', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dispatcher-'));
  let control;
  let workerAgent;
  t.after(async () => {
    await workerAgent?.stop();
    await control?.stop();
    await rm(root, { recursive: true, force: true });
  });
  const config = defaultEngineConfig();
  const manager = new SwarmEngine(join(root, 'manager'), config);
  const worker = new SwarmEngine(join(root, 'worker'), config);
  await manager.initialize();
  await worker.initialize();
  const address = '127.0.0.1:' + await unusedPort();
  await manager.init({ ListenAddr: address, AdvertiseAddr: address });
  control = new SwarmControlServer(manager, { async listNetworks() {return [];}});
  await control.startIfActive();
  const token = (await manager.inspect()).JoinTokens.Worker;
  await assert.rejects(requestJoinCertificate([], token), { statusCode: 400 });
  const unavailableAddress = '127.0.0.1:' + await unusedPort();
  await assert.rejects(requestJoinCertificate([unavailableAddress, address], 'invalid-token'), { statusCode: 403 });
  const issueNodeCertificate = manager.issueNodeCertificate.bind(manager);
  manager.issueNodeCertificate = async () => ({ nodeId: '', role: 'worker' });
  await assert.rejects(requestJoinCertificate([address], token), /did not accept this node/);
  manager.issueNodeCertificate = issueNodeCertificate;
  let rejectedNodeId = '';
  const nodeCertificateStatus = manager.nodeCertificateStatus.bind(manager);
  manager.nodeCertificateStatus = async (nodeId) => {
    rejectedNodeId = nodeId;
    return { certificate: { status: { state: 4, err: 'rejected' } } };
  };
  await assert.rejects(requestJoinCertificate([address], token), /could not issue a certificate/);
  manager.nodeCertificateStatus = nodeCertificateStatus;
  await manager.removeNode(rejectedNodeId, true);
  const nodeId = await worker.join({ JoinToken: token, RemoteAddrs: [address], AdvertiseAddr: address });
  const workerIdentity = await worker.workerControlConfiguration();
  for (const operation of [
    () => worker.dispatcherAssignments(nodeId),
    () => worker.reserveTaskNetworkAddresses('missing', []),
    () => worker.reserveServiceNetworkVirtualIPs('missing', []),
    () => worker.dispatcherNetworkPeers(),
    () => worker.listNodes({}),
    () => worker.inspectNode(nodeId),
    () => worker.updateNode(nodeId, 1, {}),
    () => worker.removeNode('another-node', true),
  ]) {
    await assert.rejects(operation(), { statusCode: 503 });
  }
  await worker.markNodeDisconnected(nodeId);
  const managerIdentity = await manager.controlConfiguration();
  const peer = { raw: Buffer.from(workerIdentity.certificate), subject: {
    CN: workerIdentity.nodeId, OU: 'swarm-worker', O: managerIdentity.clusterId,
  } };
  const authenticated = await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: peer };} });
  assert.equal(authenticated.nodeId, nodeId);
  assert.equal(authenticated.role, 'worker');
  const originalNow = Date.now;
  Date.now = () => 0;
  try {
    assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: peer };} }), undefined);
  } finally {Date.now = originalNow;}
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return {}; } }), undefined);
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: {
    ...peer, raw: Buffer.from('invalid certificate'),
  } };} }), undefined);
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: {
    ...peer, subject: { ...peer.subject, O: 'other-cluster' },
  } };} }), undefined);
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: {
    ...peer, subject: { ...peer.subject, CN: 'unregistered-node' },
  } };} }), undefined);
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: {
    ...peer, subject: { ...peer.subject, OU: 'swarm-observer' },
  } };} }), undefined);
  const getRemoteNode = manager.getRemoteNode.bind(manager);
  manager.getRemoteNode = async (id) => {
    const node = await getRemoteNode(id);
    return node ? { ...node, certificate: managerIdentity.managerCertificate } : undefined;
  };
  assert.equal(await control.authenticateDispatcherCall({ getAuthContext() {return { sslPeerCertificate: peer };} }), undefined);
  manager.getRemoteNode = getRemoteNode;
  const calls = [];
  workerAgent = new SwarmWorkerAgent(worker, {
    async start(envelope, report) {
      calls.push(['start', envelope.task.ID, envelope.resources]);
      await report(envelope.task.ID, { state: 'preparing', message: 'preparing' });
      await report(envelope.task.ID, { state: 'starting', message: 'starting' });
      await report(envelope.task.ID, { state: 'running', message: 'running', containerId: 'container-id', pid: 123,
        portStatus: { Ports: [{ TargetPort: 80, PublishedPort: 18080, Protocol: 'tcp', PublishMode: 'host' }] } });
      return 'container-id';
    },
    async stop(id, container) {calls.push(['stop', id, container]);},
    async removeStale(ids) {calls.push(['current', ...ids]);},
    async refresh() {},
    async syncNetworks(networks, port) {assert.equal(port, 4789); assert.deepEqual(networks, []);},
  });
  workerAgent.start();
  await waitFor(async () => (await manager.inspectNode(nodeId)).Status.State === 'ready');
  const secret = await manager.createSecret({ Name: 'task-token', Data: Buffer.from('sample token').toString('base64') });
  const configuration = await manager.createConfig({ Name: 'task-settings', Templating: { Name: 'golang' },
    Data: Buffer.from('{{.Service.Name}}').toString('base64') });
  const { ID } = await manager.createService({
    Name: 'worker-task', TaskTemplate: { ContainerSpec: { Image: 'example',
      Secrets: [{ SecretID: secret.Id, SecretName: 'task-token', File: { Name: 'token' } }],
      Configs: [{ ConfigID: configuration.Id, ConfigName: 'task-settings', File: { Name: 'settings' } }],
    }, Placement: { Constraints: ['node.id==' + nodeId] } },
    Mode: { Replicated: { Replicas: 1 } }, Networks: [{ Target: 'host' }],
  });
  const tasks = await manager.scheduleService(ID);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].NodeID, nodeId);
  await waitFor(async () => (await manager.inspectTask(tasks[0].ID)).Status.State === 'running');
  assert.deepEqual((await manager.inspectTask(tasks[0].ID)).Status.PortStatus, {
    Ports: [{ TargetPort: 80, PublishedPort: 18080, Protocol: 'tcp', PublishMode: 'host' }],
  });
  assert.ok(calls.some(([action, id]) => action === 'start' && id === tasks[0].ID));
  const resources = calls.find(([action]) => action === 'start')[2];
  assert.deepEqual(resources.map(({ kind, reference, name, data, templating }) => ({ kind, reference, name,
    data: Buffer.from(data, 'base64').toString(), ...(templating ? { templating } : {}) })), [
    { kind: 'secret', reference: secret.Id, name: 'task-token', data: 'sample token' },
    { kind: 'config', reference: configuration.Id, name: 'task-settings', data: '{{.Service.Name}}', templating: { Name: 'golang', Options: {} } },
  ]);
  await manager.removeService(ID);
  await waitFor(async () => calls.some(([action, id, container]) => action === 'stop' && id === tasks[0].ID && container === 'container-id'));
  await assert.rejects(manager.removeNode(nodeId, false), { statusCode: 409 });
  await workerAgent.stop();
  const identity = await worker.workerControlConfiguration();
  await assert.rejects(renewWorkerCertificate({ ...identity, remoteAddrs: [] }), { statusCode: 503 });
  await assert.rejects(renewWorkerCertificate({ ...identity, certificate: 'invalid' }), { statusCode: 400 });
  const renewed = await renewWorkerCertificate(identity);
  await worker.updateWorkerIdentity(renewed.certificate, renewed.privateKey);
  assert.equal((await worker.workerControlConfiguration()).nodeId, nodeId);
  assert.notEqual((await worker.workerControlConfiguration()).privateKey, identity.privateKey);
  const currentIdentity = await worker.workerControlConfiguration();
  await assert.rejects(renewWorkerCertificate({ ...currentIdentity, nodeId: identity.nodeId + '-different' }), { statusCode: 400 });
  const node = await manager.inspectNode(nodeId);
  for (const spec of [{ Role: 'manager' }, { Availability: 'invalid' }, { Name: ' ' }, { Labels: { invalid: 1 } }]) {
    await assert.rejects(manager.updateNode(nodeId, node.Version.Index, spec), { statusCode: 400 });
  }
  await assert.rejects(manager.updateNode(nodeId, 0, {}), { statusCode: 409 });
  await manager.updateNode(nodeId, node.Version.Index, { Name: 'worker-one', Labels: { zone: 'east' }, Availability: 'pause' });
  const updated = await manager.inspectNode('worker-one');
  assert.equal(updated.Spec.Availability, 'pause');
  assert.equal(updated.Spec.Labels.zone, 'east');
  await manager.removeNode(nodeId, true);
  await assert.rejects(manager.inspectNode(nodeId), { statusCode: 404 });
  const renewManagerCertificate = manager.renewManagerCertificateIfNeeded.bind(manager);
  manager.renewManagerCertificateIfNeeded = async () => true;
  try {
    await control.renewManagerCertificate();
    assert.ok(control.server);
  } finally {manager.renewManagerCertificateIfNeeded = renewManagerCertificate;}
});
