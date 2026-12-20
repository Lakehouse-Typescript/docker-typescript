import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { resumeSwarmTasks, startSwarmTaskReconciler } from '../dist/daemon/routes.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';

test('Swarm startup reconciles interrupted tasks and starts assigned work', async () => {
  const tasks = [
    { ID: 'preparing', NodeID: 'node', DesiredState: 'shutdown', Status: { State: 'preparing' } },
    { ID: 'plugin', NodeID: 'node', DesiredState: 'shutdown', Spec: { Runtime: 'plugin' }, Status: { State: 'starting' } },
    { ID: 'no-container', NodeID: 'node', DesiredState: 'shutdown', Status: { State: 'starting' } },
    ...['running', 'stopped', 'missing'].map((id) => ({ ID: id, NodeID: 'node', DesiredState: 'running',
      Status: { State: 'starting', ContainerStatus: { ContainerID: id } } })),
    { ID: 'remote', NodeID: 'other', Status: { State: 'starting' } },
    { ID: 'assigned', NodeID: 'node', ServiceID: 'service', DesiredState: 'running',
      Spec: { Runtime: 'plugin', PluginSpec: { Disabled: false } }, Status: { State: 'assigned' } },
  ];
  const updates = [];
  const swarm = {
    async info() {return { cluster: {}, swarm: { NodeID: 'node', ControlAvailable: false } };},
    async listTasks() {return tasks;},
    async updateTaskRuntime(id, value) {
      updates.push([id, value]);
      tasks.find((task) => task.ID === id).Status.State = value.state;
    },
    async inspectService() {return { Spec: { Name: 'service' } };},
    async claimTask() {return true;},
  };
  const containers = { events: new EngineEventBus(), async listNetworks() {return [];}, async inspect(id) {
    if (id === 'missing') {throw new ImageEngineError(404, 'missing');}
    return { State: id === 'running' ? { Running: true, Pid: 42 } : { Running: false, ExitCode: 3 } };
  } };
  const plugins = { async prepareSwarmTask() {return { Id: 'plugin-id', Enabled: true };} };
  await resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, plugins);
  assert.deepEqual(updates.map(([id, value]) => [id, value.state]), [
    ['preparing', 'assigned'], ['plugin', 'assigned'], ['no-container', 'assigned'],
    ['running', 'running'], ['stopped', 'failed'], ['missing', 'failed'],
    ['assigned', 'starting'], ['assigned', 'running'],
  ]);
  assert.equal(updates[3][1].pid, 42);
  assert.equal(updates[4][1].exitCode, 3);
  assert.match(updates[5][1].message, /no longer available/);
  assert.equal(containers.events.since(0).at(-1).Action, 'start');
});

test('Swarm startup restores ingress and propagates unexpected recovery errors', async (t) => {
  const originalUid = process.getuid;
  process.getuid = () => 0;
  t.after(() => {process.getuid = originalUid;});
  const calls = [];
  const swarm = {
    async info() {return { cluster: { DataPathPort: 4790 }, swarm: { NodeID: 'node', ControlAvailable: true } };},
    async listTasks() {return [];},
  };
  let network;
  const containers = {
    async inspectNetwork() {if (!network) {throw new ImageEngineError(404, 'missing');} return network;},
    async createNetwork(...args) {calls.push(args);},
  };
  await resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, {});
  assert.equal(calls[0][0].Name, 'ingress');
  assert.deepEqual(calls[0].slice(1), ['active', 4790]);
  network = { Driver: 'overlay', Scope: 'swarm', Ingress: true };
  await resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, {});
  assert.equal(calls.length, 1);
  network = { Driver: 'bridge' };
  await assert.rejects(resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, {}), { statusCode: 409 });
  swarm.info = async () => ({ cluster: {}, swarm: { NodeID: 'node', ControlAvailable: false } });
  swarm.listTasks = async () => [{ ID: 'task', NodeID: 'node',
    Status: { State: 'starting', ContainerStatus: { ContainerID: 'container' } } }];
  containers.inspect = async () => {throw new Error('unavailable');};
  await assert.rejects(resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, {}), /unavailable/);
  swarm.info = async () => ({ cluster: null });
  await resumeSwarmTasks(defaultEngineConfig(), {}, containers, swarm, {});
});

test('Swarm task reconciliation handles missing clusters, releases stale plugin tasks and stops', async (t) => {
  const callbacks = [];
  t.mock.method(globalThis, 'setInterval', (callback) => {
    callbacks.push(callback);
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});

  let inactiveCalls = 0;
  const stopInactive = startSwarmTaskReconciler(defaultEngineConfig(), {}, {}, {
    async info() {inactiveCalls++; return {};},
  }, {});
  callbacks[0]();
  await delay(0);
  stopInactive();
  assert.equal(inactiveCalls, 1);

  let reconciliations = 0;
  let taskReads = 0;
  const released = new Promise((resolve) => {
    const stopActive = startSwarmTaskReconciler(defaultEngineConfig(), {}, {
      async listNetworks() {return [];},
      async updateSwarmNetworkDnsRecords() {},
      async refreshSwarmNetworkRoutes() {},
    }, {
      async info() {return { cluster: {}, swarm: { NodeID: 'node', ControlAvailable: true } };},
      async listTasks() {taskReads++; return [];},
      async reconcileTasks() {reconciliations++;},
      async dispatcherNetworkReservations() {return {};},
      async dispatcherNetworkDnsRecords() {return [];},
      async dispatcherNetworkRoutingTargets() {return {};},
    }, {
      async releaseStaleSwarmTasks(ids) {resolve(ids);},
    });
    callbacks[1]();
    stopActive();
  });
  assert.deepEqual(await released, []);
  assert.equal(reconciliations, 1);
  assert.equal(taskReads, 3);
});

test('Swarm reconciliation skips overlapping ticks and keeps active plugin tasks', async (t) => {
  const callbacks = [];
  t.mock.method(globalThis, 'setInterval', (callback) => {
    callbacks.push(callback);
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});
  let resolveInfo;
  let infoCalls = 0;
  let activeIds;
  let releaseTasks;
  const released = new Promise((resolve) => {releaseTasks = resolve;});
  const task = { ID: 'plugin-task', NodeID: 'node', ServiceID: 'service', DesiredState: 'running',
    Status: { State: 'assigned' }, Spec: { Runtime: 'plugin', PluginSpec: {} } };
  const swarm = {
    async info() {
      infoCalls++;
      if (infoCalls === 1) {return new Promise((resolve) => {resolveInfo = () => resolve({ cluster: {}, swarm: { NodeID: 'node', ControlAvailable: true } });});}
      return { cluster: {}, swarm: { NodeID: 'node', ControlAvailable: true } };
    },
    async listTasks() {return [task];},
    async reconcileTasks() {},
    async inspectService() {return { Spec: { TaskTemplate: { Runtime: 'plugin', PluginSpec: {} } } };},
    async claimTask() {return false;},
    async dispatcherNetworkReservations() {return {};},
    async dispatcherNetworkDnsRecords() {return [];},
    async dispatcherNetworkRoutingTargets() {return {};},
  };
  const containers = {
    async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {},
  };
  const stop = startSwarmTaskReconciler(defaultEngineConfig(), {}, containers, swarm, {
    async releaseStaleSwarmTasks(ids) {activeIds = ids; releaseTasks();},
  });
  callbacks[0]();
  callbacks[0]();
  assert.equal(infoCalls, 1);
  resolveInfo();
  await released;
  await delay(0);
  stop();
  assert.deepEqual(activeIds, ['plugin-task']);
});
