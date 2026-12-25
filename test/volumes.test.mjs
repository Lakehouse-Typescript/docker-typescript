import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateMounts } from '../dist/containers/mount-options.js';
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
  const attach = async (host = {}, image = {}, config = {}) => {
    validateMounts(host);
    return volumes.attach('container', rootfs, host, { os: 'linux', architecture: 'amd64', config: image }, config, resolveImage);
  };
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
    Tmpfs: { '/scratch': 'size=64k,mode=1777,noexec', '/unparsed-size': 'size=large' },
  }, { Volumes: { '/cache': {}, '/implicit': {} } }, { Volumes: { '/configured': {} } });
  assert.equal(mounts.find((mount) => mount.destination === '/cache').readWrite, false);
  assert.equal(await readFile(join((await volumes.get('cache-volume')).mountpoint, 'seed'), 'utf8'), 'seed');
  assert.equal(mounts.find((mount) => mount.destination === '/host').propagation, 'shared');
  assert.equal(mounts.find((mount) => mount.destination === '/image').imageId, 'other-id');
  assert.deepEqual(mounts.find((mount) => mount.destination === '/scratch').tmpfsOptions, { size: 65536, mode: 0o1777, noexec: true });
  assert.deepEqual(mounts.find((mount) => mount.destination === '/unparsed-size').tmpfsOptions, { size: 'large', mode: 0o1777 });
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
    { Mounts: [{ Type: 'volume', Source: 'bad-options', Target: '/x', VolumeOptions: { DriverConfig: { Name: 'local', Options: { key: 1 } } } }] },
    { Mounts: [{ Type: 'image', Target: '/x' }] }, { Mounts: [{ Type: 'unknown', Target: '/x' }] },
    { Tmpfs: { relative: 'rw' } }, { VolumesFrom: ['source:bad'] }, { VolumesFrom: 1 },
  ]) {await assert.rejects(attach(host), undefined, JSON.stringify(host));}
  const relative = await attach({}, { Volumes: { 'image/data/': {} } }, { Volumes: { own: {} } });
  assert.deepEqual(relative.map(({ destination }) => destination), ['/image/data', '/own']);
});

test('Bind modes and tmpfs options are applied or rejected', async (t) => {
  const { root, attach } = await fixture(t);
  const hostPath = join(root, 'host');
  await mkdir(hostPath);
  for (const mode of ['readonly', 'ro,rw', 'ro,', 'shared,private']) {
    await assert.rejects(attach({ Binds: [hostPath + ':/host:' + mode] }), { statusCode: 400, message: 'invalid mode: ' + mode });
  }
  for (const destination of ['/', '//', '/a/..']) {
    await assert.rejects(attach({ Binds: ['data:' + destination] }), { statusCode: 400 }, destination);
    await assert.rejects(attach({ Mounts: [{ Type: 'volume', Source: 'data', Target: destination }] }), { statusCode: 400 }, destination);
  }
  const [uncopied] = await attach({ Binds: ['uncopied:/cache:ro,nocopy'] });
  assert.equal(uncopied.readWrite, false);
  await assert.rejects(readFile(join(uncopied.source, 'seed')), { code: 'ENOENT' });

  const tmpfs = async (TmpfsOptions) => (await attach({ Mounts: [{ Type: 'tmpfs', Target: '/memory', TmpfsOptions }] }))[0].tmpfsOptions;
  assert.deepEqual(await tmpfs({ SizeBytes: 4096, Mode: 0o700, Options: [['exec'], ['uid', '5']] }), { size: 4096, mode: 0o700, exec: true, uid: '5' });
  for (const options of [{ SizeBytes: -1 }, { SizeBytes: '1m' }, { Mode: 0o10000 }, { Options: ['exec'] }, { Options: [['unknown']] }]) {
    await assert.rejects(tmpfs(options), { statusCode: 400 }, JSON.stringify(options));
  }
  const short = async (options) => (await attach({ Tmpfs: { '/memory': options } }))[0];
  assert.deepEqual((await short('ro,noexec,exec,nr_inodes=10')).tmpfsOptions, { ro: true, exec: true, nr_inodes: '10' });
  assert.equal((await short('ro')).readWrite, false);
  for (const options of ['sizes=1m', 'mode=999', 'unknown']) {await assert.rejects(short(options), { statusCode: 400 }, options);}
});

test('Volume creation rolls back local records and plugin failures', async (t) => {
  const { volumes, root } = await fixture(t);
  const write = volumes.write.bind(volumes);
  volumes.write = async () => {throw new Error('record storage is full');};
  await assert.rejects(volumes.create('rollback'), /record storage is full/);
  await assert.rejects(lstat(join(volumes.volumesDirectory, 'rollback')), { code: 'ENOENT' });
  volumes.write = write;

  const calls = [];
  volumes.setPluginClient({
    canonicalName(name) {return name;},
    async callForCapability(_driver, _capability, method) {
      calls.push(method);
      if (method === 'VolumeDriver.Path') {return { Mountpoint: 'relative/path' };}
      return {};
    },
  });
  await assert.rejects(volumes.create('plugin-invalid-path', 'fixture-driver'), /invalid mountpoint/);
  assert.deepEqual(calls, ['VolumeDriver.Create', 'VolumeDriver.Path', 'VolumeDriver.Remove']);
});

test('Volume manager handles plugin fallbacks and pass-through mounts', async (t) => {
  const { volumes } = await fixture(t);
  assert.equal(volumes.matchesDriverFilter('local', 'external'), false);
  await assert.rejects(volumes.mountPluginVolume({ driver: 'external', name: 'volume', mountpoint: '/unused' }, 'container'),
    { statusCode: 501 });
  await volumes.ensureMounted({ driver: 'external' });

  volumes.setPluginClient({
    canonicalName() {throw new Error('unknown plugin');},
    async callForCapability() {return {};},
  });
  assert.equal(volumes.matchesDriverFilter('external:latest', 'unknown'), false);
  const mounts = [
    { type: 'bind', name: '', source: '/host', destination: '/host', driver: '', mode: 'rw', readWrite: true, propagation: '', anonymous: false },
    { type: 'volume', name: 'local', source: '/volume', destination: '/volume', driver: 'local', mode: 'rw', readWrite: true, propagation: '', anonymous: false },
  ];
  assert.deepEqual(await volumes.mountPluginVolumes('container', mounts), mounts);
});

test('Volume subpaths reject symlinks that escape the volume root', async (t) => {
  const { volumes, root, attach } = await fixture(t);
  const volume = await volumes.create('symlink-volume');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(volume.mountpoint, 'escape'));
  await assert.rejects(attach({ Mounts: [{ Type: 'volume', Source: volume.name, Target: '/volume',
    VolumeOptions: { Subpath: 'escape' } }] }), /resolves outside the volume/);
});

test('Inherited volume sources reject missing and escaped paths and removal tolerates missing data', async (t) => {
  const { root, sources, volumes, attach } = await fixture(t);
  const volume = await volumes.create('inherited-volume');
  const outside = join(root, 'outside-volume-data');
  await mkdir(outside);
  await symlink(outside, join(volume.mountpoint, 'escape'));
  const mount = (source) => ({ type: 'volume', name: volume.name, source, destination: '/volume', driver: 'local',
    mode: 'rw', readWrite: true, propagation: '', anonymous: false });
  sources.set('escaped-source', { mounts: [mount(join(volume.mountpoint, 'escape'))] });
  await assert.rejects(attach({ VolumesFrom: ['escaped-source'] }), /Inherited volume mount source resolves outside the volume/);
  sources.set('missing-source', { mounts: [mount(join(volume.mountpoint, 'missing'))] });
  await assert.rejects(attach({ VolumesFrom: ['missing-source'] }), /Inherited volume mount source does not exist/);

  const missingData = await volumes.create('missing-data');
  await rm(join(volumes.volumesDirectory, missingData.name), { recursive: true, force: true });
  assert.equal(await volumes.remove(missingData.name), 0);
});

test('Plugin volume capabilities default to local scope', async (t) => {
  const { volumes, root } = await fixture(t);
  const mountpoint = join(root, 'plugin-local');
  await mkdir(mountpoint);
  volumes.setPluginClient({
    canonicalName(name) {return name;},
    async callForCapability(_driver, _capability, method) {
      if (method === 'VolumeDriver.Path') {return { Mountpoint: mountpoint };}
      if (method === 'VolumeDriver.Capabilities') {return { Capabilities: {} };}
      return {};
    },
  });
  assert.equal((await volumes.create('plugin-local-scope', 'fixture-driver')).scope, 'local');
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
    Subpath: 'part', DriverConfig: { Name: 'driver', Options: { fixture: 'enabled' } },
  } }] });
  assert.equal(mounts[0].source, join(mountpoint, 'part'));
  assert.equal((await volumes.mountPluginVolumes('container', mounts))[0].source, join(mountpoint, 'part'));
  assert.equal(calls.filter(([method]) => method === 'VolumeDriver.Mount').length, 1);
  await assert.rejects(volumes.mountPluginVolumes('outside', [{ ...mounts[0], pluginSubpath: undefined,
    source: join(root, 'outside-plugin-path') }]), /resolves outside the plugin mountpoint/);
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
