import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startAssignedSwarmTask } from '../dist/daemon/swarm-tasks.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';

const ingress = { Id: 'ingress-id', Name: 'ingress', Driver: 'overlay', Scope: 'swarm', Ingress: true,
  IPAM: { Config: [{ Subnet: '10.10.0.0/24' }, { Subnet: '10.10.1.0/24' }, { Subnet: 'fd10::/64' }] } };
const bridge = { Id: 'bridge-id', Name: 'bridge', Driver: 'bridge', Scope: 'local' };

function fixture() {
  const reports = [];
  const calls = [];
  let created;
  let ingressAvailable = true;
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async localNodeDescription() {return { Hostname: 'worker' };},
    async reserveTaskNetworkAddresses() {return {};},
  };
  const containers = {
    events: new EngineEventBus(), containers: { dataRoot: '/unused' },
    async list() {return [];},
    async inspectNetwork(name) {
      if (name === 'ingress' && ingressAvailable) {return ingress;}
      if (name === 'bridge') {return bridge;}
      throw new ImageEngineError(404, 'network missing');
    },
    async createNetwork(spec, state, port) {calls.push([spec, state, port]); ingressAvailable = true;},
    async create(value, _name, _platform, options) {created = { value, options }; return { Id: 'container', Warnings: [] };},
    async start() {},
    async inspect() {return { State: { Running: true, Pid: 123 }, NetworkSettings: {
      Networks: { ingress: { NetworkID: ingress.Id, IPAddress: '10.10.0.2', IPPrefixLen: 24,
        GlobalIPv6Address: 'fd10::2', GlobalIPv6PrefixLen: 64 } },
    } };},
  };
  const envelope = { task: { ID: 'task', NodeID: 'node', ServiceID: 'service', Name: 'app.1',
    Spec: { ContainerSpec: { Image: 'fixture' } },
    NetworkReservations: { 'ingress-id': { IPv4Addresses: ['10.10.0.2', '10.10.1.3'], IPv6Addresses: ['fd10::2'] } },
  }, service: { Spec: { Name: 'app' } }, resources: [] };
  const start = () => startAssignedSwarmTask(envelope, swarm, { async find() {return {}; } }, containers, {},
    defaultEngineConfig(), async (_id, status) => {reports.push(status);});
  return { envelope, containers, swarm, reports, calls, start, created: () => created, hideIngress: () => {ingressAvailable = false;} };
}

test('Default Swarm networking uses ingress and reports all reserved addresses', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const f = fixture();
  assert.equal(await f.start(), 'container');
  assert.deepEqual(f.created().value.NetworkingConfig.EndpointsConfig.ingress, {
    Aliases: ['app'], IPAMConfig: {},
  });
  const attachment = f.reports.at(-1).networksAttachments[0];
  assert.equal(attachment.Network.ID, ingress.Id);
  assert.deepEqual(attachment.Addresses, ['10.10.0.2/24', 'fd10::2/64', '10.10.1.3/24']);
});

test('Swarm networking falls back to bridge and creates ingress on a manager', async (t) => {
  const uid = t.mock.method(process, 'getuid', () => 1000);
  const fallback = fixture();
  fallback.hideIngress();
  assert.equal(await fallback.start(), 'container');
  assert.equal(fallback.created().value.HostConfig.NetworkMode, undefined);
  assert.equal(fallback.created().value.NetworkingConfig, undefined);
  uid.mock.mockImplementation(() => 0);
  const manager = fixture();
  manager.hideIngress();
  manager.swarm.info = async () => ({ swarm: { NodeID: 'node', ControlAvailable: true }, cluster: { DataPathPort: 4790 } });
  manager.swarm.dispatcherNetworkReservations = async () => ({});
  manager.swarm.dispatcherNetworkDnsRecords = async () => [];
  manager.swarm.dispatcherNetworkRoutingTargets = async () => ({});
  manager.containers.updateSwarmNetworkDnsRecords = async () => {};
  manager.containers.listNetworks = async () => [ingress];
  manager.containers.updateSwarmNetworkReservations = async () => {};
  manager.containers.updateSwarmNetworkRoutingTargets = async () => {};
  manager.containers.refreshSwarmNetworkRoutes = async () => {};
  assert.equal(await manager.start(), 'container');
  assert.equal(manager.calls[0][0].Name, 'ingress');
  assert.equal(manager.calls[0][1], 'active');
  assert.equal(manager.calls[0][2], 4790);
});

test('Swarm task networking rejects incompatible attachments and malformed reservations are ignored', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const network = { ...ingress, Id: 'network', Name: 'network' };
  const cases = [
    [[{ Target: 'host' }, { Target: 'network' }], /Host networking cannot be combined/],
    [[{ Target: 'network', DriverOpts: { option: 'value' } }], /driver options/],
    [[{ Target: 'network', Aliases: [3] }], /Aliases/],
    [[{ Target: 'network' }, { Target: 'network' }], /same network/],
    [[{}], /requires a Target/],
  ];
  for (const [networks, message] of cases) {
    const f = fixture();
    f.containers.inspectNetwork = async () => network;
    f.envelope.task.Spec.Networks = networks;
    assert.equal(await f.start(), undefined);
    assert.equal(f.reports.at(-1).state, 'rejected');
    assert.match(f.reports.at(-1).error, message);
  }
  const f = fixture();
  f.envelope.task.NetworkReservations = { 'ingress-id': { IPv4Addresses: ['invalid'], IPv6Addresses: ['invalid'] } };
  assert.equal(await f.start(), 'container');
  assert.deepEqual(f.reports.at(-1).networksAttachments[0].Addresses, ['10.10.0.2/24', 'fd10::2/64']);
});

test('Swarm tasks carry container settings, resource limits and published ports into the create request', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const f = fixture();
  Object.assign(f.envelope.task.Spec, {
    LogDriver: { Name: 'json-file', Options: { 'max-size': '10m' } },
    Resources: { Limits: { MemoryBytes: 1024, NanoCPUs: 2000, Pids: 32 }, SwapBytes: 2048, MemorySwappiness: 20 },
  });
  Object.assign(f.envelope.task.Spec.ContainerSpec, {
    Mounts: [{ Type: 'volume', Source: 'data', Target: '/data' }], Groups: ['1000'], Hosts: ['db:192.0.2.1'],
    CapabilityDrop: ['ALL'], DNSConfig: { Nameservers: ['192.0.2.53'], Search: ['example.test'], Options: ['ndots:1'] },
    Sysctls: { 'net.ipv4.ip_forward': '1' }, Ulimits: [{ Name: 'nofile', Soft: 1024, Hard: 2048 }],
    Init: true, ReadOnly: true, OomScoreAdj: 100,
  });
  f.envelope.service.Spec.EndpointSpec = { Ports: [
    { TargetPort: 80, PublishedPort: 18080, PublishMode: 'host' },
    { TargetPort: 80, PublishedPort: 28080, PublishMode: 'host' },
    { TargetPort: 53, Protocol: 'udp', PublishMode: 'ingress' },
  ] };
  assert.equal(await f.start(), 'container');
  const { HostConfig, ExposedPorts } = f.created().value;
  assert.deepEqual(HostConfig.LogConfig, { Type: 'json-file', Config: { 'max-size': '10m' } });
  assert.deepEqual([HostConfig.Memory, HostConfig.NanoCpus, HostConfig.PidsLimit, HostConfig.MemorySwap,
    HostConfig.MemorySwappiness], [1024, 2000, 32, 2048, 20]);
  assert.deepEqual(HostConfig.Mounts, f.envelope.task.Spec.ContainerSpec.Mounts);
  assert.deepEqual(HostConfig.GroupAdd, ['1000']);
  assert.deepEqual(HostConfig.ExtraHosts, ['db:192.0.2.1']);
  assert.deepEqual(HostConfig.CapDrop, ['ALL']);
  assert.deepEqual([HostConfig.DNS, HostConfig.DNSSearch, HostConfig.DNSOptions],
    [['192.0.2.53'], ['example.test'], ['ndots:1']]);
  assert.deepEqual(HostConfig.Sysctls, { 'net.ipv4.ip_forward': '1' });
  assert.deepEqual(HostConfig.Ulimits, [{ Name: 'nofile', Soft: 1024, Hard: 2048 }]);
  assert.deepEqual([HostConfig.Init, HostConfig.ReadonlyRootfs, HostConfig.OomScoreAdj], [true, true, 100]);
  assert.deepEqual(ExposedPorts, { '80/tcp': {}, '53/udp': {} });
  assert.deepEqual(HostConfig.PortBindings['80/tcp'], [
    { HostIp: '0.0.0.0', HostPort: '18080' }, { HostIp: '0.0.0.0', HostPort: '28080' },
  ]);
  // Without root the daemon listens on the port of the service and passes the traffic on.
  assert.deepEqual(HostConfig.PortBindings['53/udp'], process.getuid() === 0 ? undefined : [{ HostIp: '127.0.0.1', HostPort: '0' }]);
});
