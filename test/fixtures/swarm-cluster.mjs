import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../../dist/daemon/config.js';
import { importAssignedNetworks, refreshAssignedSwarmTask, removeStaleAssignedSwarmTasks, startAssignedSwarmTask,
  stopAssignedSwarmTask } from '../../dist/daemon/swarm-tasks.js';
import { EngineEventBus } from '../../dist/engine/events.js';
import { ImageEngineError } from '../../dist/images/errors.js';
import { SwarmControlServer } from '../../dist/swarm/control-server.js';
import { SwarmEngine } from '../../dist/swarm/engine.js';
import { SwarmWorkerAgent } from '../../dist/swarm/worker-agent.js';

export async function until(check, message = 'the swarm did not get there in time') {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const value = await check();
    if (value) {return value;}
    await delay(50);
  }
  throw new Error(message);
}

/** The containers of a node without a runtime. */
export function nodeContainers(root, networks = []) {
  const known = new Map();
  const find = (id) => {if (!known.has(id)) {throw new ImageEngineError(404, 'No such container: ' + id);} return known.get(id);};
  let count = 0;
  return {
    known, events: new EngineEventBus(), containers: { dataRoot: root },
    async inspectNetwork(id) {
      const network = networks.find((item) => item.Id === id || item.Name === id);
      if (!network) {throw new ImageEngineError(404, 'network ' + id + ' not found');}
      return network;
    },
    async listNetworks() {return networks;}, async createNetwork() {}, async importSwarmNetwork() {}, async networkOccupiedAddresses() {return [];},
    async updateSwarmNetworkReservations() {}, async updateSwarmNetworkRoutingTargets() {}, async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {}, async removeNetwork() {},
    async list() {return [...known].map(([Id, { Labels }]) => ({ Id, Labels }));},
    async create({ Labels }) {const Id = 'container-' + (count += 1); known.set(Id, { Labels, State: { Status: 'created', Running: false } }); return { Id, Warnings: [] };},
    async start(id) {find(id).State = { Status: 'running', Running: true, Pid: 100 };},
    async inspect(id) {return { State: find(id).State, NetworkSettings: { Networks: {}, Ports: {} } };},
    async stop(id) {
      const container = find(id);
      if (!container.State.Running) {throw new ImageEngineError(304, 'not running');}
      container.State = { Status: 'exited', Running: false, ExitCode: 137 };
    },
    async remove(id) {find(id); known.delete(id);},
    states: () => [...known.values()].map(({ Labels, State }) => String(Labels['com.docker.swarm.task.name']).split('.')[0] + ' ' + State.Status),
  };
}

export const noPlugins = { async releaseSwarmTask() {}, async releaseStaleSwarmTasks() {}, async swarmTaskMatches() {return true;} };

/** A manager and a worker that talk to each other over the network of this computer. */
export async function swarmCluster(t, { networks } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cluster-'));
  const config = defaultEngineConfig();
  const manager = new SwarmEngine(join(root, 'manager'), config);
  const worker = new SwarmEngine(join(root, 'worker'), config);
  await manager.initialize();
  await worker.initialize();
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = '127.0.0.1:' + probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  await manager.init({ ListenAddr: address, AdvertiseAddr: address });
  const managerContainers = nodeContainers(root, networks);
  const containers = nodeContainers(root, networks);
  const control = new SwarmControlServer(manager, managerContainers);
  await control.startIfActive();
  const nodeId = await worker.join({ JoinToken: (await manager.inspect()).JoinTokens.Worker, RemoteAddrs: [address], AdvertiseAddr: address });
  const images = { async find() {return {};} };
  const agent = new SwarmWorkerAgent(worker, {
    start: (envelope, report, isWanted) => startAssignedSwarmTask(envelope, worker, images, containers, noPlugins, config, report, isWanted),
    stop: (taskId, containerId, keep) => stopAssignedSwarmTask(taskId, containerId, containers, noPlugins, keep),
    removeStale: (taskIds) => removeStaleAssignedSwarmTasks(taskIds, worker, containers, noPlugins),
    refresh: (envelope, containerId, report) => refreshAssignedSwarmTask(envelope, containerId, containers, noPlugins, report),
    importNetworks: (envelope) => importAssignedNetworks(envelope, worker, containers),
  });
  t.after(async () => {
    await agent.stop();
    await control.stop();
    await rm(root, { recursive: true, force: true });
  });
  agent.start();
  await until(async () => (await manager.inspectNode(nodeId)).Status.State === 'ready');
  /** Creates a service whose tasks run on the worker. */
  const create = async (Name, { container = {}, task = {}, ...service } = {}) => {
    const { ID } = await manager.createService({ Name, Mode: { Replicated: { Replicas: 1 } }, Networks: [{ Target: 'host' }],
      TaskTemplate: { ContainerSpec: { Image: 'fixture', ...container }, RestartPolicy: { Condition: 'none' },
        Placement: { Constraints: ['node.id==' + nodeId] }, ...task }, ...service });
    await manager.reconcileTasks();
    return ID;
  };
  const tasks = async (service) => (await manager.listTasks({ service: [service] })).map(({ Status, DesiredState }) => DesiredState + ' ' + Status.State
    + (Status.Err ? ': ' + Status.Err : '')).sort();
  return { root, config, manager, worker, control, agent, nodeId, address, containers, images, create, tasks };
}
