import assert from 'node:assert/strict';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasSharedMemory, joinNamespaces, networkFileMounts, resolveJoinedContainers, sharedMemoryPath, unmountSharedMemory,
  validateNetworkMode } from '../dist/containers/shared-namespaces.js';
import { ImageEngineError } from '../dist/images/errors.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = new Map();
  const containers = { get: async (reference) => {
    const found = [...records.values()].find(({ id, name }) => id === reference || name === reference);
    if (!found) {throw new ImageEngineError(404, 'No such container: ' + reference);}
    return found;
  } };
  const add = async (name, hostConfig = {}, more = {}) => {
    const directory = join(root, name);
    await mkdir(join(directory, 'rootfs', 'etc'), { recursive: true });
    await mkdir(join(directory, 'run'));
    for (const file of ['hostname', 'hosts', 'resolv.conf']) {await writeFile(join(directory, 'rootfs', 'etc', file), file + ' of ' + name + '\n');}
    const record = { id: name.repeat(8), name, config: { Hostname: name + '-host', Domainname: 'example.test' }, hostConfig, mounts: [],
      rootfsPath: join(directory, 'rootfs'), pidPath: join(directory, 'run', 'pid'),
      network: { mode: 'bridge', networkId: 'net-' + name, namespacePath: '', ports: { '80/tcp': [] } },
      state: { running: true, restarting: false, pid: 4321, status: 'running' }, ...more };
    records.set(name, record);
    return record;
  };
  return { root, containers, add, records };
}

test('Settings that belong to the other container are refused', () => {
  const joined = { NetworkMode: 'container:web' };
  for (const [config, hostConfig, message] of [
    [{}, { NetworkMode: 'container:' }, /invalid container format/], [{ Hostname: 'a' }, joined, /hostname and the network mode/],
    [{}, { ...joined, Links: ['a:b'] }, /can't be used with links/], [{}, { ...joined, Dns: ['192.0.2.1'] }, /dns and the network mode/],
    [{}, { ...joined, ExtraHosts: ['a:192.0.2.1'] }, /custom host-to-IP mapping/], [{}, { ...joined, PortBindings: { '80/tcp': [] } }, /port publishing/],
    [{}, { ...joined, PublishAllPorts: true }, /port publishing/], [{ ExposedPorts: { '80/tcp': {} } }, joined, /port exposing/],
    [{ Hostname: 'a' }, { UTSMode: 'host' }, /hostname and the UTS mode/], [{}, { NetworkMode: 'host', Links: ['a:b'] }, /host type networking/],
  ]) {assert.throws(() => validateNetworkMode(config, hostConfig), { statusCode: 400, message });}
  validateNetworkMode({ ExposedPorts: {} }, { ...joined, PortBindings: {}, Links: [], Dns: null, ExtraHosts: [] });
  validateNetworkMode({ Hostname: 'a', ExposedPorts: { '80/tcp': {} } }, { NetworkMode: 'bridge', Links: ['a:b'] });
});

test('Joined containers are stored by ID and only a missing network container may come later', async (t) => {
  const { containers, add } = await fixture(t);
  const { id } = await add('web');
  const hostConfig = { NetworkMode: 'container:web', PidMode: 'container:web', IpcMode: 'container:' + id };
  await resolveJoinedContainers(hostConfig, containers);
  assert.deepEqual(hostConfig, { NetworkMode: 'container:' + id, PidMode: 'container:' + id, IpcMode: 'container:' + id });
  const later = { NetworkMode: 'container:later' };
  await resolveJoinedContainers(later, containers);
  assert.equal(later.NetworkMode, 'container:later');
  for (const [mode, message] of [[{ PidMode: 'container:later' }, 'No such container: later'], [{ IpcMode: 'container:later' }, 'No such container: later'],
    [{ PidMode: 'container:' }, 'invalid PID mode: container:']]) {
    await assert.rejects(resolveJoinedContainers(mode, containers), { statusCode: 400, message });
  }
  await assert.rejects(resolveJoinedContainers(later, { get: async () => {throw new Error('disk failure');} }), /disk failure/);
});

test('A container uses the network, name and files of the container that it joins', async (t) => {
  const { containers, add } = await fixture(t);
  assert.equal(await joinNamespaces(await add('alone'), containers), undefined);
  const web = await add('web');
  const side = await add('side', { NetworkMode: 'container:web', PidMode: 'container:web' });
  const joined = await joinNamespaces(side, containers);
  assert.deepEqual(joined.namespaces, { network: '/proc/4321/ns/net', pid: '/proc/4321/ns/pid' });
  assert.deepEqual([joined.container.config.Hostname, joined.container.config.Domainname], ['web-host', 'example.test']);
  assert.deepEqual([joined.container.network.mode, joined.container.network.networkId, joined.container.network.ports], ['container', 'net-web', {}]);
  assert.deepEqual(networkFileMounts(web), []);
  const hosts = networkFileMounts(joined.container).find((mount) => mount.destination === '/etc/hosts');
  assert.ok(hosts.options.includes('rw'));
  await appendFile(join(web.rootfsPath, 'etc', 'hosts'), 'added later\n');
  assert.equal(await readFile(hosts.source, 'utf8'), 'hosts of web\nadded later\n');
  assert.equal(await readFile(join(side.rootfsPath, 'etc', 'hosts'), 'utf8'), 'hosts of web\n');
  // A third container that joins the second one gets the files of the first one.
  const chained = await add('chained', { NetworkMode: 'container:side', ReadonlyRootfs: true });
  containers.get = async () => joined.container;
  const last = await joinNamespaces(chained, containers);
  const chainedHosts = networkFileMounts(last.container).find((mount) => mount.destination === '/etc/hosts');
  assert.equal((await lstat(chainedHosts.source)).ino, (await lstat(join(web.rootfsPath, 'etc', 'hosts'))).ino);
  assert.ok(chainedHosts.options.includes('ro'));
});

test('A container cannot lead the daemon to files of the host', async (t) => {
  const { root, containers, add } = await fixture(t);
  const secret = join(root, 'secret');
  await writeFile(secret, 'secret of the host');
  const web = await add('web');
  const etc = join(web.rootfsPath, 'etc');
  await rm(join(etc, 'hosts'));
  await symlink(secret, join(etc, 'hosts'));
  await rm(join(etc, 'hostname'));
  await rm(join(etc, 'resolv.conf'));
  await mkdir(join(etc, 'resolv.conf'));
  const read = async (side) => {
    const { container } = await joinNamespaces(side, containers);
    return Promise.all(networkFileMounts(container).map(async ({ source }) => [(await lstat(source)).isFile(), await readFile(source, 'utf8')]));
  };
  assert.deepEqual(await read(await add('side', { NetworkMode: 'container:web' })), [[true, ''], [true, ''], [true, '']]);
  // The whole directory can be a link as well. It then stands for a path in the container.
  await rm(etc, { recursive: true });
  await mkdir(join(root, 'host-etc'));
  await link(secret, join(root, 'host-etc', 'hosts'));
  await symlink(join(root, 'host-etc'), etc);
  assert.deepEqual(await read(await add('other', { NetworkMode: 'container:web' })), [[true, ''], [true, ''], [true, '']]);
});

test('Joining explains why a container cannot start', async (t) => {
  const { containers, add } = await fixture(t);
  await add('stopped', {}, { state: { running: false, restarting: false, pid: 0, status: 'exited' } });
  await add('looping', {}, { state: { running: false, restarting: true, pid: 0, status: 'restarting' } });
  await add('private', { IpcMode: 'private' });
  let count = 0;
  for (const [mode, statusCode, message] of [
    [{ NetworkMode: 'container:gone' }, 500, 'joining network namespace of container: No such container: gone'],
    [{ NetworkMode: 'container:stopped' }, 409, 'cannot join network namespace of a non running container: container stopped is exited'],
    [{ NetworkMode: 'container:looping' }, 409, /^cannot join network namespace of container: Container looping is restarting/],
    [{ NetworkMode: 'container:self5' }, 500, 'cannot join own network namespace'],
    [{ PidMode: 'container:stopped' }, 409, 'failed to join PID namespace: container stopped is not running'],
    [{ PidMode: 'container:gone' }, 400, 'failed to join PID namespace: No such container: gone'],
    [{ IpcMode: 'container:looping' }, 409, /^failed to join IPC namespace: Container looping is restarting/],
    [{ IpcMode: 'container:' }, 400, 'failed to join IPC namespace: invalid name or ID supplied: ""'],
    [{ IpcMode: 'container:private' }, 400, /non-shareable IPC \(hint: use IpcMode:shareable for the donor container\)$/],
  ]) {
    count += 1;
    const name = message === 'cannot join own network namespace' ? 'self5' : 'side' + count;
    await assert.rejects(joinNamespaces(await add(name, mode), containers), { statusCode, message });
  }
});

test('Only shareable containers without their own /dev/shm have shared memory outside', async (t) => {
  const { add } = await fixture(t);
  const shareable = await add('shareable', { IpcMode: 'shareable' });
  assert.equal(hasSharedMemory(shareable, true), true);
  assert.equal(hasSharedMemory(shareable, false), false, 'an engine inside another program cannot mount shared memory');
  assert.equal(hasSharedMemory({ ...shareable, mounts: [{ destination: '/dev/shm' }] }, true), false);
  assert.equal(hasSharedMemory(await add('private', { IpcMode: 'private' }), true), false);
  assert.match(sharedMemoryPath(shareable), /shareable\/run\/shm$/);
  await unmountSharedMemory(shareable);
});
