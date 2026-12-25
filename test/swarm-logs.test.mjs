import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readTaskLog, swarmTaskLogs } from '../dist/daemon/swarm-logs.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmLogBroker } from '../dist/swarm/log-broker.js';

const request = { taskId: 'task', containerId: 'container', query: 'stdout=1', attributes: {} };

/** A broker with one connected node, which records what it is asked for. */
function connected(nodeId = 'node') {
  const broker = new SwarmLogBroker();
  const messages = [];
  const disconnect = broker.listen(nodeId, (message) => messages.push(message));
  return { broker, messages, disconnect };
}

async function collect(log) {
  const chunks = [];
  for await (const chunk of log) {chunks.push(String(chunk));}
  return chunks;
}

test('The log broker passes the log of a container on another node on', async () => {
  const { broker, messages } = connected();
  await assert.rejects(collect(broker.read('other', request, new AbortController().signal)), /node other is not available/);

  const reading = collect(broker.read('node', request, new AbortController().signal));
  await delay(0);
  assert.equal(messages.length, 1);
  const { subscription: { id, ...asked }, close } = messages[0];
  assert.deepEqual(asked, request);
  assert.equal(close, false);
  assert.equal(await broker.publish('node', id, Buffer.from('one')), true);
  assert.equal(await broker.publish('other', id, Buffer.from('forged')), false);
  assert.equal(await broker.publish('node', 'unknown', Buffer.from('lost')), false);
  broker.finish('other', id);
  assert.equal(await broker.publish('node', id, Buffer.from('two')), true);
  broker.finish('node', id);
  broker.finish('node', 'unknown');
  assert.deepEqual(await reading, ['one', 'two']);
  assert.deepEqual(messages.map((message) => message.close), [false, true]);
  assert.equal(await broker.publish('node', id, Buffer.from('late')), false);
});

test('The log broker holds a fast node back and stops with the client', async () => {
  const { broker, messages } = connected();
  const controller = new AbortController();
  const log = broker.read('node', request, controller.signal);
  const first = log.next();
  await delay(0);
  const { id } = messages[0].subscription;
  await broker.publish('node', id, Buffer.from('0'));
  assert.equal(String((await first).value), '0');
  let accepted = 0;
  const publishing = (async () => {
    while (accepted < 1000 && await broker.publish('node', id, Buffer.from('x'))) {accepted += 1;}
  })();
  await delay(20);
  assert.ok(accepted < 100, 'accepted ' + accepted + ' chunks that nobody reads');
  controller.abort();
  await publishing;
  assert.ok(accepted < 100);
  // What arrived before may still come out.
  while (!(await log.next()).done) {/* The rest. */}
  assert.equal(messages.at(-1).close, true);
});

test('A log from a node that disconnects ends with an error', async () => {
  const { broker, disconnect } = connected();
  const { disconnect: disconnectOther } = connected();
  const reading = collect(broker.read('node', request, new AbortController().signal));
  await delay(0);
  // An older connection of the same node ends later than the new one starts.
  broker.listen('node', () => undefined);
  disconnect();
  disconnectOther();
  assert.equal(broker.subscriptions.size, 1);
  const current = connected('second');
  const interrupted = collect(current.broker.read('second', request, new AbortController().signal));
  await delay(0);
  current.disconnect();
  await assert.rejects(interrupted, /node second disconnected unexpectedly/);
  await assert.rejects(collect(current.broker.read('second', request, new AbortController().signal)), /node second is not available/);
  broker.finish('node', [...broker.subscriptions.keys()][0]);
  assert.deepEqual(await reading, []);
});

/** A swarm whose tasks a test changes. */
function fixture(tasks) {
  const listeners = new Set();
  const swarm = {
    async info() {return { swarm: { NodeID: 'local' } };},
    async listTasks(filter) {assert.deepEqual(filter, { service: ['web'] }); return tasks;},
    onChange(listener) {listeners.add(listener); return () => listeners.delete(listener);},
  };
  const state = { listeners, status: new Map(), asked: [], fails: new Map() };
  const context = {
    swarm,
    containers: {
      async inspect(id) {return { State: { Status: state.status.get(id) ?? 'running' } };},
      async *streamLogs(id, query, signal, attributes) {
        state.asked.push([id, attributes]);
        if (state.fails.has(id)) {throw state.fails.get(id);}
        yield Buffer.from(id);
        if (query.get('follow')) {await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));}
      },
    },
    remote: {
      async *read(nodeId, { containerId }) {
        state.asked.push([nodeId, containerId]);
        if (state.fails.has(containerId)) {throw state.fails.get(containerId);}
        yield Buffer.from(containerId);
      },
    },
  };
  return { ...state, context, change() {for (const listener of listeners) {listener();}} };
}
const task = (id, nodeId = 'local', containerId = 'container-' + id) => ({ ID: id, NodeID: nodeId, ServiceID: 'web',
  Status: containerId ? { ContainerStatus: { ContainerID: containerId } } : {} });
const read = (context, query, signal = new AbortController().signal, terminal = false) =>
  swarmTaskLogs({ service: ['web'] }, new URLSearchParams(query), terminal, context, signal);

test('The logs of a service come from all of its nodes', async () => {
  const { context, asked, fails } = fixture([task('one'), task('two', 'remote'), task('pending', '', '')]);
  assert.deepEqual((await collect(read(context, 'stdout=1'))).sort(), ['container-one', 'container-two']);
  assert.deepEqual(asked, [['container-one', { 'com.docker.swarm.node.id': 'local', 'com.docker.swarm.service.id': 'web',
    'com.docker.swarm.task.id': 'one' }], ['remote', 'container-two']]);

  // A container that is gone is no problem. A node that is gone is one.
  fails.set('container-one', new ImageEngineError(404, 'No such container'));
  fails.set('container-two', new Error('node remote is not available'));
  const chunks = [];
  for await (const chunk of read(context, 'stdout=1')) {chunks.push(chunk);}
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0][0], 3);
  assert.equal(chunks[0].readUInt32BE(4), chunks[0].length - 8);
  assert.equal(chunks[0].subarray(8).toString(), 'Error grabbing logs: rpc error: code = Unknown desc = warning: incomplete log stream. '
    + 'some logs could not be retrieved for the following reasons: node remote is not available\n');
  assert.deepEqual(await collect(read(context, 'stdout=1', undefined, true)), []);
});

test('A followed log takes in new tasks and ends with the client', { timeout: 10000 }, async () => {
  const tasks = [task('one'), task('two', 'remote')];
  const { context, asked, fails, status, listeners, change } = fixture(tasks);
  fails.set('container-two', new Error('node remote is not available'));
  const controller = new AbortController();
  const log = read(context, 'stdout=1&follow=1', controller.signal);
  assert.equal(String((await log.next()).value), 'container-one');

  // The node comes back, and a container starts later than its task.
  fails.clear();
  status.set('container-three', 'created');
  tasks.push(task('three'));
  change();
  assert.equal(String((await log.next()).value), 'container-two');
  const third = log.next();
  await delay(20);
  assert.equal(asked.some(([id]) => id === 'container-three'), false);
  status.set('container-three', 'running');
  assert.equal(String((await third).value), 'container-three');
  change();
  const rest = log.next();
  await delay(20);
  controller.abort();
  assert.equal((await rest).done, true);
  assert.equal(listeners.size, 0);
  assert.equal(asked.length, 4);
});

test('A log that nobody follows does not wait for the start of the container', async () => {
  const containers = {
    async inspect() {throw new Error('not needed');},
    async *streamLogs() {yield Buffer.from('nothing yet');},
  };
  assert.deepEqual(await collect(readTaskLog(containers, 'id', new URLSearchParams('stdout=1'), {}, new AbortController().signal)), ['nothing yet']);
});
