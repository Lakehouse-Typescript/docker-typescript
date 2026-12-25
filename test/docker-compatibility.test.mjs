import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { commandStartFailure } from '../dist/containers/command-errors.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { assertSupportedFilters, matchesNamePattern } from '../dist/engine/filters.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-compatibility-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfsPath = join(root, 'source');
  await mkdir(rootfsPath);
  await writeFile(join(rootfsPath, 'file'), 'content');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath, platform: { os: 'linux', architecture: 'amd64' },
    config, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(images.dataRoot);
  const engine = new ContainerEngine(images, store, { cdiSpecDirs: [] });
  engine.runtime.refreshState = store.get.bind(store);
  await engine.initialize();
  const create = async (body = {}, name) => store.get((await engine.create({
    Image: 'fixture', ...body, HostConfig: { NetworkMode: 'none', ...body.HostConfig },
  }, name)).Id);
  return { engine, store, create };
}

const query = (filters) => new URLSearchParams({ filters: JSON.stringify(filters) });

test('Container commands, labels and volumes merge with the image configuration', async (t) => {
  const { engine, create } = await fixture(t, {
    Entrypoint: ['/entry'], Cmd: ['image-argument'], Labels: { from: 'image', shared: 'image' }, Volumes: { '/image': {}, '/memory': {} },
  });
  const command = ({ path, args }) => [path, ...args];
  assert.deepEqual(command(await create()), ['/entry', 'image-argument']);
  assert.deepEqual(command(await create({ Cmd: ['own'] })), ['/entry', 'own']);
  assert.deepEqual(command(await create({ Entrypoint: ['/other'] })), ['/other']);
  assert.deepEqual(command(await create({ Entrypoint: [''], Cmd: ['own'] })), ['own']);
  await assert.rejects(create({ Entrypoint: [''] }), { statusCode: 400 });

  const container = await create({ Labels: { shared: 'container' }, Volumes: { '/own': {} }, HostConfig: { Tmpfs: { '/memory': '' } } });
  assert.deepEqual(container.config.Labels, { from: 'image', shared: 'container' });
  assert.deepEqual(Object.keys(container.config.Volumes), ['/image', '/memory', '/own']);
  assert.deepEqual(container.mounts.map(({ type, destination }) => type + ' ' + destination).sort(),
    ['tmpfs /memory', 'volume /image', 'volume /own']);
  const { Volumes } = await engine.listVolumes();
  assert.ok(Volumes.every((volume) => volume.Labels['com.docker.volume.anonymous'] === ''));
});

test('Container inspect reports hostnames and default host settings', async (t) => {
  const { engine, create } = await fixture(t, { Cmd: ['/run'] });
  const { id } = await create({}, 'defaults');
  const inspected = await engine.inspect(id);
  assert.equal(inspected.Config.Hostname, id.slice(0, 12));
  assert.equal(inspected.HostConfig.NetworkMode, 'none');
  assert.deepEqual(inspected.HostConfig.RestartPolicy, { Name: 'no', MaximumRetryCount: 0 });
  assert.equal(inspected.HostConfig.Privileged, false);
  assert.equal(inspected.HostConfig.ShmSize, 64 * 1024 * 1024);
  assert.equal(inspected.HostConfig.Runtime, 'runc');
  assert.ok(inspected.HostConfig.MaskedPaths.includes('/proc/kcore'));
  assert.deepEqual((await engine.inspect((await create({ HostConfig: { Privileged: true } })).id)).HostConfig.MaskedPaths, []);
  assert.equal((await engine.inspect((await create({ Hostname: 'own' })).id)).Config.Hostname, 'own');
  const onHost = await create({ HostConfig: { NetworkMode: 'host' } }).catch((error) => error);
  if (!(onHost instanceof Error)) {assert.equal(onHost.config.Hostname, hostname());}

  // The reported settings must be accepted when a client recreates the container from them.
  const { HostConfig, Config } = await engine.inspect((await create({ HostConfig: { NanoCpus: 500_000_000 } })).id);
  assert.ok(await engine.create({ ...Config, HostConfig }, 'recreated'));
  await assert.rejects(create({ HostConfig: { NanoCpus: 500_000_000, CpuQuota: 1234 } }), { statusCode: 400, message: /Conflicting options/ });
});

test('Container names report conflicts and list commands keep their quoting', async (t) => {
  const { engine, store, create } = await fixture(t);
  const { id } = await create({ Cmd: ['sh', '-c', 'echo a b'] }, 'first');
  const second = await create({ Cmd: ['run'] }, 'second');
  const conflict = { statusCode: 409, message: 'Conflict. The container name "/first" is already in use by container "' + id
    + '". You have to remove (or rename) that container to be able to reuse that name.' };
  await assert.rejects(create({ Cmd: ['run'] }, 'first'), conflict);
  await assert.rejects(engine.rename(second.id, 'first'), conflict);
  await assert.rejects(engine.rename('first', 'first'), { statusCode: 400 });
  const summary = async () => (await engine.list(new URLSearchParams('all=1'))).find((item) => item.Id === id);
  assert.equal((await summary()).Command, "sh -c 'echo a b'");
  const finishedAt = new Date(Date.now() - 180_000).toISOString();
  await store.update(id, (current) => ({ ...current, state: { ...current.state, status: 'exited', exitCode: 3, finishedAt } }));
  assert.equal((await summary()).Status, 'Exited (3) 3 minutes ago');
  await store.update(id, (current) => ({ ...current, state: { ...current.state, status: 'paused', running: true, paused: true,
    startedAt: finishedAt } }));
  assert.equal((await summary()).Status, 'Up 3 minutes (Paused)');
});

test('Prune and forced removal keep volumes and networks that the request does not select', async (t) => {
  const { engine, create } = await fixture(t, { Cmd: ['/run'] });
  await engine.createVolume({ Name: 'data' });
  await engine.createNetwork({ Name: 'recent' });
  for (const prune of ['pruneVolumes', 'pruneNetworks']) {
    await assert.rejects(engine[prune](query({ labl: ['keep'] })), { statusCode: 400, message: "invalid filter 'labl'" });
  }
  assert.deepEqual(await engine.pruneNetworks(query({ until: ['24h'] })), { NetworksDeleted: [] });
  assert.deepEqual(await engine.pruneNetworks(new URLSearchParams(), new Map([['recent', 'a service']])), { NetworksDeleted: [] });
  assert.deepEqual(await engine.pruneNetworks(new URLSearchParams()), { NetworksDeleted: ['recent'] });

  const container = await create({ HostConfig: { Binds: ['data:/data'] } });
  await assert.rejects(engine.removeVolume('data', true), { statusCode: 409 });
  await assert.rejects(engine.removeVolume('missing'), { statusCode: 404 });
  await engine.removeVolume('missing', true);
  assert.equal((await engine.inspectVolume('data')).Name, 'data');

  // A volume that was created without a name is anonymous, but a container that mounts it by name does not own it.
  const { Name } = await engine.createVolume({});
  const user = await create({ HostConfig: { Mounts: [{ Type: 'volume', Source: Name, Target: '/data' }] } });
  await engine.remove(user.id, true, true);
  assert.equal((await engine.inspectVolume(Name)).Name, Name);
  assert.deepEqual((await engine.pruneVolumes(new URLSearchParams())).VolumesDeleted, [Name]);
  await engine.remove(container.id, true, true);
  assert.equal((await engine.inspectVolume('data')).Name, 'data');
});

test('Invalid container settings are rejected before any resource is created', async (t) => {
  const { engine, create } = await fixture(t, { Cmd: ['/run'] });
  for (const body of [
    { Hostname: 'h'.repeat(65) }, { ExposedPorts: { '70000/tcp': {} } },
    { HostConfig: { SecurityOpt: ['no-new-privilege'] } }, { HostConfig: { Runtime: 'missing' } },
    { HostConfig: { Isolation: 'hyperv' } }, { HostConfig: { NanoCpus: 1_000_000 * 1e9 } },
    { HostConfig: { AutoRemove: true, RestartPolicy: { Name: 'always' } } },
    { HostConfig: { Binds: ['data:/data:readonly'] } }, { HostConfig: { Binds: ['/tmp:/'] } },
  ]) {await assert.rejects(create(body), { statusCode: 400 }, JSON.stringify(body));}
  // A client that receives 404 here pulls the image instead of showing the error.
  await assert.rejects(create({ HostConfig: { NetworkMode: 'missing' } }), { statusCode: 400, message: 'network missing not found' });
  await assert.rejects(create({ HostConfig: { PidMode: 'container:missing' } }), { statusCode: 400, message: 'No such container: missing' });
  assert.equal((await engine.list(new URLSearchParams('all=1'))).length, 0);
  await assert.rejects(engine.createVolume({ Name: 'a' }), { statusCode: 400, message: /too short/ });
  for (const network of [{ Name: 'host' }, { Name: 'default' }, { Name: 'own', Driver: 'host' }, { Name: 'own', Driver: 'null' }]) {
    await assert.rejects(engine.createNetwork(network), { statusCode: 403 }, JSON.stringify(network));
  }
  await assert.rejects(engine.createNetwork({ Name: 'own', IPAM: { Config: [{ Subnet: '10.77.0.5/24' }] } }),
    { statusCode: 400, message: 'invalid subnet 10.77.0.5/24: it should be 10.77.0.0/24' });
});

test('Filters match Docker names and reject misspelled keys', () => {
  assert.throws(() => assertSupportedFilters({ label: [], lable: [] }, ['label']), { statusCode: 400, message: "invalid filter 'lable'" });
  assert.equal(matchesNamePattern(['/web-1', 'web-1'], ['^/web']), true);
  assert.equal(matchesNamePattern(['/web-1', 'web-1'], ['eb-']), true);
  assert.equal(matchesNamePattern(['web-1'], ['^eb']), false);
  assert.equal(matchesNamePattern(['a[b'], ['a[b']), true);
  assert.equal(matchesNamePattern(['web'], ['[']), false);
});

test('Runtime messages identify missing and non-executable commands', () => {
  const start = 'unable to start container process: ';
  assert.deepEqual(commandStartFailure('time="now" level=error msg="exec failed: ' + start + 'exec: \\"nope\\": executable file not found in $PATH"\n'),
    { exitCode: 127, message: start + 'exec: "nope": executable file not found in $PATH' });
  assert.equal(commandStartFailure('runc run failed: ' + start + 'error during container init: exec: "/x": stat /x: no such file or directory').exitCode, 127);
  assert.equal(commandStartFailure(start + 'exec: "/etc": is a directory').exitCode, 126);
  assert.equal(commandStartFailure(start + 'exec: "/file": permission denied').exitCode, 126);
  assert.equal(commandStartFailure('sh: nope: not found'), undefined);
  assert.equal(commandStartFailure(start + 'open /sys/fs/cgroup/x: no such file or directory'), undefined);
});

test('Containers resolve the host gateway, allow underscores in hostnames and mount shared tmpfs directories', async (t) => {
  const { create } = await fixture(t, { Cmd: ['/run'] });
  const container = await create({ Hostname: 'my_app', HostConfig: {
    ExtraHosts: ['host.docker.internal:host-gateway'], Tmpfs: { '/cache': '', '/private': 'mode=700' } } });
  const hosts = await readFile(join(container.rootfsPath, 'etc', 'hosts'), 'utf8');
  assert.match(hosts, /^172\.31\.0\.1\thost\.docker\.internal$/m);
  assert.equal(await readFile(join(container.rootfsPath, 'etc', 'hostname'), 'utf8'), 'my_app\n');
  const { mounts } = JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8'));
  const mode = (path) => mounts.find((mount) => mount.destination === path).options.find((option) => option.startsWith('mode='));
  assert.equal(mode('/cache'), 'mode=1777');
  assert.equal(mode('/private'), 'mode=700');
});

test('A failed start keeps its reason and removes containers that run once', async (t) => {
  const { engine, store, create } = await fixture(t, { Cmd: ['/run'] });
  engine.runtime.start = async () => {throw new ImageEngineError(400, 'cannot start');};
  const kept = await create({}, 'kept');
  await assert.rejects(engine.start(kept.id), /cannot start/);
  const { State } = await engine.inspect(kept.id);
  assert.equal(State.Error, 'cannot start');
  assert.equal(State.ExitCode, 128);

  const once = await create({ HostConfig: { AutoRemove: true } }, 'once');
  // Nothing is left to read after a failed start.
  engine.logReaders.set(once.id, new Set([new Promise(() => {})]));
  await assert.rejects(engine.start(once.id), /cannot start/);
  await assert.rejects(store.get(once.id), { statusCode: 404 });

  // A container that already runs is neither failed nor removable.
  engine.runtime.start = async () => {throw new ImageEngineError(304, 'already started');};
  const running = await create({ HostConfig: { AutoRemove: true } }, 'running');
  await assert.rejects(engine.start(running.id), { statusCode: 304 });
  assert.equal((await engine.inspect(running.id)).State.Error, '');
});

test('Automatic removal waits for clients that still read the log', async (t) => {
  const { engine, store, create } = await fixture(t, { Cmd: ['/run'] });
  const { id } = await create({ HostConfig: { AutoRemove: true } });
  let finish;
  engine.logReaders.set(id, new Set([new Promise((resolve) => {finish = resolve;})]));
  const removed = engine.removeAutomatically(id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await store.get(id)).id, id);
  finish();
  await removed;
  await assert.rejects(store.get(id), { statusCode: 404 });
  await engine.removeAutomatically(id);
});

test('Images in use are reported with the container that uses them', async (t) => {
  const { engine, store, create } = await fixture(t, { Cmd: ['/run'] });
  const { id, imageId } = await create();
  await assert.rejects(engine.prepareImageRemoval([imageId], false), { statusCode: 409,
    message: new RegExp('^conflict: unable to delete [a-f0-9]{12} \\(must be forced\\) - image is being used by stopped container ' + id.slice(0, 12) + '$') });
  await store.update(id, (current) => ({ ...current, state: { ...current.state, running: true, status: 'running' } }));
  await assert.rejects(engine.prepareImageRemoval([imageId], true), { statusCode: 409, message: /cannot be forced.*running container/ });

  const mounted = 'sha256:' + 'f'.repeat(64);
  await store.update(id, (current) => ({ ...current, state: { ...current.state, running: false, status: 'exited' },
    mounts: [{ type: 'image', imageId: mounted, destination: '/image' }] }));
  await assert.rejects(engine.prepareImageRemoval([mounted], true), { statusCode: 409,
    message: /unable to delete f{12} \(cannot be forced\) - image is being used by stopped container/ });
});
