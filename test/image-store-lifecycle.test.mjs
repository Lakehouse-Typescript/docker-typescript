import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { saveFilesystemImage, saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'data'));
  await store.initialize();
  return { root, store };
}

test('Image history identifies the image and its tags on the newest entry', async (t) => {
  const { root, store } = await fixture(t);
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'value'), 'content');
  const image = await saveFilesystemImage(store, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['example:one', 'example:two'],
    history: [{ created_by: 'ENV KEY=value', empty_layer: true, comment: 'metadata' }], createdBy: 'COPY value /value' });
  const history = await store.history('example:one');
  assert.equal(history.length, 2);
  assert.equal(history[0].Id, image.id);
  assert.equal(history[0].Size, image.manifest.layers[0].size);
  assert.equal(history[0].CreatedBy, 'COPY value /value');
  assert.deepEqual(history[0].Tags, ['example:one', 'example:two']);
  assert.equal(history[1].Id, '<missing>');
  assert.equal(history[1].Size, 0);
  assert.equal(history[1].Comment, 'metadata');
  assert.deepEqual(history[1].Tags, []);
  assert.ok(history[0].Created > 0);
  await assert.rejects(store.history('missing'), { statusCode: 404 });
});

test('Image blobs recover from damaged local data and verify incoming streams', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('layer data');
  const id = digest(bytes);
  assert.deepEqual(await store.putBlobStream(Readable.from([bytes])), { digest: id, size: bytes.length });
  assert.deepEqual(await store.putBlobStream(Readable.from([bytes])), { digest: id, size: bytes.length });
  assert.equal(await store.hasBlob(id, bytes.length), true);
  await writeFile(store.blobPath(id), Buffer.alloc(bytes.length, 1));
  assert.equal(await store.hasBlob(id, bytes.length), false);
  await assert.rejects(lstat(store.blobPath(id)), { code: 'ENOENT' });
  const progress = [];
  assert.deepEqual(await store.putBlobResponse(id, bytes.length, new Response(bytes), {
    onProgress(size) {progress.push(size);},
  }), { cached: false, size: bytes.length });
  assert.equal(progress.at(-1), bytes.length);
  assert.deepEqual(await store.putBlobResponse(id, bytes.length, new Response(bytes)), { cached: true, size: bytes.length });
  assert.deepEqual(await store.readBlob(id, bytes.length), bytes);
  await assert.rejects(store.readBlob(id, bytes.length - 1), { statusCode: 502 });
  // A wrong size in a descriptor says nothing about the stored blob, which other images can use.
  assert.equal(await store.hasBlob(id, bytes.length + 1), false);
  assert.deepEqual(await store.readBlob(id, bytes.length), bytes);
  await rm(store.blobPath(id));
  await assert.rejects(store.putBlobResponse(id, bytes.length, new Response(null)), /empty image layer/);
  await assert.rejects(store.putBlobResponse(id, bytes.length, new Response('different')), /declared digest/);
  await assert.rejects(store.putBlobResponse(id, bytes.length + 1, new Response(bytes)), /declared size/);
  await assert.rejects(store.putBlobBuffer(id, Buffer.from('different')), /declared digest/);
  assert.equal(await store.hasBlob(id), false);
  await store.putBlobBuffer(id, bytes);
  assert.equal(await store.hasBlob(id), true);
});

test('Image store migrates legacy platform indexes and preserves their manifests', async (t) => {
  const { root, store } = await fixture(t);
  const images = [];
  for (const architecture of ['amd64', 'arm64']) {
    images.push(await saveLayeredBuildImage(store, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [] }));
  }
  const indexDigest = 'sha256:' + '1'.repeat(64);
  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    await store.commit({ ...image, indexDigest, indexBlobs: [],
      repoTags: ['legacy:' + image.platform.architecture], repoDigests: ['legacy@' + indexDigest] });
  }
  await rm(join(root, 'data', 'images', 'indexes'), { recursive: true, force: true });

  const reopened = new ImageStore(join(root, 'data'));
  await reopened.initialize();
  const index = await reopened.readIndex(indexDigest);
  const sortedIds = images.map((image) => image.id).sort();
  assert.deepEqual(index.members, sortedIds);
  assert.deepEqual([...index.tags].sort(), ['legacy:amd64', 'legacy:arm64']);
  assert.deepEqual(index.repoDigests, ['legacy@' + indexDigest]);
  assert.deepEqual((await reopened.indexVariants(indexDigest)).map((image) => image.id), sortedIds);
  assert.deepEqual((await reopened.retainedManifestDigests()).size, images.length);
  await reopened.garbageCollectBlobs();
  for (const image of images) {
    assert.equal(await reopened.hasBlob(image.manifestDigest), true);
    assert.equal(await reopened.hasBlob(image.configDigest), true);
  }
});

test('Image store validates persisted records and skips unrelated entries', async (t) => {
  const { root } = await fixture(t);
  const records = join(root, 'data', 'images', 'records');
  await mkdir(join(records, 'directory.json'));
  await writeFile(join(records, 'notes.txt'), 'ignored');
  const path = join(records, 'broken.json');
  const store = new ImageStore(join(root, 'data'));
  await writeFile(path, '{');
  await assert.rejects(store.list(), { statusCode: 500, message: /Could not read image metadata/ });
  await writeFile(path, '{}');
  await assert.rejects(store.list(), { statusCode: 500, message: /Image metadata has an invalid shape/ });
  await writeFile(path, '[]');
  await assert.rejects(store.list(), { statusCode: 500, message: /Image metadata has an invalid shape/ });
  await writeFile(path, 'null');
  await assert.rejects(store.list(), { statusCode: 500, message: /Image metadata has an invalid shape/ });
});

test('Blob collection retains external container images and caller references', async (t) => {
  const { root, store } = await fixture(t);
  const put = async (label) => {
    const bytes = Buffer.from(label);
    const id = digest(bytes);
    await store.putBlobBuffer(id, bytes);
    return id;
  };
  const referenced = {};
  for (const key of ['config', 'manifest', 'manifestConfig', 'layer', 'tagConfig', 'tagManifest',
    'tagLayer', 'tagAttestationManifest', 'tagAttestationBlob', 'attestationManifest', 'attestationBlob']) {
    referenced[key] = await put(key);
  }
  const external = await put('external reference');
  const orphan = await put('unreferenced blob');
  const image = {
    configDigest: referenced.config,
    manifestDigest: referenced.manifest,
    manifest: { config: { digest: referenced.manifestConfig }, layers: [{ digest: referenced.layer }] },
    tagImages: { current: {
      configDigest: referenced.tagConfig,
      manifestDigest: referenced.tagManifest,
      manifest: { config: { digest: referenced.tagConfig }, layers: [{ digest: referenced.tagLayer }] },
      attestationManifests: [{ digest: referenced.tagAttestationManifest }],
      attestationBlobs: [{ digest: referenced.tagAttestationBlob }],
    } },
    attestationManifests: [{ digest: referenced.attestationManifest }],
    attestationBlobs: [{ digest: referenced.attestationBlob }],
  };
  store.setContainerImages(async () => [image]);
  await writeFile(join(root, 'data', 'images', 'blobs', 'ignored-file'), 'ignored');
  await mkdir(join(root, 'data', 'images', 'blobs', 'sha256', 'nested-directory'));

  await store.garbageCollectBlobs([external]);
  assert.equal(await store.hasBlob(orphan), false);
  for (const id of [...Object.values(referenced), external]) {
    assert.equal(await store.hasBlob(id), true, id);
  }
});
