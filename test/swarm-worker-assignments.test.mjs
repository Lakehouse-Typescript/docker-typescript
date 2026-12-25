import assert from 'node:assert/strict';
import test from 'node:test';
import { SwarmWorkerAgent } from '../dist/swarm/worker-agent.js';

const assignment = (id, options = {}) => {
  const envelope = { task: { ID: id, NetworkReservations: options.reservations ?? {} },
    service: { ID: 'service' }, resources: [], networks: options.networks ?? [],
    ...(options.port === undefined ? {} : { dataPathPort: options.port }) };
  return { action: options.action ?? 0, assignment: { task: { runtimePayload: Buffer.from(JSON.stringify(envelope)) } } };
};

/** Takes over assignments from a connection that sends the reports with `report`. */
function begin(worker, message, report = async () => {}) {
  worker.send = report;
  return worker.applyAssignments(message, new AbortController().signal);
}

/** Applies assignments and waits for all work that follows. */
async function apply(worker, message, report) {
  await Promise.all(await begin(worker, message, report));
}

const runtimeWith = (methods) => ({ async start() {}, async stop() {}, async removeStale() {return [];}, async refresh() {}, async importNetworks() {}, ...methods });
const shared = (value) => Buffer.from(JSON.stringify(value));

test('Worker reconciles complete and incremental assignments as network state changes', async () => {
  const calls = [];
  const runtime = {
    async start(envelope) {calls.push(['start', envelope.task.ID]); return 'container-' + envelope.task.ID;},
    async stop(id, container) {calls.push(['stop', id, container]);},
    async removeStale(ids) {calls.push(['stale', ...ids]); return [];},
    async refresh() {},
    async importNetworks(envelope) {calls.push(['import', envelope.task.ID, envelope.dataPathPort]);},
    async syncNetworks(networks, port) {calls.push(['networks', networks, port]);},
  };
  const worker = new SwarmWorkerAgent({}, runtime);
  const networks = [{ Id: 'network' }];
  await apply(worker, { type: 0, runtimePayload: Buffer.from(JSON.stringify({ networks, dataPathPort: 4789 })),
    changes: [assignment('one', { networks }), assignment('two'), { assignment: { task: { runtimePayload: Buffer.from('{') } } }] });
  assert.deepEqual(calls.splice(0), [['networks', networks, 4789], ['stale', 'one', 'two'], ['start', 'one'], ['start', 'two']]);
  await apply(worker, { type: 1, changes: [assignment('one', { networks, port: 4789 })] });
  assert.deepEqual(calls.splice(0), []);
  await apply(worker, { type: 1, changes: [assignment('one', { networks, port: 4790 })] });
  assert.deepEqual(calls.splice(0), [['import', 'one', 4790]]);
  await apply(worker, { type: 1, changes: [assignment('one', { networks, port: 4790, reservations: { network: 'address' } }),
    assignment('two', { action: 1 })] });
  assert.deepEqual(calls.splice(0).sort(), [['import', 'one', 4790], ['stop', 'two', 'container-two']]);
  await apply(worker, { type: 0, changes: [] });
  // The agent stops the tasks that it knows by itself.
  assert.deepEqual(calls, [['stale', 'one'], ['stop', 'one', 'container-one']]);
});

test('Worker continues assignment reconciliation after a network sync failure', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => {errors.push(args);});
  const ports = [];
  const started = [];
  const worker = new SwarmWorkerAgent({}, runtimeWith({
    async syncNetworks(networks, port) {assert.deepEqual(networks, [{ Id: 'network' }]); ports.push(port); throw new Error('unavailable');},
    async start(envelope) {started.push(envelope.task.ID);},
  }));
  await apply(worker, { type: 0, runtime_payload: Buffer.from(JSON.stringify({ networks: [null, { Id: 'network' }], dataPathPort: 0 })),
    changes: [assignment('task')] });
  await apply(worker, { type: 1, runtimePayload: Buffer.from('{') });
  assert.deepEqual(ports, [4789]);
  assert.deepEqual(started, ['task']);
  assert.equal(errors.length, 2);
});

test('A task that takes long to start does not hold the others back', { timeout: 5000 }, async () => {
  const calls = [];
  const reports = [];
  let finishPull;
  const worker = new SwarmWorkerAgent({}, runtimeWith({
    async start(envelope, report, isWanted) {
      const id = envelope.task.ID;
      calls.push('start ' + id);
      if (id !== 'slow') {return id;}
      await new Promise((resolve) => {finishPull = resolve;});
      calls.push('wanted ' + isWanted());
      await report(id, { state: 'running', message: 'started' });
      return undefined;
    },
    async stop(id) {calls.push('stop ' + id);},
  }));
  const report = (session) => async (id, { state }) => {reports.push([session, id, state]);};
  const first = await begin(worker, { type: 0, changes: [assignment('slow'), assignment('fast')] }, report('first'));
  await first[1];
  const second = await begin(worker, { type: 0, changes: [assignment('slow'), assignment('new')] }, report('second'));
  await Promise.all([second[1], second[2]]);
  assert.deepEqual(calls.splice(0).sort(), ['start fast', 'start new', 'start slow', 'stop fast']);
  assert.deepEqual(reports.splice(0), [['second', 'fast', 'shutdown']]);

  // The manager gives the task up during the pull. It learns the end through the newest connection.
  const third = await begin(worker, { type: 0, changes: [assignment('new')] }, report('third'));
  finishPull();
  await Promise.all([...first, ...second, ...third]);
  assert.deepEqual(calls, ['wanted false', 'stop slow']);
  assert.deepEqual(reports, [['third', 'slow', 'running'], ['third', 'slow', 'shutdown']]);
  assert.deepEqual([...worker.assignedTasks.keys()], ['new']);
  assert.equal(worker.operations.size, 0);
});

test('A task that fails to start is tried again', async () => {
  let attempts = 0;
  const worker = new SwarmWorkerAgent({}, runtimeWith({
    async start() {attempts += 1; if (attempts === 1) {throw new Error('no space left');} return 'container';},
  }));
  const message = { type: 0, changes: [assignment('one')] };
  await assert.rejects(apply(worker, message), /no space left/);
  assert.equal(worker.retries.size, 1);
  worker.observeTasks();
  assert.equal(attempts, 1, 'not at once');
  worker.retries.set('one', 0);
  worker.observeTasks();
  await worker.operations.get('one').done;
  assert.equal(attempts, 2);
  assert.equal(worker.retries.size, 0);
  assert.equal(worker.assignedTasks.get('one').containerId, 'container');
});

test('A report waits until a manager takes it', async () => {
  const sent = [];
  let failure;
  const send = async (id, { state }) => {sent.push(id + ' ' + state); if (failure) {throw failure;}};
  let report;
  const worker = new SwarmWorkerAgent({}, runtimeWith({ async start(envelope, reportTask) {report = reportTask; return envelope.task.ID;} }));
  const status = (state) => ({ state, message: state });
  await apply(worker, { type: 0, changes: [assignment('one'), assignment('two')] }, send);

  failure = Object.assign(new Error('unavailable'), { code: 14 });
  await report('one', status('running'));
  await report('two', status('running'));
  await report('two', status('failed'));
  worker.send = undefined;
  await report('one', status('running'));
  assert.deepEqual(sent.splice(0), ['one running', 'two running', 'two failed']);
  // The manager did not hear that the task failed, and ends it. The first end counts.
  await apply(worker, { type: 0, changes: [assignment('one')] }, send);
  assert.deepEqual(sent.splice(0), []);
  assert.deepEqual([...worker.unsentReports].map(([id, { state }]) => id + ' ' + state), ['one running', 'two failed']);

  failure = undefined;
  await worker.sendReports();
  assert.deepEqual(sent.splice(0).sort(), ['one running', 'two failed']);
  await report('one', status('running'));
  await worker.sendReports();
  assert.deepEqual(sent, [], 'the manager knows it');

  // A refused report does not come again.
  failure = Object.assign(new Error('The task has already ended'), { code: 9 });
  await report('one', status('complete'));
  await worker.sendReports();
  assert.deepEqual(sent, ['one complete']);
  assert.equal(worker.unsentReports.size, 0);
});

test('The container of an ended task stays until the manager forgets the task', async () => {
  const calls = [];
  const reports = [];
  const lost = ['lost'];
  const worker = new SwarmWorkerAgent({}, runtimeWith({
    async start(envelope) {return 'container-' + envelope.task.ID;},
    async stop(id, container, keep) {calls.push([id, container, keep]);},
    async removeStale(ids) {calls.push(['stale', ...ids.toSorted()]); return lost.splice(0);},
  }));
  const send = async (id, { state }) => {reports.push(id + ' ' + state);};
  const update = (wanted, endedTasks) => apply(worker, { type: 0, changes: wanted.map((id) => assignment(id)), runtimePayload: shared({ endedTasks }) }, send);
  await update(['one', 'two'], ['before']);
  assert.deepEqual(calls.splice(0), [['stale', 'before', 'one', 'two'], ['before', undefined, true]], 'an earlier process may have left it running');
  assert.deepEqual(reports.splice(0), ['lost shutdown', 'before shutdown']);
  await update(['two'], ['before', 'one']);
  await update(['two'], ['before', 'one']);
  assert.deepEqual(calls.splice(0), [['stale', 'before', 'one', 'two'], ['one', 'container-one', true], ['stale', 'before', 'one', 'two']]);
  assert.deepEqual(reports.splice(0), ['one shutdown']);
  await update(['two'], ['one']);
  await update([], []);
  assert.deepEqual(calls.filter(([name]) => name !== 'stale').sort(), [['before', undefined, false], ['one', undefined, false], ['two', 'container-two', false]]);
  assert.deepEqual([worker.keptTasks.size, worker.assignedTasks.size], [0, 0]);
});

test('A node that left the swarm starts nothing more', { timeout: 5000 }, async () => {
  let finishPull;
  let wanted;
  const worker = new SwarmWorkerAgent({}, runtimeWith({
    async start(_envelope, _report, isWanted) {await new Promise((resolve) => {finishPull = resolve;}); wanted = isWanted(); return 'container';},
  }));
  const [starting] = await begin(worker, { type: 0, changes: [assignment('slow')] });
  await new Promise((resolve) => {setImmediate(resolve);});
  await worker.leave();
  finishPull();
  await starting;
  assert.equal(wanted, false);
  assert.equal(worker.assignedTasks.size, 0);
  const ended = new AbortController();
  ended.abort();
  assert.deepEqual(await worker.applyAssignments({ type: 0, changes: [assignment('late')] }, ended.signal), []);
  assert.equal(worker.wantedTasks.size, 0);
});
