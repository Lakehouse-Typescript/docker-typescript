import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { refreshAssignedSwarmTask, removeStaleAssignedSwarmTasks, startAssignedSwarmTask, stopAssignedSwarmTask } from '../dist/daemon/routes.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

test('Swarm tasks render resources and report container lifecycle', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-'));
  const fileDirectories = [];
  t.after(async () => {
    await Promise.all(fileDirectories.map((path) => rm(path, { recursive: true, force: true })));
    await rm(root, { recursive: true, force: true });
  });
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const secret = await swarm.createSecret({ Name: 'token', Data: Buffer.from('value').toString('base64') });
  const configFile = await swarm.createConfig({ Name: 'settings', Templating: { Name: 'golang' },
    Data: Buffer.from('{{env "MODE"}}:{{secret "token"}}:{{.Service.Name}}').toString('base64') });
  const spec = {
    Name: 'app', TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=prod'],
      Secrets: [{ SecretID: secret.Id, SecretName: 'token', File: { Name: 'token', Mode: 0o400 } }],
      Configs: [{ ConfigID: configFile.Id, ConfigName: 'settings', File: { Name: '/etc/settings', UID: '123' } }],
      ReadOnly: true, DNSConfig: { Nameservers: ['1.1.1.1'] }, CapabilityDrop: ['ALL'],
    }, Resources: { Limits: { MemoryBytes: 1024, NanoCPUs: 1000, Pids: 10 } } },
    Mode: { Replicated: { Replicas: 1 } }, Networks: [{ Target: 'host' }],
  };
  const { ID } = await swarm.createService(spec);
  const [task] = await swarm.scheduleService(ID);
  const service = await swarm.inspectService(ID);
  const envelope = { task: { ...task, NetworkReservations: {} }, service, resources: [] };
  const events = new EngineEventBus();
  let created;
  const containers = {
    events, containers: { dataRoot: root },
    async list() {return [];}, async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {}, async refreshSwarmNetworkRoutes() {},
    async create(value, name, platform, options) {
      created = { value, name, platform, options };
      fileDirectories.push(options.swarmFileDirectory);
      const contents = await Promise.all(value.HostConfig.Mounts.map((mount) => readFile(mount.Source, 'utf8')));
      assert.deepEqual(contents, ['value', 'prod:value:app']);
      return { Id: 'container', Warnings: [] };
    },
    async start() {},
    async inspect() {return { State: { Running: true, Pid: 123 }, NetworkSettings: {} };},
  };
  const reports = [];
  const report = async (id, status) => {assert.equal(id, task.ID); reports.push(status);};
  const imageStore = { async find() {return {};}};
  assert.equal(await startAssignedSwarmTask(envelope, swarm, imageStore, containers, {}, config, report), 'container');
  assert.deepEqual(reports.map((item) => item.state), ['preparing', 'starting', 'running']);
  assert.equal(created.value.HostConfig.NetworkMode, 'host');
  assert.equal(created.value.HostConfig.ReadonlyRootfs, true);
  assert.equal(created.value.HostConfig.Memory, 1024);
  assert.deepEqual(created.value.HostConfig.DNS, ['1.1.1.1']);
  assert.deepEqual(created.options.swarmFileMounts.map(({ kind, mode, uid }) => ({ kind, mode, uid })), [
    { kind: 'secret', mode: 0o400, uid: undefined }, { kind: 'config', mode: 0o444, uid: '123' },
  ]);
  assert.equal(events.since(0).at(-1).Action, 'start');

  const invalid = structuredClone(envelope);
  invalid.task.Spec.ContainerSpec.Configs[0].File.Name = '/run/secrets/token';
  reports.length = 0;
  await startAssignedSwarmTask(invalid, swarm, imageStore, containers, {}, config, report);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /distinct files/);
});

test('Swarm task recovery, refresh and cleanup handle stopped containers', async () => {
  const reports = [];
  const calls = [];
  const swarm = { async info() {return { swarm: { NodeID: 'node' } };} };
  const containers = {
    async list() {return [
      { Id: 'old-container', Labels: { 'com.docker.swarm.node.id': 'node', 'com.docker.swarm.task.id': 'old' } },
      { Id: 'keep-container', Labels: { 'com.docker.swarm.node.id': 'node', 'com.docker.swarm.task.id': 'keep' } },
    ];},
    async inspect() {return { State: { Running: false, ExitCode: 0, Pid: 0 } };},
    async stop(id) {calls.push(['stop', id]);},
    async remove(id) {calls.push(['remove', id]);},
  };
  const plugins = {
    async releaseSwarmTask(id) {calls.push(['release', id]);},
    async releaseStaleSwarmTasks(ids) {calls.push(['stale', ids]);},
    async swarmTaskMatches() {return false;},
  };
  const report = async (id, status) => reports.push([id, status]);
  const envelope = { task: { ID: 'keep', Spec: {} }, service: { Spec: { Mode: { ReplicatedJob: {} } } }, resources: [] };
  await refreshAssignedSwarmTask(envelope, 'keep-container', swarm, containers, plugins, report);
  assert.equal(reports[0][1].state, 'complete');
  await refreshAssignedSwarmTask({ ...envelope, task: { ID: 'plugin', ServiceID: 'service', Spec: { Runtime: 'plugin' } } },
    undefined, swarm, containers, plugins, report);
  assert.equal(reports[1][1].state, 'failed');
  containers.inspect = async () => {throw new ImageEngineError(404, 'missing');};
  await refreshAssignedSwarmTask(envelope, 'keep-container', swarm, containers, plugins, report);
  assert.match(reports[2][1].message, /no longer available/);
  await removeStaleAssignedSwarmTasks(['keep'], swarm, containers, plugins);
  assert.deepEqual(calls.slice(-4), [['release', 'old'], ['stop', 'old-container'], ['remove', 'old-container'], ['stale', ['keep']]]);
  await stopAssignedSwarmTask('keep', 'keep-container', containers, plugins);
  assert.deepEqual(calls.slice(-3), [['release', 'keep'], ['stop', 'keep-container'], ['remove', 'keep-container']]);
});

test('Swarm task networking reports reserved addresses and host-published ports', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-network-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const swarm = new SwarmEngine(root, config);
  await swarm.initialize();
  await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const network = { Id: 'network-id', Name: 'app-net', Scope: 'swarm', Driver: 'overlay',
    IPAM: { Config: [{ Subnet: '172.28.61.0/24', Gateway: '172.28.61.1' },
      { Subnet: 'fd42:61::/64', Gateway: 'fd42:61::1' }] } };
  const spec = { Name: 'app', TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=prod'] } },
    Networks: [{ Target: network.Id, Aliases: ['web'] }], Mode: { Replicated: { Replicas: 1 } },
    EndpointSpec: { Ports: [{ Name: 'http', TargetPort: 80, PublishedPort: 18080, Protocol: 'tcp', PublishMode: 'host' }] } };
  const { ID } = await swarm.createService(spec);
  const [task] = await swarm.scheduleService(ID);
  const service = await swarm.inspectService(ID);
  const calls = [];
  const reports = [];
  let created;
  const containers = {
    events: new EngineEventBus(), containers: { dataRoot: root },
    async list() {return [];},
    async listNetworks() {return [network];},
    async inspectNetwork(target) {assert.equal(target, network.Id); return network;},
    async importSwarmNetwork(value, port) {calls.push(['import', value.Id, port]);},
    async networkOccupiedAddresses() {return ['172.28.61.2'];},
    async updateSwarmNetworkDnsRecords(records) {calls.push(['dns', records.length]);},
    async updateSwarmNetworkReservations(id) {calls.push(['reservations', id]);},
    async updateSwarmNetworkRoutingTargets(id) {calls.push(['routes', id]);},
    async refreshSwarmNetworkRoutes() {calls.push(['refresh']);},
    async create(value, name, platform, options) {created = { value, name, platform, options }; return { Id: 'container', Warnings: [] };},
    async start(id) {assert.equal(id, 'container');},
    async inspect() {
      const address = created.value.NetworkingConfig.EndpointsConfig['app-net'].IPAMConfig;
      return { State: { Running: true, Pid: 123 }, NetworkSettings: {
        Networks: { 'app-net': { NetworkID: network.Id, IPAddress: address.IPv4Address, IPPrefixLen: 24,
          GlobalIPv6Address: address.IPv6Address, GlobalIPv6PrefixLen: 64 } },
        Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '18080' }] },
      } };
    },
  };
  const envelope = { task, service, resources: [], networks: [network], dataPathPort: 4790 };
  const report = async (_id, status) => {reports.push(status);};
  const images = { async find() {return {}; } };
  assert.equal(await startAssignedSwarmTask(envelope, swarm, images, containers, {}, config, report), 'container');
  const endpoint = created.value.NetworkingConfig.EndpointsConfig['app-net'];
  assert.deepEqual(endpoint.Aliases, ['app', 'web']);
  assert.notEqual(endpoint.IPAMConfig.IPv4Address, '172.28.61.2');
  assert.ok(endpoint.IPAMConfig.IPv6Address);
  assert.deepEqual(created.value.HostConfig.PortBindings['80/tcp'], [{ HostIp: '0.0.0.0', HostPort: '18080' }]);
  const running = reports.at(-1);
  assert.deepEqual(running.portStatus, { Ports: [{ Name: 'http', TargetPort: 80, PublishedPort: 18080,
    Protocol: 'tcp', PublishMode: 'host' }] });
  assert.equal(running.networksAttachments[0].Addresses.length, 2);
  assert.deepEqual(calls[0], ['import', network.Id, 4790]);
  assert.ok(calls.some(([action]) => action === 'routes'));

  reports.length = 0;
  const invalid = { ...envelope, task: { ...task, Spec: { ...task.Spec, Networks: [{ Target: 'host' }, { Target: network.Id }] } } };
  assert.equal(await startAssignedSwarmTask(invalid, swarm, images, containers, {}, config, report), undefined);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /Host networking cannot be combined/);
});

test('Assigned tasks recover containers, report failures and manage plugin ownership', async () => {
  const events = new EngineEventBus();
  const reports = [];
  const calls = [];
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async localNodeDescription() {return { Hostname: 'worker' };},
    async reserveTaskNetworkAddresses() {return {};},
  };
  let existing = 'existing';
  let state = { Running: true, Pid: 123 };
  let startFailure;
  const containers = {
    events, containers: { dataRoot: '/unused' },
    async list() {return existing ? [{ Id: existing, Labels: { 'com.docker.swarm.task.id': 'task',
      'com.docker.swarm.node.id': 'node' } }] : [];},
    async inspect() {return { State: state, NetworkSettings: {} };},
    async create() {calls.push('create'); return { Id: 'new-container', Warnings: ['fixture warning'] };},
    async start() {calls.push('start'); if (startFailure) {throw startFailure;}},
    async stop(id) {calls.push('stop:' + id);},
    async remove(id) {calls.push('remove:' + id);},
  };
  let matches = true;
  const plugins = {
    async prepareSwarmTask(id, service, spec) {calls.push(['plugin', id, service, spec]); return { Id: 'plugin', Enabled: true };},
    async swarmTaskMatches() {return matches;},
    async releaseSwarmTask(id) {calls.push('release:' + id);},
    async releaseStaleSwarmTasks(ids) {calls.push(['stale', ids]);},
  };
  const images = { async find() {return {}; } };
  const config = defaultEngineConfig();
  const envelope = { task: { ID: 'task', NodeID: 'node', ServiceID: 'service', Name: 'app.1',
    Spec: { ContainerSpec: { Image: 'fixture' }, Networks: [{ Target: 'host' }] } },
  service: { Spec: { Name: 'app', Mode: { ReplicatedJob: {} }, EndpointSpec: { Ports: [{ TargetPort: 80 }] } } }, resources: [] };
  const report = async (_id, status) => {reports.push(status);};
  const start = (value) => startAssignedSwarmTask(value, swarm, images, containers, plugins, config, report);
  assert.equal(await start(envelope), 'existing');
  assert.equal(reports.at(-1).state, 'running');
  assert.equal(reports.at(-1).pid, 123);
  state = { Running: false, ExitCode: 0, Pid: 0 };
  assert.equal(await start(envelope), 'existing');
  assert.equal(reports.at(-1).state, 'complete');
  await refreshAssignedSwarmTask({ ...envelope, service: { Spec: { Mode: { Replicated: {} } } } },
    'existing', swarm, containers, plugins, report);
  assert.equal(reports.at(-1).state, 'failed');
  existing = undefined;
  startFailure = new Error('runtime unavailable');
  const failedContainer = await start(envelope);
  assert.equal(failedContainer, 'new-container', JSON.stringify(reports.at(-1)));
  assert.deepEqual(reports.slice(-2).map(({ state }) => state), ['starting', 'failed']);
  assert.match(reports.at(-1).error, /runtime unavailable/);
  assert.ok(events.since(0).some(({ Action }) => Action === 'die'));
  const invalid = structuredClone(envelope);
  invalid.task.Spec.Networks = [{ Target: 'host', Aliases: ['app'] }];
  await start(invalid);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /host network aliases/);
  const pluginTask = { ...envelope, task: { ...envelope.task, Spec: { Runtime: 'plugin', PluginSpec: { Disabled: false } } } };
  assert.equal(await start(pluginTask), undefined);
  assert.equal(reports.at(-1).state, 'running');
  assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'plugin'));
  await refreshAssignedSwarmTask(pluginTask, undefined, swarm, containers, plugins, report);
  matches = false;
  await refreshAssignedSwarmTask(pluginTask, undefined, swarm, containers, plugins, report);
  assert.equal(reports.at(-1).state, 'failed');
  await removeStaleAssignedSwarmTasks(['task'], swarm, containers, plugins);
  assert.deepEqual(calls.at(-1), ['stale', ['task']]);
  await stopAssignedSwarmTask('task', undefined, containers, plugins);
  assert.equal(calls.at(-1), 'release:task');
});
