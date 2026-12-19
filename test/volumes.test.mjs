import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VolumeManager } from '../dist/containers/volumes.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-volumes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(join(rootfs, 'cache'), { recursive: true });
  await writeFile(join(rootfs, 'cache', 'seed'), 'seed');
  const sources = new Map();
  const containers = { dataRoot: root, async get(id) {return sources.get(id);}, async list() {return [...sources.values()];} };
  const volumes = new VolumeManager(containers);
  await volumes.initialize();
  const resolveImage = async (image, subpath) => ({ path: join(root, subpath || '.'), imageId: image + '-id' });
  const attach = (host = {}, image = {}, config = {}) => volumes.attach('container', rootfs, host,
    { os: 'linux', architecture: 'amd64', config: image }, config, resolveImage);
  return { root, rootfs, sources, volumes, attach };
}

test('Volumes copy image data and combine explicit mounts, tmpfs and inherited mounts', async (t) => {
  const { root, sources, volumes, attach } = await fixture(t);
  const hostPath = join(root, 'host');
  await mkdir(hostPath);
  const mounts = await attach({
    Binds: ['cache-volume:/cache:ro', hostPath + ':/host:rw,shared'],
    Mounts: [{ Type: 'tmpfs', Target: '/memory', TmpfsOptions: { SizeBytes: 4096 } },
      { Type: 'image', Source: 'other', Target: '/image', ImageOptions: { Subpath: 'host' } }],
    Tmpfs: { '/scratch': 'size=64k,mode=1777,noexec' },
  }, { Volumes: { '/cache': {}, '/implicit': {} } }, { Volumes: { '/configured': {} } });
  assert.equal(mounts.find((mount) => mount.destination === '/cache').readWrite, false);
  assert.equal(await readFile(join((await volumes.get('cache-volume')).mountpoint, 'seed'), 'utf8'), 'seed');
  assert.equal(mounts.find((mount) => mount.destination === '/host').propagation, 'shared');
  assert.equal(mounts.find((mount) => mount.destination === '/image').imageId, 'other-id');
  assert.deepEqual(mounts.find((mount) => mount.destination === '/scratch').tmpfsOptions, { size: 65536, mode: 0o1777, noexec: true });
  assert.equal(mounts.filter((mount) => mount.anonymous).length, 2);
  sources.set('source', { mounts });
  const inherited = await attach({ VolumesFrom: ['source:ro'], Mounts: [{ Type: 'volume', Source: 'override', Target: '/cache' }] });
  assert.equal(inherited.find((mount) => mount.destination === '/cache').name, 'override');
  assert.equal(inherited.find((mount) => mount.destination === '/host').readWrite, false);
  assert.equal(inherited.find((mount) => mount.destination === '/image').readWrite, false);
  assert.equal(await volumes.inUse('cache-volume'), true);
  assert.equal(await volumes.usesDriver('local'), true);
  assert.equal(volumes.matchesDriverFilter('local', 'local'), true);
  assert.ok(await volumes.remove('cache-volume') >= 4);
  await assert.rejects(volumes.get('cache-volume'), { statusCode: 404 });
});

test('Volume options and mount specifications are validated', async (t) => {
  const { volumes, attach } = await fixture(t);
  for (const options of [{ unknown: 'x' }, { type: 'tmpfs' }, { device: 'none' }, { size: '1m' }]) {
    await assert.rejects(volumes.create('invalid', 'local', {}, options));
  }
  await assert.rejects(volumes.create('bad/name'), { statusCode: 400 });
  for (const host of [
    { VolumeDriver: 3 }, { Binds: [1] }, { Binds: ['invalid'] },
    { Binds: ['one:/same', 'two:/same'] }, { Mounts: [null] }, { Mounts: [{ Type: 'bind', Source: 'relative', Target: '/x' }] },
    { Mounts: [{ Type: 'volume', Target: '/x', VolumeOptions: 'bad' }] },
    { Mounts: [{ Type: 'volume', Target: '/x', VolumeOptions: { Subpath: '../other' } }] },
    { Mounts: [{ Type: 'volume', Target: '/x', VolumeOptions: { Subpath: 'missing' } }] },
    { Mounts: [{ Type: 'image', Target: '/x' }] }, { Mounts: [{ Type: 'unknown', Target: '/x' }] },
    { Tmpfs: { relative: 'rw' } }, { VolumesFrom: ['source:bad'] }, { VolumesFrom: 1 },
  ]) {await assert.rejects(attach(host), undefined, JSON.stringify(host));}
  await assert.rejects(attach({}, { Volumes: { relative: {} } }), { statusCode: 502 });
  await assert.rejects(attach({}, {}, { Volumes: { relative: {} } }), { statusCode: 400 });
});

test('Plugin volumes mount once per container and release on removal', async (t) => {
  const { root, sources, volumes, attach } = await fixture(t);
  const mountpoint = join(root, 'plugin');
  await mkdir(join(mountpoint, 'part'), { recursive: true });
  const calls = [];
  volumes.setPluginClient({
    canonicalName(name) {return name === 'driver' ? 'driver:latest' : name;},
    async callForCapability(driver, capability, method, payload) {
      calls.push([method, payload]);
      if (method === 'VolumeDriver.Path' || method === 'VolumeDriver.Mount') {return { Mountpoint: mountpoint };}
      if (method === 'VolumeDriver.Capabilities') {return { Capabilities: { Scope: 'global' } };}
      return {};
    },
  });
  const volume = await volumes.create('plugged', 'driver');
  assert.equal(volume.scope, 'global');
  assert.equal(volume.driver, 'driver:latest');
  assert.equal(volumes.matchesDriverFilter(volume.driver, 'driver'), true);
  const mounts = await attach({ Mounts: [{ Type: 'volume', Source: 'plugged', Target: '/plugin', VolumeOptions: {
    Subpath: 'part', DriverConfig: { Name: 'driver' },
  } }] });
  assert.equal(mounts[0].source, join(mountpoint, 'part'));
  assert.equal((await volumes.mountPluginVolumes('container', mounts))[0].source, join(mountpoint, 'part'));
  assert.equal(calls.filter(([method]) => method === 'VolumeDriver.Mount').length, 1);
  await volumes.unmountPluginVolumes('container');
  const { pluginSubpath, ...legacyMount } = mounts[0];
  assert.equal(pluginSubpath, 'part');
  assert.equal((await volumes.mountPluginVolumes('other', [legacyMount]))[0].source, join(mountpoint, 'part'));
  sources.set('source', { mounts: [legacyMount] });
  const [inherited] = await attach({ VolumesFrom: ['source:ro'] });
  assert.equal(inherited.source, join(mountpoint, 'part'));
  assert.equal(inherited.readWrite, false);
  await volumes.remove('plugged');
  assert.deepEqual(calls.slice(-2).map(([method]) => method), ['VolumeDriver.Unmount', 'VolumeDriver.Remove']);
});
