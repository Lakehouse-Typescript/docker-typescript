import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { importAssignedNetworks, refreshAssignedSwarmTask, removeStaleAssignedSwarmTasks, startAssignedSwarmTask, stopAssignedSwarmTask } from '../dist/daemon/swarm-tasks.js';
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
  const dependentConfig = await swarm.createConfig({ Name: 'dependent', Templating: { Name: 'golang' },
    Data: Buffer.from('{{config "/etc/settings"}}:{{env "MISSING"}}:{{.Service.Name}}').toString('base64') });
  const spec = {
    Name: 'app', TaskTemplate: { ContainerSpec: { Image: 'fixture', Env: ['MODE=prod'],
      Secrets: [{ SecretID: secret.Id, SecretName: 'token', File: { Name: 'token', Mode: 0o400 } }],
      Configs: [
        { ConfigID: configFile.Id, ConfigName: 'settings', File: { Name: '/etc/settings', UID: '123' } },
        { ConfigID: dependentConfig.Id, ConfigName: 'dependent', File: { Name: '/etc/dependent' } },
      ],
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
      assert.deepEqual(contents, ['value', 'prod:value:app', 'prod:value:app::app']);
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
  assert.equal(created.options.swarmTask, true);
  assert.equal(created.value.HostConfig.ReadonlyRootfs, true);
  assert.equal(created.value.HostConfig.Memory, 1024);
  assert.deepEqual(created.value.HostConfig.DNS, ['1.1.1.1']);
  assert.deepEqual(created.options.swarmFileMounts.map(({ kind, mode, uid }) => ({ kind, mode, uid })), [
    { kind: 'secret', mode: 0o400, uid: undefined }, { kind: 'config', mode: 0o444, uid: '123' },
    { kind: 'config', mode: 0o444, uid: undefined },
  ]);
  assert.equal(events.since(0).at(-1).Action, 'start');

  const invalid = structuredClone(envelope);
  invalid.task.Spec.ContainerSpec.Configs[0].File.Name = '/run/secrets/token';
  reports.length = 0;
  await startAssignedSwarmTask(invalid, swarm, imageStore, containers, {}, config, report);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /distinct files/);

  const missingSecret = await swarm.createSecret({ Name: 'missing-reference', Templating: { Name: 'golang' },
    Data: Buffer.from('{{secret "absent"}}').toString('base64') });
  const missingTemplate = structuredClone(envelope);
  missingTemplate.task.Spec.ContainerSpec.Secrets = [{ SecretID: missingSecret.Id, SecretName: 'missing-reference',
    File: { Name: 'missing-reference' } }];
  missingTemplate.task.Spec.ContainerSpec.Configs = [];
  reports.length = 0;
  await startAssignedSwarmTask(missingTemplate, swarm, imageStore, containers, {}, config, report);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /secret target absent not found/);

  const firstCycleSecret = await swarm.createSecret({ Name: 'cycle-first', Templating: { Name: 'golang' },
    Data: Buffer.from('{{secret "cycle-second"}}').toString('base64') });
  const secondCycleSecret = await swarm.createSecret({ Name: 'cycle-second', Templating: { Name: 'golang' },
    Data: Buffer.from('{{secret "cycle-first"}}').toString('base64') });
  const cyclicTemplate = structuredClone(envelope);
  cyclicTemplate.task.Spec.ContainerSpec.Secrets = [
    { SecretID: firstCycleSecret.Id, SecretName: 'cycle-first', File: { Name: 'cycle-first' } },
    { SecretID: secondCycleSecret.Id, SecretName: 'cycle-second', File: { Name: 'cycle-second' } },
  ];
  cyclicTemplate.task.Spec.ContainerSpec.Configs = [];
  reports.length = 0;
  await startAssignedSwarmTask(cyclicTemplate, swarm, imageStore, containers, {}, config, report);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /cyclic Swarm resource template reference/);
});

test('Swarm task templates handle missing environment values defensively', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-env-template-'));
  const fileDirectories = [];
  t.after(async () => {
    await Promise.all(fileDirectories.map((path) => rm(path, { recursive: true, force: true })));
    await rm(root, { recursive: true, force: true });
  });
  const rendered = [];
  const containers = {
    events: new EngineEventBus(),
    containers: { dataRoot: root },
    async list() {return [];},
    async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {},
    async create(value, _name, _platform, options) {
      fileDirectories.push(options.swarmFileDirectory);
      rendered.push(await Promise.all(value.HostConfig.Mounts.map((mount) => readFile(mount.Source, 'utf8'))));
      return { Id: 'container-' + rendered.length, Warnings: [] };
    },
    async start() {},
    async inspect() {return { State: { Running: true, Pid: 123 }, NetworkSettings: {} };},
  };
  const swarm = {
    async info() {return { swarm: { NodeID: 'node' } };},
    async localNodeDescription() {return { Hostname: 'node', Platform: { Architecture: 'amd64', OS: 'linux' } };},
  };
  const resources = [{ kind: 'config', reference: 'config-id', name: 'config',
    templating: { Name: 'golang' }, data: Buffer.from('{{env "MODE"}}').toString('base64') }];
  const imageStore = { async find() {return { id: 'image' };} };
  const run = async (id, env) => {
    const task = { ID: id, NodeID: 'node', ServiceID: 'service', Name: 'service.1', NetworkReservations: {},
      Spec: { Networks: [{ Target: 'host' }], ContainerSpec: { Image: 'fixture', Env: env,
        Configs: [{ ConfigID: 'config-id', ConfigName: 'config', File: { Name: 'settings' } }] } } };
    const reports = [];
    const result = await startAssignedSwarmTask({ task, service: { Spec: { Name: 'service' } }, resources }, swarm,
      imageStore, containers, {}, defaultEngineConfig(), async (_taskId, status) => reports.push(status));
    assert.equal(reports.at(-1).state, 'running', JSON.stringify(reports));
    return result;
  };
  assert.equal(await run('missing-env', undefined), 'container-1');
  assert.equal(await run('empty-env', []), 'container-2');
  assert.deepEqual(rendered, [[''], ['']]);
});

test('Swarm secret mounts reject unavailable tmpfs space and clean up failed writes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-tmpfs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = defaultEngineConfig();
  const swarm = { async info() {return { swarm: { NodeID: 'node' } };},
    async localNodeDescription() {return { Hostname: 'node', Platform: { Architecture: 'amd64', OS: 'linux' } };},
    async inspectSecret() {return { Spec: { Name: 'token' } };}, async secretData() {return Buffer.from('secret data');} };
  const task = { ID: 'tmpfs-task', NodeID: 'node', ServiceID: 'service', Name: 'service.1', NetworkReservations: {},
    Spec: { Networks: [{ Target: 'host' }], ContainerSpec: { Image: 'fixture',
      Secrets: [{ SecretID: 'token', File: { Name: 'token' } }] } } };
  const envelope = { task, service: { Spec: { Name: 'service' } }, resources: [] };
  const containers = { events: new EngineEventBus(), containers: { dataRoot: root },
    async list() {return [];}, async listNetworks() {return [];}, async updateSwarmNetworkDnsRecords() {},
    async refreshSwarmNetworkRoutes() {}, async create() {assert.fail('tmpfs failures must prevent container creation');} };
  const reports = [];
  const report = async (id, status) => {assert.equal(id, task.ID); reports.push(status);};
  const run = () => startAssignedSwarmTask(envelope, swarm, { async find() {return { id: 'image' };} },
    containers, {}, config, report);
  const originalStatfs = fs.statfs;
  const originalWriteFile = fs.writeFile;
  try {
    fs.statfs = async () => {throw new Error('tmpfs unavailable');};
    syncBuiltinESMExports();
    await run();
    assert.match(reports.at(-1).error, /mounted host tmpfs/);

    fs.statfs = async () => ({ type: 0, bavail: 100, bsize: 4096 });
    syncBuiltinESMExports();
    await run();
    assert.match(reports.at(-1).error, /mounted host tmpfs/);

    fs.statfs = async () => ({ type: 0x01021994, bavail: 0, bsize: 4096 });
    syncBuiltinESMExports();
    await run();
    assert.match(reports.at(-1).error, /does not have enough free space/);

    fs.statfs = async () => ({ type: 0x01021994, bavail: 100, bsize: 4096 });
    fs.writeFile = async (path, ...args) => {
      if (String(path).startsWith('/dev/shm/docker-ts-swarm-')) {throw new Error('secret mount write failed');}
      return originalWriteFile(path, ...args);
    };
    syncBuiltinESMExports();
    await run();
    assert.match(reports.at(-1).error, /secret mount write failed/);
  } finally {
    fs.statfs = originalStatfs;
    fs.writeFile = originalWriteFile;
    syncBuiltinESMExports();
  }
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
  await refreshAssignedSwarmTask(envelope, 'keep-container', containers, plugins, report);
  assert.equal(reports[0][1].state, 'complete');
  await refreshAssignedSwarmTask({ ...envelope, task: { ID: 'plugin', ServiceID: 'service', Spec: { Runtime: 'plugin' } } },
    undefined, containers, plugins, report);
  assert.equal(reports[1][1].state, 'failed');
  containers.inspect = async () => {throw new ImageEngineError(404, 'missing');};
  await refreshAssignedSwarmTask(envelope, 'keep-container', containers, plugins, report);
  assert.deepEqual([reports[2][1].state, reports[2][1].error], ['failed', 'No such container: keep-container']);
  assert.deepEqual(await removeStaleAssignedSwarmTasks(['keep'], swarm, containers, plugins), ['old']);
  assert.deepEqual(calls.slice(-4), [['release', 'old'], ['stop', 'old-container'], ['remove', 'old-container'], ['stale', ['keep']]]);
  await stopAssignedSwarmTask('keep', 'keep-container', containers, plugins);
  assert.deepEqual(calls.slice(-3), [['release', 'keep'], ['stop', 'keep-container'], ['remove', 'keep-container']]);
  await stopAssignedSwarmTask('keep', 'keep-container', containers, plugins, true);
  assert.deepEqual(calls.slice(-2), [['release', 'keep'], ['stop', 'keep-container']]);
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

  const reserveTaskNetworkAddresses = swarm.reserveTaskNetworkAddresses;
  swarm.reserveTaskNetworkAddresses = async () => ({ [network.Id]: {
    IPv4Address: '172.28.61.12', IPv6Address: 'fd42:61::12', IPv4Addresses: ['172.28.61.13'],
    IPv6Addresses: ['fd42:61::13'],
  } });
  reports.length = 0;
  try {
    await startAssignedSwarmTask(envelope, swarm, images, containers, {}, config, report);
  } finally {
    swarm.reserveTaskNetworkAddresses = reserveTaskNetworkAddresses;
  }
  assert.deepEqual(reports.at(-1).networksAttachments[0].Addresses, [
    '172.28.61.12/24', 'fd42:61::12/64', '172.28.61.13/24', 'fd42:61::13/64',
  ]);

  for (const [networks, expected] of [
    ['invalid', /TaskTemplate\.Networks must be an array/],
    [[null], /network attachment 0 must be an object/],
    [[{}], /network attachment 0 requires a Target/],
    [[{ Target: network.Id, DriverOpts: { unsupported: 'value' } }], /driver options are not available/],
  ]) {
    reports.length = 0;
    const invalidNetworks = { ...envelope, task: { ...task, Spec: { ...task.Spec, Networks: networks } } };
    assert.equal(await startAssignedSwarmTask(invalidNetworks, swarm, images, containers, {}, config, report), undefined);
    assert.equal(reports.at(-1).state, 'rejected');
    assert.match(reports.at(-1).error, expected);
  }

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
  state = { Running: false, ExitCode: 3, Pid: 0, Error: 'broken' };
  await refreshAssignedSwarmTask(envelope, 'existing', containers, plugins, report);
  assert.deepEqual([reports.at(-1).state, reports.at(-1).error, reports.at(-1).exitCode], ['failed', 'task: non-zero exit (3): broken', 3]);
  existing = undefined;
  startFailure = new Error('runtime unavailable');
  const failedContainer = await start(envelope);
  assert.equal(failedContainer, 'new-container', JSON.stringify(reports.at(-1)));
  assert.deepEqual(reports.slice(-2).map(({ state }) => state), ['starting', 'failed']);
  assert.match(reports.at(-1).error, /runtime unavailable/);
  assert.equal(calls.at(-1), 'stop:new-container', 'another task takes its place');
  assert.ok(events.since(0).some(({ Action }) => Action === 'die'));
  const invalid = structuredClone(envelope);
  invalid.task.Spec.Networks = [{ Target: 'host', Aliases: ['app'] }];
  await start(invalid);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /host network aliases/);
  containers.importSwarmNetwork = async () => {throw new ImageEngineError(409, 'subnet overlaps an existing network');};
  assert.equal(await start({ ...envelope, networks: [{ Id: 'network' }] }), undefined);
  assert.deepEqual([reports.at(-1).state, reports.at(-1).error], ['rejected', 'subnet overlaps an existing network']);
  const invalidEnvironment = structuredClone(envelope);
  invalidEnvironment.task.Spec.ContainerSpec.Env = ['MODE=prod', 7];
  await start(invalidEnvironment);
  assert.equal(reports.at(-1).state, 'rejected');
  assert.match(reports.at(-1).error, /array of strings/);
  const pluginTask = { ...envelope, task: { ...envelope.task, Spec: { Runtime: 'plugin', PluginSpec: { Disabled: false } } } };
  assert.equal(await start(pluginTask), undefined);
  assert.equal(reports.at(-1).state, 'running');
  assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'plugin'));
  await refreshAssignedSwarmTask(pluginTask, undefined, containers, plugins, report);
  matches = false;
  await refreshAssignedSwarmTask(pluginTask, undefined, containers, plugins, report);
  assert.equal(reports.at(-1).state, 'failed');
  await removeStaleAssignedSwarmTasks(['task'], swarm, containers, plugins);
  assert.deepEqual(calls.at(-1), ['stale', ['task']]);
  await stopAssignedSwarmTask('task', undefined, containers, plugins);
  assert.equal(calls.at(-1), 'release:task');
});

test('Swarm task cleanup tolerates missing containers and preserves other runtime errors', async () => {
  const calls = [];
  const plugins = { async releaseSwarmTask(id) {calls.push(['release', id]);} };
  const containers = {
    async stop(id) {calls.push(['stop', id]); throw new ImageEngineError(404, 'gone');},
    async remove(id) {calls.push(['remove', id]); throw new ImageEngineError(404, 'gone');},
  };
  await stopAssignedSwarmTask('gone-task', 'gone-container', containers, plugins);
  assert.deepEqual(calls, [['release', 'gone-task'], ['stop', 'gone-container'], ['remove', 'gone-container']]);
  await assert.rejects(stopAssignedSwarmTask('broken-task', 'broken-container', {
    async stop() {throw new ImageEngineError(500, 'runtime failed');},
    async remove() {assert.fail('remove follows a successful stop');},
  }, plugins), /runtime failed/);

  await assert.rejects(stopAssignedSwarmTask('broken-remove', 'broken-container', {
    async stop() {},
    async remove() {throw new ImageEngineError(500, 'container remove failed');},
  }, plugins), /container remove failed/);

  const swarm = { async info() {return { swarm: { NodeID: 'node' } };} };
  const envelope = { task: { ID: 'running-task', Spec: {} }, service: { Spec: { Mode: { Replicated: {} } } } };
  const reports = [];
  const report = async (_id, status) => {reports.push(status);};
  const running = { async inspect() {return { State: { Running: true } };} };
  await refreshAssignedSwarmTask(envelope, 'running-container', running, plugins, report);
  assert.deepEqual(reports, []);
  await assert.rejects(refreshAssignedSwarmTask(envelope, 'broken-container', {
    async inspect() {throw new ImageEngineError(500, 'inspect failed');},
  }, plugins, report), /inspect failed/);
});

test('Assigned task helpers skip envelopes without task IDs', async () => {
  const swarm = { async info() {return { swarm: { NodeID: 'node' } };} };
  const imported = [];
  const containers = {
    async importSwarmNetwork(...args) {imported.push(args);},
    async list() {return [];},
  };
  const envelope = { task: { Spec: {} }, service: { Spec: {} }, resources: [] };
  const report = async () => assert.fail('task without an ID cannot report status');
  assert.equal(await startAssignedSwarmTask(envelope, swarm, {}, containers, {}, {}, report), undefined);
  await refreshAssignedSwarmTask(envelope, undefined, containers, {}, report);

  const unstarted = { ...envelope, task: { ID: 'unstarted', Spec: {} }, networks: [{ Id: 'network' }], dataPathPort: 4791 };
  await refreshAssignedSwarmTask(unstarted, undefined, containers, {}, report);
  await importAssignedNetworks(unstarted, swarm, containers);
  assert.deepEqual(imported, [[{ Id: 'network' }, 4791, 'node']]);
});

test('Swarm task file delivery rejects invalid references, metadata and templates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reports = [];
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async localNodeDescription() {return { Hostname: 'worker' };},
    async reserveTaskNetworkAddresses() {return {};},
    async inspectSecret(reference) {return { Spec: { Name: reference,
      ...(reference === 'unsupported-template' ? { Templating: { Name: 'other' } }
        : reference === 'missing-template-target' ? { Templating: { Name: 'golang' } } : {}) } };},
    async secretData(reference) {return Buffer.from(reference === 'missing-template-target' ? '{{secret "absent"}}' : reference);},
    async inspectConfig(reference) {return { Spec: { Name: reference,
      ...(reference === 'missing-config-target' ? { Templating: { Name: 'golang' } } : {}) } };},
    async configData(reference) {return Buffer.from(reference === 'missing-config-target' ? '{{config "absent"}}' : reference);},
  };
  const containers = {
    events: new EngineEventBus(), containers: { dataRoot: root },
    async list() {return [];}, async listNetworks() {return [];},
    async updateSwarmNetworkDnsRecords() {}, async refreshSwarmNetworkRoutes() {},
    async create() {assert.fail('rejected file specifications must not create a container');},
  };
  const base = { task: { ID: 'task-files', NodeID: 'node', ServiceID: 'service', Name: 'app.1',
    Spec: { ContainerSpec: { Image: 'fixture' }, Networks: [{ Target: 'host' }] } },
  service: { Spec: { Name: 'app', Mode: { Replicated: {} }, EndpointSpec: {} } }, resources: [] };
  const cases = [
    [{ Secrets: 'invalid' }, /ContainerSpec.Secrets must be an array/],
    [{ Secrets: [null] }, /Swarm secret reference must be an object/],
    [{ Secrets: [{}] }, /requires SecretID or SecretName/],
    [{ Secrets: [{ SecretName: 'token', File: 'invalid' }] }, /File must be an object/],
    [{ Secrets: [{ SecretName: 'token', File: { Name: 3 } }] }, /File.Name must be a string/],
    [{ Secrets: [{ SecretName: 'token', File: { Name: '../token' } }] }, /dot path components/],
    [{ Secrets: [{ SecretName: 'token', File: { Mode: -1 } }] }, /File.Mode must be a file permission mode/],
    [{ Secrets: [{ SecretName: 'token', File: { UID: -1 } }] }, /File.UID must be a numeric ID or name/],
    [{ Secrets: [{ SecretName: 'token', File: { GID: -1 } }] }, /File.GID must be a numeric ID or name/],
    [{ Secrets: [{ SecretName: 'one', File: { Name: 'shared' } },
      { SecretName: 'two', File: { Name: 'shared' } }] }, /targets must be distinct files/],
    [{ Configs: [{ ConfigName: 'settings', Runtime: {} }] }, /runtime config delivery is not available/],
    [{ Configs: [{ ConfigName: 'missing-config-target', File: { Name: 'settings' } }] }, /config target absent not found/],
    [{ Secrets: [{ SecretName: 'unsupported-template', File: { Name: 'settings' } }] }, /unsupported Swarm template driver/],
    [{ Secrets: [{ SecretName: 'missing-template-target', File: { Name: 'settings' } }] }, /secret target absent not found/],
  ];
  for (const [spec, expected] of cases) {
    reports.length = 0;
    const envelope = { ...base, task: { ...base.task, Spec: { ...base.task.Spec,
      ContainerSpec: { ...base.task.Spec.ContainerSpec, ...spec } } } };
    assert.equal(await startAssignedSwarmTask(envelope, swarm, { async find() {return {}; } }, containers, {},
      defaultEngineConfig(), async (_id, status) => {reports.push(status);}), undefined);
    assert.equal(reports.at(-1).state, 'rejected');
    assert.match(reports.at(-1).error, expected);
  }

  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  try {
    const envelope = { ...base, task: { ...base.task, Spec: { ...base.task.Spec,
      ContainerSpec: { Image: 'fixture', Secrets: [{ SecretName: 'token' }] } } } };
    await startAssignedSwarmTask(envelope, swarm, { async find() {return {}; } }, containers, {},
      defaultEngineConfig(), async (_id, status) => {reports.push(status);});
    assert.equal(reports.at(-1).state, 'rejected');
    assert.match(reports.at(-1).error, /require Linux tmpfs support/);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('Swarm tasks pull missing images from the configured registry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-task-pull-'));
  const requests = [];
  const registry = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(404).end();
  });
  t.after(async () => {
    registry.closeAllConnections();
    await new Promise((resolve) => registry.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const host = '127.0.0.1:' + registry.address().port;
  const reports = [];
  const envelope = { task: { ID: 'pull-task', NodeID: 'node', ServiceID: 'service', Spec: {
    ContainerSpec: { Image: host + '/missing' }, Networks: [{ Target: 'host' }],
  } }, service: { Spec: { Name: 'app', Mode: { Replicated: { Replicas: 1 } } } }, resources: [] };
  const swarm = { async info() {return { swarm: { NodeID: 'node' } };}, async localNodeDescription() {return { Hostname: 'worker' };},
    async reserveTaskNetworkAddresses() {return {};} };
  const images = { async find() {throw new ImageEngineError(404, 'image is missing');},
    async withBlobTransaction(callback) {return callback();} };
  const containers = { events: new EngineEventBus(), containers: { dataRoot: root }, async list() {return [];},
    async create() {assert.fail('an image pull failure must prevent container creation');} };
  const result = await startAssignedSwarmTask(envelope, swarm, images, containers, {},
    { ...defaultEngineConfig(), insecureRegistries: [host] }, async (_id, status) => {reports.push(status);});
  assert.equal(result, undefined);
  assert.ok(requests.includes('/v2/missing/manifests/latest'));
  assert.deepEqual(reports.map((status) => status.state), ['preparing', 'rejected']);
  assert.match(reports.at(-1).error, /^failed to resolve reference "127\.0\.0\.1:\d+\/missing:latest": 127\.0\.0\.1:\d+\/missing:latest: not found$/);
});
