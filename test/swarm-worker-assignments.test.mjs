import assert from 'node:assert/strict';
import test from 'node:test';
import { SwarmWorkerAgent } from '../dist/swarm/worker-agent.js';

const assignment = (id, options = {}) => {
  const envelope = { task: { ID: id, NetworkReservations: options.reservations ?? {} },
    service: { ID: 'service' }, resources: [], networks: options.networks ?? [],
    ...(options.port === undefined ? {} : { dataPathPort: options.port }) };
  return { action: options.action ?? 0, assignment: { task: { runtimePayload: Buffer.from(JSON.stringify(envelope)) } } };
};

test('Worker reconciles complete and incremental assignments as network state changes', async () => {
  const calls = [];
  const runtime = {
    async start(envelope) {calls.push(['start', envelope.task.ID]); return 'container-' + envelope.task.ID;},
    async stop(id, container) {calls.push(['stop', id, container]);},
    async removeStale(ids) {calls.push(['stale', ...ids]);},
    async refresh(envelope, container) {calls.push(['refresh', envelope.task.ID, container, envelope.dataPathPort]);},
    async syncNetworks(networks, port) {calls.push(['networks', networks, port]);},
  };
  const worker = new SwarmWorkerAgent({}, runtime);
  const report = async () => {};
  const networks = [{ Id: 'network' }];
  await worker.applyAssignments({ type: 0, runtimePayload: Buffer.from(JSON.stringify({ networks, dataPathPort: 4789 })),
    changes: [assignment('one', { networks }), assignment('two'), { assignment: { task: { runtimePayload: Buffer.from('{') } } }] }, report);
  assert.deepEqual(calls.splice(0), [['networks', networks, 4789], ['stale', 'one', 'two'], ['start', 'one'], ['start', 'two']]);
  await worker.applyAssignments({ type: 1, changes: [assignment('one', { networks, port: 4789 })] }, report);
  assert.deepEqual(calls.splice(0), []);
  await worker.applyAssignments({ type: 1, changes: [assignment('one', { networks, port: 4790 })] }, report);
  assert.deepEqual(calls.splice(0), [['refresh', 'one', 'container-one', 4790]]);
  await worker.applyAssignments({ type: 1, changes: [assignment('one', { networks, port: 4790, reservations: { network: 'address' } }),
    assignment('two', { action: 1 })] }, report);
  assert.deepEqual(calls.splice(0), [['stop', 'two', 'container-two'], ['refresh', 'one', 'container-one', 4790]]);
  await worker.applyAssignments({ type: 0, changes: [] }, report);
  assert.deepEqual(calls, [['stale'], ['stop', 'one', 'container-one']]);
});

test('Worker continues assignment reconciliation after a network sync failure', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => {errors.push(args);});
  const ports = [];
  const started = [];
  const worker = new SwarmWorkerAgent({}, {
    async syncNetworks(networks, port) {assert.deepEqual(networks, [{ Id: 'network' }]); ports.push(port); throw new Error('unavailable');},
    async removeStale() {}, async start(envelope) {started.push(envelope.task.ID);}, async stop() {}, async refresh() {},
  });
  await worker.applyAssignments({ type: 0, runtime_payload: Buffer.from(JSON.stringify({ networks: [null, { Id: 'network' }], dataPathPort: 0 })),
    changes: [assignment('task')] }, async () => {});
  await worker.applyAssignments({ type: 1, runtimePayload: Buffer.from('{') }, async () => {});
  assert.deepEqual(ports, [4789]);
  assert.deepEqual(started, ['task']);
  assert.equal(errors.length, 2);
});
