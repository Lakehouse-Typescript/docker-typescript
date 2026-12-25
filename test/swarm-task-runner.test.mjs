import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { RootlessSwarmIngress } from '../dist/daemon/swarm-ingress.js';
import { SwarmTaskRunner } from '../dist/daemon/swarm-task-runner.js';
import { resumeSwarmTasks } from '../dist/daemon/swarm-tasks.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

const SECOND = 1_000_000_000;

async function until(condition, message = 'condition') {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = await condition();
    if (value) {return value;}
    await delay(20);
  }
  assert.fail('Timed out: ' + message);
}

/** A swarm of one node whose containers exist only in memory. */
async function fixture(t, plugins = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-runner-'));
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const known = new Map();
  const calls = [];
  const images = new Set(['fixture']);
  let sequence = 0;
  const find = (id) => {
    if (!known.has(id)) {throw new ImageEngineError(404, 'No such container: ' + id);}
    return known.get(id);
  };
  const containers = {
    events: new EngineEventBus(), containers: { dataRoot: root },
    async inspectNetwork(id) {
      if (id !== 'bridge') {throw new ImageEngineError(404, 'network ' + id + ' not found');}
      return { Id: 'bridge-id', Name: 'bridge', Driver: 'bridge', Scope: 'local' };
    },
    async createNetwork() {},
    async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {},
    async list() {return [...known].map(([Id, { spec }]) => ({ Id, Labels: spec.Labels }));},
    async create(spec) {const Id = 'container-' + ++sequence; known.set(Id, { spec, State: { Status: 'created', Running: false } }); return { Id, Warnings: [] };},
    async start(id) {
      calls.push('start ' + id);
      const container = find(id);
      if (container.spec.Cmd?.[0] === 'refuse') {throw new Error('cannot start');}
      container.State = { Status: 'running', Running: true, Pid: 100, ...(container.spec.Healthcheck ? { Health: { Status: 'starting' } } : {}) };
    },
    async inspect(id) {return { State: find(id).State, NetworkSettings: { Networks: {}, Ports: {} } };},
    async stop(id) {
      calls.push('stop ' + id);
      if (!find(id).State.Running) {throw new ImageEngineError(304, 'Container is already stopped');}
      known.get(id).State = { Status: 'exited', Running: false, ExitCode: 137 };
    },
    async remove(id) {calls.push('remove ' + id); find(id); known.delete(id);},
  };
  const store = { async find(reference) {if (!images.has(reference)) {throw new ImageEngineError(404, 'No such image: ' + reference);} return {};} };
  const runner = new SwarmTaskRunner({ config, images: store, containers, swarm,
    plugins: { async releaseSwarmTask() {}, async releaseStaleSwarmTasks() {}, ...plugins } });
  t.after(async () => {await runner.stop(); await rm(root, { recursive: true, force: true });});
  const tasks = async (state) => (await swarm.listTasks(state ? { 'desired-state': [state] } : {}));
  const states = async () => (await tasks()).map((task) => task.DesiredState + ' ' + task.Status.State).sort();
  return { config, swarm, nodeId, containers, known, calls, images, runner, tasks, states };
}

const service = (value = {}, container = {}, template = {}) => ({ Name: 'web', Mode: { Replicated: { Replicas: 1 } }, TaskTemplate: {
  ContainerSpec: { Image: 'fixture', ...container }, RestartPolicy: { Condition: 'any', Delay: 0 }, ...template,
}, ...value });
const running = (states, count) => states.filter((state) => state === 'running running').length === count;

test('The runner starts, replaces and removes the containers of a service', async (t) => {
  const { swarm, known, calls, runner, states, containers } = await fixture(t);
  runner.start();
  const { ID } = await swarm.createService(service({ Mode: { Replicated: { Replicas: 2 } } }));
  await until(async () => running(await states(), 2), 'two running tasks');
  assert.deepEqual([...known.values()].map(({ spec }) => spec.Labels['com.docker.swarm.service.name']), ['web', 'web']);

  // The older containers stay with their logs until the history drops their tasks.
  const { Version, Spec } = await swarm.inspectService(ID);
  await swarm.updateService(ID, Version.Index, { ...Spec, TaskTemplate: { ...Spec.TaskTemplate, ForceUpdate: 1 } });
  await until(async () => (await states()).filter((state) => state === 'shutdown shutdown').length === 2 && running(await states(), 2), 'replaced tasks');
  assert.equal(known.size, 4);
  assert.deepEqual(calls.filter((call) => call.startsWith('stop')), ['stop container-1', 'stop container-2']);

  await swarm.removeService(ID);
  await until(async () => (await states()).length === 0 && known.size === 0, 'removed containers');
  const actions = containers.events.since(0).filter(({ Type }) => Type === 'task').map(({ Action }) => Action);
  assert.deepEqual([actions.filter((action) => action === 'create').length, actions.filter((action) => action === 'start').length], [4, 4]);
});

test('The runner reports how containers end', async (t) => {
  const { swarm, known, runner, tasks } = await fixture(t);
  const none = { RestartPolicy: { Condition: 'none' } };
  for (const [Name, container] of [['exits'], ['ends'], ['gone'], ['refused', { Args: ['refuse'] }], ['missing', { Image: '127.0.0.1:1/none' }]]) {
    await swarm.createService(service({ Name }, container, none));
  }
  runner.start();
  const byName = async () => Object.fromEntries((await tasks()).map((task) => [task.Name.split('.')[0], task]));
  await until(async () => (await tasks()).filter((task) => ['running', 'failed', 'rejected'].includes(task.Status.State)).length === 5, 'started tasks');
  const first = await byName();
  assert.equal(first.missing.Status.State, 'rejected');
  assert.ok(first.missing.Status.Err);
  assert.deepEqual([first.refused.Status.State, first.refused.Status.Err], ['failed', 'cannot start']);
  known.get(first.exits.Status.ContainerStatus.ContainerID).State = { Status: 'exited', Running: false, ExitCode: 3, Error: '' };
  known.get(first.ends.Status.ContainerStatus.ContainerID).State = { Status: 'exited', Running: false, ExitCode: 0 };
  known.delete(first.gone.Status.ContainerStatus.ContainerID);
  runner.wake();
  const last = await until(async () => {
    const found = await byName();
    return ['exits', 'ends', 'gone'].every((name) => found[name].Status.State !== 'running') && found;
  }, 'ended tasks');
  assert.deepEqual([last.exits.Status.State, last.exits.Status.Err, last.exits.Status.ContainerStatus.ExitCode], ['failed', 'task: non-zero exit (3)', 3]);
  assert.deepEqual([last.ends.Status.State, last.ends.Status.Err], ['complete', undefined]);
  assert.match(last.gone.Status.Err, /^No such container: container-/);
  assert.ok(Object.values(last).every((task) => task.DesiredState === 'shutdown'));
});

test('A task runs once its container is healthy and ends when it is not', async (t) => {
  const { swarm, known, runner, tasks, calls } = await fixture(t);
  await swarm.createService(service({}, { Healthcheck: { Test: ['CMD', 'true'] } }, { RestartPolicy: { Condition: 'none' } }));
  runner.start();
  const state = async () => (await tasks())[0]?.Status.State;
  await until(async () => await state() === 'starting' && known.get('container-1')?.State.Running, 'starting task');
  runner.wake();
  await delay(100);
  assert.equal(await state(), 'starting');
  known.get('container-1').State.Health.Status = 'healthy';
  runner.wake();
  await until(async () => await state() === 'running', 'healthy task');
  known.get('container-1').State.Health.Status = 'unhealthy';
  runner.wake();
  await until(async () => await state() === 'failed', 'unhealthy task');
  assert.match((await tasks())[0].Status.Err, /unhealthy container/);
  assert.ok(calls.includes('stop container-1'));
});

test('An update to an image that does not exist pauses and can be rolled back', async (t) => {
  const { swarm, runner, states } = await fixture(t);
  runner.start();
  const { ID } = await swarm.createService(service({ UpdateConfig: { FailureAction: 'pause', Monitor: SECOND } }));
  await until(async () => running(await states(), 1), 'running task');
  const { Version, Spec } = await swarm.inspectService(ID);
  await swarm.updateService(ID, Version.Index, { ...Spec, TaskTemplate: { ...Spec.TaskTemplate, ContainerSpec: { Image: '127.0.0.1:1/none' } } });
  await until(async () => (await swarm.inspectService(ID)).UpdateStatus?.State === 'paused', 'paused update');
  const paused = await swarm.inspectService(ID);
  assert.match(paused.UpdateStatus.Message, /^update paused due to failure or early termination of task/);
  await swarm.updateService(ID, paused.Version.Index, {}, { rollback: true });
  await until(async () => running(await states(), 1), 'rolled back task');
  assert.equal((await swarm.inspectService(ID)).Spec.TaskTemplate.ContainerSpec.Image, 'fixture');
});

test('Registry credentials stay with the service and never leave the API', async (t) => {
  const { swarm } = await fixture(t);
  const { ID } = await swarm.createService(service(), { registryAuth: 'first' });
  const update = async (options) => {
    const { Version, Spec } = await swarm.inspectService(ID);
    await swarm.updateService(ID, Version.Index, { ...Spec, Labels: { version: String(Version.Index) } }, options);
    return swarm.serviceRegistryAuth(ID);
  };
  assert.equal(await swarm.serviceRegistryAuth(ID), 'first');
  assert.equal(await update({}), 'first');
  assert.equal(await update({ registryAuth: 'second' }), 'second');
  assert.equal(await update({ registryAuthFrom: 'previous-spec' }), 'first');
  assert.equal(await update({ registryAuth: 'third' }), 'third');
  assert.equal(await update({ rollback: true }), 'first');
  assert.doesNotMatch(JSON.stringify(await swarm.listServices({}, true)), /registryAuth|first|third/i);
});

test('Plugin tasks fail when their plugin changes, and stale ones are released', async (t) => {
  const released = [];
  let stale;
  let matches = true;
  const { swarm, runner, tasks } = await fixture(t, {
    async prepareSwarmTask() {return { Id: 'plugin-id', Enabled: true };},
    async swarmTaskMatches() {return matches;},
    async releaseSwarmTask(id) {released.push(id);},
    async releaseStaleSwarmTasks(ids) {stale = ids;},
  });
  await swarm.createService({ Name: 'plugin', TaskTemplate: { Runtime: 'plugin', PluginSpec: { Remote: 'example:latest', Name: 'example' },
    RestartPolicy: { Condition: 'none' } } });
  runner.start();
  const [task] = await until(async () => {const found = await tasks(); return found[0]?.Status.State === 'running' && found;}, 'plugin task');
  await until(() => stale?.includes(task.ID), 'active plugin tasks');
  matches = false;
  runner.wake();
  await until(async () => (await tasks())[0].Status.State === 'failed', 'failed plugin task');
  assert.match((await tasks())[0].Status.Message, /no longer matches/);
  assert.deepEqual(released, [task.ID]);
  await until(() => stale.length === 0, 'released plugin tasks');
});

test('The runner goes on after errors and starts nothing once it stops', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const { swarm, containers, runner, known, tasks } = await fixture(t);
  const { info } = swarm;
  swarm.info = async () => {throw new Error('swarm unavailable');};
  runner.start();
  await until(() => errors.length > 0, 'logged error');
  assert.equal(errors[0], 'Swarm task reconciliation failed: swarm unavailable');
  swarm.info = info;
  const { ID } = await swarm.createService(service());
  await until(async () => (await tasks())[0]?.Status.State === 'running', 'running task');
  const { stop } = containers;
  containers.stop = async () => {throw new Error('cannot stop');};
  await swarm.removeService(ID);
  await until(() => errors.some((error) => /^Swarm task [0-9a-f]{25} failed: cannot stop$/.test(error)), 'logged stop error');
  // It waits a moment before it tries again.
  const logged = errors.length;
  runner.wake();
  await delay(100);
  assert.equal(errors.length, logged);
  assert.equal(known.size, 1);
  containers.stop = stop;
  await runner.stop();
  await swarm.createService(service({ Name: 'late' }));
  runner.wake();
  await delay(50);
  assert.ok((await tasks()).every((task) => !task.Name.startsWith('late')));
});

test('A daemon that starts again goes on with the tasks that it left', async () => {
  const task = (ID, State, value = {}) => ({ ID, NodeID: 'node', DesiredState: 'running', Status: { State } , ...value });
  const withContainer = (id) => task(id, 'starting', { Status: { State: 'starting', ContainerStatus: { ContainerID: id } } });
  const updates = [];
  const swarm = {
    async info() {return { cluster: {}, swarm: { NodeID: 'node', ControlAvailable: true } };},
    async listTasks() {
      return [task('preparing', 'preparing'), task('no-container', 'starting'), task('assigned', 'assigned'), task('running', 'running'),
        ...['up', 'down', 'created', 'missing'].map(withContainer), task('remote', 'starting', { NodeID: 'other' })];
    },
    async updateTaskRuntime(id, value) {updates.push([id, value.state, value.error]);},
  };
  const states = { up: { Status: 'running', Running: true, Pid: 42 }, down: { Status: 'exited', Running: false, ExitCode: 3 }, created: { Status: 'created' } };
  const containers = { async inspectNetwork() {return { Driver: 'overlay', Scope: 'swarm', Ingress: true };},
    async inspect(id) {if (!states[id]) {throw new ImageEngineError(404, 'missing');} return { State: states[id] };} };
  await resumeSwarmTasks(containers, swarm);
  assert.deepEqual(updates, [['preparing', 'assigned', undefined], ['no-container', 'assigned', undefined], ['up', 'running', undefined],
    ['down', 'failed', 'task: non-zero exit (3)'], ['created', 'failed', 'the daemon stopped before the container started'],
    ['missing', 'failed', 'No such container: missing']]);
  containers.inspect = async () => {throw new Error('unavailable');};
  await assert.rejects(resumeSwarmTasks(containers, swarm), /unavailable/);
  await resumeSwarmTasks(containers, { async info() {return { cluster: null };} });
  await resumeSwarmTasks(containers, { async info() {return { cluster: {}, swarm: { ControlAvailable: false } };} });
});

test('A manager with root restores the ingress network', async (t) => {
  const originalUid = process.getuid;
  process.getuid = () => 0;
  t.after(() => {process.getuid = originalUid;});
  const calls = [];
  const swarm = {
    async info() {return { cluster: { DataPathPort: 4790, DefaultAddrPool: ['10.77.0.0/16'], SubnetSize: 26 }, swarm: { NodeID: 'node', ControlAvailable: true } };},
    async listTasks() {return [];},
  };
  let network;
  const containers = {
    async inspectNetwork() {if (!network) {throw new ImageEngineError(404, 'missing');} return network;},
    async createNetwork(...args) {calls.push(args);},
  };
  await resumeSwarmTasks(containers, swarm);
  assert.equal(calls[0][0].Name, 'ingress');
  assert.deepEqual(calls[0].slice(1), ['active', 4790, { pools: ['10.77.0.0/16'], prefixLength: 26 }]);
  network = { Driver: 'overlay', Scope: 'swarm', Ingress: true };
  await resumeSwarmTasks(containers, swarm);
  assert.equal(calls.length, 1);
  network = { Driver: 'bridge' };
  await assert.rejects(resumeSwarmTasks(containers, swarm), { statusCode: 409 });
});

test('Without root the daemon spreads the connections to a service over its tasks', async (t) => {
  const servers = await Promise.all(['one', 'two'].map((name) => new Promise((resolve) => {
    const server = createServer((socket) => socket.end(name)).listen(0, '127.0.0.1', () => resolve(server));
  })));
  const free = await new Promise((resolve) => {const probe = createServer().listen(0, '127.0.0.1', () => {const { port } = probe.address(); probe.close(() => resolve(port));});});
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const ingress = new RootlessSwarmIngress({ async inspect(id) {
    if (id === 'gone') {throw new ImageEngineError(404, 'missing');}
    return { NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: String(servers[Number(id)].address().port) }], '81/tcp': null } } };
  } });
  t.after(async () => {await ingress.close(); servers.forEach((server) => server.close());});
  const published = (PublishedPort) => [{ ID: 'service', Endpoint: { Ports: [{ Protocol: 'tcp', TargetPort: 80, PublishedPort, PublishMode: 'ingress' },
    { Protocol: 'tcp', TargetPort: 81, PublishedPort: 1, PublishMode: 'host' }] } }, { ID: 'plain', Endpoint: { Spec: {} } }];
  const task = (id, State = 'running') => ({ ServiceID: 'service', DesiredState: 'running', Status: { State, ContainerStatus: { ContainerID: id } } });
  const request = (host = '127.0.0.1') => new Promise((resolve) => {
    let text = '';
    createConnection(free, host).on('data', (chunk) => {text += chunk;}).on('error', () => resolve('refused')).on('close', () => resolve(text));
  });
  await ingress.update(published(free), [task('0'), task('1'), task('gone'), task('0', 'starting')]);
  assert.deepEqual([await request(), await request(), await request()], ['one', 'two', 'one']);
  await ingress.update(published(free), [task('1')]);
  assert.deepEqual([await request(), await request()], ['two', 'two']);
  await ingress.update(published(free), []);
  assert.equal(await request(), '');
  await ingress.update([], []);
  assert.equal(await request(), 'refused');

  // A port that something else uses is tried again later.
  const used = servers[0].address().port;
  await ingress.update(published(used), [task('1')]);
  await ingress.update(published(used), [task('1')]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], new RegExp('^Swarm could not publish port ' + used + '/tcp:'));
});
