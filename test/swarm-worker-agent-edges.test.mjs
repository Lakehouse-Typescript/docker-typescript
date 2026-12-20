import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { generate } from 'selfsigned';
import { swarmKitApi } from '../dist/swarm/proto.js';
import { createNodeIdentity, signCertificateRequest, validateCertificateRequest } from '../dist/swarm/certificates.js';
import { SwarmWorkerAgent } from '../dist/swarm/worker-agent.js';

async function createAuthority() {
  return generate([{ name: 'commonName', value: 'swarm-ca' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    ],
  });
}

async function expiringWorker(authority) {
  return generate([
    { name: 'commonName', value: 'worker-node' },
    { name: 'OU', value: 'swarm-worker' },
    { name: 'organizationName', value: 'cluster-one' },
  ], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 60_000),
    notAfterDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
    extensions: [{ name: 'basicConstraints', cA: false }],
  });
}

function configuration(authority, identity, remoteAddrs = ['manager-one:2377']) {
  return {
    nodeId: 'worker-node',
    rootCACert: authority.cert,
    certificate: identity.cert ?? identity.certificate,
    privateKey: identity.private ?? identity.privateKey,
    remoteAddrs,
    description: { hostname: 'worker' },
  };
}

function eventStream() {
  const stream = new EventEmitter();
  stream.cancelCount = 0;
  stream.cancel = () => {stream.cancelCount++;};
  return stream;
}

function installDispatcher(t) {
  const v1 = swarmKitApi.docker.swarmkit.v1;
  const original = Object.getOwnPropertyDescriptor(v1, 'Dispatcher');
  const state = { clients: [], intervalCalls: [], clearedIntervals: [], statusError: undefined };
  class FakeDispatcher {
    constructor(address) {
      this.address = address;
      this.sessionStream = eventStream();
      this.assignmentStream = eventStream();
      this.statusCalls = [];
      this.closed = 0;
      state.clients.push(this);
    }
    session(request) {this.sessionRequest = request; return this.sessionStream;}
    assignments(request) {this.assignmentRequest = request; return this.assignmentStream;}
    heartbeat(request, callback) {this.heartbeatRequest = request; callback(state.heartbeatError ?? null, {});}
    updateTaskStatus(request, callback) {this.statusCalls.push(request); callback(state.statusError ?? null, {});}
    close() {this.closed++;}
  }
  Object.defineProperty(v1, 'Dispatcher', { ...original, value: FakeDispatcher });
  t.mock.method(globalThis, 'setInterval', (callback, milliseconds) => {
    const timer = { callback, milliseconds, unref() {} };
    state.intervalCalls.push(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', (timer) => state.clearedIntervals.push(timer));
  t.after(() => Object.defineProperty(v1, 'Dispatcher', original));
  return state;
}

function installNodeCA(t, authority) {
  const v1 = swarmKitApi.docker.swarmkit.v1;
  const original = Object.getOwnPropertyDescriptor(v1, 'NodeCA');
  const state = { calls: [], fail: false, certificate: undefined };
  class FakeNodeCA {
    constructor(address) {this.address = address;}
    issueNodeCertificate(request, callback) {
      state.calls.push({ address: this.address, request });
      if (state.fail) {callback(new Error('renewal unavailable')); return;}
      void (async () => {
        const csr = await validateCertificateRequest(request.csr);
        state.certificate = Buffer.from(await signCertificateRequest(
          authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker', csr,
        ));
        callback(null, { nodeId: 'worker-node' });
      })().catch(callback);
    }
    nodeCertificateStatus(_request, callback) {
      callback(null, { certificate: { status: { state: 3, err: '' }, certificate: state.certificate } });
    }
    close() {}
  }
  Object.defineProperty(v1, 'NodeCA', { ...original, value: FakeNodeCA });
  t.after(() => Object.defineProperty(v1, 'NodeCA', original));
  return state;
}

async function waitFor(check) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (check()) {return;}
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail('Timed out waiting for the worker agent state');
}

test('Worker agent stop, retry and certificate renewal paths settle cleanly', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));

  const withoutConfiguration = new SwarmWorkerAgent({ async workerControlConfiguration() {return undefined;} });
  withoutConfiguration.start();
  withoutConfiguration.start();
  withoutConfiguration.refresh();
  await withoutConfiguration.stop();

  let readAttempts = 0;
  const failedRead = new SwarmWorkerAgent({ async workerControlConfiguration() {
    readAttempts++;
    throw new Error('configuration unavailable');
  } });
  failedRead.start();
  await waitFor(() => logged.some((args) => String(args[0]).includes('agent failed')));
  await failedRead.stop();
  assert.ok(readAttempts > 0);

  const authority = await createAuthority();
  const expiring = await expiringWorker(authority);
  const noManager = new SwarmWorkerAgent({ async workerControlConfiguration() {
    return configuration(authority, expiring, []);
  } });
  noManager.start();
  await waitFor(() => logged.some((args) => String(args.at(-1)).includes('No swarm manager')));
  await noManager.stop();

  const retries = installNodeCA(t, authority);
  retries.fail = true;
  const retryConfiguration = configuration(authority, expiring, ['manager-one:2377', 'manager-two:2377']);
  const retryAgent = new SwarmWorkerAgent({ async workerControlConfiguration() {return retryConfiguration;} });
  retryAgent.start();
  await waitFor(() => retries.calls.length === 2);
  await retryAgent.stop();
  assert.deepEqual(retries.calls.map(({ address }) => address), ['manager-one:2377', 'manager-two:2377']);

  const successfulRenewal = installNodeCA(t, authority);
  let current = configuration(authority, expiring);
  const identities = [];
  const renewingAgent = new SwarmWorkerAgent({
    async workerControlConfiguration() {return current;},
    async updateWorkerIdentity(certificate, privateKey) {
      identities.push({ certificate, privateKey });
      current = { ...current, certificate, privateKey, remoteAddrs: [] };
    },
  });
  renewingAgent.start();
  await waitFor(() => identities.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await renewingAgent.stop();
  assert.equal(successfulRenewal.calls.length, 1);
  assert.equal(identities[0].privateKey.length > 0, true);
  assert.match(identities[0].certificate, /BEGIN CERTIFICATE/);
});

test('Dispatcher streams report task state and close on heartbeat, stream and abort events', async (t) => {
  const state = installDispatcher(t);
  const authority = await createAuthority();
  const worker = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker');
  const config = configuration(authority, worker);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const runtime = {
    async start(envelope, report) {
      if (envelope.task.ID === 'assignment-fails') {throw new Error('assignment failed');}
      await report(envelope.task.ID, {
        state: 'future-state', message: 'worker status', error: 'detail', containerId: 'container', pid: 42, exitCode: 7,
        portStatus: { Ports: [] }, networksAttachments: [{ network: 'net' }],
      });
      return 'container';
    },
    async stop() {},
    async removeStale() {},
    async refresh() {throw new Error('refresh unavailable');},
    async syncNetworks() {throw new Error('network sync unavailable');},
  };
  const agent = new SwarmWorkerAgent({}, runtime);
  const controller = new AbortController();
  const connected = agent.connect(config, 'manager-one:2377', controller.signal);
  const client = state.clients.at(-1);
  client.sessionStream.emit('data', { sessionId: 'session-one' });
  client.sessionStream.emit('data', { sessionId: 'ignored-session' });
  client.assignmentStream.emit('data', {
    type: 0,
    runtimePayload: Buffer.from(JSON.stringify({ networks: [null, { Id: 'net' }], dataPathPort: 70_000 })),
    changes: [
      {},
      { action: 0, assignment: { task: { runtime_payload: Buffer.from(JSON.stringify({ task: { Name: 'no-id' }, service: { ID: 'service' } })) } } },
      { action: 0, assignment: { task: { runtime_payload: Buffer.from(JSON.stringify({
        task: { ID: 'task-one' }, service: { ID: 'service-one' }, resources: [null], networks: [null], dataPathPort: 'bad',
      })) } } },
    ],
  });
  await waitFor(() => client.statusCalls.length === 1);
  assert.equal(client.statusCalls[0].updates[0].status.state, 0);
  assert.deepEqual(JSON.parse(client.statusCalls[0].updates[0].status.runtimePayload.toString()), {
    portStatus: { Ports: [] }, networksAttachments: [{ network: 'net' }],
  });
  const monitor = state.intervalCalls.find((timer) => timer.milliseconds === 1_000);
  monitor.callback();
  await waitFor(() => errors.some((args) => String(args[0]).includes('task refresh failed')));
  assert.ok(errors.some((args) => String(args[0]).includes('network state update failed')));

  client.assignmentStream.emit('data', { changes: [{ assignment: { task: { runtimePayload: Buffer.from(JSON.stringify({
    task: { ID: 'assignment-fails' }, service: { ID: 'service' },
  })) } } }] });
  await waitFor(() => errors.some((args) => String(args[0]).includes('assignment failed')));
  state.statusError = new Error('status update failed');
  client.assignmentStream.emit('data', { changes: [{ assignment: { task: { runtimePayload: Buffer.from(JSON.stringify({
    task: { ID: 'report-fails' }, service: { ID: 'service' },
  })) } } }] });
  await waitFor(() => errors.some((args) => args.some((value) => String(value).includes('status update failed'))));
  state.statusError = undefined;

  state.heartbeatError = new Error('heartbeat failed');
  state.intervalCalls.find((timer) => timer.milliseconds === 5_000).callback();
  await assert.rejects(connected, /heartbeat failed/);
  assert.equal(client.closed, 1);
  assert.equal(client.assignmentStream.cancelCount, 1);
  assert.equal(state.clearedIntervals.length, 2);
  client.sessionStream.emit('close');

  const missingSession = agent.connect(config, 'manager-two:2377', new AbortController().signal);
  const missingClient = state.clients.at(-1);
  missingClient.sessionStream.emit('data', {});
  await assert.rejects(missingSession, /did not create a Swarm session/);

  const streamFailure = agent.connect(config, 'manager-three:2377', new AbortController().signal);
  const failedClient = state.clients.at(-1);
  failedClient.sessionStream.emit('data', { sessionId: 'session-two' });
  failedClient.assignmentStream.emit('error', new Error('assignment stream failed'));
  await assert.rejects(streamFailure, /assignment stream failed/);

  const aborted = new AbortController();
  aborted.abort();
  const abortConnect = agent.connect(config, 'manager-four:2377', aborted.signal);
  const abortedClient = state.clients.at(-1);
  await abortConnect;
  assert.equal(abortedClient.sessionStream.cancelCount, 1);
  assert.equal(abortedClient.closed, 1);
});

test('Worker agent stops manager failover after an active connection is aborted', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const authority = await createAuthority();
  const identity = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker');
  const config = configuration(authority, identity, ['manager-one:2377', 'manager-two:2377', 'manager-three:2377']);
  const agent = new SwarmWorkerAgent({ async workerControlConfiguration() {return config;} });
  const attempts = [];
  agent.connect = async (_configuration, address, signal) => {
    attempts.push(address);
    if (address === 'manager-one:2377') {throw new Error('manager unavailable');}
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('connection aborted')), { once: true }));
  };
  agent.start();
  await waitFor(() => attempts.length === 2);
  await agent.stop();
  assert.deepEqual(attempts, ['manager-one:2377', 'manager-two:2377']);
  assert.ok(errors.some((args) => String(args.at(-1)).includes('manager unavailable')));
});

test('Worker agent stops while connected and ignores malformed assignment envelopes', async (t) => {
  const state = installDispatcher(t);
  const authority = await createAuthority();
  const identity = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker');
  const config = configuration(authority, identity, ['manager-one:2377', 'manager-two:2377']);
  const swarm = { async workerControlConfiguration() {return config;} };
  const agent = new SwarmWorkerAgent(swarm);
  agent.start();
  await waitFor(() => state.clients.length === 1);
  await agent.stop();
  assert.equal(state.clients[0].sessionStream.cancelCount, 1);
  assert.equal(state.clients[0].closed, 1);

  const calls = [];
  const runtime = {
    async start(envelope) {calls.push(['start', envelope.task.ID]);},
    async stop() {}, async removeStale() {}, async refresh() {}, async syncNetworks() {},
  };
  const worker = new SwarmWorkerAgent({}, runtime);
  await worker.applyAssignments({ type: 1, runtimePayload: Buffer.from('{'), changes: [
    { assignment: { task: { runtimePayload: Buffer.from(JSON.stringify({ task: { ID: 'missing-service' } })) } } },
    { assignment: { task: { runtimePayload: Buffer.from(JSON.stringify({ task: {}, service: { ID: 'service' } })) } } },
    { assignment: { task: { runtimePayload: new Uint8Array(Buffer.from(JSON.stringify({
      task: { ID: 'valid' }, service: { ID: 'service' }, resources: [null, { Name: 'resource' }], networks: [null, { Id: 'net' }],
    }))) } } },
  ] }, async () => {});
  assert.deepEqual(calls, [['start', 'valid']]);
  await new SwarmWorkerAgent({}).applyAssignments({ type: 0, changes: [] }, async () => {});
});
