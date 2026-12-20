import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { NetworkManager, parseEndpointLink } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-manager-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  return { networks, store };
}

test('Network configuration inheritance preserves IPAM, labels and options', async (t) => {
  const { networks } = await fixture(t);
  const config = await networks.createNetwork({ Name: 'settings', ConfigOnly: true, EnableIPv6: true,
    Labels: { team: 'storage' }, Options: { 'example.option': 'value' },
    IPAM: { Config: [{ Subnet: '172.28.40.0/24', IPRange: '172.28.40.128/25', AuxiliaryAddresses: { reserved: '172.28.40.2' } },
      { Subnet: 'fd42:1234:40::/64', Gateway: 'fd42:1234:40::1' }] } });
  const created = await networks.createNetwork({ Name: 'app', ConfigFrom: { Network: 'settings' } });
  const inspected = await networks.inspectNetwork(created.Id.slice(0, 12));
  assert.equal(inspected.Name, 'app');
  assert.equal(inspected.EnableIPv6, true);
  assert.deepEqual(inspected.ConfigFrom, { Network: 'settings' });
  assert.deepEqual(inspected.Labels, { team: 'storage' });
  assert.equal(inspected.Options['example.option'], 'value');
  assert.equal(inspected.IPAM.Config[0].Gateway, '172.28.40.1');
  assert.equal(inspected.IPAM.Config[0].IPRange, '172.28.40.128/25');
  assert.equal(await networks.networkInUse(config.Id), true);
  assert.equal(await networks.usesDriver('bridge'), true);
  assert.ok((await networks.listNetworks()).some((network) => network.Id === created.Id));
  await assert.rejects(networks.removeNetwork(config.Id), { statusCode: 409 });
  await assert.rejects(networks.allocateEndpoint(config.Id, 'eth0', {}), { statusCode: 403 });
});

test('IPAM allocates dual-stack addresses, honors reservations and releases leases', async (t) => {
  const { networks } = await fixture(t);
  const { Id } = await networks.createNetwork({ Name: 'dual', EnableIPv6: true, IPAM: { Config: [
    { Subnet: '172.28.41.0/24', Gateway: '172.28.41.1', AuxiliaryAddresses: { router: '172.28.41.2' } },
    { Subnet: 'fd42:1234:41::/64', Gateway: 'fd42:1234:41::1' },
  ] } });
  const first = await networks.allocateEndpoint(Id, 'eth0', { Aliases: ['web'], Links: ['db:database'], GwPriority: 7,
    MacAddress: '02:42:ac:1c:29:14', IPAMConfig: { IPv4Address: '172.28.41.20', IPv6Address: 'fd42:1234:41::20' } });
  assert.equal(first.ipAddress, '172.28.41.20');
  assert.equal(first.ipv6Address, 'fd42:1234:41::20');
  assert.deepEqual(first.aliases, ['web']);
  assert.deepEqual(first.links, ['db:database']);
  assert.equal(first.gatewayPriority, 7);
  assert.equal(first.macAddress, '02:42:ac:1c:29:14');
  await assert.rejects(networks.allocateEndpoint(Id, 'eth1', { IPAMConfig: { IPv4Address: first.ipAddress } }), { statusCode: 409 });
  await assert.rejects(networks.allocateEndpoint(Id, 'eth1', { IPAMConfig: { IPv4Address: '172.28.41.2' } }), { statusCode: 400 });
  const second = await networks.allocateEndpoint(Id, 'eth1', {}, {}, {}, {},
    { IPv4Address: '172.28.41.30', IPv6Address: 'fd42:1234:41::30' });
  assert.equal(second.ipAddress, '172.28.41.30');
  assert.equal(second.ipv6Address, 'fd42:1234:41::30');
  assert.ok((await networks.occupiedAddresses(Id)).includes(first.ipAddress));
  await networks.releaseEndpoint(first);
  const reused = await networks.allocateEndpoint(Id, 'eth0', { IPAMConfig: { IPv4Address: first.ipAddress, IPv6Address: first.ipv6Address } });
  assert.equal(reused.ipAddress, first.ipAddress);
  await networks.releaseEndpoint(reused);
  await networks.releaseEndpoint(second);
  assert.deepEqual(new Set(await networks.occupiedAddresses(Id)), new Set(['172.28.41.1', '172.28.41.2', 'fd42:1234:41::1']));
});

test('Multiple network endpoints are ordered by gateway priority and released together', async (t) => {
  const { networks } = await fixture(t);
  const a = await networks.createNetwork({ Name: 'alpha', IPAM: { Config: [{ Subnet: '172.28.42.0/24' }] } });
  const b = await networks.createNetwork({ Name: 'beta', Internal: true, IPAM: { Config: [{ Subnet: '172.28.43.0/24' }] } });
  const network = await networks.allocate('container', { ExposedPorts: { '80/tcp': {}, '53/udp': {} } },
    { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] }, PublishAllPorts: true },
    { EndpointsConfig: { alpha: { GwPriority: 1 }, beta: { GwPriority: 2, Aliases: ['internal'] } } });
  assert.equal(network.networkId, b.Id);
  assert.equal(network.internal, true);
  assert.equal(network.secondaryEndpoints[0].networkId, a.Id);
  assert.equal(network.secondaryEndpoints[0].interfaceName, 'eth1');
  assert.equal(network.ports['80/tcp'][0].HostIp, '127.0.0.1');
  assert.ok(Number(network.ports['80/tcp'][0].HostPort) > 0);
  assert.ok(Number(network.ports['53/udp'][0].HostPort) > 0);
  await networks.release(network);
  const reused = await networks.allocateEndpoint(b.Id, 'eth0', { IPAMConfig: { IPv4Address: network.ipAddress } });
  assert.equal(reused.ipAddress, network.ipAddress);
  await networks.releaseEndpoint(reused);
});

test('Failed multi-network allocation releases earlier endpoints', async (t) => {
  const { networks } = await fixture(t);
  const a = await networks.createNetwork({ Name: 'alpha', IPAM: { Config: [{ Subnet: '172.28.44.0/24' }] } });
  await networks.createNetwork({ Name: 'beta', IPAM: { Config: [{ Subnet: '172.28.45.0/24' }] } });
  await assert.rejects(networks.allocate('container', {}, {}, { EndpointsConfig: {
    alpha: { IPAMConfig: { IPv4Address: '172.28.44.20' } }, beta: { IPAMConfig: { IPv4Address: '192.0.2.1' } },
  } }), { statusCode: 400 });
  const endpoint = await networks.allocateEndpoint(a.Id, 'eth0', { IPAMConfig: { IPv4Address: '172.28.44.20' } });
  await networks.releaseEndpoint(endpoint);
});

test('Network modes and endpoint settings validate their inputs', async (t) => {
  const { networks, store } = await fixture(t);
  assert.equal((await networks.allocate('id', {}, { NetworkMode: 'host' }, {})).mode, 'host');
  assert.equal((await networks.allocate('id', { NetworkDisabled: true }, {}, {})).mode, 'none');
  for (const mode of ['host', 'none', 'container:other']) {
    await assert.rejects(networks.allocate('id', {}, { NetworkMode: mode }, { EndpointsConfig: { bridge: {} } }), { statusCode: 400 });
  }
  store.get = async () => ({ state: { running: false, pid: 0 } });
  await assert.rejects(networks.allocate('id', {}, { NetworkMode: 'container:other' }, {}), { statusCode: 400 });
  store.get = async () => ({ state: { running: true, pid: 1234 }, network: { mode: 'bridge', ports: {} } });
  assert.equal((await networks.allocate('id', {}, { NetworkMode: 'container:other' }, {})).namespacePath, '/proc/1234/ns/net');
  for (const config of [null, { Aliases: [1] }, { Links: ['a:b:c'] }, { GwPriority: 1.5 }, { MacAddress: 'bad' },
    { Links: [1] }, { IPAMConfig: { IPv4Address: 'fd00::1' } }, { IPAMConfig: { IPv6Address: 'not-an-ip' } }]) {
    await assert.rejects(networks.allocateEndpoint('bridge', 'eth0', config), { statusCode: 400 });
  }
  await assert.rejects(networks.allocateEndpoint('bridge', 'eth01', {}), { statusCode: 400 });
  await assert.rejects(networks.allocate('id', {}, { PortBindings: { '80/tcp': [{ HostIp: 'bad', HostPort: '1234' }] } }, {}), { statusCode: 400 });
  assert.deepEqual(parseEndpointLink('/db:/app/database'), { reference: 'db', alias: 'database' });
  assert.deepEqual(parseEndpointLink('db'), { reference: 'db', alias: 'db' });
  assert.throws(() => parseEndpointLink(''));
});

test('Network creation rejects conflicting and invalid IPAM configurations', async (t) => {
  const { networks } = await fixture(t);
  await networks.createNetwork({ Name: 'first', IPAM: { Config: [{ Subnet: '172.28.46.0/24' }] } });
  await assert.rejects(networks.createNetwork({ Name: 'first' }), { statusCode: 409 });
  await assert.rejects(networks.createNetwork({ Name: 'overlap', IPAM: { Config: [{ Subnet: '172.28.46.0/25' }] } }), { statusCode: 409 });
  for (const value of [null, { Name: 'bad/name' }, { Name: 'bad', EnableIPv4: false },
    { Name: 'bad', IPAM: { Config: 'bad' } }, { Name: 'bad', IPAM: { Config: [{ Subnet: 'not-cidr' }] } },
    { Name: 'bad', IPAM: { Config: [{ Subnet: '172.28.47.0/24', IPRange: '172.28.48.0/24' }] } },
    { Name: 'bad', IPAM: { Config: [{ Subnet: '172.28.47.0/24', AuxiliaryAddresses: { bad: '192.0.2.1' } }] } },
    { Name: 'bad', IPAM: { Config: [{ Subnet: '172.28.47.0/24' }, { Subnet: '172.28.47.0/25' }] } }]) {
    await assert.rejects(networks.createNetwork(value), { statusCode: 400 }, JSON.stringify(value));
  }
  await assert.rejects(networks.createNetwork({ Name: 'missing', ConfigFrom: { Network: 'missing' } }), { statusCode: 404 });
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay' }), { statusCode: 403 });
  await assert.rejects(networks.removeNetwork('bridge'), { statusCode: 403 });
});

test('Imported Swarm bridge assignments preserve identity and refresh IPAM safely', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { networks, store } = await fixture(t);
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  const assignment = { Id: 'swarm-bridge-id', Name: 'swarm-bridge', Scope: 'swarm', Driver: 'bridge',
    Options: { 'com.docker.network.bridge.name': 'swarmbr0' },
    IPAM: { Config: [{ Subnet: '172.30.200.0/24', Gateway: '172.30.200.1' }] } };
  for (const value of [
    { ...assignment, IPAM: { Config: [null] } },
    { ...assignment, IPAM: { Config: [{ Subnet: '172.30.200.0/24' }, { Subnet: '172.30.200.0/25' }] } },
    { ...assignment, Options: { 'com.docker.network.bridge.name': 'invalid bridge' } },
  ]) {await assert.rejects(networks.importSwarmNetwork(value, 4789, 'local'), { statusCode: 400 });}
  await engine.importSwarmNetwork(assignment, 4789, 'local');
  await assert.rejects(engine.importSwarmNetwork(assignment, 0, 'local'), { statusCode: 400 });
  await networks.importSwarmNetwork(assignment, 4789, 'local');
  await assert.rejects(networks.importSwarmNetwork({ ...assignment, Name: 'renamed' }, 4789, 'local'), { statusCode: 409 });
  await assert.rejects(networks.importSwarmNetwork({ ...assignment, Id: 'other', IPAM: {} }, 4789, 'local'), { statusCode: 409 });
  await networks.createNetwork({ Name: 'local-app', IPAM: { Config: [{ Subnet: '172.30.201.0/24' }] } });
  await assert.rejects(networks.importSwarmNetwork({ ...assignment, Id: 'other', Name: 'other',
    IPAM: { Config: [{ Subnet: '172.30.201.0/25' }] } }, 4789, 'local'), { statusCode: 409 });
  await networks.importSwarmNetwork({ ...assignment, ReservedAddresses: ['172.30.200.9'],
    IPAM: { Config: [{ Subnet: '172.30.200.0/24', Gateway: '172.30.200.2' }] } }, 4789, 'local');
  const updated = await networks.inspectNetwork(assignment.Id);
  assert.equal(updated.IPAM.Config[0].Gateway, '172.30.200.2');
  await assert.rejects(networks.allocateEndpoint(assignment.Id, 'eth0', { IPAMConfig: { IPv4Address: '172.30.200.9' } }),
    { statusCode: 409 });
});
