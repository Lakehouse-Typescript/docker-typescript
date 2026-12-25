import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  return { networks, store };
}

async function stubNetworkCommands(t, root) {
  const directory = join(root, 'commands');
  await mkdir(directory, { recursive: true });
  const previousPath = process.env.PATH;
  for (const name of ['ip', 'bridge', 'iptables', 'ip6tables', 'sysctl', 'nsenter']) {
    const path = join(directory, name);
    await writeFile(path, '#!/bin/sh\nexit 0\n');
    await chmod(path, 0o700);
  }
  process.env.PATH = directory;
  t.after(() => {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  });
}

test('Network updates ignore missing and local records while retaining swarm state idempotently', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { networks } = await fixture(t);
  const local = await networks.createNetwork({ Name: 'local' });
  await networks.updateSwarmNetworkReservations('missing', ['192.0.2.3']);
  await networks.updateSwarmNetworkReservations(local.Id, ['192.0.2.3']);
  await networks.updateSwarmNetworkRoutingTargets('missing', []);
  await networks.updateSwarmNetworkRoutingTargets(local.Id, []);
  await networks.syncOverlayPeers({ driver: 'bridge' }, []);
  await networks.leaveContainerEndpoints('missing');
  assert.equal(await networks.networkInUse(local.Id), false);
  await networks.releaseEndpoint({ networkId: local.Id, ipAddress: '', ipv6Address: '' });

  const swarmId = 'swarm-edge';
  await networks.importSwarmNetwork({ Id: swarmId, Name: 'swarm-edge', Scope: 'swarm',
    Driver: 'bridge', Attachable: true, IPAM: { Config: [{ Subnet: '172.30.80.0/24', Gateway: '172.30.80.1' }] }, Options: {} }, 4789, 'local');
  await networks.updateSwarmNetworkReservations(swarmId, ['172.30.80.9', 'bad', '172.30.80.9']);
  await networks.updateSwarmNetworkReservations(swarmId, ['172.30.80.9']);
  await networks.updateSwarmNetworkRoutingTargets(swarmId, []);
  await networks.updateSwarmNetworkRoutingTargets(swarmId, []);
  await assert.rejects(networks.allocateEndpoint(swarmId, 'eth0', { IPAMConfig: { IPv4Address: '172.30.80.9' } }),
    { statusCode: 409 });
});

test('Network creation catches disabled IP families and a removed ConfigFrom record', async (t) => {
  const { networks } = await fixture(t);
  await assert.rejects(networks.createNetwork({ Name: 'ipv4-disabled', EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: '172.30.81.0/24' }] } }), { statusCode: 400 });
  await assert.rejects(networks.createNetwork({ Name: 'ipv6-disabled', EnableIPv6: false,
    IPAM: { Config: [{ Subnet: 'fd42:81::/64' }] } }), { statusCode: 400 });

  const config = await networks.createNetwork({ Name: 'config-race', ConfigOnly: true,
    IPAM: { Config: [{ Subnet: '172.30.82.0/24' }] } });
  const readRecords = networks.networkRecords.bind(networks);
  let reads = 0;
  networks.networkRecords = async () => {
    const records = await readRecords();
    reads++;
    return reads === 2 ? records.filter((network) => network.id !== config.Id) : records;
  };
  await assert.rejects(networks.createNetwork({ Name: 'dependent', ConfigFrom: { Network: 'config-race' } }),
    { statusCode: 404 });
});

test('ConfigFrom inherits options that are validated for the selected driver', async (t) => {
  t.mock.method(process, 'getuid', () => 0);
  const { networks } = await fixture(t);
  await networks.createNetwork({ Name: 'encrypted-config', ConfigOnly: true, Options: { encrypted: 'true' },
    IPAM: { Config: [{ Subnet: '172.30.83.0/24' }] } });
  await assert.rejects(networks.createNetwork({ Name: 'encrypted-overlay', Driver: 'overlay',
    ConfigFrom: { Network: 'encrypted-config' } }, 'active'), { statusCode: 501 });
});

test('Rootless network removal leaves host cleanup to its namespace manager', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { networks, store } = await fixture(t);
  await stubNetworkCommands(t, store.dataRoot);
  networks.rootlessNamespaces.current = async () => ({ pid: 2 ** 22 + 1, directory: store.dataRoot });
  const created = await networks.createNetwork({ Name: 'rootless-remove' });
  await networks.removeNetwork(created.Id);
  await assert.rejects(networks.inspectNetwork(created.Id), { statusCode: 404 });

  store.get = async (id) => ({ id, network: { mode: 'bridge', rootless: true,
    rootlessNamespace: { pid: 2 ** 22 + 1, directory: store.dataRoot }, endpointId: 'endpoint', interfaceName: 'eth0', networkId: created.Id,
    bridgeName: 'dtsbr0', ipAddress: '172.30.1.2', ports: {} } });
  await networks.cleanupHostResources('rootless-container');

  const corrupt = await networks.createNetwork({ Name: 'corrupt-leases' });
  const records = join(store.dataRoot, 'networks', 'records');
  await mkdir(records, { recursive: true });
  await writeFile(join(records, corrupt.Id + '.leases.json'), '{');
  await assert.rejects(networks.occupiedAddresses(corrupt.Id), SyntaxError);
});

test('Rootful removal cleans single-stack bridge rules and ingress networks remain in use', async (t) => {
  t.mock.method(process, 'getuid', () => 0);
  const { networks, store } = await fixture(t);
  await stubNetworkCommands(t, store.dataRoot);
  const ingressId = 'ingress-edge';
  await networks.importSwarmNetwork({ Id: ingressId, Name: 'ingress-edge', Scope: 'swarm', Driver: 'overlay', Ingress: true,
    Options: { 'com.docker.network.driver.overlay.vxlanid_list': '42' },
    IPAM: { Config: [{ Subnet: '172.30.85.0/24', Gateway: '172.30.85.1' }] } }, 4789, 'local');
  assert.equal(await networks.networkInUse(ingressId), true);

  const single = await networks.createNetwork({ Name: 'single-stack', IPAM: { Config: [{ Subnet: '172.30.86.0/24' }] } });
  await networks.removeNetwork(single.Id);
  await assert.rejects(networks.inspectNetwork(single.Id), { statusCode: 404 });
});

test('Container allocations include the selected mode network and reject unusable endpoints', async (t) => {
  const { networks } = await fixture(t);
  const configOnly = await networks.createNetwork({ Name: 'allocation-config', ConfigOnly: true,
    IPAM: { Config: [{ Subnet: '172.30.87.0/24' }] } });
  await assert.rejects(networks.allocate('container', {}, { NetworkMode: configOnly.Id }, {}), { statusCode: 403 });
  await assert.rejects(networks.allocate('container', {}, {}, { EndpointsConfig: { bridge: null } }), { statusCode: 400 });

  const alpha = await networks.createNetwork({ Name: 'alpha-mode', IPAM: { Config: [{ Subnet: '172.30.88.0/24' }] } });
  const beta = await networks.createNetwork({ Name: 'beta-mode', IPAM: { Config: [{ Subnet: '172.30.89.0/24' }] } });
  const allocation = await networks.allocate('container', {}, { NetworkMode: alpha.Id }, { EndpointsConfig: { [beta.Id]: {} } });
  assert.deepEqual(new Set([allocation.networkId, allocation.secondaryEndpoints[0].networkId]), new Set([alpha.Id, beta.Id]));
  await networks.release(allocation);

  await networks.importSwarmNetwork({ Id: 'not-attachable', Name: 'not-attachable', Scope: 'swarm', Driver: 'bridge',
    Attachable: false, IPAM: { Config: [{ Subnet: '172.30.90.0/24', Gateway: '172.30.90.1' }] }, Options: {} }, 4789, 'local');
  await assert.rejects(networks.allocate('container', {}, { NetworkMode: 'not-attachable' }, {}), { statusCode: 403 });

  const allocateEndpoint = networks.allocateEndpoint.bind(networks);
  networks.allocateEndpoint = async () => undefined;
  await assert.rejects(networks.allocate('container', {}, {}, {}), { statusCode: 500 });
  networks.allocateEndpoint = allocateEndpoint;
  await networks.release({ mode: 'host' });
  await networks.release({ mode: 'bridge', networkId: 'empty', rootless: true, bridgeName: '', ipAddress: '', ipv6Address: '' });
  await networks.release({ mode: 'bridge', networkId: 'empty', rootless: true, bridgeName: 'dtsbr0', ipAddress: '', ipv6Address: '' });
});

test('Network inspection includes attached container endpoint details', async (t) => {
  const { networks, store } = await fixture(t);
  const created = await networks.createNetwork({ Name: 'attached-info' });
  const attached = { id: 'container-id', name: 'web', state: { running: true }, network: { mode: 'bridge', networkId: created.Id,
    endpointId: 'endpoint-id', interfaceName: 'eth0', ipAddress: '172.30.91.7', prefixLength: 24,
    macAddress: '02:42:ac:1e:5b:07', ports: {} } };
  store.listForNetwork = async () => [attached];
  const network = await networks.inspectNetwork(created.Id);
  assert.deepEqual(network.Containers['container-id'], {
    Name: 'web', EndpointID: 'endpoint-id', MacAddress: '02:42:ac:1e:5b:07', IPv4Address: '172.30.91.7/24', IPv6Address: '',
  });
  attached.state = { running: false };
  assert.deepEqual((await networks.inspectNetwork(created.Id)).Containers, {});
});

test('Network lookup rejects ambiguous identifiers and malformed record files', async (t) => {
  const { networks, store } = await fixture(t);
  networks.networkRecords = async () => [
    { id: 'abcdef01', name: 'first' }, { id: 'abcdef02', name: 'second' },
  ];
  await assert.rejects(networks.inspectNetwork('abcdef'),
    { statusCode: 400, message: 'network abcdef is ambiguous (2 matches found based on ID prefix)' });
  networks.networkRecords = async () => [{ id: 'abcdef01', name: 'first' }, { id: '12345678', name: 'abc', options: {}, labels: {} }];
  assert.equal((await networks.inspectNetwork('abc')).Id, '12345678', 'a name wins over the start of an ID');

  const records = join(store.dataRoot, 'networks', 'records');
  await writeFile(join(records, 'invalid.json'), '{');
  networks.networkRecords = NetworkManager.prototype.networkRecords.bind(networks);
  await assert.rejects(networks.listNetworks(), SyntaxError);

  const absentStore = { dataRoot: join(store.dataRoot, 'uninitialized') };
  const absent = new NetworkManager(absentStore);
  assert.ok((await absent.networkRecords()).some((network) => network.name === 'bridge'));
});

test('IPAM parsing handles malformed ranges, gateways and embedded IPv4 addresses', async (t) => {
  const { networks } = await fixture(t);
  let invalidNumber = 0;
  for (const config of [
    { Subnet: '172.30.93.0/24', IPRange: 1 },
    { Subnet: '172.30.94.0/24', AuxiliaryAddresses: [] },
    { Subnet: '172.30.95.0/24', Gateway: '172.30.95.1', AuxiliaryAddresses: { duplicate: '172.30.95.1' } },
    { Subnet: '172.30.96.0/0' },
    { Subnet: '172.30.97.0/24', Gateway: 'invalid' },
    { Subnet: '172.30.98.0/24', Gateway: '172.30.99.1' },
    { Subnet: '172.30.100.0/24', IPRange: '172.30.100.0/24/extra' },
    { Subnet: '172.30.101.0/24', IPRange: '172.30.101.0/33' },
    { Subnet: '172.30.107.5/24' },
    { Subnet: 'fd42:95::5/64' },
    { Subnet: 'fd42:96::/64/extra' },
    { Subnet: 'fd42:97::/128' },
    { Subnet: 'fd42:98::/64', Gateway: 'invalid' },
    { Subnet: 'fd42:99::/64', Gateway: 'fd42:100::1' },
  ]) {
    await assert.rejects(networks.createNetwork({ Name: 'invalid-' + invalidNumber++,
      EnableIPv4: true, EnableIPv6: true, IPAM: { Config: [config] } }), { statusCode: 400 }, JSON.stringify(config));
  }

  await assert.rejects(networks.createNetwork({ Name: 'no-ipv4-gateway',
    IPAM: { Config: [{ Subnet: '172.30.102.0/30', AuxiliaryAddresses: {
      first: '172.30.102.1', second: '172.30.102.2',
    } }] } }), { statusCode: 400 });
  await assert.rejects(networks.createNetwork({ Name: 'no-ipv6-gateway', EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: 'fd42:103::/127', AuxiliaryAddresses: {
      first: 'fd42:103::', second: 'fd42:103::1',
    } }] } }), { statusCode: 400 });

  const mapped = await networks.createNetwork({ Name: 'mapped-v6', ConfigOnly: true, EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: '::ffff:192.0.2.0/120' }] } });
  const uncompressed = await networks.createNetwork({ Name: 'uncompressed-v6', ConfigOnly: true, EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: '2001:db8:1:2:3:4:5:6/127' }] } });
  assert.ok((await networks.inspectNetwork(mapped.Id)).IPAM.Config[0].Subnet.startsWith('::ffff:'));
  assert.equal((await networks.inspectNetwork(uncompressed.Id)).IPAM.Config[0].Subnet, '2001:db8:1:2:3:4:5:6/127');
});

test('Network endpoints enforce enabled address families and rootless port limits', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { networks } = await fixture(t);
  const ipv6 = await networks.createNetwork({ Name: 'ipv6-only', EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: 'fd42:104::/64' }] } });
  const ipv4 = await networks.createNetwork({ Name: 'ipv4-only', EnableIPv6: false,
    IPAM: { Config: [{ Subnet: '172.30.105.0/24' }] } });
  const defaultPool = await networks.createNetwork({ Name: 'requested-address', EnableIPv6: false,
    IPAM: { Config: [{ Subnet: '172.30.106.0/24' }] } });
  await assert.rejects(networks.allocateEndpoint(ipv6.Id, 'eth0', { IPAMConfig: { IPv4Address: '172.30.104.5' } }),
    { statusCode: 400 });
  await assert.rejects(networks.allocateEndpoint(ipv4.Id, 'eth0', { IPAMConfig: { IPv6Address: 'fd42:105::5' } }),
    { statusCode: 400 });
  await assert.rejects(networks.allocateEndpoint(defaultPool.Id, 'eth0', { IPAMConfig: { IPv4Address: '172.30.107.5' } }),
    { statusCode: 400 });
  await assert.rejects(networks.allocate('container', { ExposedPorts: { '80/sctp': {} } },
    { PortBindings: { '80/sctp': [{ HostPort: '8000' }] } }, {}), { statusCode: 400 });
  await assert.rejects(networks.allocate('container', {},
    { PortBindings: { '80/tcp': [{ HostPort: '70000' }] } }, {}), { statusCode: 400 });
});
