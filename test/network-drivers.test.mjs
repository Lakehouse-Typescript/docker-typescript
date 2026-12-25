import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ImageEngineError } from '../dist/images/errors.js';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-drivers-'));
  const previousPath = process.env.PATH;
  const previousUid = process.getuid;
  const previousLog = process.env.DRIVER_LOG;
  process.env.PATH = root;
  process.env.DRIVER_LOG = join(root, 'commands');
  process.getuid = () => 0;
  t.after(async () => {
    process.getuid = previousUid;
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
    if (previousLog === undefined) {delete process.env.DRIVER_LOG;} else {process.env.DRIVER_LOG = previousLog;}
    await rm(root, { recursive: true, force: true });
  });
  const command = '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$DRIVER_LOG"\n'
    + 'case "$0" in *-restore) while read -r line; do printf "%s\\n" "$line" >> "$DRIVER_LOG"; done ;; esac\n'
    + 'case "$*" in *" -C "*|"link show dev "*) exit 1 ;; esac\nexit 0\n';
  for (const name of ['ip', 'bridge', 'iptables', 'ip6tables', 'iptables-restore', 'ip6tables-restore', 'sysctl']) {
    await writeFile(join(root, name), command);
    await chmod(join(root, name), 0o700);
  }
  const store = new ContainerStore(join(root, 'data'));
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  return { networks, store, root, commands: () => readFile(process.env.DRIVER_LOG, 'utf8') };
}

test('Network plugins receive lifecycle calls and failed endpoints release their leases', async (t) => {
  const { networks, store } = await fixture(t);
  await assert.rejects(networks.createNetwork({ Name: 'missing', Driver: 'custom' }), { statusCode: 501 });
  const calls = [];
  let capabilities = { Scope: 'local', ConnectivityScope: 'local', GwAllocChecker: true };
  let endpointResponse = {};
  let revokeError;
  const plugin = {
    canonicalName: (name) => name + ':latest',
    socketPathForCapability: () => '/fixture/plugin.sock',
    async callForCapability(driver, capability, method, payload) {
      calls.push({ driver, capability, method, payload });
      if (method === 'NetworkDriver.GetCapabilities') {return capabilities;}
      if (method === 'NetworkDriver.CreateEndpoint') {return endpointResponse;}
      if (method === 'NetworkDriver.RevokeExternalConnectivity' && revokeError) {throw revokeError;}
      return {};
    },
  };
  networks.setPluginClient(plugin);
  for (const invalid of [{ Scope: 'invalid' }, { Scope: 'local', ConnectivityScope: 'invalid' }]) {
    capabilities = invalid;
    await assert.rejects(networks.createNetwork({ Name: 'bad', Driver: 'custom' }), { statusCode: 502 });
  }
  capabilities = { Scope: 'global' };
  await assert.rejects(networks.createNetwork({ Name: 'bad', Driver: 'custom', Scope: 'local' }), { statusCode: 403 });
  capabilities = { Scope: 'local', ConnectivityScope: 'local', GwAllocChecker: true };
  calls.length = 0;
  const { Id } = await networks.createNetwork({ Name: 'custom-net', Driver: 'custom', Options: { key: 'value' },
    EnableIPv6: true, IPAM: { Config: [{ Subnet: '172.29.30.0/24' }, { Subnet: 'fd42:30::/64' }] } });
  assert.deepEqual(calls.map(({ method }) => method), [
    'NetworkDriver.GetCapabilities', 'NetworkDriver.GwAllocCheck', 'NetworkDriver.CreateNetwork',
  ]);
  assert.equal(calls[2].driver, 'custom:latest');
  assert.equal(calls[2].payload.IPv4Data[0].Pool, '172.29.30.0/24');
  assert.equal(calls[2].payload.IPv6Data[0].Pool, 'fd42:30::/64');
  assert.equal(await networks.usesDriver('custom:latest'), true);
  const previousUid = process.getuid;
  process.getuid = () => 1000;
  await assert.rejects(networks.allocateEndpoint(Id, 'eth0', {}), { statusCode: 501 });
  process.getuid = previousUid;
  await networks.importSwarmNetwork({ Id: 'overlay-rootless', Name: 'overlay-rootless',
    Scope: 'swarm', Driver: 'overlay', Attachable: true,
    Options: { 'com.docker.network.driver.overlay.vxlanid_list': '43' },
    IPAM: { Config: [{ Subnet: '172.29.31.0/24', Gateway: '172.29.31.1' }] } }, 4789, 'local');
  const rootUid = process.getuid;
  process.getuid = () => 1000;
  const rootless = await networks.allocate('container', {}, { NetworkMode: 'overlay-rootless' }, {});
  assert.equal(rootless.ipAddress, '172.29.31.2');
  await networks.releaseEndpoint(rootless);
  process.getuid = rootUid;
  networks.pluginClient = undefined;
  await assert.rejects(networks.allocateEndpoint(Id, 'eth0', {}), { statusCode: 501 });
  networks.setPluginClient(plugin);
  endpointResponse = { Interface: { Address: '172.29.30.90/24' } };
  await assert.rejects(networks.allocateEndpoint(Id, 'eth0', {}), { statusCode: 502 });
  assert.equal(calls.at(-1).method, 'NetworkDriver.DeleteEndpoint');
  assert.ok(!(await networks.occupiedAddresses(Id)).includes('172.29.30.2'));
  endpointResponse = {};
  const network = await networks.allocate('container', {}, { NetworkMode: Id }, {
    EndpointsConfig: { [Id]: { DriverOpts: { mode: 'sample' }, IPAMConfig: { IPv4Address: '172.29.30.2' } } },
  });
  assert.equal(network.driver, 'custom:latest');
  assert.equal(network.pluginSocketPath, '/fixture/plugin.sock');
  assert.deepEqual(calls.at(-1).payload.Options, { mode: 'sample' });
  const originalList = store.listForNetwork.bind(store);
  store.listForNetwork = async () => [{ id: 'attached', name: 'attached', network, state: { running: true } }];
  await assert.rejects(networks.removeNetwork(Id), { statusCode: 403, message: /has active endpoints \(name:"attached" id:"attached"\)$/ });
  store.listForNetwork = originalList;
  const originalGet = store.get.bind(store);
  store.get = async () => ({ id: 'container', network: { ...network, secondaryEndpoints: [
    { driver: 'bridge', endpointId: 'builtin-endpoint', networkId: 'builtin', ports: {} },
  ] } });
  await networks.leaveContainerEndpoints('container');
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ['NetworkDriver.RevokeExternalConnectivity', 'NetworkDriver.Leave']);
  revokeError = new ImageEngineError(502, 'HTTP 404 endpoint is gone');
  await networks.leaveContainerEndpoints('container');
  revokeError = new Error('HTTP 404 from an unexpected error type');
  await assert.rejects(networks.leaveContainerEndpoints('container'), /HTTP 404/);
  revokeError = new ImageEngineError(502, 'plugin rejected request');
  await assert.rejects(networks.leaveContainerEndpoints('container'), /plugin rejected request/);
  store.get = originalGet;

  const directEndpoint = await networks.allocateEndpoint(Id, 'eth0', {});
  await networks.releaseEndpoint(directEndpoint);
  await networks.release(network);
  await networks.removeNetwork(Id);
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ['NetworkDriver.DeleteEndpoint', 'NetworkDriver.DeleteNetwork']);
  assert.equal(await networks.usesDriver('custom:latest'), false);
});

test('Swarm network assignments update peers, reservations and service routes', async (t) => {
  const { networks, commands } = await fixture(t);
  const assignment = {
    Id: 'overlay123', Name: 'overlay-app', Driver: 'overlay', Scope: 'swarm', Attachable: true,
    IPAM: { Driver: 'default', Config: [{ Subnet: '172.29.31.0/24', Gateway: '172.29.31.1' }] },
    Options: { 'com.docker.network.driver.overlay.vxlanid_list': '42' },
    Peers: [null, { NodeID: 'local', IP: '192.0.2.1' }, { NodeID: 'remote', Name: 'worker', IP: '192.0.2.2' },
      { NodeID: 'duplicate', IP: '192.0.2.2' }, { NodeID: 'invalid', IP: 'invalid' }],
    ReservedAddresses: ['172.29.31.4', 'bad', '172.29.31.4'],
  };
  for (const invalid of [null, { ...assignment, Id: '../bad' }, { ...assignment, Scope: 'local' },
    { ...assignment, Options: {} }, { ...assignment, IPAM: { Config: 'bad' } }]) {
    await assert.rejects(networks.importSwarmNetwork(invalid, 4789, 'local'), { statusCode: 400 });
  }
  await assert.rejects(networks.importSwarmNetwork(assignment, 0, 'local'), { statusCode: 400 });
  await networks.importSwarmNetwork(assignment, 4790, 'local');
  assert.deepEqual((await networks.inspectNetwork(assignment.Id)).Peers, [{ NodeID: 'remote', Name: 'worker', IP: '192.0.2.2' }]);
  const endpoint = await networks.allocateEndpoint(assignment.Id, 'eth0', {}, {}, {}, {}, { IPv4Address: '172.29.31.4' });
  assert.equal(endpoint.vxlanId, 42);
  assert.equal(endpoint.vxlanPort, 4790);
  assert.equal(endpoint.ipAddress, '172.29.31.4');
  await networks.releaseEndpoint(endpoint);
  await networks.updateSwarmNetworkReservations(assignment.Id, ['172.29.31.9', 'invalid']);
  await assert.rejects(networks.allocateEndpoint(assignment.Id, 'eth0', {
    IPAMConfig: { IPv4Address: '172.29.31.9' },
  }), { statusCode: 409 });
  const targets = [
    null,
    { virtualIP: '172.29.31.10', backends: ['172.29.31.11', '172.29.31.12', 'invalid'] },
    { publishedPort: 18080, targetPort: 80, protocol: 'TCP', backends: ['172.29.31.11'] },
    { publishedPort: 0, protocol: 'bad' },
  ];
  await networks.updateSwarmNetworkRoutingTargets(assignment.Id, targets);
  await networks.refreshSwarmNetworkRoutes();
  const output = await commands();
  assert.match(output, /^iptables-restore -w --noflush\n\*nat$/m);
  assert.match(output, /^-A DTS-SWARM-SVC -s 172\.29\.31\.0\/24 -d 172\.29\.31\.10 .*--to-destination 172\.29\.31\.11$/m);
  assert.match(output, /^-A DTS-SWARM-SVC .*--dport 18080 .*172\.29\.31\.11:80$/m);
  for (const [table, chain, parent] of [['nat', 'DTS-SWARM-SVC', 'PREROUTING'], ['nat', 'DTS-SWARM-MASQ', 'POSTROUTING'], ['filter', 'DTS-SWARM-FWD', 'FORWARD']]) {
    assert.match(output, new RegExp('^iptables .*-t ' + table + ' .*' + parent + '.* -j ' + chain + '$', 'm'));
  }
  assert.match(output, /ip address replace 172\.29\.31\.10\/32/);
  await networks.importSwarmNetwork({ ...assignment, Peers: [{ NodeID: 'next', IP: '192.0.2.3' }] }, 4790, 'local');
  assert.equal((await networks.inspectNetwork(assignment.Id)).Peers[0].NodeID, 'next');
});

test('Stopping a bridge container removes IPv4 and IPv6 port rules for each endpoint', async (t) => {
  const { networks, store, commands } = await fixture(t);
  const network = await networks.allocate('abcdef1234567890', {}, { NetworkMode: 'bridge' }, {});
  const endpoint = { ...network, ipv6Address: 'fd42:70::2', ports: {
    '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }],
    '53/udp': [{ HostIp: '::', HostPort: '1053' }],
  }, secondaryEndpoints: [
    { driver: 'custom', interfaceName: 'eth1', ports: {} },
    { driver: 'bridge', interfaceName: 'eth2', ipAddress: '', ipv6Address: '', ports: {
      '90/tcp': [{ HostIp: '0.0.0.0', HostPort: '19000' }],
    } },
  ] };
  store.get = async () => ({ network: endpoint });
  await networks.cleanupHostResources('abcdef1234567890');
  const output = await commands();
  assert.match(output, /iptables -t nat -D PREROUTING .* -d 127\.0\.0\.1 --dport 18080 .* --to-destination [\d.]+:80/);
  assert.match(output, /ip6tables -t nat -D OUTPUT .* --dport 1053 .* --to-destination \[fd42:70::2\]:53/);
  assert.doesNotMatch(output, /ip link del/, 'the kernel has already removed the interface');
  assert.doesNotMatch(output, /19000|eth1/);
  store.get = async () => ({ network: { mode: 'none' } });
  await networks.cleanupHostResources('missing');
  store.get = async () => {throw new Error('missing');};
  await networks.cleanupHostResources('missing');
});

test('Removing a network keeps a bridge that the daemon did not make', async (t) => {
  const { networks, root, commands } = await fixture(t);
  await writeFile(join(root, 'ip'), `#!/bin/sh
echo "ip $*" >> "$DRIVER_LOG"
case "$*" in
  "link show dev made-by-us") echo "7: made-by-us: <UP>"; echo "    alias docker-typescript" ;;
  "link show dev made-by-user") echo "8: made-by-user: <UP>"; echo "    alias not docker-typescript" ;;
esac
`);
  const create = (Name, bridge) => networks.createNetwork({ Name, ...(bridge ? { Options: { 'com.docker.network.bridge.name': bridge } } : {}) });
  const ids = await Promise.all([create('user', 'made-by-user'), create('own', 'made-by-us'), create('gone', 'missing'), create('generated')]);
  for (const { Id } of ids) {await networks.removeNetwork(Id);}
  const deleted = [...(await commands()).matchAll(/^ip link del (.*)$/gm)].map(([, name]) => name);
  assert.equal(deleted.length, 2);
  assert.equal(deleted[0], 'made-by-us');
  assert.match(deleted[1], /^dtsn/);
});
