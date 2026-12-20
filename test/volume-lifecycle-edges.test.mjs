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
    /Bind mount source does not exist/);
  await assert.rejects(lstat(missing), { code: 'ENOENT' });
});
