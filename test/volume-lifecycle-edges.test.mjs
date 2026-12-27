import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VolumeManager } from '../dist/containers/volumes.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-volume-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  const sources = new Map();
  const manager = new VolumeManager({ dataRoot: root, async get(name) {return sources.get(name);}, async list() {return [...sources.values()];} });
  await manager.initialize();
  const attach = (host = {}, image = {}, config = {}) => manager.attach('container', rootfs, host,
    { os: 'linux', architecture: 'amd64', config: image }, config,
    async () => {throw new Error('Image resolver should not run');});
  return { root, rootfs, manager, sources, attach };
}

test('Volume creation is idempotent and rejects conflicting drivers and malformed metadata', async (t) => {
  const { root, manager } = await fixture(t);
  const [first, second] = await Promise.all([
    manager.create('cache', 'local', { first: 'yes' }, {}),
    manager.create('cache', 'local', { second: 'yes' }),
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.options, null);
  assert.equal((await manager.list()).length, 1);
  manager.setPluginClient({ canonicalName: (name) => name, async callForCapability() {throw new Error('Unexpected call');} });
  await assert.rejects(manager.create('cache', 'other'), { statusCode: 409 });
  await assert.rejects(manager.get('../cache'), { statusCode: 404 });
  await writeFile(join(root, 'volumes', 'metadata', 'broken.json'), JSON.stringify({ name: 'broken' }));
  await assert.rejects(manager.get('broken'), { statusCode: 500 });
  await assert.rejects(manager.list(), { statusCode: 500 });
  await rm(join(root, 'volumes', 'metadata', 'broken.json'));
  await writeFile(join(first.mountpoint, 'data'), '12345');
  assert.ok((await manager.remove('cache')) >= 5);
  assert.deepEqual(await manager.list(), []);
});

test('Listing volumes tolerates concurrent removal and isolates the returned labels', async (t) => {
  const { manager } = await fixture(t);
  await manager.create('kept', 'local', { example: 'original' });
  await manager.create('removed');
  const read = manager.read.bind(manager);
  manager.read = async (path) => {
    if (path.endsWith('/removed.json')) {await rm(path, { force: true });}
    return read(path);
  };
  const listing = await manager.list();
  assert.deepEqual(listing.map(({ name }) => name), ['kept']);
  listing[0].labels.example = 'changed';
  assert.equal((await manager.list())[0].labels.example, 'original');
  await manager.create('new');
  assert.deepEqual((await manager.list()).map(({ name }) => name), ['kept', 'new']);
});

test('Volume subpaths and inherited mounts stay within the volume', async (t) => {
  const { root, manager, sources, attach } = await fixture(t);
  const volume = await manager.create('data');
  await mkdir(join(volume.mountpoint, 'sub'));
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(volume.mountpoint, 'escape'));
  const mount = (subpath) => ({ Mounts: [{ Type: 'volume', Source: 'data', Target: '/data', VolumeOptions: { Subpath: subpath } }] });
  const [valid] = await attach(mount('sub'));
  assert.equal(valid.source, join(volume.mountpoint, 'sub'));
  for (const subpath of ['/absolute', '../outside', 'escape', 'missing', 'sub/../sub', 'bad\0path']) {
    await assert.rejects(attach(mount(subpath)), { statusCode: 400 });
  }
  sources.set('source', { mounts: [valid] });
  const [inherited] = await attach({ VolumesFrom: ['source:ro'] });
  assert.equal(inherited.readWrite, false);
  assert.equal(inherited.source, valid.source);
  sources.set('source', { mounts: [{ ...valid, source: join(root, 'outside') }] });
  await assert.rejects(attach({ VolumesFrom: ['source'] }), /outside the volume/);
  sources.set('source', { mounts: [{ ...valid, source: join(volume.mountpoint, 'missing') }] });
  await assert.rejects(attach({ VolumesFrom: ['source'] }), /does not exist/);
  for (const host of [
    { Mounts: [{ Type: 'volume', Target: '/data', VolumeOptions: { Subpath: 1 } }] },
    { Mounts: [{ Type: 'volume', Target: '/data', VolumeOptions: { DriverConfig: 'bad' } }] },
    { Mounts: [{ Type: 'volume', Target: '/data', VolumeOptions: { DriverConfig: { Options: { x: 1 } } } }] },
    { Mounts: [{ Type: 'image', Source: 'image', Target: '/data', ImageOptions: [] }] },
    { Mounts: [{ Type: 'image', Source: 'image', Target: '/data', ImageOptions: { Subpath: 1 } }] },
    { VolumesFrom: [null] },
    { VolumesFrom: ['source:ro:extra'] },
  ]) {await assert.rejects(attach(host), { statusCode: 400 });}
});

test('Plugin volume creation rolls back invalid mountpoints and capability failures', async (t) => {
  const { manager } = await fixture(t);
  const calls = [];
  let failure = 'path';
  manager.setPluginClient({
    canonicalName(name) {return name + ':latest';},
    async callForCapability(driver, capability, method) {
      calls.push(method);
      if (method === 'VolumeDriver.Path') {return { Mountpoint: failure === 'path' ? '/bad/../path' : '/valid' };}
      if (method === 'VolumeDriver.Capabilities' && failure === 'capabilities') {throw new Error('capabilities unavailable');}
      return {};
    },
  });
  await assert.rejects(manager.create('plugin', 'driver'), /invalid mountpoint/);
  assert.deepEqual(calls.splice(0), ['VolumeDriver.Create', 'VolumeDriver.Path', 'VolumeDriver.Remove']);
  failure = 'capabilities';
  await assert.rejects(manager.create('plugin', 'driver'), /capabilities unavailable/);
  assert.deepEqual(calls, ['VolumeDriver.Create', 'VolumeDriver.Path', 'VolumeDriver.Capabilities', 'VolumeDriver.Remove']);
  assert.deepEqual(await manager.list(), []);
});

test('Local driver mount failures preserve the volume and report the command error', async (t) => {
  const { root, manager, attach } = await fixture(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const command = join(bin, 'mount');
  const log = join(root, 'mount-arguments');
  await writeFile(command, '#!/bin/sh\nprintf "%s\\n" "$@" > "$VOLUME_MOUNT_LOG"\nprintf "mount unavailable" >&2\nexit 1\n');
  await chmod(command, 0o755);
  const originalPath = process.env.PATH;
  const originalLog = process.env.VOLUME_MOUNT_LOG;
  process.env.PATH = bin + ':' + originalPath;
  process.env.VOLUME_MOUNT_LOG = log;
  t.after(() => {
    process.env.PATH = originalPath;
    if (originalLog === undefined) {delete process.env.VOLUME_MOUNT_LOG;}
    else {process.env.VOLUME_MOUNT_LOG = originalLog;}
  });
  const volume = await manager.create('mounted', 'local', {}, { type: 'tmpfs', device: 'tmpfs', o: 'size=1m' });
  await assert.rejects(attach({ Binds: ['mounted:/data'] }), /Could not mount volume mounted.*mount unavailable/);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['-t', 'tmpfs', '-o', 'size=1m', 'tmpfs', volume.mountpoint]);
  assert.equal((await manager.get('mounted')).name, 'mounted');
  await writeFile(command, '#!/bin/sh\nexit 0\n');
  const [mounted] = await attach({ Binds: ['mounted:/data'] });
  assert.equal(mounted.source, volume.mountpoint);

  // The mount is gone after a restart of the host, and comes back with the container.
  await writeFile(command, '#!/bin/sh\nprintf "%s\\n" "$@" > "$VOLUME_MOUNT_LOG"\n');
  await rm(log);
  await manager.mountLocalVolumes([{ type: 'bind', source: root, destination: '/bind' }, mounted]);
  assert.match(await readFile(log, 'utf8'), /size=1m/);
});

test('A new volume takes the mode of the directory in the image, also when that is empty', async (t) => {
  const { rootfs, manager, attach } = await fixture(t);
  await mkdir(join(rootfs, 'empty'));
  await chmod(join(rootfs, 'empty'), 0o1770);
  await mkdir(join(rootfs, 'full'));
  await writeFile(join(rootfs, 'full', 'file'), 'content');
  await chmod(join(rootfs, 'full', 'file'), 0o600);
  await chmod(join(rootfs, 'full'), 0o2750);
  const mode = async (name, path = '') => (await lstat(join((await manager.get(name)).mountpoint, path))).mode & 0o7777;
  await attach({ Binds: ['empty:/empty', 'full:/full', 'other:/not-in-image', 'plain:/full:nocopy'] });
  assert.deepEqual([await mode('empty'), await mode('full'), await mode('full', 'file')], [0o1770, 0o2750, 0o600]);
  assert.deepEqual([await mode('other'), await mode('plain')], [0o755, 0o755]);
  await chmod((await manager.get('full')).mountpoint, 0o700);
  await attach({ Binds: ['full:/full'] });
  assert.equal(await mode('full'), 0o700, 'a volume that is in use keeps its mode');
});

test('A failed creation leaves no anonymous volumes', async (t) => {
  const { root, manager, attach } = await fixture(t);
  await assert.rejects(attach({ Binds: ['/anonymous', 'named:/named'], Mounts: [{ Type: 'volume', Target: '/other' },
    { Type: 'bind', Source: join(root, 'missing'), Target: '/missing' }] }), /bind source path does not exist/);
  assert.deepEqual((await manager.list()).map((volume) => volume.name), ['named']);
});

test('Legacy bind paths are created while explicit bind sources must exist', async (t) => {
  const { root, rootfs, attach } = await fixture(t);
  const legacy = join(root, 'legacy');
  const missing = join(root, 'missing');
  const file = join(root, 'file');
  await writeFile(file, 'content');
  const mounts = await attach({ Binds: [legacy + ':/legacy:ro'],
    Mounts: [{ Type: 'bind', Source: file, Target: '/file', ReadOnly: true }] });
  assert.equal((await lstat(legacy)).isDirectory(), true);
  assert.equal((await lstat(join(rootfs, 'file'))).isFile(), true);
  assert.equal(mounts[0].readWrite, false);
  assert.equal(mounts[1].source, file);
  await assert.rejects(attach({ Mounts: [{ Type: 'bind', Source: missing, Target: '/missing' }] }),
    { statusCode: 400, message: 'invalid mount config for type "bind": bind source path does not exist: ' + missing });
  await assert.rejects(lstat(missing), { code: 'ENOENT' });
});
