import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publicNetworkId } from '../dist/containers/network-ids.js';
import { containerPorts, networkSettings, networkSummary, portSummary } from '../dist/containers/network-settings.js';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';

const Id = 'ab'.repeat(32);
const endpoint = { endpointId: 'e1', networkName: 'app', networkId: 'net-app', ipAddress: '10.1.0.9', prefixLength: 24, gateway: '10.1.0.1',
  macAddress: '02:42:0a:01:00:09', bridgeName: 'br', aliases: ['db'], links: [], internal: false, subnet: '10.1.0.0/24',
  ipamConfig: { IPv4Address: '10.1.0.9' }, rootless: true, namespacePath: '', mode: 'bridge', interfaceName: 'eth0' };

function container(state, network = {}) {
  return { id: Id, name: 'web', config: { Hostname: 'host', ExposedPorts: { '80/tcp': {}, '90/udp': {} } },
    state: { ...initialContainerState(), ...state },
    network: { ...endpoint, ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] }, ...network } };
}
const running = { status: 'running', running: true, pid: 42, startedAt: '2026-01-01T00:00:00Z' };
const stopped = { status: 'exited', startedAt: '2026-01-01T00:00:00Z' };

test('A running container has addresses, ports and a sandbox', () => {
  const settings = networkSettings(container(running));
  assert.equal(settings.IPAddress, '10.1.0.9');
  assert.equal(settings.SandboxKey, '/proc/42/ns/net');
  assert.match(settings.SandboxID, /^[a-f0-9]{64}$/);
  assert.deepEqual(settings.Ports, { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }], '90/udp': null });
  assert.deepEqual(settings.Networks.app, { IPAMConfig: { IPv4Address: '10.1.0.9' }, Links: null, Aliases: ['db'], DriverOpts: null,
    DNSNames: ['web', 'db', Id.slice(0, 12), 'host'], GwPriority: 0, NetworkID: 'net-app', EndpointID: 'e1', Gateway: '10.1.0.1',
    IPAddress: '10.1.0.9', IPPrefixLen: 24, IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0, MacAddress: endpoint.macAddress });
  assert.deepEqual(portSummary(container(running)), [
    { IP: '127.0.0.1', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }, { PrivatePort: 90, Type: 'udp' }]);
  const summary = networkSummary(container(running));
  assert.deepEqual(Object.keys(summary), ['Networks']);
  assert.equal(summary.Networks.app.Aliases, null);
  assert.equal(summary.Networks.app.IPAddress, '10.1.0.9');
});

test('A stopped container keeps its networks but no addresses and ports', () => {
  for (const [state, networkId] of [[stopped, 'net-app'], [{}, '']]) {
    const item = container(state);
    const settings = networkSettings(item);
    assert.deepEqual([settings.IPAddress, settings.SandboxID, settings.SandboxKey, settings.Bridge], ['', '', '', '']);
    assert.deepEqual(containerPorts(item), {});
    assert.deepEqual(portSummary(item), []);
    const { NetworkID, EndpointID, IPAddress, MacAddress, IPAMConfig } = settings.Networks.app;
    assert.deepEqual([NetworkID, EndpointID, IPAddress, MacAddress, IPAMConfig], [networkId, '', '', '', { IPv4Address: '10.1.0.9' }]);
  }
});

test('Containers on the network of the host, of another container or on none', () => {
  const none = { networkId: '', networkName: '', ports: {} };
  for (const mode of ['host', 'none']) {
    const settings = networkSettings(container(running, { ...none, mode }));
    assert.deepEqual(Object.keys(settings.Networks), [mode]);
    assert.equal(settings.Networks[mode].NetworkID, publicNetworkId(mode));
    assert.match(settings.Networks[mode].EndpointID, /^[a-f0-9]{64}$/);
    assert.deepEqual(settings.Ports, {});
  }
  const shared = networkSettings(container(running, { ...none, mode: 'container', namespacePath: '/proc/7/ns/net' }));
  assert.deepEqual([shared.Networks, shared.SandboxID, shared.SandboxKey], [{}, '', '']);
});

test('Networks count only containers that run, and report the use of their addresses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  const { Id: network } = await networks.createNetwork({ Name: 'range', EnableIPv6: true, IPAM: { Options: {}, Config: [
    { Subnet: '10.77.0.0/24', IPRange: '10.77.0.128/25', Gateway: '10.77.0.129', AuxiliaryAddresses: { h: '10.77.0.5' } },
    { Subnet: 'fd00:77::/64' }] } });
  const attached = container(stopped, { networkId: network, networkName: 'range' });
  store.listForNetwork = async () => [attached];
  store.list = async () => [attached];

  const idle = await networks.inspectNetwork('range');
  assert.deepEqual(idle.Containers, {});
  assert.equal(await networks.networkInUse('range'), false);
  assert.deepEqual(idle.IPAM.Options, {});
  assert.deepEqual(idle.Status.IPAM.Subnets['10.77.0.0/24'], { IPsInUse: 4, DynamicIPsAvailable: 126 });
  // The number does not fit a JavaScript number, so look at the text.
  assert.match(JSON.stringify(idle.Status.IPAM), /"fd00:77::\/64":\{"IPsInUse":2,"DynamicIPsAvailable":18446744073709551614\}/);

  attached.state = { ...attached.state, ...running };
  assert.deepEqual(Object.keys((await networks.inspectNetwork('range')).Containers), [Id]);
  assert.equal(await networks.networkInUse('range'), true);
  await assert.rejects(networks.removeNetwork('range'), { statusCode: 403 });
});

test('Built-in networks have full IDs and list their containers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-builtin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  store.list = async () => [container(running, { mode: 'host', networkId: '', ports: {} })];
  const networks = new NetworkManager(store);
  await networks.initialize();
  for (const name of ['bridge', 'host', 'none']) {
    const network = await networks.inspectNetwork(name);
    assert.match(network.Id, /^[a-f0-9]{64}$/);
    assert.ok(Date.parse(network.Created) > 0);
    assert.equal((await networks.inspectNetwork(network.Id)).Name, name);
    assert.equal((await networks.inspectNetwork(network.Id.slice(0, 12))).Name, name);
    assert.equal(network.IPAM.Config === null, name !== 'bridge');
    assert.deepEqual(Object.values(network.Containers).map((member) => member.Name), name === 'host' ? ['web'] : []);
  }
  await assert.rejects(networks.inspectNetwork(''), { statusCode: 404 });
});
