import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyImageLayerContents, ensureRootfsDestination, prepareContainerRootfs, removeImageRootfsCacheIfUnused,
  resolveImageRootfsSubpath, unpackImageLayer } from '../dist/containers/rootfs.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { layerForExport } from '../dist/images/export-compression.js';
import { readOwnership } from '../dist/images/root-ownership.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootfs-layers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Layer application handles whiteouts, replacements, links and named pipes', async (t) => {
  const root = await fixture(t);
  const layer = join(root, 'layer');
  const target = join(root, 'target');
  const outside = join(root, 'outside');
  for (const path of [join(layer, 'opaque'), join(layer, 'file-to-dir'), join(layer, 'link-to-dir'),
    join(target, 'opaque'), join(target, 'dir-to-file'), outside]) {await mkdir(path, { recursive: true });}
  for (const [path, value] of [
    [join(target, 'removed'), 'old'], [join(target, 'opaque', 'old'), 'old'],
    [join(target, 'dir-to-file', 'old'), 'old'], [join(target, 'file-to-dir'), 'old'],
    [join(outside, 'keep'), 'outside'], [join(layer, '.wh.removed'), ''],
    [join(layer, 'opaque', '.wh..wh..opq'), ''], [join(layer, 'opaque', 'new'), 'new'],
    [join(layer, 'dir-to-file'), 'replacement'], [join(layer, 'file-to-dir', 'child'), 'child'],
    [join(layer, 'link-to-dir', 'child'), 'child'], [join(layer, 'hard'), 'linked'],
  ]) {await writeFile(path, value);}
  await symlink(outside, join(target, 'link-to-dir'));
  await symlink('hard', join(layer, 'symbolic'));
  await link(join(layer, 'hard'), join(layer, 'hard-alias'));
  await chmod(join(layer, 'hard'), 0o640);
  execFileSync('mkfifo', ['-m', '640', join(layer, 'pipe')]);
  await applyImageLayerContents(layer, target);
  await assert.rejects(lstat(join(target, 'removed')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(target, 'opaque', 'old')), { code: 'ENOENT' });
  assert.equal(await readFile(join(target, 'opaque', 'new'), 'utf8'), 'new');
  assert.equal(await readFile(join(target, 'dir-to-file'), 'utf8'), 'replacement');
  assert.equal(await readFile(join(target, 'file-to-dir', 'child'), 'utf8'), 'child');
  assert.equal(await readFile(join(target, 'link-to-dir', 'child'), 'utf8'), 'child');
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'outside');
  assert.equal(await readlink(join(target, 'symbolic')), 'hard');
  const hard = await lstat(join(target, 'hard'));
  assert.equal(hard.ino, (await lstat(join(target, 'hard-alias'))).ino);
  assert.equal(hard.mode & 0o777, 0o640);
  assert.equal((await lstat(join(target, 'pipe'))).isFIFO(), true);
});

test('Image subpaths resolve container links and report missing or unusable paths', async (t) => {
  const root = await fixture(t);
  const source = join(root, 'source');
  await mkdir(join(source, 'app', 'nested'), { recursive: true });
  await writeFile(join(source, 'app', 'value'), 'content');
  await symlink('/app/value', join(source, 'absolute'));
  await symlink('../value', join(source, 'app', 'nested', 'relative'));
  await symlink('loop-b', join(source, 'loop-a'));
  await symlink('loop-a', join(source, 'loop-b'));
  const images = new ImageStore(join(root, 'store'));
  await images.initialize();
  const image = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: { Volumes: { '/volume': {} } }, tags: [], history: [], createdBy: 'base' });
  for (const path of ['absolute', 'app/nested/relative']) {
    assert.equal(await readFile(await resolveImageRootfsSubpath(images, image, path), 'utf8'), 'content');
  }
  await assert.rejects(resolveImageRootfsSubpath(images, image, 'missing'), /does not exist/);
  await assert.rejects(resolveImageRootfsSubpath(images, image, 'app/value/child'), /non-directory/);
  await assert.rejects(resolveImageRootfsSubpath(images, image, 'loop-a'), /too many symbolic links/);
  await assert.rejects(resolveImageRootfsSubpath(images, image, '/app'), { statusCode: 400 });
});

test('Mount destinations replace incompatible files and links', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'file'), 'old');
  await mkdir(join(root, 'directory'));
  await symlink('directory', join(root, 'alias'));
  await ensureRootfsDestination(root, '/file/child', true);
  await ensureRootfsDestination(root, '/directory', false);
  await ensureRootfsDestination(root, '/alias/child', false);
  assert.equal((await lstat(join(root, 'file'))).isDirectory(), true);
  assert.equal((await lstat(join(root, 'directory'))).isFile(), true);
  assert.equal((await lstat(join(root, 'alias'))).isDirectory(), true);
  assert.equal((await lstat(join(root, 'alias', 'child'))).isFile(), true);
  await assert.rejects(ensureRootfsDestination(root, 'relative', true), { statusCode: 400 });
});

test('Snapshotter root filesystems copy their root and materialize declared volumes', async (t) => {
  const root = await fixture(t);
  const source = join(root, 'snapshot');
  const destination = join(root, 'containers', 'rootfs');
  await mkdir(source);
  await writeFile(join(source, 'replace'), 'file');
  await writeFile(join(source, 'nested'), 'file');
  const images = {
    snapshotter: { async withRootfs(_images, _image, copyRootfs) {await copyRootfs(source);} },
    async withBlobTransaction(operation) {return operation();},
  };
  const image = { manifest: { layers: [] }, config: {
    rootfs: { diff_ids: ['sha256:layer'] },
    config: { Volumes: { '/replace': {}, '/nested/child': {} } },
  } };

  await prepareContainerRootfs(images, image, destination);

  assert.equal((await lstat(join(destination, 'replace'))).isDirectory(), true);
  assert.equal((await lstat(join(destination, 'nested'))).isDirectory(), true);
  assert.equal((await lstat(join(destination, 'nested', 'child'))).isDirectory(), true);
});

test('Snapshotters create container-specific root filesystems with rootless ownership metadata', async (t) => {
  const root = await fixture(t);
  const destination = join(root, 'containers', 'container-rootfs');
  const calls = [];
  const images = {
    dataRoot: root,
    snapshotter: { async createContainerRootfs(_images, _image, target, containerId) {
      calls.push([target, containerId]);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'snapshot-file'), 'snapshot data');
    } },
    async withBlobTransaction(operation) {return operation();},
  };
  const image = { manifest: { layers: [] }, config: { config: {} } };
  t.mock.method(process, 'getuid', () => 1000);

  await prepareContainerRootfs(images, image, destination, { containerId: 'container-id' });

  assert.deepEqual(calls, [[destination, 'container-id']]);
  assert.equal(await readFile(join(destination, 'snapshot-file'), 'utf8'), 'snapshot data');
  assert.deepEqual([...await readOwnership(destination)], []);
});

test('Missing image layers clean up the unpack directory and retained caches stay available', async (t) => {
  const root = await fixture(t);
  const dataRoot = join(root, 'data');
  await mkdir(dataRoot);
  const layerDigest = 'sha256:' + '1'.repeat(64);
  const image = { manifestDigest: 'sha256:' + '2'.repeat(64),
    manifest: { layers: [{ digest: layerDigest, size: 4, mediaType: 'application/vnd.oci.image.layer.v1.tar' }] },
    config: {} };
  const images = { dataRoot, async withBlobTransaction(operation) {return operation();}, async hasBlob() {return false;} };
  await assert.rejects(resolveImageRootfsSubpath(images, image, 'missing'), /Image layer is missing from local storage/);
  assert.deepEqual(await readdir(dataRoot), []);

  const cacheName = image.manifestDigest.replace(':', '-');
  const cacheDirectory = join(dataRoot, 'image-rootfs-v2', cacheName);
  const legacyDirectory = join(dataRoot, 'image-rootfs', cacheName);
  await mkdir(cacheDirectory, { recursive: true });
  await mkdir(legacyDirectory, { recursive: true });
  await removeImageRootfsCacheIfUnused({ dataRoot, async retainedManifestDigests() {return new Set([image.manifestDigest]);} },
    image.manifestDigest);
  assert.equal((await lstat(cacheDirectory)).isDirectory(), true);
  assert.equal((await lstat(legacyDirectory)).isDirectory(), true);
});

test('Root filesystem destinations reject escaped paths and propagate filesystem errors', async (t) => {
  const root = await fixture(t);
  await assert.rejects(ensureRootfsDestination(root, '/../../outside', true), { statusCode: 502 });

  await chmod(root, 0);
  try {
    await assert.rejects(ensureRootfsDestination(root, '/nested/file', true), { code: 'EACCES' });
  } finally {await chmod(root, 0o700);}
});

test('Layer command failures include the command error output', async (t) => {
  const root = await fixture(t);
  const layer = join(root, 'layer');
  const target = join(root, 'target');
  const bin = join(root, 'bin');
  await Promise.all([mkdir(layer), mkdir(target), mkdir(bin)]);
  execFileSync('mkfifo', [join(layer, 'pipe')]);
  const fakeMkfifo = join(bin, 'mkfifo');
  await writeFile(fakeMkfifo, '#!/bin/sh\nprintf "denied by fixture\\n" >&2\nexit 7\n');
  await chmod(fakeMkfifo, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + (previousPath ?? '');
  try {
    await assert.rejects(applyImageLayerContents(layer, target), /mkfifo exited with 7: denied by fixture/);
  } finally {process.env.PATH = previousPath;}
});

test('Image layers unpack from each supported compression format', async (t) => {
  const root = await fixture(t);
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'value'), 'layer content');
  await symlink('value', join(source, 'link'));
  const images = new ImageStore(join(root, 'store'));
  await images.initialize();
  const image = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [], history: [], createdBy: 'fixture' });
  for (const compression of ['uncompressed', 'gzip', 'zstd']) {
    await t.test(compression, { skip: compression === 'zstd' && spawnSync('zstd', ['--version']).status !== 0 }, async () => {
      const { descriptor } = await layerForExport(images, image.manifest.layers[0], image.config.rootfs.diff_ids[0],
        { compression, force: true, ociMediaTypes: true });
      const destination = join(root, compression);
      await unpackImageLayer(images, descriptor, destination);
      assert.equal(await readFile(join(destination, 'value'), 'utf8'), 'layer content');
      assert.equal(await readlink(join(destination, 'link')), 'value');
    });
  }
  const invalid = Buffer.from('not a compressed layer');
  const digest = 'sha256:' + createHash('sha256').update(invalid).digest('hex');
  await images.putBlobBuffer(digest, invalid);
  const descriptor = { digest, size: invalid.length, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' };
  await assert.rejects(unpackImageLayer(images, descriptor, join(root, 'invalid')), { statusCode: 500 });
  await assert.rejects(unpackImageLayer(images, { ...descriptor, digest: 'sha256:' + '0'.repeat(64) },
    join(root, 'missing')), { statusCode: 500 });
});
