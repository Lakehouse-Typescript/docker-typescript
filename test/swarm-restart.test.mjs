import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { resumeSwarmTasks } from '../dist/daemon/routes.js';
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
