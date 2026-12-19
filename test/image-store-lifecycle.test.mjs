import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'data'));
  await store.initialize();
  return { root, store };
}

test('Image history orders metadata and filesystem layers with the original tags', async (t) => {
  const { root, store } = await fixture(t);
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'value'), 'content');
  const image = await saveFilesystemImage(store, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['example:one', 'example:two'],
    history: [{ created_by: 'ENV KEY=value', empty_layer: true, comment: 'metadata' }], createdBy: 'COPY value /value' });
  const history = await store.history('example:one');
  assert.equal(history.length, 2);
  assert.equal(history[0].Id, image.config.rootfs.diff_ids[0]);
  assert.equal(history[0].Size, image.manifest.layers[0].size);
  assert.equal(history[0].CreatedBy, 'COPY value /value');
  assert.deepEqual(history[0].Tags, []);
  assert.equal(history[1].Id, '<missing>');
  assert.equal(history[1].Size, 0);
  assert.equal(history[1].Comment, 'metadata');
  assert.deepEqual(history[1].Tags, ['example:one', 'example:two']);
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
  assert.equal(await store.hasBlob(id, bytes.length + 1), false);
  await assert.rejects(store.putBlobResponse(id, bytes.length, new Response(null)), /empty image layer/);
  await assert.rejects(store.putBlobResponse(id, bytes.length, new Response('different')), /declared digest/);
  await assert.rejects(store.putBlobResponse(id, bytes.length + 1, new Response(bytes)), /declared size/);
  await assert.rejects(store.putBlobBuffer(id, Buffer.from('different')), /declared digest/);
  assert.equal(await store.hasBlob(id), false);
  await store.putBlobBuffer(id, bytes);
  assert.equal(await store.hasBlob(id), true);
});
