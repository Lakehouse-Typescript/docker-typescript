import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageNotFoundError } from '../dist/images/errors.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-filters-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const images = {
    setContainerImages() {},
    async list() {return [{ id: 'base' }, { id: 'child', parentId: 'base' }];},
    async find(id) {
      const image = (await this.list()).find((item) => item.id === id);
      if (!image) {throw new ImageNotFoundError(id);}
      return image;
    },
  };
  const network = { mode: 'bridge', networkName: 'appnet', networkId: 'network123', endpointId: 'endpoint',
    internal: false, ipAddress: '172.28.10.2', gateway: '172.28.10.1', prefixLength: 24, macAddress: '02:42:ac:1c:0a:02',
    bridgeName: 'bridge', subnet: '172.28.10.0/24', rootless: false, namespacePath: '',
    aliases: ['web'], links: [], ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }] } };
  for (const [index, name] of ['alpha', 'beta', 'gamma'].entries()) {
    const running = name !== 'beta';
    const bundlePath = join(root, name);
    await mkdir(bundlePath);
    await writeFile(join(bundlePath, 'config.json'), JSON.stringify({ linux: { resources: {} } }));
    await store.create({
      id: name, name, createdAt: '2025-01-0' + (index + 1) + 'T00:00:00.000Z',
      imageReference: name === 'alpha' ? 'base' : 'child', imageId: name === 'alpha' ? 'base' : 'child',
      imageConfig: {}, bundlePath, rootfsPath: root, stdoutPath: '', stderrPath: '', runtimeLogPath: '', pidPath: '',
      path: '/app', args: [], links: [], network: name === 'alpha' ? network : { mode: 'none', ports: {} },
      mounts: name === 'alpha' ? [{ type: 'volume', name: 'data', destination: '/data' }] : [],
      config: { Labels: { team: name === 'alpha' ? 'blue' : 'green' }, Annotations: { owner: 'ops' },
        ExposedPorts: name === 'alpha' ? { '80/tcp': {}, '53/udp': {} } : {},
        Healthcheck: { Test: ['CMD', 'check'] } }, hostConfig: {}, networkingConfig: {},
      state: { ...initialContainerState(), running, status: running ? 'running' : 'exited', exitCode: running ? 0 : 7,
        ...(running ? { health: { status: name === 'alpha' ? 'healthy' : 'unhealthy', failingStreak: 0, log: [] } } : {}) },
    });
  }
  const events = new EngineEventBus();
  const engine = new ContainerEngine(images, store, { events });
  engine.runtime.refreshState = store.get.bind(store);
  return { root, store, engine, events };
}

test('Container listing combines lifecycle, network, port, health and image filters', async (t) => {
  const { engine } = await fixture(t);
  const list = async (filters = {}, options = {}) => {
    const query = new URLSearchParams({ all: '1', filters: JSON.stringify(filters), ...options });
    return (await engine.list(query)).map((item) => item.Id).sort();
  };
  assert.deepEqual((await engine.list(new URLSearchParams())).map((item) => item.Id).sort(), ['alpha', 'gamma']);
  assert.deepEqual(await list({ id: ['a'], name: ['/alpha'], label: ['team=blue'], annotation: ['owner=ops'],
    network: ['network1'], volume: ['/data'], expose: ['79-81/tcp'], publish: ['18080/tcp'], health: ['healthy'] }), ['alpha']);
  assert.deepEqual(await list({ expose: ['53/udp'] }), ['alpha']);
  assert.deepEqual(await list({ publish: ['not-a-port'] }), []);
  assert.deepEqual(await list({ publish: ['18000-18100/tcp'] }), ['alpha']);
  assert.deepEqual(await list({ status: ['exited'], exited: ['7'], health: ['none'] }), ['beta']);
  assert.deepEqual(await list({ ancestor: ['base'], since: ['alpha'] }), ['beta', 'gamma']);
  assert.deepEqual(await list({ before: ['gamma'], isolation: ['default'], 'is-task': ['false'] }), ['alpha', 'beta']);
  assert.deepEqual(await list({ 'is-task': ['true'] }), []);
  assert.deepEqual(await list({ isolation: ['hyperv'] }), []);
  assert.equal((await list({}, { limit: '1' })).length, 1);
  for (const filters of [{ health: ['bad'] }, { exited: ['bad'] }, { 'is-task': ['maybe'] }, { 'is-task': ['true', 'false'] },
    { isolation: ['bad'] }, { before: ['missing'] }, { status: ['stopped'] }, { typo: ['alpha'] }]) {
    await assert.rejects(list(filters), { statusCode: 400 }, JSON.stringify(filters));
  }
  assert.deepEqual(await list({ ancestor: ['missing'] }), []);
  assert.deepEqual(await list({}, { limit: '-1' }), ['alpha', 'beta', 'gamma']);
  assert.deepEqual((await engine.list(new URLSearchParams({ filters: '{"status":["exited"]}' }))).map(({ Id }) => Id), ['beta']);
  assert.deepEqual(await list({ exited: ['0'] }), []);
  assert.deepEqual(await list({ name: ['^/(alpha|beta)$'] }), ['alpha', 'beta']);
  assert.deepEqual(await list({ name: ['^alph$'] }), []);
  assert.equal((await engine.list(new URLSearchParams('all=yes'))).length, 3);
  assert.equal((await engine.list(new URLSearchParams('all=no'))).length, (await engine.list(new URLSearchParams())).length);
  await assert.rejects(engine.list(new URLSearchParams('filters=%7B')), { statusCode: 400 });
});

test('Container listing validates filter shapes and formats status ages', async (t) => {
  const { store, engine } = await fixture(t);
  for (const filter of ['null', '[]', '"name"', '{"id":"alpha"}', '{"id":[1]}', '{"id":{"alpha":"true"}}']) {
    await assert.rejects(engine.list(new URLSearchParams({ all: '1', filters: filter })), { statusCode: 400 }, filter);
  }
  assert.deepEqual((await engine.list(new URLSearchParams({ all: '1', filters: JSON.stringify({
    name: { alpha: true, beta: false },
  }) }))).map(({ Id }) => Id), ['alpha']);

  for (const [timestamp, expected] of [
    [new Date(Date.now() - 30_000).toISOString(), 'Up 30 seconds'],
    [new Date(Date.now() - 121_000).toISOString(), 'Up 2 minutes'],
    [new Date(Date.now() - 7_201_000).toISOString(), 'Up 2 hours'],
    [new Date(Date.now() - 172_801_000).toISOString(), 'Up 2 days'],
    [new Date(Date.now() - 1_100).toISOString(), 'Up 1 second'],
    [new Date(Date.now() - 61_000).toISOString(), 'Up About a minute'],
    [new Date(Date.now() - 3_601_000).toISOString(), 'Up About an hour'],
    ['invalid', 'Up Less than a second'],
  ]) {
    await store.update('alpha', (current) => ({
      ...current,
      state: { ...current.state, status: 'running', running: true, startedAt: timestamp },
    }));
    const summary = (await engine.list(new URLSearchParams('all=1'))).find(({ Id }) => Id === 'alpha');
    assert.ok(summary.Status.startsWith(expected), summary.Status);
  }
});

test('Container updates apply resources atomically and validate restart policies', async (t) => {
  const { root, store, engine, events } = await fixture(t);
  const updates = [];
  engine.runtime.runRunc = async (args) => {
    assert.equal(args[0], 'update');
    const resources = JSON.parse(await readFile(args[3], 'utf8'));
    updates.push(resources);
  };
  assert.deepEqual(await engine.update('alpha', { NanoCpus: 1500000000, CpuPeriod: 100000, Memory: 8388608, MemorySwap: 33554432,
    CpusetCpus: '0-1', PidsLimit: 10, OomKillDisable: false,
    RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 } }), { Warnings: [] });
  assert.equal(updates[0].cpu.quota, 150000);
  const updated = await store.get('alpha');
  assert.equal(updated.hostConfig.CpuQuota, 150000);
  assert.equal(updated.hostConfig.RestartPolicy.MaximumRetryCount, 3);
  assert.equal(JSON.parse(await readFile(join(root, 'alpha', 'config.json'), 'utf8')).linux.resources.memory.limit, 8388608);
  assert.ok(events.since(0).some((event) => event.Action === 'update'));
  await engine.update('beta', { NanoCpus: 0, RestartPolicy: { Name: 'always' } });
  assert.equal(updates.length, 1);
  assert.equal((await store.get('beta')).hostConfig.CpuQuota, undefined);
  for (const body of [null, { Memory: -1 }, { Memory: 1.5 }, { Memory: 1048576 }, { MemorySwappiness: 101 },
    { MemorySwappiness: -2 }, { MemorySwap: -2 }, { CpuQuota: -2 }, { CpuRealtimeRuntime: -2 },
    { PidsLimit: -2 }, { BlkioWeight: 2 }, { BlkioWeight: 1001 }, { BlkioLeafWeight: 2 },
    { CpusetCpus: 1 }, { CpusetMems: 1 }, { BlkioWeightDevice: 'bad' },
    { BlkioDeviceReadBps: 'bad' }, { OomKillDisable: 1 }, { RestartPolicy: { Name: 'bad' } },
    { RestartPolicy: { Name: 'always', MaximumRetryCount: 1 } },
    { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: -1 } }]) {
    await assert.rejects(engine.update('alpha', body), { statusCode: 400 }, JSON.stringify(body));
  }
  engine.runtime.runRunc = async () => {throw new Error('runtime failed');};
  await assert.rejects(engine.update('alpha', { Memory: 16777216 }), /runtime failed/);
  assert.equal((await store.get('alpha')).hostConfig.Memory, 8388608);
  assert.deepEqual((await readdir(join(root, 'alpha'))).sort(), ['config.json']);
});

test('Container updates accept supported resource sentinels and nullable device lists', async (t) => {
  const { store, engine } = await fixture(t);
  const applied = [];
  engine.runtime.updateResources = async (_container, hostConfig, fields) => applied.push({ hostConfig, fields });
  await engine.update('alpha', {
    MemorySwap: -1,
    MemorySwappiness: -1,
    NanoCpus: 500_000_000,
    CpuPeriod: 50_000,
    CpuRealtimeRuntime: -1,
    PidsLimit: -1,
    BlkioWeight: 0,
    BlkioLeafWeight: 1000,
    CpusetCpus: '0-2',
    CpusetMems: '0',
    BlkioWeightDevice: null,
    BlkioDeviceReadBps: [],
    BlkioDeviceWriteBps: [],
    BlkioDeviceReadIOps: [],
    BlkioDeviceWriteIOps: [],
    OomKillDisable: true,
  });
  const updated = await store.get('alpha');
  assert.equal(updated.hostConfig.MemorySwap, -1);
  assert.equal(updated.hostConfig.MemorySwappiness, -1);
  assert.equal(updated.hostConfig.CpuQuota, 25_000);
  assert.equal(updated.hostConfig.CpuRealtimeRuntime, -1);
  assert.equal(updated.hostConfig.PidsLimit, -1);
  assert.equal(updated.hostConfig.BlkioWeight, undefined);
  assert.equal(updated.hostConfig.BlkioLeafWeight, 1000);
  assert.equal(updated.hostConfig.BlkioWeightDevice, undefined);
  assert.equal(updated.hostConfig.OomKillDisable, true);
  assert.ok(applied[0].fields.includes('CpuQuota'));

  const calls = applied.length;
  await engine.update('alpha', { MemorySwappiness: null });
  assert.equal((await store.get('alpha')).hostConfig.MemorySwappiness, -1);
  assert.equal(applied.length, calls);
  await engine.update('gamma', {});
  assert.equal(applied.length, calls);
});

test('Container updates keep all settings that the client sends as zero values', async (t) => {
  const { store, engine } = await fixture(t);
  engine.runtime.updateResources = async () => undefined;
  const settings = { Memory: 67_108_864, MemorySwap: 134_217_728, CpuShares: 512, CpusetCpus: '0', PidsLimit: 50,
    BlkioDeviceReadBps: [{ Path: '/dev/null', Rate: 1024 }], RestartPolicy: { Name: 'always', MaximumRetryCount: 0 } };
  const configure = (values) => store.update('alpha', (current) => ({ ...current, hostConfig: { ...settings, ...values } }));
  // The Docker CLI sends this body for `docker update --cpus 1.5`.
  const cliBody = (values) => ({ CpuShares: 0, Memory: 0, NanoCpus: 0, CgroupParent: '', BlkioWeight: 0, BlkioWeightDevice: null,
    BlkioDeviceReadBps: null, BlkioDeviceWriteBps: null, BlkioDeviceReadIOps: null, BlkioDeviceWriteIOps: null, CpuPeriod: 0,
    CpuQuota: 0, CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0, CpusetCpus: '', CpusetMems: '', Devices: null, DeviceCgroupRules: null,
    DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: null, OomKillDisable: null, PidsLimit: null,
    Ulimits: null, CpuCount: 0, CpuPercent: 0, IOMaximumIOps: 0, IOMaximumBandwidth: 0,
    RestartPolicy: { Name: '', MaximumRetryCount: 0 }, ...values });
  await configure({});
  await engine.update('alpha', cliBody({ NanoCpus: 1_500_000_000 }));
  assert.deepEqual((await store.get('alpha')).hostConfig, { ...settings, NanoCpus: 1_500_000_000, CpuPeriod: 100_000, CpuQuota: 150_000 });
  await engine.update('alpha', cliBody({ PidsLimit: 0 }));
  assert.equal((await store.get('alpha')).hostConfig.PidsLimit, 0);

  for (const [values, body, message] of [
    [{}, { Memory: 268_435_456 }, /already set memoryswap limit/],
    [{ MemorySwap: -1 }, { Memory: 33_554_432 }, /already set memoryswap limit/],
    [{ NanoCpus: 1e9 }, { CpuQuota: 20_000 }, /CPU Quota cannot be updated as NanoCPUs has already been set/],
    [{ NanoCpus: 1e9 }, { CpuPeriod: 20_000 }, /CPU Period cannot be updated as NanoCPUs has already been set/],
    [{ CpuQuota: 50_000 }, { NanoCpus: 1e9 }, /Nano CPUs cannot be updated as CPU Quota has already been set/],
    [{ AutoRemove: true }, { RestartPolicy: { Name: 'always' } }, /AutoRemove is enabled/],
  ]) {
    await configure(values);
    await assert.rejects(engine.update('alpha', cliBody(body)), { statusCode: 409, message }, JSON.stringify(body));
  }
  await engine.update('alpha', cliBody({ RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } }));
  await assert.rejects(engine.update('alpha', cliBody({ NanoCpus: 1e15 })), { statusCode: 400, message: /range of CPUs/ });
});

test('Unsupported memory updates preserve existing limits and apply other resources', async (t) => {
  const { store, engine } = await fixture(t);
  await store.update('alpha', (current) => ({ ...current, hostConfig: {
    ...current.hostConfig, Memory: 16_777_216, MemorySwap: 33_554_432, MemoryReservation: 8_388_608,
  } }));
  const applied = [];
  engine.runtime.updateResources = async (_container, hostConfig, fields) => applied.push({ hostConfig, fields });
  const originalRead = fs.readFile;
  const read = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (path === '/proc/self/mountinfo') {return '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n';}
    if (path === '/proc/self/cgroup') {return '0::/restricted\n';}
    // With systemd the limits of the user apply, else those of the daemon.
    if (/^\/sys\/fs\/cgroup\/(?:restricted|user\.slice\/.*)\/cgroup\.controllers$/.test(path)) {return 'cpu pids';}
    return originalRead(path, ...args);
  });
  const uid = t.mock.method(process, 'getuid', () => 1000);
  syncBuiltinESMExports();
  try {
    const result = await engine.update('alpha', {
      Memory: 67_108_864, MemorySwap: 134_217_728, MemoryReservation: 33_554_432, CpuShares: 100,
    });
    assert.equal(result.Warnings.length, 2);
    assert.deepEqual(applied[0].fields, ['CpuShares']);
    const updated = (await store.get('alpha')).hostConfig;
    assert.equal(updated.Memory, 16_777_216);
    assert.equal(updated.MemorySwap, 33_554_432);
    assert.equal(updated.MemoryReservation, 8_388_608);
    assert.equal(updated.CpuShares, 100);
    assert.equal((await engine.update('alpha', { Memory: 67_108_864 })).Warnings.length, 1);
    assert.equal(applied.length, 1);
  } finally {
    read.mock.restore(); uid.mock.restore(); syncBuiltinESMExports();
  }
});

test('Container listings use unique ID prefixes, stable positions and limits after filtering', async (t) => {
  const { engine, store } = await fixture(t);
  const list = async (filters, limit = -1) => (await engine.list(new URLSearchParams({
    all: 'true', filters: JSON.stringify(filters), limit: String(limit),
  }))).map(({ Id }) => Id);
  assert.deepEqual(await list({ id: ['pha'] }), []);
  assert.deepEqual(await list({ id: ['a', 'alp', 'gam'] }), ['gamma', 'alpha']);
  assert.deepEqual(await list({ id: ['a'], name: ['beta'] }), []);
  const original = await store.get('alpha');
  await store.create({ ...original, name: 'alpine', id: 'alpine' });
  assert.deepEqual(await list({ id: ['alp'] }), []);
  const all = await list({});
  for (const [position, id] of all.entries()) {
    assert.deepEqual(await list({ before: [id] }), all.slice(position + 1));
    assert.deepEqual(await list({ since: [id] }), all.slice(0, position));
  }
  assert.deepEqual(await list({ name: ['^/a'] }, 1), all.filter((id) => id.startsWith('a')).slice(0, 1));
  for (const limit of ['1e2', '0x10', '0.0', ' 1']) {
    await assert.rejects(list({}, limit), { statusCode: 400 });
  }
});

test('Ancestor filters propagate storage failures', async (t) => {
  const { engine } = await fixture(t);
  engine.images.find = async () => {throw new Error('failed to read image metadata');};
  await assert.rejects(engine.list(new URLSearchParams({ filters: '{"ancestor":["base"]}' })), /failed to read image metadata/);
});

test('Container filters use host annotations, task ownership, public networks and bind sources', async (t) => {
  const { engine, store } = await fixture(t);
  const list = (filters) => engine.list(new URLSearchParams({ all: '1', filters: JSON.stringify(filters) }));
  const ids = async (filters) => (await list(filters)).map(({ Id }) => Id);
  const { publicNetworkId, DEFAULT_BRIDGE_ID } = await import('../dist/containers/network-ids.js');
  await store.update('alpha', (item) => ({
    ...item, swarmTask: true, hostConfig: { Annotations: { team: 'infra' } },
    network: { ...item.network, networkId: DEFAULT_BRIDGE_ID, networkName: 'bridge',
      ipamConfig: { LinkLocalIPs: ['169.254.0.1'] }, secondaryEndpoints: [
        { ...item.network, networkId: 'secondary-id', networkName: 'extra' },
      ] },
    mounts: [...item.mounts, { type: 'bind', source: '/srv/source', destination: '/app' }],
  }));
  await store.update('beta', (item) => ({ ...item, network: { mode: 'host', ports: {} },
    config: { Labels: { 'com.docker.swarm.task.id': 'label-only' } } }));
  assert.deepEqual(await ids({ annotation: ['team=infra'] }), ['alpha']);
  assert.deepEqual(await ids({ annotation: ['owner'] }), ['gamma']);
  assert.deepEqual(await ids({ 'is-task': ['1'] }), ['alpha']);
  assert.deepEqual(await ids({ 'is-task': ['false'] }), ['gamma', 'beta']);
  assert.deepEqual(await ids({ network: ['host'] }), ['beta']);
  assert.deepEqual(await ids({ network: [publicNetworkId('none').slice(0, 12)] }), ['gamma']);
  assert.deepEqual(await ids({ network: [publicNetworkId(DEFAULT_BRIDGE_ID)] }), ['alpha']);
  assert.deepEqual(await ids({ network: ['secondary'] }), ['alpha']);
  assert.deepEqual(await ids({ volume: ['/srv/source'] }), ['alpha']);
  const [summary] = await list({ name: ['alpha'] });
  assert.deepEqual(summary.HostConfig.Annotations, { team: 'infra' });
  summary.Labels.team = 'other';
  summary.HostConfig.Annotations.team = 'other';
  summary.NetworkSettings.Networks.bridge.IPAMConfig.LinkLocalIPs[0] = 'other';
  summary.Mounts[0].Name = 'other';
  const saved = await store.get('alpha');
  assert.equal(saved.config.Labels.team, 'blue');
  assert.equal(saved.hostConfig.Annotations.team, 'infra');
  assert.deepEqual(saved.network.ipamConfig.LinkLocalIPs, ['169.254.0.1']);
  assert.equal(saved.mounts[0].name, 'data');
});

test('Port filters use the displayed ports, TCP by default, and either matching port list', async (t) => {
  const { engine, store } = await fixture(t);
  const list = async (filters) => (await engine.list(new URLSearchParams({
    all: '1', filters: JSON.stringify(filters),
  }))).map(({ Id }) => Id);
  assert.deepEqual(await list({ expose: ['53'] }), []);
  assert.deepEqual(await list({ expose: ['53/udp'], publish: ['8888'] }), ['alpha']);
  assert.deepEqual(await list({ expose: ['8080'], publish: ['18080'] }), ['alpha']);
  assert.deepEqual(await list({ expose: ['53/udp/extra', '80-81-82'] }), []);
  await store.update('alpha', (item) => ({ ...item, state: { ...item.state, running: false, status: 'exited' } }));
  assert.deepEqual(await list({ publish: ['18080'] }), []);
  assert.deepEqual(await list({ expose: ['80'] }), []);
});

test('Dangling volume and network filters read one set of container references', async (t) => {
  const { engine, store } = await fixture(t);
  const read = t.mock.method(store, 'list');
  const query = (dangling) => new URLSearchParams({ filters: JSON.stringify({ dangling: [String(dangling)] }) });
  engine.volumes.list = async () => ['data', 'idle', 'more'].map((name) => ({ name, driver: 'local', labels: {} }));
  assert.deepEqual((await engine.listVolumes(query(true))).Volumes.map(({ Name }) => Name), ['idle', 'more']);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual((await engine.listVolumes(query(false))).Volumes.map(({ Name }) => Name), ['data']);
  engine.networks.listNetworks = async () => [
    { Name: 'bridge', Id: 'builtin' }, { Name: 'appnet', Id: 'network123' }, { Name: 'idle', Id: 'unused' },
    { Name: 'ingress', Id: 'overlay', Ingress: true }, { Name: 'config', Id: 'settings', ConfigOnly: true },
    { Name: 'attached', Id: 'derived', ConfigFrom: { Network: 'config' } },
  ];
  assert.deepEqual((await engine.listNetworks(query(true))).map(({ Name }) => Name), ['idle', 'attached']);
  assert.equal(read.mock.callCount(), 3);
  assert.deepEqual((await engine.listNetworks(query(false))).map(({ Name }) => Name), ['bridge', 'appnet', 'ingress', 'config']);
  const filtered = new URLSearchParams({ filters: JSON.stringify({ dangling: ['false'], name: ['^config$'] }) });
  assert.deepEqual((await engine.listNetworks(filtered)).map(({ Name }) => Name), ['config']);
});
