import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as socketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  configureContainerNetwork, connectContainerEndpoint, disconnectContainerEndpoint,
  ensureSwarmNetworkBridge, hostVethName, removeRootlessBridge, removeSharedPortBindings, runNetworkCommand,
  rootlessProxyTargets, slirpApi, stopRootlessNetwork,
} from '../dist/containers/network-hook.js';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-hook-'));
  const log = join(root, 'commands');
  const oldEnv = { PATH: process.env.PATH, HOOK_LOG: process.env.HOOK_LOG,
    HOOK_FAIL_MASTER: process.env.HOOK_FAIL_MASTER, HOOK_SHOW_LINKS: process.env.HOOK_SHOW_LINKS,
    HOOK_IP_ADDR4: process.env.HOOK_IP_ADDR4, HOOK_IP_ADDR6: process.env.HOOK_IP_ADDR6 };
  const script = [
    '#!/bin/sh',
    'name=${0##*/}',
    'printf "%s %s\\n" "$name" "$*" >> "$HOOK_LOG"',
    'case "$name" in',
    '  ip)',
    '    case "$*" in',
    '      "link show dev "*) [ "$HOOK_SHOW_LINKS" = 1 ] && exit 0; exit 1 ;;',
    '      "-details link show "*) printf "vxlan id 999\\n" ;;',
    '      "-o -4 address show "*) printf "%s" "$HOOK_IP_ADDR4" ;;',
    '      "-o -6 address show "*) printf "%s" "$HOOK_IP_ADDR6" ;;',
    '      *" master "*) if [ "$HOOK_FAIL_MASTER" = 1 ]; then printf "master failed" >&2; exit 1; fi ;;',
    '    esac ;;',
    '  nsenter)',
    '    case " $* " in',
    '      *" link show dev "*) [ "$HOOK_SHOW_LINKS" = 1 ] && exit 0; exit 1 ;;',
    '      *" -C "*) exit 1 ;;',
    '    esac ;;',
    '  iptables|ip6tables)',
    '    case " $* " in *" -C "*) exit 1 ;; esac ;;',
    'esac',
    'exit 0',
  ].join('\n');
  for (const name of ['ip', 'nsenter', 'sysctl', 'iptables', 'ip6tables', 'bridge']) {
    await writeFile(join(root, name), script, { mode: 0o700 });
    await chmod(join(root, name), 0o700);
  }
  process.env.PATH = root;
  process.env.HOOK_LOG = log;
  delete process.env.HOOK_FAIL_MASTER;
  delete process.env.HOOK_SHOW_LINKS;
  delete process.env.HOOK_IP_ADDR4;
  delete process.env.HOOK_IP_ADDR6;
  t.after(async () => {
    for (const [name, value] of Object.entries(oldEnv)) {
      if (value === undefined) {delete process.env[name];}
      else {process.env[name] = value;}
    }
    await rm(root, { recursive: true, force: true });
  });
  const endpoint = {
    endpointId: 'endpoint', interfaceName: 'eth0', driver: 'bridge', aliases: [], links: [],
    gatewayPriority: 0, networkName: 'bridge', internal: false, ipAddress: '172.28.70.2',
    ipv6Address: 'fd42:70::2', gateway: '172.28.70.1', ipv6Gateway: 'fd42:70::1',
    prefixLength: 24, ipv6PrefixLength: 64, networkId: '123456789abcdef',
    macAddress: '02:42:ac:1c:46:02', bridgeName: 'dts-test', subnet: '172.28.70.0/24',
    ipv6Subnet: 'fd42:70::/64', rootless: false,
    ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '18080' }],
      '53/udp': [{ HostIp: '::', HostPort: '1053' }] },
  };
  const plan = { ...endpoint, mode: 'bridge', namespacePath: '', containerId: 'abcdef1234567890',
    slirpPidPath: join(root, 'slirp.pid') };
  const state = { id: plan.containerId, pid: 12345, bundle: root };
  const commands = () => readFile(log, 'utf8');
  return { root, endpoint, plan, state, commands };
}

test('Bridge hooks configure dual-stack routes and published ports, then remove them', async (t) => {
  const { endpoint, plan, state, commands } = await fixture(t);
  await configureContainerNetwork(state, plan);
  let output = await commands();
  assert.match(output, /ip link add dts-test type bridge/);
  assert.match(output, /ip -6 address replace fd42:70::1\/64 dev dts-test/);
  assert.match(output, /sysctl -w net\.ipv4\.ip_forward=1/);
  assert.match(output, /ip6tables .* -A POSTROUTING/);
  assert.match(output, /nsenter .* ip -6 route replace default via fd42:70::1 dev eth0/);
  assert.match(output, /iptables .* -A PREROUTING .* --to-destination 172\.28\.70\.2:80/);
  assert.match(output, /ip6tables .* -A PREROUTING .* --to-destination \[fd42:70::2\]:53/);
  assert.equal(hostVethName(plan.containerId, 'eth0'), 'vabcdef1234567');
  assert.notEqual(hostVethName(plan.containerId, 'eth1'), hostVethName(plan.containerId, 'eth2'));
  const replacement = { ...endpoint, interfaceName: 'eth1', gateway: '172.28.71.1', ipv6Gateway: 'fd42:71::1' };
  await disconnectContainerEndpoint(state.pid, endpoint, true, replacement, undefined, true, replacement);
  output = await commands();
  assert.match(output, /nsenter .* ip route del default via 172\.28\.70\.1/);
  assert.match(output, /nsenter .* ip -6 route replace default via fd42:71::1 dev eth1/);
  assert.match(output, /ip6tables .* -D PREROUTING/);
});

test('Bridge hooks clean up failed connections and validate overlay interfaces', async (t) => {
  const { endpoint, plan, state, commands } = await fixture(t);
  process.env.HOOK_FAIL_MASTER = '1';
  await assert.rejects(connectContainerEndpoint(plan.containerId, state.pid, endpoint, true), /master failed/);
  assert.match(await commands(), /ip link del vabcdef1234567/);
  delete process.env.HOOK_FAIL_MASTER;
  const overlay = { ...endpoint, driver: 'overlay', vxlanId: 1234, vxlanPort: 4789,
    peers: [{ nodeId: 'peer', name: 'peer', address: '192.0.2.10' }] };
  await ensureSwarmNetworkBridge(overlay);
  const output = await commands();
  assert.match(output, /ip link add dtsvx12345678 type vxlan id 1234 dstport 4789 nolearning/);
  assert.match(output, /bridge fdb append .* dst 192\.0\.2\.10/);
  process.env.HOOK_SHOW_LINKS = '1';
  await assert.rejects(ensureSwarmNetworkBridge(overlay), /conflicting VNI/);
  delete process.env.HOOK_SHOW_LINKS;
  assert.equal((await runNetworkCommand('ip', ['link', 'show', 'dev', 'missing'], true)).code, 1);
  await assert.rejects(runNetworkCommand('ip', ['link', 'show', 'dev', 'missing']), /failed/);
});

test('Rootless namespace hooks configure and remove bridge rules without host commands', async (t) => {
  const { endpoint, plan, state, root, commands } = await fixture(t);
  const namespace = { pid: 23456, directory: root };
  const rootless = { ...plan, rootless: true, rootlessNamespace: namespace, ports: {} };
  await configureContainerNetwork(state, rootless);
  await removeRootlessBridge({ ...endpoint, ports: {}, rootless: true }, namespace.pid);
  const output = await commands();
  assert.match(output, /ip link set lo up/);
  assert.match(output, /nsenter .* ip link add dts-test type bridge/);
  assert.match(output, /nsenter .* ip -6 address replace fd42:70::1\/64 dev dts-test nodad/);
  assert.match(output, /nsenter .* iptables -w -t nat -A POSTROUTING/);
  assert.match(output, /nsenter .* ip link del dts-test/);
  await configureContainerNetwork(state, { ...plan, mode: 'none' });
  await stopRootlessNetwork(plan.slirpPidPath, state.pid);
  assert.match(await commands(), /nsenter .* ip link del tap0/);
  assert.deepEqual(await rootlessProxyTargets(plan.slirpPidPath), []);
});

test('Plugin network joins validate interfaces and release failed joins', async (t) => {
  const { endpoint, plan, state, root, commands } = await fixture(t);
  const socketPath = join(root, 'plugin.sock');
  const calls = [];
  let invalid = false;
  const server = httpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {chunks.push(chunk);}
    calls.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (request.url === '/NetworkDriver.Join') {
      response.end(JSON.stringify({ InterfaceName: { SrcName: invalid ? 'invalid name' : 'vplugin',
        DstPrefix: 'eth' }, Gateway: '172.28.70.1', GatewayIPv6: 'fd42:70::1',
      StaticRoutes: [{ Destination: '192.0.2.0/24', RouteType: 0, NextHop: '172.28.70.1' }] }));
    } else {response.end('{}');}
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const plugin = { ...endpoint, driver: 'example', pluginSocketPath: socketPath, ports: {} };
  const joined = await connectContainerEndpoint(plan.containerId, state.pid, plugin, true);
  assert.equal(joined.interfaceName, 'eth0');
  assert.deepEqual(calls.map((call) => call.path), ['/NetworkDriver.Join', '/NetworkDriver.ProgramExternalConnectivity']);
  assert.match(await commands(), /nsenter .* ip route replace 192\.0\.2\.0\/24 via 172\.28\.70\.1/);
  invalid = true;
  await assert.rejects(connectContainerEndpoint(plan.containerId, state.pid, plugin, true), /invalid source interface/);
  assert.deepEqual(calls.slice(-3).map((call) => call.path), [
    '/NetworkDriver.Join', '/NetworkDriver.RevokeExternalConnectivity', '/NetworkDriver.Leave',
  ]);
  await disconnectContainerEndpoint(state.pid, plugin, true);
  assert.deepEqual(calls.slice(-2).map((call) => call.path), [
    '/NetworkDriver.RevokeExternalConnectivity', '/NetworkDriver.Leave',
  ]);
});

test('Slirp API parses replies and reports errors', async (t) => {
  const { root } = await fixture(t);
  const socketPath = join(root, 'api.sock');
  const requests = [];
  const server = socketServer({ allowHalfOpen: true }, (socket) => {
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const request = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(request);
      socket.end(JSON.stringify(request.execute === 'fail' ? { error: { desc: 'forward failed' } } : { entries: [] }));
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.deepEqual(await slirpApi(socketPath, { execute: 'list_hostfwd' }), { entries: [] });
  await assert.rejects(slirpApi(socketPath, { execute: 'fail' }), /forward failed/);
  assert.equal(requests.length, 2);
});

test('Rootless published ports register, proxy and roll back shared forwards', async (t) => {
  const { root, endpoint, plan, state, commands } = await fixture(t);
  const socketPath = join(root, 'api.sock');
  const slirpPidPath = join(root, 'slirp.pid');
  await writeFile(slirpPidPath + '.socket-path', socketPath);
  const forwards = [];
  let nextId = 0;
  const server = socketServer({ allowHalfOpen: true }, (socket) => {
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const request = JSON.parse(Buffer.concat(chunks).toString());
      const args = request.arguments;
      let reply = {};
      if (request.execute === 'list_hostfwd') {reply = { entries: forwards };}
      if (request.execute === 'add_hostfwd') {
        if (args.host_port === 19000) {reply = { error: { desc: 'port unavailable' } };}
        else {forwards.push({ id: nextId++, ...args });}
      }
      if (request.execute === 'remove_hostfwd') {
        const index = forwards.findIndex((forward) => forward.id === args.id);
        if (index >= 0) {forwards.splice(index, 1);}
      }
      socket.end(JSON.stringify(reply));
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const namespace = { pid: 23456, directory: root };
  const published = { ...endpoint, rootless: true, ports: {
    '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }],
    '53/udp': [{ HostIp: '::', HostPort: '1053' }],
  } };
  await connectContainerEndpoint(plan.containerId, state.pid, published, true, true, slirpPidPath, namespace);
  assert.equal(forwards.length, 2);
  assert.equal(forwards[0].host_port, 18080);
  assert.equal(forwards[1].host_addr, '127.0.0.1');
  const proxies = await rootlessProxyTargets(slirpPidPath);
  assert.equal(proxies.length, 1);
  assert.equal(proxies[0].proxy.hostPort, 1053);
  assert.match(await commands(), /iptables .* -A PREROUTING .* --to-destination 172\.28\.70\.2:80/);
  await removeSharedPortBindings(published, namespace, slirpPidPath);
  assert.deepEqual(forwards, []);
  assert.deepEqual(await rootlessProxyTargets(slirpPidPath), []);
  assert.match(await commands(), /iptables .* -D PREROUTING/);

  const failed = { ...published, ports: {
    '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }, { HostIp: '127.0.0.1', HostPort: '19000' }],
  } };
  await assert.rejects(connectContainerEndpoint(plan.containerId, state.pid, failed, true, true, slirpPidPath, namespace),
    /port unavailable/);
  assert.deepEqual(forwards, []);
  await assert.rejects(connectContainerEndpoint(plan.containerId, state.pid,
    { ...published, ports: { '80/sctp': [{ HostIp: '127.0.0.1', HostPort: '18080' }] } },
    true, true, slirpPidPath, namespace), /TCP and UDP/);
  await assert.rejects(connectContainerEndpoint(plan.containerId, state.pid, { ...published, ipAddress: '' },
    true, true, slirpPidPath, namespace), /requires an IPv4/);
});

test('Swarm network assignments synchronize peers, routes and address cleanup', async (t) => {
  const { root, commands } = await fixture(t);
  t.mock.method(process, 'getuid', () => 0);
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  const assignment = {
    Id: 'abcdef1234567890', Name: 'swarm-app', Driver: 'overlay', Scope: 'swarm', EnableIPv6: true,
    Options: { 'com.docker.network.driver.overlay.vxlanid_list': '1234' },
    IPAM: { Config: [{ Subnet: '172.28.90.0/24', Gateway: '172.28.90.1' },
      { Subnet: 'fd42:90::/64', Gateway: 'fd42:90::1' }] },
    Peers: [{ NodeID: 'local', IP: '192.0.2.1' }, { NodeID: 'peer', IP: '192.0.2.2' },
      { NodeID: 'duplicate', IP: '192.0.2.2' }, { NodeID: 'invalid', IP: 'invalid' }],
    ReservedAddresses: ['172.28.90.5', 'bad', '172.28.90.5'],
  };
  await networks.importSwarmNetwork(assignment, 4789, 'local');
  const inspected = await networks.inspectNetwork(assignment.Id);
  assert.equal(inspected.Scope, 'swarm');
  assert.equal(inspected.IPAM.Config.length, 2);
  process.env.HOOK_SHOW_LINKS = '1';
  await networks.importSwarmNetwork({ ...assignment, Peers: [{ NodeID: 'next', IP: '192.0.2.3' }] }, 4789, 'local');
  let output = await commands();
  assert.match(output, /bridge fdb del .* dst 192\.0\.2\.2/);
  assert.match(output, /bridge fdb append .* dst 192\.0\.2\.3/);
  delete process.env.HOOK_SHOW_LINKS;
  process.env.HOOK_IP_ADDR4 = '2: bridge inet 172.28.90.1/24 scope global\n2: bridge inet 172.28.90.99/24 scope global\n';
  process.env.HOOK_IP_ADDR6 = '2: bridge inet6 fd42:90::1/64 scope global\n2: bridge inet6 fd42:90::99/64 scope global\n';
  await networks.updateSwarmNetworkRoutingTargets(assignment.Id, [
    { virtualIP: '172.28.90.5', backends: ['172.28.90.6', '172.28.90.7', 'bad'], publishedPort: 18080, targetPort: 80, protocol: 'TCP' },
    { virtualIP: 'fd42:90::5', backends: ['fd42:90::6'], publishedPort: 18080, targetPort: 80, protocol: 'tcp' },
    { virtualIP: 'invalid', publishedPort: 0, targetPort: 1, protocol: 'invalid' },
  ]);
  output = await commands();
  assert.match(output, /iptables .* -A DTS-SWARM-SVC .* --probability 0\.5 .* --to-destination 172\.28\.90\.6/);
  assert.match(output, /ip6tables .* -A DTS-SWARM-SVC .* --to-destination \[fd42:90::6\]:80/);
  assert.match(output, /ip address del 172\.28\.90\.99\/24/);
  assert.match(output, /ip -6 address del fd42:90::99\/64/);
  assert.match(output, /ip -6 address replace fd42:90::5\/128/);
  await networks.updateSwarmNetworkReservations(assignment.Id, ['172.28.90.8', 'invalid']);
  await networks.refreshSwarmNetworkRoutes();
  await networks.removeNetwork(assignment.Id);
  await assert.rejects(networks.inspectNetwork(assignment.Id), { statusCode: 404 });
  await assert.rejects(networks.importSwarmNetwork({ ...assignment, Driver: 'missing' }, 4789, 'local'), { statusCode: 501 });
  await assert.rejects(networks.importSwarmNetwork(assignment, 0, 'local'), { statusCode: 400 });
  await assert.rejects(networks.importSwarmNetwork({ ...assignment, Options: {} }, 4789, 'local'), { statusCode: 400 });
});
