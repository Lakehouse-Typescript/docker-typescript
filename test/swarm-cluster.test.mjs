import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { removeSwarmNodeResources } from '../dist/daemon/swarm-tasks.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { createCertificateSigningRequest } from '../dist/swarm/certificates.js';
import { SwarmControlServer } from '../dist/swarm/control-server.js';
import { SwarmEngine } from '../dist/swarm/engine.js';
import { SwarmLogBroker } from '../dist/swarm/log-broker.js';
import { nodeContainers, noPlugins, swarmCluster, until } from './fixtures/swarm-cluster.mjs';

const running = ['running running'];

test('Tasks that cannot start do not hold up the others of their node', { timeout: 60_000 }, async (t) => {
  const networks = [{ Id: 'small-id', Name: 'small', Driver: 'overlay', Scope: 'swarm', IPAM: { Config: [{ Subnet: '10.9.0.0/29', Gateway: '10.9.0.1' }] } }];
  const { manager, create, tasks, containers } = await swarmCluster(t, { networks });
  const { Id } = await manager.createSecret({ Name: 'external', Driver: { Name: 'vault' } });
  await create('secret', { container: { Secrets: [{ SecretID: Id, SecretName: 'external', File: { Name: 'x' } }] } });
  await create('crowd', { Networks: [{ Target: 'small' }], Mode: { Replicated: { Replicas: 7 } } });
  await create('plain');
  await until(async () => (await tasks('plain'))[0] === running[0]);
  assert.deepEqual(await tasks('secret'), ['running rejected: Swarm external secret drivers are not available for local task file delivery']);
  await until(async () => (await tasks('crowd')).filter((task) => task === running[0]).length === 5);
  assert.deepEqual((await tasks('crowd')).filter((task) => task !== running[0]), Array(2).fill('running rejected: Swarm network small has no free IPv4 addresses'));

  // A network that does not fit on the node ends the task, too.
  containers.importSwarmNetwork = async () => {throw new ImageEngineError(409, 'the subnet overlaps another network');};
  await manager.removeService('crowd');
  await until(() => containers.states().join() === 'plain running');
  await create('misfit', { Networks: [{ Target: 'small' }] });
  await until(async () => (await tasks('misfit'))[0]?.includes('rejected'));
  assert.deepEqual(await tasks('misfit'), ['running rejected: the subnet overlaps another network']);
  assert.deepEqual(await tasks('plain'), running);
});

test('A task that runs goes on when its data is gone from the manager', { timeout: 60_000 }, async (t) => {
  const { manager, create, tasks, containers } = await swarmCluster(t);
  await create('app');
  await until(async () => (await tasks('app'))[0] === running[0]);
  const secretData = t.mock.method(manager, 'taskResources', async () => {throw new Error('secret not found');});
  const [before] = containers.known.keys();
  await until(() => secretData.mock.callCount() > 2);
  assert.deepEqual(await tasks('app'), running);
  assert.deepEqual([...containers.known.keys()], [before]);
});

test('A worker connects again when the manager cannot compute its assignments', { timeout: 60_000 }, async (t) => {
  const { manager, create, tasks } = await swarmCluster(t);
  const errors = t.mock.method(console, 'error', () => undefined);
  const assignments = t.mock.method(manager, 'dispatcherAssignments', async () => {throw new Error('for a moment');});
  await until(() => errors.mock.calls.some(({ arguments: args }) => /for a moment/.test(args.join(' '))), 'the worker did not learn of the error');
  assignments.mock.restore();
  await create('later');
  await until(async () => (await tasks('later'))[0] === running[0]);
});

test('A manager learns what happened while it was away', { timeout: 60_000 }, async (t) => {
  const { manager, control, create, tasks, containers, agent } = await swarmCluster(t);
  t.mock.method(console, 'error', () => undefined);
  await create('ends');
  await create('starts', { container: { Healthcheck: { Test: ['CMD', 'x'] } } });
  await until(async () => (await tasks('ends'))[0] === running[0] && (await tasks('starts'))[0] === running[0]);
  await control.stop();
  await until(() => agent.send === undefined);
  const container = [...containers.known.values()].find(({ Labels }) => Labels['com.docker.swarm.service.name'] === 'ends');
  container.State = { Status: 'exited', Running: false, ExitCode: 3 };
  assert.deepEqual(await tasks('ends'), running);
  await control.startIfActive();
  await until(async () => (await tasks('ends'))[0] !== running[0]);
  assert.deepEqual(await tasks('ends'), ['running failed: task: non-zero exit (3)']);
  assert.deepEqual(await tasks('starts'), running);
});

test('A worker keeps the container of an ended task until the service is gone', { timeout: 60_000 }, async (t) => {
  const { manager, create, tasks, containers } = await swarmCluster(t);
  await create('job', { Mode: { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 1 } } });
  await until(async () => (await tasks('job'))[0] === running[0]);
  const [container] = containers.known.values();
  container.State = { Status: 'exited', Running: false, ExitCode: 0 };
  await until(async () => (await tasks('job'))[0]?.endsWith(' complete'));
  await manager.reconcileTasks();
  await delay(2500);
  assert.deepEqual(containers.states(), ['job exited']);
  await manager.removeService('job');
  await until(() => containers.known.size === 0);
});

test('A worker that leaves during a pull does not start the task afterwards', { timeout: 60_000 }, async (t) => {
  const { worker, agent, images, create, containers, nodeId } = await swarmCluster(t);
  let finishPull;
  images.find = async () => {await new Promise((resolve) => {finishPull = resolve;}); return {};};
  await create('slow');
  await until(() => finishPull);
  await worker.leave(false);
  await agent.leave();
  await removeSwarmNodeResources(nodeId, containers, noPlugins);
  // A container that was about to be created at that moment goes, too.
  finishPull();
  await until(() => agent.operations.size === 0);
  assert.equal(containers.known.size, 0);
  assert.equal(agent.assignedTasks.size, 0);
});

test('Only managers answer for the swarm, and a forced new cluster keeps what it has', { timeout: 60_000 }, async (t) => {
  const { root, config, manager, worker, nodeId, address, control, create, tasks } = await swarmCluster(t);
  const refused = { statusCode: 503, message: /^This node is not a swarm manager\. Worker nodes can't be used/ };
  for (const call of [() => worker.inspect(), () => worker.listServices({}, true), () => worker.listTasks({}), () => worker.listNodes({}),
    () => worker.createSecret({ Name: 'x', Data: 'eA==' }), () => worker.createConfig({ Name: 'x', Data: 'eA==' }), () => worker.unlockKey(),
    () => worker.init({ ForceNewCluster: true, AdvertiseAddr: '127.0.0.1' }), () => worker.removeNode(nodeId, true)]) {
    await assert.rejects(call(), refused);
  }
  await create('web');
  await until(async () => (await tasks('web'))[0] === running[0]);
  const before = await manager.inspect();
  const managerId = (await manager.info()).swarm.NodeID;
  const { csr } = await createCertificateSigningRequest();
  await manager.issueNodeCertificate({ csr, token: before.JoinTokens.Manager, availability: 0 });
  assert.equal((await manager.listNodes({ role: ['manager'] })).length, 2);

  assert.equal(await manager.init({ ForceNewCluster: true, ListenAddr: address, AdvertiseAddr: '127.0.0.2:' + address.split(':')[1] }), managerId);
  const after = await manager.inspect();
  assert.deepEqual([after.ID, after.JoinTokens, after.TLSInfo], [before.ID, before.JoinTokens, before.TLSInfo]);
  assert.deepEqual((await manager.listNodes({})).map(({ ID }) => ID).sort(), [managerId, nodeId].sort(), 'the workers stay and the other managers go');
  assert.equal((await manager.info()).swarm.RemoteManagers[0].Addr, '127.0.0.2:' + address.split(':')[1]);
  await control.stop();
  await control.startIfActive();
  assert.deepEqual(await tasks('web'), running);

  // A daemon that starts again with a lock answers for nothing before it is unlocked.
  await manager.update(after.Version.Index, { ...after.Spec, EncryptionConfig: { AutoLockManagers: true } }, {});
  const key = await manager.unlockKey();
  await control.stop();
  const restarted = new SwarmEngine(root + '/manager', config);
  await restarted.initialize();
  await assert.rejects(restarted.init({ ForceNewCluster: true, AdvertiseAddr: address }), refused);
  const restartedControl = new SwarmControlServer(restarted, nodeContainers(root));
  t.after(() => restartedControl.stop());
  await restartedControl.startIfActive();
  assert.equal(restartedControl.server, undefined);
  await restarted.unlock(key);
  await restartedControl.startIfActive();
  await until(() => restartedControl.sessions.size > 0);
  assert.equal((await restarted.inspectService('web')).Spec.Name, 'web');
});

test('Nodes that take no new tasks stay reachable, and their tasks move one after another', { timeout: 60_000 }, async (t) => {
  const { manager, nodeId, create, tasks, containers } = await swarmCluster(t);
  const stop = containers.stop.bind(containers);
  let finishStop;
  containers.stop = async (id) => {await new Promise((resolve) => {finishStop = resolve;}); return stop(id);};
  await create('data', { task: { Placement: {}, RestartPolicy: { Condition: 'any' } } });
  const [first] = await manager.listTasks({ service: ['data'] });
  if (first.NodeID !== nodeId) {
    const { ID, Version, Spec } = await manager.inspectNode(first.NodeID);
    await manager.updateNode(ID, Version.Index, { ...Spec, Availability: 'drain' });
    await manager.updateTaskRuntime(first.ID, { state: 'shutdown', message: 'shutdown' });
    await manager.reconcileTasks();
    const fresh = await manager.inspectNode(ID);
    await manager.updateNode(ID, fresh.Version.Index, { ...fresh.Spec, Availability: 'active' });
  }
  await until(async () => {await manager.reconcileTasks(); return (await tasks('data')).includes(running[0]);});
  const node = await manager.inspectNode(nodeId);
  await manager.updateNode(nodeId, node.Version.Index, { ...node.Spec, Availability: 'drain' });
  assert.equal((await manager.dispatcherNetworkPeers()).peers.length, 2);
  await manager.reconcileTasks();
  await until(() => finishStop);
  await manager.reconcileTasks();
  const active = async () => (await tasks('data')).filter((task) => !task.endsWith('shutdown'));
  assert.deepEqual(await active(), ['ready assigned', 'shutdown running'], 'the new task waits for the end of the old one');
  finishStop();
  await until(async () => {await manager.reconcileTasks(); return (await active()).join() === 'running assigned';});
});

test('Reading a log slowly leaves no listeners behind', async () => {
  const broker = new SwarmLogBroker();
  let id;
  broker.listen('node', ({ subscription, close }) => {if (!close) {id = subscription.id;}});
  const log = broker.read('node', { taskId: 'task', containerId: 'container', query: '', attributes: {} }, new AbortController().signal);
  const first = log.next();
  await delay(0);
  const { output } = broker.subscriptions.get(id);
  const before = output.listenerCount('close');
  const writing = (async () => {for (let index = 0; index < 200; index += 1) {await broker.publish('node', id, Buffer.from('x'));}})();
  await first;
  for (let index = 1; index < 200; index += 1) {await log.next();}
  await writing;
  assert.ok(output.listenerCount('close') <= before + 1);
  await log.return();
});
