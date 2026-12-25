import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const platform = { os: 'linux', architecture: 'amd64' };

async function fixture(t, snapshotter) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-store-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'data'), snapshotter);
  await store.initialize();
  return { root, store };
}

test('Image store selects platforms and recovers images by manifest digest for builds', async (t) => {
  const { root, store } = await fixture(t);
  const image = await saveLayeredBuildImage(store, { emptyRoot: root, layers: [],
    platform: { os: 'linux', architecture: 'amd64', variant: 'v3' }, config: {}, tags: ['build:latest'] });

  assert.equal((await store.find('build:latest', 'linux/x86_64/v3')).id, image.id);
  await assert.rejects(store.find('build:latest', 'linux/amd64/'), { statusCode: 400 });
  await assert.rejects(store.find('build:latest', 'linux/arm64'), { statusCode: 404 });

  const reference = 'build@' + image.manifestDigest;
  assert.equal((await store.findForBuild(reference, undefined, image.manifestDigest)).id, image.id);
  await assert.rejects(store.findForBuild(reference, undefined, 'sha256:' + '0'.repeat(64)), { statusCode: 404 });
  await assert.rejects(store.findForBuild('missing@' + image.manifestDigest, undefined,
    'sha256:' + '0'.repeat(64)), { statusCode: 404 });
});

test('Image summaries report shared layers and ignore malformed labels and timestamps', async (t) => {
  const { root, store } = await fixture(t);
  const bytes = Buffer.from('shared image layer');
  const layerDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const layer = { createdBy: 'shared layer', diffId: layerDigest,
    descriptor: { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layerDigest, size: bytes.length } };
  const first = await saveLayeredBuildImage(store, { emptyRoot: root, layers: [layer],
    platform: { ...platform, variant: 'v3', osVersion: '1' },
    config: { Labels: { kept: 'value', ignored: 7 } }, tags: ['summary:first'] });
  const second = await saveLayeredBuildImage(store, { emptyRoot: root, layers: [layer], platform,
    config: { Labels: ['invalid'] }, tags: ['summary:second'] });
  const third = await saveLayeredBuildImage(store, { emptyRoot: root, layers: [], platform,
    config: {}, tags: ['summary:third'] });
  await store.commit({ ...first, config: { ...first.config, created: 'not-a-date', config: { Labels: { kept: 'value', ignored: 7 } } } });
  await store.commit({ ...third, config: { ...third.config, created: '' } });

  const summaries = await store.summary({ sharedSize: true });
  assert.equal(summaries.length, 3);
  assert.equal(summaries.find((image) => image.Id === first.id).Created, 0);
  assert.equal(summaries.find((image) => image.Id === first.id).SharedSize, bytes.length);
  assert.deepEqual(summaries.find((image) => image.Id === first.id).Labels, { kept: 'value' });
  assert.equal(summaries.find((image) => image.Id === second.id).SharedSize, bytes.length);
  assert.deepEqual(summaries.find((image) => image.Id === second.id).Labels, {});
  assert.equal(summaries.find((image) => image.Id === third.id).Created, 0);
  assert.equal((await store.summary()).every((image) => image.SharedSize === -1), true);

  const inspected = await store.inspect(first.id);
  assert.equal(inspected.Created, 'not-a-date');
  assert.equal(inspected.Variant, 'v3');
  assert.equal(inspected.OsVersion, '1');
});

test('Image store validates malformed index metadata and ignores non-index entries', async (t) => {
  const { root, store } = await fixture(t);
  const indexDirectory = join(root, 'data', 'images', 'indexes');
  const digest = 'sha256:' + '1'.repeat(64);
  assert.equal(await store.readIndex(digest), undefined);
  assert.deepEqual(await store.indexVariants(digest), []);
  await store.addRepoDigests('missing:reference', []);
  await mkdir(join(indexDirectory, 'nested.json'));
  await writeFile(join(indexDirectory, 'notes.txt'), 'ignored');
  const indexPath = join(indexDirectory, 'sha256-' + '1'.repeat(64) + '.json');
  await writeFile(indexPath, '{}');

  await assert.rejects(store.readIndex(digest), { statusCode: 500 });
  await assert.rejects(store.retainedManifestDigests(), { statusCode: 500 });
  await writeFile(indexPath, '{');
  await assert.rejects(store.readIndex(digest), SyntaxError);
  await writeFile(indexPath, JSON.stringify({ digest, members: [], tags: ['fixture:latest'], repoDigests: [], blobs: [] }));
  await store.discardUnreferencedIndex(digest);
  assert.deepEqual((await store.readIndex(digest)).tags, ['fixture:latest']);
});

test('Image store initialization preserves unexpected filesystem errors and tolerates a concurrent index migration', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-store-init-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const indexDirectory = join(dataRoot, 'images', 'indexes');
  const store = new ImageStore(dataRoot);
  const originalLstat = fs.lstat;
  const permissionError = Object.assign(new Error('index directory cannot be inspected'), { code: 'EACCES' });
  fs.lstat = async (path, ...args) => path === indexDirectory ? Promise.reject(permissionError) : originalLstat(path, ...args);
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.initialize(), { code: 'EACCES' });
  } finally {
    fs.lstat = originalLstat;
    syncBuiltinESMExports();
  }

  const originalRename = fs.rename;
  fs.rename = async (source, target) => {
    if (target === indexDirectory) {
      await mkdir(indexDirectory, { recursive: true });
      throw Object.assign(new Error('another initializer created the index directory'), { code: 'EEXIST' });
    }
    return originalRename(source, target);
  };
  syncBuiltinESMExports();
  try {
    await store.initialize();
    assert.deepEqual((await fs.readdir(join(dataRoot, 'images'))).filter((name) => name.startsWith('.indexes-')), []);
  } finally {
    fs.rename = originalRename;
    syncBuiltinESMExports();
  }
});

test('Image store reports unexpected blob lookup errors and a blob removed during verification', async (t) => {
  const { root, store } = await fixture(t);
  const bytes = Buffer.from('verified blob');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  await store.putBlobBuffer(digest, bytes);
  const blobPath = store.blobPath(digest);
  const originalLstat = fs.lstat;

  const permissionError = Object.assign(new Error('blob cannot be inspected'), { code: 'EACCES' });
  fs.lstat = async (path, ...args) => path === blobPath ? Promise.reject(permissionError) : originalLstat(path, ...args);
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.hasBlob(digest), { code: 'EACCES' });
  } finally {
    fs.lstat = originalLstat;
    syncBuiltinESMExports();
  }

  fs.lstat = async (path, ...args) => {
    const info = await originalLstat(path, ...args);
    if (path === blobPath) {await rm(blobPath, { force: true });}
    return info;
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await store.hasBlob(digest), false);
  } finally {
    fs.lstat = originalLstat;
    syncBuiltinESMExports();
  }
});

test('Image removal keeps explicitly retained records and tolerates snapshot cleanup errors', async (t) => {
  let pruneCalls = 0;
  const snapshotter = { async prune() {pruneCalls++; throw new Error('cleanup unavailable');} };
  const { root, store } = await fixture(t, snapshotter);
  const image = await saveLayeredBuildImage(store, { emptyRoot: root, layers: [], platform,
    config: {}, tags: ['retained:latest'] });
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => {errors.push(args.join(' '));};
  try {
    assert.deepEqual(await store.remove('retained:latest', false, true), [{ Untagged: 'retained:latest' }]);
  } finally {
    console.error = originalError;
  }
  assert.equal((await store.find(image.id)).id, image.id);
  assert.equal(pruneCalls, 1);
  assert.match(errors[0], /cleanup unavailable/);
  assert.deepEqual(await store.removalCandidates(image.id, image), [image.id]);
  await assert.rejects(store.removalCandidates('missing:tag', image), { statusCode: 404 });
  await assert.rejects(store.putBlobResponse('sha256:' + '2'.repeat(64), 4, new Response('data'), {
    onProgress() {throw 'progress callback failed';},
  }), /progress callback failed/);
});

const blob = (text) => {
  const bytes = Buffer.from(text);
  return { bytes, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
};
const settled = async (promise) => await Promise.race([promise.then(() => true), new Promise((resolve) => {setTimeout(resolve, 20, false);})]);

test('Blob collection does not hold up other operations while one is running', async (t) => {
  const { store } = await fixture(t);
  const old = blob('unused before the download started');
  await store.putBlobBuffer(old.digest, old.bytes);
  const downloaded = blob('written by the download');
  let finish;
  const download = store.withBlobTransaction(async () => {
    await store.putBlobBuffer(downloaded.digest, downloaded.bytes);
    await new Promise((resolve) => {finish = resolve;});
    return store.hasBlob(downloaded.digest);
  });
  await new Promise((resolve) => {setTimeout(resolve, 20);});
  const collection = store.garbageCollectBlobs();
  assert.equal(await settled(store.withBlobTransaction(async () => undefined)), true);
  assert.equal(await collection, 0);
  assert.equal(await store.hasBlob(old.digest), true);
  finish();
  assert.equal(await download, true);
});

test('Blobs in use are collected once the operations end', async (t) => {
  const { store } = await fixture(t);
  const unused = blob('unused');
  await store.putBlobBuffer(unused.digest, unused.bytes);
  let finish;
  const running = store.withBlobTransaction(async () => {await new Promise((resolve) => {finish = resolve;});});
  assert.equal(await store.garbageCollectBlobs(), 0);
  await access(store.blobPath(unused.digest));
  const path = store.blobPath(unused.digest);
  finish();
  await running;
  await store.garbageCollectBlobs();
  await assert.rejects(access(path), { code: 'ENOENT' });
});

test('Blob collection reports what it removes when running operations end quickly', async (t) => {
  const { store } = await fixture(t);
  const unused = blob('0123456789');
  await store.putBlobBuffer(unused.digest, unused.bytes);
  const running = store.withBlobTransaction(async () => {await new Promise((resolve) => {setTimeout(resolve, 50);});});
  assert.equal(await store.garbageCollectBlobs(), 10);
  await running;
});

test('A descriptor with a wrong size does not remove a valid blob', async (t) => {
  const { store } = await fixture(t);
  const valid = blob('shared layer');
  await store.putBlobBuffer(valid.digest, valid.bytes);
  assert.equal(await store.hasBlob(valid.digest, 5), false);
  assert.equal(await store.hasBlob(valid.digest, valid.bytes.length), true);
});
