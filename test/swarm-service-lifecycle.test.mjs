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
    async stop(id) {calls.push(['stop', id]);},
    async remove(id) {calls.push(['remove', id]); created.delete(id);},
  };
  const server = createServer(createEngineRequestHandler(config, {}, { async find() {return {}; } },
    containers, swarm, {}, {}, {}, {}));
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
  const service = await api('GET', '/services/' + ID, undefined, 200);
  assert.equal(service.Endpoint.VirtualIPs.length, 2);
  const [task] = await swarm.listTasks({ service: [ID] });
  assert.equal(task.Status.State, 'running');
  const container = created.get('container-1');
  assert.deepEqual(container.NetworkingConfig.EndpointsConfig['app-net'].Aliases, ['app', 'web']);
  assert.notEqual(container.NetworkingConfig.EndpointsConfig['app-net'].IPAMConfig.IPv4Address, '172.28.62.2');
  assert.equal(task.NetworksAttachments[0].Addresses.length, 2);
  assert.ok(calls.some(([action, , values]) => action === 'routes' && values.length > 0));

  await api('POST', '/services/' + ID + '/update?version=' + service.Version.Index,
    { ...spec, TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=updated'] } },
      Mode: { Replicated: { Replicas: 2 } } }, 200);
  const tasks = (await swarm.listTasks({ service: [ID] })).filter((item) => item.DesiredState === 'running');
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((item) => item.Status.State === 'running'));
  assert.deepEqual(created.get('container-2').Env, ['MODE=updated']);
  assert.equal(created.size, 2);
  await api('DELETE', '/services/' + ID, undefined, 200);
  assert.equal(created.size, 0);
  assert.ok(calls.some(([action, id]) => action === 'remove' && id === 'container-1'));
  assert.deepEqual(await swarm.listServices({}, false), []);
});
