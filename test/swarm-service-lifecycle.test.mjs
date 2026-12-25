import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createEngineRequestHandler } from '../dist/daemon/routes.js';
import { SwarmTaskRunner } from '../dist/daemon/swarm-task-runner.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

test('Manager starts, replaces and removes tasks on a dual-stack service network', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-service-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const network = {
    Id: 'net-id', Name: 'app-net', Scope: 'swarm', Driver: 'overlay',
    IPAM: { Config: [{ Subnet: '172.28.62.0/24', Gateway: '172.28.62.1' },
      { Subnet: 'fd42:62::/64', Gateway: 'fd42:62::1' }] },
  };
  const networks = new Map([
    [network.Id, network], ['local', { Id: 'local', Name: 'local', Scope: 'local', Driver: 'bridge' }],
    ['other', { Id: 'other', Name: 'other', Scope: 'swarm', Driver: 'macvlan' }],
    ['incomplete', { Scope: 'swarm', Driver: 'overlay' }],
  ]);
  const events = new EngineEventBus();
  const created = new Map();
  const calls = [];
  let sequence = 0;
  const containers = {
    events, containers: { dataRoot: root },
    async inspectNetwork(id) {
      if (!networks.has(id)) {throw new ImageEngineError(404, 'network missing');}
      return networks.get(id);
    },
    async listNetworks() {return [...networks.values()];},
    async networkOccupiedAddresses() {return ['172.28.62.2'];},
    async updateSwarmNetworkDnsRecords(records) {calls.push(['dns', records]);},
    async updateSwarmNetworkReservations(id, addresses) {calls.push(['reserved', id, addresses]);},
    async updateSwarmNetworkRoutingTargets(id, targets) {calls.push(['routes', id, targets]);},
    async refreshSwarmNetworkRoutes() {calls.push(['refresh']);},
    async create(value) {
      const id = 'container-' + ++sequence;
      created.set(id, value);
      return { Id: id, Warnings: [] };
    },
    async start(id) {calls.push(['start', id]);},
    async inspect(id) {
      const value = created.get(id);
      if (!value) {throw new ImageEngineError(404, 'container missing');}
      const address = value.NetworkingConfig.EndpointsConfig['app-net'].IPAMConfig;
      return { State: { Running: true, Pid: 100 }, NetworkSettings: { Networks: {
        'app-net': { NetworkID: network.Id, IPAddress: address.IPv4Address, IPPrefixLen: 24,
          GlobalIPv6Address: address.IPv6Address, GlobalIPv6PrefixLen: 64 },
      } } };
    },
    async list() {return [...created].map(([Id, { Labels }]) => ({ Id, Labels }));},
    async stop(id) {calls.push(['stop', id]);},
    async remove(id) {calls.push(['remove', id]); created.delete(id);},
  };
  const images = { async find() {return {}; } };
  const plugins = { async releaseSwarmTask() {}, async releaseStaleSwarmTasks() {} };
  const runner = new SwarmTaskRunner({ config, images, containers, swarm, plugins });
  runner.start();
  t.after(() => runner.stop());
  const running = async (count) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const tasks = (await swarm.listTasks({ 'desired-state': ['running'] })).filter((task) => task.Status.State === 'running');
      if (tasks.length === count && created.size >= count) {return tasks;}
      await delay(20);
    }
    return assert.fail('Timed out waiting for ' + count + ' tasks: ' + JSON.stringify(await swarm.listTasks({})));
  };
  const server = createServer(createEngineRequestHandler(config, {}, images, containers, swarm, {}, {}, plugins, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1.57';
  const api = async (method, path, body, status) => {
    const response = await fetch(base + path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(result));
    return result;
  };
  const spec = { Name: 'app', TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=prod'] } },
    Networks: [{ Target: network.Id, Aliases: ['web', 'app'] }], Mode: { Replicated: { Replicas: 1 } } };

  for (const [attachments, status, message] of [
    [[{ Target: 'local' }], 501, /swarm scope/],
    [[{ Target: 'other' }], 501, /unavailable network driver/],
    [[{ Target: 'incomplete' }], 500, /incomplete network/],
    [[{ Target: network.Id, DriverOpts: { option: 'value' } }], 501, /driver options/],
    [[{ Target: network.Id }, { Target: network.Id }], 400, /same network/],
    [[{ Target: network.Id, Aliases: [1] }], 400, /Aliases/],
  ]) {
    const error = await api('POST', '/services/create', { ...spec, Networks: attachments }, status);
    assert.match(error.message, message);
  }
  assert.deepEqual(await api('GET', '/services', undefined, 200), []);

  const { ID } = await api('POST', '/services/create', spec, 201);
  const [task] = await running(1);
  const service = await api('GET', '/services/' + ID, undefined, 200);
  assert.equal(service.Endpoint.VirtualIPs.length, 2);
  const container = created.get('container-1');
  assert.deepEqual(container.NetworkingConfig.EndpointsConfig['app-net'].Aliases, ['app', 'web']);
  assert.notEqual(container.NetworkingConfig.EndpointsConfig['app-net'].IPAMConfig.IPv4Address, '172.28.62.2');
  assert.equal(task.NetworksAttachments[0].Addresses.length, 2);
  assert.ok(calls.some(([action, , values]) => action === 'routes' && values.length > 0));

  await api('POST', '/services/' + ID + '/update?version=' + service.Version.Index,
    { ...spec, TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=updated'] } },
      Mode: { Replicated: { Replicas: 2 } } }, 200);
  const updated = async () => [...created.values()].filter(({ Env }) => Env[0] === 'MODE=updated').length;
  for (let attempt = 0; attempt < 400 && await updated() < 2; attempt += 1) {await delay(20);}
  const tasks = await running(2);
  assert.ok(tasks.every((item) => item.Spec.ContainerSpec.Env[0] === 'MODE=updated'));
  assert.equal(created.size, 3);
  assert.equal(new Set(calls.filter(([action]) => action === 'stop').map(([, id]) => id)).size, 1);
  // Each task has an address of its own, also while the older one stops.
  const addresses = [...created.values()].map((value) => value.NetworkingConfig.EndpointsConfig['app-net'].IPAMConfig.IPv4Address);
  assert.equal(new Set(addresses).size, 2);
  await api('DELETE', '/services/' + ID, undefined, 200);
  await running(0);
  for (let attempt = 0; attempt < 400 && created.size > 0; attempt += 1) {await delay(20);}
  assert.equal(created.size, 0);
  assert.ok(calls.some(([action, id]) => action === 'remove' && id === 'container-1'));
  assert.deepEqual(await swarm.listServices({}, false), []);
});
