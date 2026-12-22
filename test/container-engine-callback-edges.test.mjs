import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { initialContainerState } from '../dist/containers/types.js';

function containerRecord(id, overrides = {}) {
  return {
    id,
    name: id,
    createdAt: new Date().toISOString(),
    imageReference: 'example:latest',
    imageId: 'image-id',
    imageConfig: {},
    bundlePath: '/bundle',
    rootfsPath: '/rootfs',
    stdoutPath: '/stdout',
    stderrPath: '/stderr',
    runtimeLogPath: '/runtime',
    pidPath: '/pid',
    config: {},
    hostConfig: {},
    networkingConfig: {},
    network: {},
    mounts: [],
    args: [],
    links: [],
    state: initialContainerState(),
    ...overrides,
  };
}

test('Container runtime callbacks emit lifecycle events and remove eligible containers', async (t) => {
  const startedAt = new Date().toISOString();
  let current = containerRecord('auto-remove', {
    hostConfig: { AutoRemove: true, RestartPolicy: { Name: 'no' } },
    state: { ...initialContainerState(), status: 'running', running: true, startedAt },
  });
  const store = {
    dataRoot: '/unused',
    async get() {return current;},
    async update(_id, mutate) {current = mutate(current); return current;},
  };
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  const removed = [];
  engine.remove = async (...args) => {removed.push(args); return { Id: current.id };};
  engine.runtime.portProxies.stop = async () => {};
  engine.runtime.whenStartSettles = async () => {};
  let entered, release;
  const cleanupStarted = new Promise((resolve) => {entered = resolve;});
  const cleanupAllowed = new Promise((resolve) => {release = resolve;});
  engine.healthchecks.stop = async () => {entered(); await cleanupAllowed;};
  engine.healthchecks.start = async () => {};
  engine.volumes.unmountPluginVolumes = async () => {};
  engine.networks.leaveContainerEndpoints = async () => {};
  engine.networks.cleanupHostResources = async () => {};
  engine.networkDns.stop = async () => {};
  engine.networkDns.refreshAll = async () => {};

  const exiting = engine.runtime.onExit(current.id, 0, null, startedAt);
  await cleanupStarted;
  assert.deepEqual(engine.events.since(0).map(({ Action }) => Action), ['die']);
  release();
  await exiting;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(removed, [[current.id, true, true]]);
  assert.deepEqual(engine.events.since(0).map(({ Action }) => Action), ['die']);

  await engine.runtime.onContainerStart(current.id, true);
  await engine.runtime.onContainerStart(current.id, false);
  assert.deepEqual(engine.events.since(0).map(({ Action }) => Action), ['die', 'restart', 'start', 'start']);
});

test('Container runtime callback errors are logged while cleanup continues', async (t) => {
  const startedAt = new Date().toISOString();
  const container = containerRecord('callback-errors', {
    hostConfig: { AutoRemove: true, RestartPolicy: { Name: 'no' } },
    state: { ...initialContainerState(), status: 'running', running: true, startedAt },
  });
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused', async get() {return container;}, async update() {return container;},
  });
  const errors = [];
  t.mock.method(console, 'error', (...args) => {errors.push(args);});
  engine.healthchecks.stop = async () => {};
  engine.volumes.unmountPluginVolumes = async () => {throw new Error('volume cleanup failed');};
  engine.networks.leaveContainerEndpoints = async () => {throw new Error('network cleanup failed');};
  engine.networkDns.stop = async () => {};
  engine.networks.cleanupHostResources = async () => {};
  engine.networkDns.refreshAll = async () => {};
  engine.runtime.whenStartSettles = async () => {};
  engine.remove = async () => {throw new Error('automatic remove failed');};

  await engine.runtime.onExit(container.id, 1, null, startedAt);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors.map(([message, , detail]) => [message, detail]), [
    ['Plugin volume unmount failed:', 'volume cleanup failed'],
    ['Network plugin leave failed:', 'network cleanup failed'],
    ['Automatic container removal failed:', 'automatic remove failed'],
  ]);
});

test('Container link and plugin network reconciliation handles missing endpoints', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-plugin-network-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundlePath = join(root, 'bundle');
  await mkdir(bundlePath);
  const pluginNetwork = {
    mode: 'bridge', networkName: 'plugin-net', networkId: 'plugin-network', endpointId: 'endpoint-1',
    driver: 'macvlan', interfaceName: 'eth0', gateway: '192.0.2.1', ipv6Gateway: '',
    aliases: [], links: [], internal: false, ipAddress: '192.0.2.2', ipv6Address: '', prefixLength: 24,
    macAddress: '', bridgeName: '', subnet: '192.0.2.0/24', rootless: false, ports: {},
  };
  let saved = containerRecord('plugin-container', { bundlePath, network: pluginNetwork });
  const store = {
    dataRoot: root,
    async list() {return [saved];},
    async get(id) {if (id !== saved.id) {throw Object.assign(new Error('missing'), { code: 'ENOENT' });} return saved;},
    async update(_id, mutate) {saved = mutate(saved); return saved;},
  };
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  assert.deepEqual(await engine.resolveLegacyLinks('source', {
    mode: 'bridge', networkName: 'custom-bridge', networkId: 'custom', ports: {},
  }, ['target']), []);
  await assert.rejects(engine.resolveLegacyLinks('source', { mode: 'none', networkName: 'none' }, ['target']), { statusCode: 400 });
  store.get = async (id) => id === 'source' ? containerRecord('source') : containerRecord(id, { network: {
    mode: 'bridge', networkName: 'bridge', networkId: 'bridge', ports: {},
  } });
  await assert.rejects(engine.resolveLegacyLinks('source', { mode: 'bridge', networkName: 'bridge' }, ['source']), { statusCode: 400 });
  await assert.rejects(engine.resolveLegacyLinks('source', { mode: 'bridge', networkName: 'bridge' }, ['target:first', 'target:First']), { statusCode: 400 });

  const plan = { ...pluginNetwork, interfaceName: 'eth3', gateway: '192.0.2.254', ipv6Gateway: '2001:db8::1' };
  await writeFile(join(bundlePath, 'network-plan.json'), JSON.stringify(plan));
  const updated = await engine.syncPluginNetworkPlan(saved);
  assert.equal(updated.network.interfaceName, 'eth3');
  assert.equal(updated.network.gateway, '192.0.2.254');
  assert.equal(updated.network.ipv6Gateway, '2001:db8::1');
});

test('Container link refresh writes linked addresses and explicit IPv6 hosts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-link-hosts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridgeNetwork = (endpointId, ipAddress, ipv6Address) => ({ mode: 'bridge', networkName: 'bridge',
    networkId: 'bridge-id', endpointId, ipAddress, ipv6Address, ports: {} });
  const target = containerRecord('target', { name: 'database', network: bridgeNetwork('target-endpoint', '172.17.0.8', '2001:db8::8') });
  const source = containerRecord('source', { rootfsPath: join(root, 'source-rootfs'),
    config: { Hostname: 'web' }, hostConfig: { ExtraHosts: ['extra.example.test:2001:db8::9'] },
    network: bridgeNetwork('source-endpoint', '172.17.0.9', '2001:db8::9'), links: [{ targetId: target.id, alias: 'db' }] });
  await mkdir(source.rootfsPath);
  const store = {
    dataRoot: root,
    async list() {return [source, target];},
    async get(id) {if (id === target.id) {return target;} throw new Error('unexpected container');},
  };
  const engine = new ContainerEngine({ setContainerImages() {} }, store);

  await engine.refreshLinkedHostFiles(target.id);
  const hosts = await readFile(join(source.rootfsPath, 'etc', 'hosts'), 'utf8');
  assert.match(hosts, /172\.17\.0\.8 db target database/);
  assert.match(hosts, /2001:db8::8 db target database/);
  assert.match(hosts, /2001:db8::9 web/);
  assert.match(hosts, /2001:db8::9 extra\.example\.test/);
});
