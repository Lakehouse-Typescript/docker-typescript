import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-swarm-network-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  return { root, swarm, nodeId };
}

const network = { Id: 'network-id', Name: 'app-net', Scope: 'swarm', Driver: 'overlay', IPAM: { Config: [
  { Subnet: '172.28.60.0/24', Gateway: '172.28.60.1', AuxiliaryAddresses: { reserved: '172.28.60.2' } },
  { Subnet: 'fd42:60::/64', Gateway: 'fd42:60::1' },
] } };

function service(name, endpoint = {}) {
  return { Name: name, TaskTemplate: { ContainerSpec: { Image: 'example:latest' } },
    Networks: [{ Target: network.Id, Aliases: ['alias'] }], Mode: { Replicated: { Replicas: 2 } }, EndpointSpec: endpoint };
}

test('Swarm reserves distinct dual-stack addresses and publishes service DNS and routes', async (t) => {
  const { swarm, nodeId } = await fixture(t);
  const { ID } = await swarm.createService(service('web', { Mode: 'vip', Ports: [{ TargetPort: 8080, PublishedPort: 18080, Protocol: 'tcp' }] }));
  const vip = await swarm.reserveServiceNetworkVirtualIPs(ID, [network], { [network.Id]: ['172.28.60.3'] });
  assert.equal(vip[network.Id].IPv4Address, '172.28.60.4');
  assert.equal(vip[network.Id].IPv6PrefixLength, 64);
  assert.deepEqual(await swarm.reserveServiceNetworkVirtualIPs(ID, [network]), vip);
  const tasks = await swarm.scheduleService(ID);
  const reservations = [];
  for (const task of tasks) {
    const reserved = await swarm.reserveTaskNetworkAddresses(task.ID, [network]);
    reservations.push(reserved[network.Id]);
    assert.deepEqual(await swarm.reserveTaskNetworkAddresses(task.ID, [network]), reserved);
    const addresses = [reserved[network.Id].IPv4Address + '/24', reserved[network.Id].IPv6Address + '/64'];
    await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started', containerId: 'container-' + task.ID,
      networksAttachments: [{ Network: { ID: network.Id, Name: network.Name }, Addresses: addresses }] }, nodeId);
  }
  assert.equal(new Set([vip[network.Id].IPv4Address, ...reservations.map((r) => r.IPv4Address)]).size, 3);
  assert.equal(new Set([vip[network.Id].IPv6Address, ...reservations.map((r) => r.IPv6Address)]).size, 3);
  const occupied = await swarm.dispatcherNetworkReservations();
  assert.ok(occupied[network.Id].includes(vip[network.Id].IPv4Address));
  const records = await swarm.dispatcherNetworkDnsRecords();
  assert.deepEqual(records.find((r) => r.name === 'web').ipv4, [vip[network.Id].IPv4Address]);
  assert.equal(records.find((r) => r.name === 'tasks.web').ipv4.length, 2);
  assert.deepEqual(records.find((r) => r.name === 'alias').ipv6, [vip[network.Id].IPv6Address]);
  const targets = (await swarm.dispatcherNetworkRoutingTargets())[network.Id];
  assert.ok(targets.some((r) => r.virtualIP === vip[network.Id].IPv4Address && r.backends.length === 2));
  assert.ok(targets.some((r) => r.publishedPort === 18080 && r.targetPort === 8080 && r.protocol === 'tcp'));
});

test('DNS round-robin services skip VIPs and published ports remain unique', async (t) => {
  const { swarm } = await fixture(t);
  const spec = service('direct', { Mode: 'dnsrr' });
  const { ID } = await swarm.createService(spec);
  assert.deepEqual(await swarm.reserveServiceNetworkVirtualIPs(ID, [network]), {});
  const port = { TargetPort: 80, PublishedPort: 18081, Protocol: 'tcp' };
  await swarm.createService(service('first', { Ports: [port] }));
  await assert.rejects(swarm.createService(service('duplicate', { Ports: [port] })), { statusCode: 409 });
  const dynamic = await swarm.createService(service('dynamic', { Ports: [{ TargetPort: 81 }] }));
  const inspected = await swarm.inspectService(dynamic.ID);
  assert.ok(inspected.Endpoint.Ports[0].PublishedPort >= 30000);
  await assert.rejects(swarm.reserveServiceNetworkVirtualIPs(dynamic.ID, [{ ...network, IPAM: { Config: [{ Subnet: '172.28.60.0/0' }] } }]),
    { statusCode: 400 });
});

test('Reservations remain stable across multiple pools and move when a live address conflicts', async (t) => {
  const { root, swarm, nodeId } = await fixture(t);
  const { ID: first } = await swarm.createService(service('first'));
  const { ID: second } = await swarm.createService(service('second'));
  const multi = { ...network, ID: network.Id, Id: undefined, IPAM: { Config: [
    ...network.IPAM.Config,
    { Subnet: '172.28.61.0/29', Gateway: '172.28.61.1', IPRange: '172.28.61.4/30' },
    { Subnet: 'fd42:61:0:0:0:0:0:0/124', Gateway: 'fd42:61::1' },
  ] } };
  const ignored = [{ ...network, Scope: 'local' }, { ...network, Driver: 'host' },
    { Scope: 'swarm', Driver: 'overlay', IPAM: {} }];
  assert.deepEqual(await swarm.reserveServiceNetworkVirtualIPs(first, ignored), {});
  const firstVIP = (await swarm.reserveServiceNetworkVirtualIPs(first, [multi]))[network.Id];
  const secondVIP = (await swarm.reserveServiceNetworkVirtualIPs(second, [multi]))[network.Id];
  assert.notEqual(firstVIP.IPv4Address, secondVIP.IPv4Address);
  assert.notEqual(firstVIP.IPv6Address, secondVIP.IPv6Address);
  const [task] = await swarm.scheduleService(first);
  const reservation = (await swarm.reserveTaskNetworkAddresses(task.ID, [multi]))[network.Id];
  assert.equal(reservation.IPv4Addresses.length, 2);
  assert.equal(reservation.IPv6Addresses.length, 2);
  assert.match(reservation.IPv4Addresses[1], /^172\.28\.61\.[4-6]$/);
  assert.deepEqual((await swarm.reserveTaskNetworkAddresses(task.ID, [multi], {
    [network.Id]: [...reservation.IPv4Addresses, ...reservation.IPv6Addresses],
  }))[network.Id], reservation);
  await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started', networksAttachments: [{
    Network: { Id: network.Id, Spec: { Annotations: { Name: network.Name } } },
    Addresses: [firstVIP.IPv4Address + '/24', firstVIP.IPv6Address + '/64', 'invalid'],
  }] }, nodeId);
  const moved = (await swarm.reserveServiceNetworkVirtualIPs(first, [multi]))[network.Id];
  assert.notEqual(moved.IPv4Address, firstVIP.IPv4Address);
  assert.notEqual(moved.IPv6Address, firstVIP.IPv6Address);
  assert.deepEqual((await swarm.reserveServiceNetworkVirtualIPs(second, [multi]))[network.Id], secondVIP);
  const occupied = (await swarm.dispatcherNetworkReservations())[network.Id];
  assert.ok(occupied.includes(moved.IPv4Address));
  assert.ok(occupied.includes(reservation.IPv4Addresses[1]));
  assert.ok(occupied.includes(reservation.IPv6Addresses[1]));
  const currentReservation = (await swarm.reserveTaskNetworkAddresses(task.ID, [multi]))[network.Id];
  assert.equal(currentReservation.IPv4Address, firstVIP.IPv4Address);
  assert.equal(currentReservation.IPv6Address, firstVIP.IPv6Address);
  const restarted = new SwarmEngine(root, defaultEngineConfig());
  await restarted.initialize();
  assert.deepEqual((await restarted.reserveTaskNetworkAddresses(task.ID, [multi]))[network.Id], currentReservation);
  assert.deepEqual((await restarted.reserveServiceNetworkVirtualIPs(first, [multi]))[network.Id], moved);
  assert.deepEqual(await swarm.reserveServiceNetworkVirtualIPs(first, []), {});
  assert.deepEqual(await swarm.reserveTaskNetworkAddresses(task.ID, []), {});
});

test('Network reservations report exhausted address pools', async (t) => {
  const { swarm } = await fixture(t);
  const { ID } = await swarm.createService(service('small'));
  const [task] = await swarm.scheduleService(ID);
  const small = (subnet, gateway) => ({ ...network, IPAM: { Config: [{ Subnet: subnet, Gateway: gateway }] } });
  await assert.rejects(swarm.reserveTaskNetworkAddresses(task.ID, [small('172.28.62.0/30', '172.28.62.1')],
    { [network.Id]: ['172.28.62.2'] }), { statusCode: 507 });
  await assert.rejects(swarm.reserveServiceNetworkVirtualIPs(ID, [small('fd42:62::/127', 'fd42:62::')],
    { [network.Id]: ['fd42:62::1'] }), { statusCode: 507 });
  const reserved = await swarm.reserveTaskNetworkAddresses(task.ID, [small('172.28.62.0/30', '172.28.62.1')]);
  assert.equal(reserved[network.Id].IPv4Address, '172.28.62.2');
});

test('Swarm network pools validate prefix boundaries and normalize mapped IPv6 addresses', async (t) => {
  const { swarm } = await fixture(t);
  const { ID } = await swarm.createService(service('prefixes'));
  const withPool = (subnet, extra = {}, id = network.Id) => ({ ...network, Id: id, IPAM: { Config: [{ Subnet: subnet, ...extra }] } });

  const ipv4Boundary = await swarm.reserveServiceNetworkVirtualIPs(ID, [withPool('172.28.63.0/31')]);
  assert.equal(ipv4Boundary[network.Id].IPv4PrefixLength, 31);
  await assert.rejects(swarm.reserveServiceNetworkVirtualIPs(ID, [withPool('fd42:63::/128')]), { statusCode: 400 });
  await assert.rejects(swarm.reserveServiceNetworkVirtualIPs(ID, [withPool('fd42:64::/64', {
    IPRange: 'fd42:64::/129',
  })]), { statusCode: 400 });

  const mapped = withPool('fd42:65::/64', { Gateway: '::ffff:192.0.2.1',
    AuxiliaryAddresses: { first: '::ffff:192.0.2.2' } });
  const mappedResult = await swarm.reserveServiceNetworkVirtualIPs(ID, [mapped]);
  assert.equal(mappedResult[network.Id].IPv6Address, 'fd42:65::1');

  const fullGroups = withPool('2001:db8:1:2:3:4:5:6/127', {}, 'full-groups-network');
  const fullResult = await swarm.reserveServiceNetworkVirtualIPs(ID, [fullGroups]);
  assert.equal(fullResult[fullGroups.Id].IPv6Address, '2001:db8:1:2:3:4:5:6');
});

test('Task address reservations validate previous addresses against narrow pools', async (t) => {
  const { swarm } = await fixture(t);
  const { ID } = await swarm.createService(service('narrow-pools'));
  const [task] = await swarm.scheduleService(ID);
  const state = swarm.unlockedState;
  state.tasks.find((candidate) => candidate.id === task.ID).networkReservations = {
    'narrow-v4': { IPv4Address: '172.28.63.1', IPv4Addresses: ['172.28.63.1'] },
    'narrow-v6': { IPv6Address: 'fd42:66::1', IPv6Addresses: ['fd42:66::1'] },
  };
  const networks = [
    { Id: 'narrow-v4', Name: 'narrow-v4', Scope: 'swarm', Driver: 'overlay',
      IPAM: { Config: [{ Subnet: '172.28.63.0/31' }] } },
    { Id: 'narrow-v6', Name: 'narrow-v6', Scope: 'swarm', Driver: 'overlay',
      IPAM: { Config: [{ Subnet: 'fd42:66::1/128' }] } },
  ];
  const reserved = await swarm.reserveTaskNetworkAddresses(task.ID, networks);
  assert.equal(reserved['narrow-v4'].IPv4Address, '172.28.63.0');
  assert.equal(reserved['narrow-v6'].IPv6Address, 'fd42:66::1');
});

test('Swarm reservations ignore malformed pool and attachment entries and reject invalid IPv6 gateways', async (t) => {
  const { swarm, nodeId } = await fixture(t);
  const { ID } = await swarm.createService(service('malformed-network-data'));
  const [task] = await swarm.scheduleService(ID);
  await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started', networksAttachments: [{
    Network: { ID: 'mixed-pool' },
    Addresses: [null, 7, '172.28.70.9/24', 'not-an-address'],
  }] }, nodeId);

  const mixed = { Id: 'mixed-pool', Name: 'mixed-pool', Scope: 'swarm', Driver: 'overlay', IPAM: { Config: [
    null, 'invalid', {}, { Subnet: 'not-a-cidr' }, { Subnet: '172.28.70.0/24', Gateway: '172.28.70.1' },
  ] } };
  const reserved = await swarm.reserveTaskNetworkAddresses(task.ID, [mixed]);
  assert.equal(reserved['mixed-pool'].IPv4Address, '172.28.70.9');

  const invalidGateway = { Id: 'invalid-v6-gateway', Name: 'invalid-v6-gateway', Scope: 'swarm', Driver: 'overlay',
    IPAM: { Config: [{ Subnet: 'fd42:70::/64', Gateway: 'not-an-ipv6-address' }] } };
  await assert.rejects(swarm.reserveServiceNetworkVirtualIPs(ID, [invalidGateway]), { statusCode: 400 });
});

test('Swarm DNS records skip stale services and malformed network aliases', async (t) => {
  const { root, swarm, nodeId } = await fixture(t);
  const { ID: webId } = await swarm.createService(service('web'));
  const { ID: directId } = await swarm.createService(service('direct', { Mode: 'dnsrr' }));
  const [task] = await swarm.scheduleService(webId);
  await swarm.updateTaskRuntime(task.ID, { state: 'running', message: 'started', networksAttachments: [{
    Network: { ID: network.Id, Name: network.Name }, Addresses: ['172.28.60.20/24', 'invalid'],
  }] }, nodeId);

  await swarm.inspect();
  const state = swarm.unlockedState;
  const web = state.services.find((item) => item.id === webId);
  web.networkVirtualIPs = {
    [network.Id]: { IPv4Address: '172.28.60.21', IPv6Address: ' ' },
    '': { IPv4Address: '192.0.2.10' },
  };
  const direct = state.services.find((item) => item.id === directId);
  direct.networkVirtualIPs = { [network.Id]: { IPv4Address: '172.28.60.99' } };
  const running = state.tasks.find((item) => item.id === task.ID);
  running.spec.Networks = [null,
    { Target: 'other-network', Aliases: ['ignored'] },
    { Target: network.Id, Aliases: [null, 'api', 'web.local.'] },
  ];
  state.tasks.push({ ...running, id: 'task-with-missing-service', serviceId: 'removed-service' });

  const records = await swarm.dispatcherNetworkDnsRecords();
  assert.deepEqual(records.find((item) => item.name === 'web').ipv4, ['172.28.60.21']);
  assert.deepEqual(records.find((item) => item.name === 'api').ipv4, ['172.28.60.21']);
  assert.deepEqual(records.find((item) => item.name === 'web.local').ipv4, ['172.28.60.21']);
  assert.deepEqual(records.find((item) => item.name === 'tasks.web').ipv4, ['172.28.60.20']);
  assert.equal(records.some((item) => item.name === 'direct'), false);
  assert.equal(records.some((item) => item.name === 'ignored'), false);
});

test('Swarm preserves persisted network state when invalid reservations prevent recovery', async (t) => {
  const { root, swarm } = await fixture(t);
  const { ID } = await swarm.createService(service('web'));
  await swarm.reserveServiceNetworkVirtualIPs(ID, [network]);
  const [task] = await swarm.scheduleService(ID);
  await swarm.reserveTaskNetworkAddresses(task.ID, [network]);
  const path = join(root, 'swarm', 'state.json');
  const original = await readFile(path, 'utf8');
  const changes = [
    (state) => {state.services[0].networkVirtualIPs[network.Id].IPv4Address = 'invalid';},
    (state) => {state.services[0].networkVirtualIPs[network.Id].IPv6Address = 'invalid';},
    (state) => {state.services[0].networkVirtualIPs[network.Id].IPv4PrefixLength = 32;},
    (state) => {state.services[0].networkVirtualIPs[network.Id].IPv6PrefixLength = 128;},
    (state) => {state.tasks[0].networkReservations[network.Id].IPv4Addresses = ['invalid'];},
    (state) => {state.tasks[0].networkReservations[network.Id].IPv6Addresses = ['invalid'];},
  ];
  for (const change of changes) {
    const state = JSON.parse(original);
    change(state);
    const contents = JSON.stringify(state);
    await writeFile(path, contents);
    await assert.rejects(new SwarmEngine(root, defaultEngineConfig()).initialize(), { statusCode: 500 });
    assert.equal(await readFile(path, 'utf8'), contents);
  }
  await writeFile(path, original);
});
