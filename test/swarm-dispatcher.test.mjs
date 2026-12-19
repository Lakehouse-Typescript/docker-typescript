import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { renewWorkerCertificate } from '../dist/swarm/client.js';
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
  const nodeId = await worker.join({ JoinToken: token, RemoteAddrs: [address], AdvertiseAddr: address });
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
  const renewed = await renewWorkerCertificate(identity);
  await worker.updateWorkerIdentity(renewed.certificate, renewed.privateKey);
  assert.equal((await worker.workerControlConfiguration()).nodeId, nodeId);
  assert.notEqual((await worker.workerControlConfiguration()).privateKey, identity.privateKey);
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
});
