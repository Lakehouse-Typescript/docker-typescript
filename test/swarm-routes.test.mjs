import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createEngineRequestHandler } from '../dist/daemon/routes.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

test('Service creation cleans up when its network cannot be resolved', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const events = new EngineEventBus();
  const containers = {
    events,
    async inspectNetwork() {throw new ImageEngineError(404, 'network missing');},
    async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {},
  };
  const server = createServer(createEngineRequestHandler(config, {}, {}, containers, swarm, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const spec = {
    Name: 'app',
    TaskTemplate: { ContainerSpec: { Image: 'example:latest' } },
    Mode: { Replicated: { Replicas: 0 } },
  };
  const create = (network) => fetch(base + '/v1.57/services/create', {
    method: 'POST', body: JSON.stringify({ ...spec, Networks: [{ Target: network }] }),
  });

  const missing = await create('missing');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { message: 'network missing' });
  assert.deepEqual(await (await fetch(base + '/services')).json(), []);
  assert.equal(events.since(0).length, 0);

  const valid = await create('host');
  assert.equal(valid.status, 201);
  const { ID } = await valid.json();
  assert.ok(ID);
  assert.equal(events.since(0)[0].Action, 'create');
  const original = await (await fetch(base + '/services/' + ID)).json();
  assert.equal(original.Spec.Name, 'app');
  const update = (version, body, suffix = '') => fetch(base + '/services/' + ID + '/update?version=' + version + suffix, {
    method: 'POST', body: JSON.stringify(body),
  });
  const rejected = await update(original.Version.Index, { ...spec, Networks: [{ Target: 'missing' }] });
  assert.equal(rejected.status, 404);
  assert.deepEqual(await (await fetch(base + '/services/' + ID)).json(), original);
  const changed = await update(original.Version.Index, { ...spec, Labels: { updated: 'yes' }, Networks: [{ Target: 'host' }] });
  assert.equal(changed.status, 200);
  const updated = await (await fetch(base + '/services/' + ID)).json();
  assert.deepEqual(updated.Spec.Labels, { updated: 'yes' });
  assert.deepEqual(updated.PreviousSpec, original.Spec);
  assert.equal((await update(updated.Version.Index, { ...spec, Name: 'renamed' })).status, 501);
  assert.equal((await update(updated.Version.Index, {}, '&rollback=previous')).status, 200);
  const rolledBack = await (await fetch(base + '/services/' + ID)).json();
  assert.deepEqual(rolledBack.Spec, original.Spec);
  assert.equal(rolledBack.UpdateStatus.State, 'rollback_started');
  assert.equal((await fetch(base + '/services/' + ID, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await (await fetch(base + '/services')).json(), []);
});

test('Swarm API manages resources, nodes, task status and service logs', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const events = new EngineEventBus();
  const states = new Map([
    ['container-a', { Running: true, Pid: 101 }],
    ['container-b', { Running: true, Pid: 102 }],
  ]);
  const removed = [];
  const controls = [];
  const containers = {
    events,
    async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {},
    async inspect(id) {
      if (!states.has(id)) {throw new ImageEngineError(404, 'container missing');}
      return { State: states.get(id) };
    },
    async *streamLogs(id, _query, signal) {
      if (!states.has(id)) {throw new ImageEngineError(404, 'container missing');}
      if (!signal.aborted) {yield Buffer.from(id + ':first\n');}
      if (!signal.aborted) {yield Buffer.from(id + ':second\n');}
    },
    async list() {
      return [...states.keys()].map((Id) => ({ Id, Labels: { 'com.docker.swarm.node.id': nodeId, 'com.docker.swarm.task.id': 'task-' + Id } }))
        .concat({ Id: 'other', Labels: {} });
    },
    async stop(id) {removed.push('stop:' + id);},
    async remove(id) {removed.push('remove:' + id);},
  };
  const control = {
    async refreshNetworkPeers() {controls.push('refresh');},
    async stop() {controls.push('stop');},
  };
  const worker = { refresh() {controls.push('worker');}, async leave() {controls.push('left');} };
  const plugins = { async releaseSwarmTask() {}, async releaseStaleSwarmTasks() {} };
  const server = createServer(createEngineRequestHandler(config, {}, {}, containers, swarm, control, worker, plugins, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1.57';
  const api = (method, path, body) => fetch(base + path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = async (method, path, body, status = 200) => {
    const response = await api(method, path, body);
    assert.equal(response.status, status, method + ' ' + path + ': ' + await response.clone().text());
    return response.json();
  };
  const filters = (value) => '?filters=' + encodeURIComponent(JSON.stringify(value));

  const cluster = await json('GET', '/swarm');
  const key = await json('GET', '/swarm/unlockkey');
  assert.ok(key.UnlockKey);
  await json('POST', '/swarm/update?version=bad', cluster.Spec, 400);
  await json('POST', '/swarm/update?version=0', cluster.Spec, 409);
  await json('POST', '/swarm/update?version=' + cluster.Version.Index + '&rotateManagerUnlockKey=1', cluster.Spec);
  assert.notEqual((await json('GET', '/swarm/unlockkey')).UnlockKey, key.UnlockKey);
  await json('POST', '/swarm/unlock', {}, 400);
  await json('POST', '/swarm/unlock', key, 409);

  const node = await json('GET', '/nodes/' + nodeId);
  await json('POST', '/nodes/' + nodeId + '/update?version=' + node.Version.Index, { Labels: { zone: 'west' } });
  assert.deepEqual((await json('GET', '/nodes' + filters({ 'node.label': ['zone=west'] }))).map((item) => item.ID), [nodeId]);
  await json('GET', '/nodes/missing', undefined, 404);
  await json('GET', '/nodes' + filters({ role: ['invalid'] }), undefined, 400);
  await json('DELETE', '/nodes/' + nodeId + '?force=1', undefined, 400);
  assert.deepEqual(controls, ['refresh']);

  const data = Buffer.from('sample').toString('base64');
  const secret = await json('POST', '/secrets/create', { Name: 'token', Data: data, Labels: { env: 'dev' } }, 201);
  const configuration = await json('POST', '/configs/create', { Name: 'settings', Data: data }, 201);
  const secretInfo = await json('GET', '/secrets/' + secret.Id);
  const configInfo = await json('GET', '/configs/' + configuration.Id);
  assert.equal(secretInfo.Spec.Data, undefined);
  assert.equal(configInfo.Spec.Data, data);
  await json('POST', '/secrets/' + secret.Id + '/update?version=' + secretInfo.Version.Index, { Labels: { env: 'prod' } });
  await json('POST', '/configs/' + configuration.Id + '/update?version=' + configInfo.Version.Index, { Labels: { env: 'prod' } });
  assert.equal((await json('GET', '/secrets' + filters({ label: ['env=prod'] }))).length, 1);
  assert.equal((await json('GET', '/configs' + filters({ label: ['env=prod'] }))).length, 1);
  await json('POST', '/secrets/' + secret.Id + '/update?version=0', {}, 409);
  await json('POST', '/configs/' + configuration.Id + '/update', {}, 400);
  assert.equal((await api('DELETE', '/secrets/' + secret.Id)).status, 204);
  assert.equal((await api('DELETE', '/configs/' + configuration.Id)).status, 204);
  await json('GET', '/secrets/' + secret.Id, undefined, 404);
  await json('GET', '/configs/' + configuration.Id, undefined, 404);

  const spec = {
    Name: 'app',
    TaskTemplate: { ContainerSpec: { Image: 'example:latest' } },
    Networks: [{ Target: 'host' }],
    Mode: { Replicated: { Replicas: 0 } },
  };
  const service = await json('POST', '/services/create', spec, 201);
  const current = await swarm.inspectService(service.ID);
  await swarm.updateService(service.ID, current.Version.Index, { ...spec, Mode: { Replicated: { Replicas: 2 } } }, false);
  const tasks = await swarm.scheduleService(service.ID);
  assert.equal(tasks.length, 2);
  for (const [index, task] of tasks.entries()) {
    await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started', containerId: index ? 'container-b' : 'container-a' }, nodeId);
  }
  assert.equal((await json('GET', '/services?status=1'))[0].ServiceStatus.RunningTasks, 2);
  assert.equal((await json('GET', '/tasks' + filters({ service: [service.ID] }))).length, 2);
  assert.equal((await json('GET', '/tasks/' + tasks[0].ID)).Status.State, 'running');
  const logs = async (path) => (await (await api('GET', path)).text()).trim().split('\n').sort();
  assert.deepEqual(await logs('/services/app/logs?stdout=1'), ['container-a:first', 'container-a:second', 'container-b:first', 'container-b:second']);
  assert.deepEqual(await logs('/tasks/' + tasks[0].ID + '/logs?stdout=1'), ['container-a:first', 'container-a:second']);
  states.delete('container-b');
  assert.deepEqual(await logs('/services/' + service.ID + '/logs?stdout=1'), ['container-a:first', 'container-a:second']);
  assert.match((await json('GET', '/services/' + service.ID + '/logs', undefined, 400)).message, /at least one of 'stdout' or 'stderr'/);
  await json('GET', '/services/' + service.ID + '/logs?stdout=1&tail=few', undefined, 400);
  await json('DELETE', '/services/' + service.ID);
  await json('GET', '/services/' + service.ID, undefined, 404);
  // The tasks stay until their containers have stopped.
  assert.deepEqual((await json('GET', '/tasks')).map((task) => task.DesiredState), ['remove', 'remove']);
  await json('GET', '/tasks/missing/logs', undefined, 404);
  await json('GET', '/services/missing/logs', undefined, 404);
  await json('POST', '/swarm/leave', undefined, 503);
  await json('POST', '/swarm/leave?force=1');
  assert.deepEqual(controls, ['refresh', 'left', 'stop']);
  assert.deepEqual(removed, ['stop:container-a', 'remove:container-a']);
});
