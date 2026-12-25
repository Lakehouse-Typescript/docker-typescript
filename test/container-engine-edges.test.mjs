import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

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

test('container stop removes an auto-remove container and kill waits for SIGKILL', async () => {
  const stopped = containerRecord('auto-remove', {
    hostConfig: { AutoRemove: true, RestartPolicy: { Name: 'no' } },
    state: { ...initialContainerState(), status: 'running', running: true },
  });
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused',
    async get() {return stopped;},
  });
  engine.healthchecks.stop = async () => {};
  engine.runtime.stop = async () => {};
  engine.volumes.unmountPluginVolumes = async () => {};
  engine.networkDns.refreshAll = async () => {};
  const removed = [];
  engine.remove = async (...args) => {removed.push(args); return { Id: stopped.id };};

  await engine.stop(stopped.id);
  assert.deepEqual(removed, [[stopped.id, true, true]]);

  const signals = [];
  engine.runtime.signal = async (_container, signal) => {signals.push(['signal', signal]);};
  engine.runtime.waitAfterKill = async (id) => {signals.push(['wait', id]);};
  await engine.kill(stopped.id);
  await engine.kill(stopped.id, 'SIGTERM');
  assert.deepEqual(signals, [['signal', 'SIGKILL'], ['wait', stopped.id], ['signal', 'SIGTERM']]);
});

test('container stop clears daemon-restart intent and nested managed stops are balanced', async () => {
  let current = containerRecord('daemon-restart', {
    state: { ...initialContainerState(), status: 'running', running: true, restartAfterDaemonShutdown: true },
  });
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused',
    async get() {return current;},
    async update(_id, mutate) {current = mutate(current); return current;},
  });
  engine.healthchecks.stop = async () => {};
  engine.runtime.stop = async () => {};
  engine.volumes.unmountPluginVolumes = async () => {};
  engine.networkDns.refreshAll = async () => {};
  await engine.stop(current.id);
  assert.equal(current.state.restartAfterDaemonShutdown, undefined);
  assert.equal(current.state.manuallyStopped, true);

  const result = await engine.withManagedStop(current.id, async () =>
    engine.withManagedStop(current.id, async () => 'stopped'));
  assert.equal(await result, 'stopped');
  assert.equal(engine.managedStops.has(current.id), false);
});

test('container start and restart rebuild plugin-volume bundles and recover failed pauses', async () => {
  const running = containerRecord('plugin-volume', {
    mounts: [{ type: 'volume', name: 'shared', driver: 'example' }],
    state: { ...initialContainerState(), status: 'running', running: true },
  });
  const stopped = { ...running, state: { ...running.state, status: 'exited', running: false } };
  let current = stopped;
  const calls = [];
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused',
    async get() {return current;},
    async save(container) {calls.push(['save', container.mounts]);},
  });
  engine.volumes.mountPluginVolumes = async (_id, mounts) => {
    calls.push(['mount', mounts]);
    return mounts.map((mount) => ({ ...mount, mounted: true }));
  };
  engine.volumes.unmountPluginVolumes = async (id) => {calls.push(['unmount', id]);};
  engine.runtime.createBundle = async (container) => {calls.push(['bundle', container.id]);};
  engine.runtime.start = async () => {throw new Error('runtime unavailable');};
  engine.runtime.stop = async () => {current = stopped;};
  engine.ensureLinkedContainersRunning = async () => {calls.push(['links']);};
  engine.networkDns.refreshAll = async () => {calls.push(['dns']);};
  engine.healthchecks.stop = async () => {};
  engine.healthchecks.pause = async () => {calls.push(['health-pause']);};
  engine.healthchecks.resume = async () => {calls.push(['health-resume']);};
  engine.syncPluginNetworkPlan = async (container) => container;

  await assert.rejects(engine.start(running.id), /runtime unavailable/);
  current = running;
  engine.runtime.pause = async () => {throw new Error('pause failed');};
  await assert.rejects(engine.pause(running.id), /pause failed/);
  await assert.rejects(engine.restart(running.id), /runtime unavailable/);
  assert.equal(calls.filter(([kind]) => kind === 'bundle').length, 2);
  assert.equal(calls.filter(([kind]) => kind === 'save').length, 2);
  assert.equal(calls.filter(([kind]) => kind === 'health-resume').length, 1);
  assert.equal(calls.filter(([kind]) => kind === 'unmount').length, 1);
});

test('container removal continues after snapshot cleanup fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-remove-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const item = containerRecord('remove-me');
  await store.create(item);
  const runtimeFiles = join(root, 'containers', 'runtime-files', item.id);
  await mkdir(runtimeFiles, { recursive: true });
  await writeFile(join(runtimeFiles, 'network-dns.pid'), '123');
  const failures = [];
  const engine = new ContainerEngine({
    setContainerImages() {},
    snapshotter: { async removeContainerRootfs(id) {failures.push(id); throw new Error('snapshot unavailable');} },
  }, store);
  engine.runtime.remove = async () => {};
  engine.healthchecks.remove = async () => {};
  engine.volumes.unmountPluginVolumes = async () => {};
  engine.networks.cleanupHostResources = async () => {await access(join(runtimeFiles, 'network-dns.pid'));};
  engine.networks.release = async () => {};
  engine.networkDns.stop = async () => {await access(join(runtimeFiles, 'network-dns.pid'));};
  engine.networkDns.refreshAll = async () => {};
  engine.removeLinksTo = async () => {};
  const logged = [];
  t.mock.method(console, 'error', (...args) => {logged.push(args);});

  assert.deepEqual(await engine.remove(item.id, true, true), { Id: item.id });
  await assert.rejects(access(runtimeFiles), { code: 'ENOENT' });
  assert.deepEqual(failures, [item.id]);
  assert.match(logged[0][0], /Containerd snapshot cleanup failed/);
  await assert.rejects(store.get(item.id), { statusCode: 404 });
  await store.create(containerRecord('running', { state: { ...initialContainerState(), status: 'running', running: true } }));
  await assert.rejects(engine.remove('running'), { statusCode: 409 });
});

test('image removal catches a container that starts during cleanup', async () => {
  const initial = containerRecord('image-user');
  const running = { ...initial, state: { ...initial.state, status: 'running', running: true } };
  const engine = new ContainerEngine({
    setContainerImages() {},
    async find() {return { id: 'image-id', config: {}, manifest: {} };},
  }, {
    dataRoot: '/unused',
    async list() {return [initial];},
    async update(_id, mutate) {return mutate(running);},
  });

  await assert.rejects(engine.prepareImageRemoval(['image-id'], true), { statusCode: 409 });
  assert.equal(await engine.isImageInUse('image-id'), true);

  let saved = initial;
  let imageFinds = 0;
  const snapshotEngine = new ContainerEngine({
    setContainerImages() {},
    async find() {imageFinds++; return { id: 'image-id' };},
  }, {
    dataRoot: '/unused',
    async list() {return [saved];},
    async update(_id, mutate) {saved = mutate(saved);},
  });
  await snapshotEngine.prepareImageRemoval(['image-id'], true);
  await snapshotEngine.prepareImageRemoval(['image-id'], true);
  assert.equal(saved.imageSnapshot.id, 'image-id');
  assert.equal(imageFinds, 1);

  const mountedImage = containerRecord('mounted-image', {
    imageId: 'other-image', mounts: [{ type: 'image', imageId: 'image-id' }],
  });
  const mountedEngine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused', async list() {return [mountedImage];},
  });
  assert.equal(await mountedEngine.isImageInUse('image-id'), true);
  await assert.rejects(mountedEngine.prepareImageRemoval(['image-id'], true), { statusCode: 409 });
});

test('container engine forwards exec and Swarm network operations', async () => {
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused',
    async get(id) {return containerRecord(id);},
    async list() {return [];},
  });
  const calls = [];
  engine.runtime.refreshState = async (id) => containerRecord(id);
  engine.execs.create = async (...args) => {calls.push(['create', ...args]); return { Id: 'exec-id', Warnings: [] };};
  engine.execs.startHttp = async (...args) => {calls.push(['http', ...args]);};
  engine.execs.startHijacked = async (...args) => {calls.push(['hijacked', ...args]);};
  engine.execs.inspect = async (...args) => {calls.push(['inspect', ...args]); return { Running: true };};
  engine.execs.resize = async (...args) => {calls.push(['resize', ...args]);};
  const request = {};
  const response = {};
  const socket = {};
  const input = Buffer.from('input');
  const result = await engine.createExec('container-id', { Cmd: ['true'] });
  await engine.startExec('exec-id', { Detach: true }, request, response);
  await engine.startExecHijacked('exec-id', {}, socket, input);
  assert.deepEqual(await engine.inspectExec('exec-id'), { Running: true });
  await engine.resizeExec('exec-id', 24, 80);
  assert.deepEqual(result, { Id: 'exec-id', Warnings: [] });
  assert.equal(calls[0][1].id, 'container-id');
  assert.deepEqual(calls[1], ['http', 'exec-id', { Detach: true }, request, response]);
  assert.deepEqual(calls[2], ['hijacked', 'exec-id', {}, socket, input]);
  assert.deepEqual(calls[3], ['inspect', 'exec-id']);
  assert.deepEqual(calls[4], ['resize', 'exec-id', 24, 80]);

  engine.networks.updateSwarmNetworkReservations = async (...args) => {calls.push(['reservations', ...args]);};
  engine.networkDns.updateSwarmNetworkDnsRecords = async (...args) => {calls.push(['dns-records', ...args]);};
  engine.networks.occupiedAddresses = async (...args) => {calls.push(['occupied', ...args]); return ['10.0.0.5'];};
  engine.networks.updateSwarmNetworkRoutingTargets = async (...args) => {calls.push(['routes', ...args]);};
  engine.networks.refreshSwarmNetworkRoutes = async () => {calls.push(['routes-refresh']);};
  engine.networks.createNetwork = async (...args) => {calls.push(['network-create', ...args]); return { Id: 'network-id', Warning: '' };};
  engine.networks.inspectNetwork = async (...args) => {calls.push(['network-inspect', ...args]); return { Id: 'network-id', Name: 'app', Driver: 'bridge' };};
  engine.networks.removeNetwork = async (...args) => {calls.push(['network-remove', ...args]);};
  const dnsRecords = [{ networkId: 'network-id', name: 'app' }];
  await engine.updateSwarmNetworkReservations('network-id', ['10.0.0.4']);
  await engine.updateSwarmNetworkDnsRecords(dnsRecords);
  assert.deepEqual(await engine.networkOccupiedAddresses('network-id'), ['10.0.0.5']);
  await engine.updateSwarmNetworkRoutingTargets('network-id', [{ virtualIP: '10.0.0.1' }]);
  await engine.refreshSwarmNetworkRoutes();
  assert.deepEqual(await engine.createNetwork({ Name: 'app' }, 'active', 4791, { pools: ['10.0.0.0/8'], prefixLength: 24 }), { Id: 'network-id', Warning: '' });
  await engine.removeNetwork('network-id');
  assert.deepEqual(calls.slice(-9), [
    ['reservations', 'network-id', ['10.0.0.4']], ['dns-records', dnsRecords], ['occupied', 'network-id'],
    ['routes', 'network-id', [{ virtualIP: '10.0.0.1' }]], ['routes-refresh'],
    ['network-create', { Name: 'app' }, 'active', 4791, { pools: ['10.0.0.0/8'], prefixLength: 24 }], ['network-inspect', 'network-id'],
    ['network-inspect', 'network-id'], ['network-remove', 'network-id'],
  ]);

  const imported = [];
  engine.networks.importSwarmNetwork = async (...args) => {imported.push(['network', ...args]);};
  engine.networkDns.updateSwarmNetworkDnsRecordsForNetwork = async (...args) => {imported.push(['dns', ...args]);};
  const importedDnsRecords = [{ name: 'service' }, null, 'invalid'];
  await engine.importSwarmNetwork({ Id: 'swarm-network', DNSRecords: importedDnsRecords }, 4789, 'node-id');
  await engine.importSwarmNetwork({ Id: 42, DNSRecords: importedDnsRecords }, 4789, 'node-id');
  await engine.importSwarmNetwork({ Id: 'no-dns-records' }, 4789, 'node-id');
  assert.deepEqual(imported, [
    ['network', { Id: 'swarm-network', DNSRecords: importedDnsRecords }, 4789, 'node-id'],
    ['dns', 'swarm-network', [{ name: 'service' }]],
    ['network', { Id: 42, DNSRecords: importedDnsRecords }, 4789, 'node-id'],
    ['network', { Id: 'no-dns-records' }, 4789, 'node-id'],
  ]);

  engine.networks.listNetworks = async () => [{ Id: 'filtered-network', Name: 'unused', Labels: { scope: 'test' } }];
  engine.networks.networkInUse = async () => false;
  assert.deepEqual(await engine.pruneNetworks(new URLSearchParams('filters=%7B%22label%22%3A%5B%22scope%3Dother%22%5D%7D')),
    { NetworksDeleted: [] });

  engine.volumes.list = async () => [{ name: 'sample', driver: 'local', labels: {}, options: null, anonymous: true }];
  engine.volumes.matchesDriverFilter = (volume, driver) => volume.driver === driver;
  engine.volumes.inUse = async () => false;
  engine.volumes.create = async (...args) => {
    calls.push(['volume-create', ...args]);
    return { name: 'created', driver: 'custom', labels: {}, options: null, anonymous: false };
  };
  engine.volumes.get = async (name) => ({ name, driver: 'local', labels: {}, options: null, anonymous: true });
  engine.volumes.remove = async (name) => {calls.push(['volume-remove', name]); return 32;};
  assert.equal((await engine.listVolumes()).Volumes.length, 1);
  assert.equal((await engine.createVolume({ Name: 'created', Driver: 'custom' })).Name, 'created');
  assert.equal((await engine.inspectVolume('sample')).Name, 'sample');
  await assert.rejects(engine.updateVolume('sample'), { statusCode: 503 });
  await engine.removeVolume('sample', true);
  assert.deepEqual(await engine.pruneVolumes(new URLSearchParams('filters=%7B%22all%22%3A%5B%22true%22%5D%7D')),
    { VolumesDeleted: ['sample'], SpaceReclaimed: 32 });
  assert.deepEqual(await engine.pruneVolumes(new URLSearchParams('filters=%7B%22all%22%3A%5B%22true%22%5D%2C%22label%22%3A%5B%22unused%22%5D%7D')),
    { VolumesDeleted: [], SpaceReclaimed: 0 });
  assert.ok(calls.some(([kind]) => kind === 'volume-create'));
  assert.deepEqual(calls.filter(([kind]) => kind === 'volume-remove'), [['volume-remove', 'sample'], ['volume-remove', 'sample']]);
});

test('container top reads the current process namespace and custom columns', async () => {
  const engine = new ContainerEngine({ setContainerImages() {} }, { dataRoot: '/unused' });
  engine.runtime.refreshState = async () => ({ id: 'current-process', state: { running: true, pid: process.pid } });

  const result = await engine.top('current-process', '-o pid,comm=NAME');
  assert.deepEqual(result.Titles, ['PID', 'NAME']);
  assert.ok(result.Processes.some(([pid, command]) => pid === String(process.pid) && command.length > 0));
});

test('container inspect and list report filesystem sizes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const rootfsPath = join(root, 'rootfs');
  await mkdir(rootfsPath);
  await writeFile(join(rootfsPath, 'base-file'), 'from image');
  const image = await saveFilesystemImage(images, { rootfsPath, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'container size fixture' });
  await writeFile(join(rootfsPath, 'writable-file'), 'container change');
  const container = containerRecord('size-container', { imageId: image.id, imageSnapshot: image,
    rootfsPath, path: '/bin/sh', args: ['-c', 'true'], network: { ports: {} } });
  const store = { dataRoot: root, async get() {return container;}, async list() {return [container];} };
  const engine = new ContainerEngine(images, store);
  engine.runtime.refreshState = async () => container;

  const inspected = await engine.inspect(container.id, true);
  assert.ok(inspected.SizeRw > 0);
  assert.ok(inspected.SizeRootFs >= Buffer.byteLength('from image') + Buffer.byteLength('container change'));
  const [listed] = await engine.list(new URLSearchParams('all=1&size=1'));
  assert.equal(listed.Id, container.id);
  assert.equal(listed.SizeRw, inspected.SizeRw);
});

test('container waits handle immediate state, queued removal events, and cancellation', async () => {
  const running = containerRecord('waiting', { state: { ...initialContainerState(), running: false, status: 'exited', exitCode: 3 } });
  const events = new EngineEventBus();
  const engine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused', async get() {return running;},
  }, { events });
  let ready = false;
  assert.deepEqual(await engine.wait(running.id, 'not-running', undefined, () => {ready = true;}),
    { StatusCode: 3, Error: null });
  assert.equal(ready, true);

  const removed = engine.wait(running.id, 'removed', undefined, () => {
    events.emit('container', 'die', running.id, { exitCode: '9' });
    events.emit('container', 'die', running.id, { exitCode: 'invalid' });
    events.emit('container', 'destroy', running.id);
  });
  assert.deepEqual(await removed, { StatusCode: 9, Error: null });

  const queuedEvents = new EngineEventBus();
  const queuedEngine = new ContainerEngine({ setContainerImages() {} }, {
    dataRoot: '/unused',
    async get() {
      queuedEvents.emit('image', 'pull', 'image-id', {});
      queuedEvents.emit('container', 'die', 'queued', { exitCode: '4' });
      return containerRecord('queued', { state: { ...initialContainerState(), running: true, status: 'running' } });
    },
  }, { events: queuedEvents });
  assert.deepEqual(await queuedEngine.wait('queued'), { StatusCode: 4, Error: null });

  const controller = new AbortController();
  await assert.rejects(engine.wait(running.id, 'next-exit', controller.signal, () => controller.abort(new Error('wait cancelled'))),
    /wait cancelled/);
  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort(new Error('already cancelled'));
  await assert.rejects(engine.wait(running.id, 'next-exit', alreadyCancelled.signal), /already cancelled/);
});
