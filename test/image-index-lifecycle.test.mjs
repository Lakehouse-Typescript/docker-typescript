import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createImageIndex, saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Removing an image updates every index while preserving independent tags', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-index-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(root);
  await store.initialize();
  const images = [];
  for (const architecture of ['amd64', 'arm64', 's390x']) {
    images.push(await saveLayeredBuildImage(store, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [] }));
  }
  const addIndex = async (members, tag) => {
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: members.map((image) => image.manifestDigest) }));
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    await store.putBlobBuffer(digest, bytes);
    const descriptor = { mediaType: 'application/vnd.oci.image.index.v1+json', digest, size: bytes.length };
    for (const image of members) {await store.commit({ ...image, indexDigest: digest, indexBlobs: [descriptor], repoTags: [tag] });}
    return digest;
  };
  const first = await addIndex([images[0], images[1]], 'example:first');
  const second = await addIndex([images[0], images[2]], 'example:second');
  await store.tag('example:first', 'example', 'alias', true);
  assert.equal((await store.find('example:alias', 'linux/aarch64')).id, images[1].id);
  await store.remove('example:first');
  assert.equal((await store.find('example:alias', 'linux/arm64')).id, images[1].id);
  await store.tag(images[1].id, 'single', 'arm');
  const removed = await store.remove(images[0].id, true);
  assert.equal(removed.at(-1).Deleted, images[0].id);
  assert.equal(await store.readIndex(first), undefined);
  assert.equal(await store.readIndex(second), undefined);
  assert.equal((await store.find('single:arm')).id, images[1].id);
  assert.equal((await store.find(images[2].id)).indexDigest, null);
  await assert.rejects(store.find('example:alias'), { statusCode: 404 });
  await assert.rejects(store.find('example:second'), { statusCode: 404 });
  await assert.rejects(store.find(images[1].id, 'linux/'), { statusCode: 400 });
});

test('Published index digests propagate to every platform while manifest digests stay local', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-index-digests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(root);
  await store.initialize();
  const images = [];
  for (const architecture of ['amd64', 'arm64']) {
    images.push(await saveLayeredBuildImage(store, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [] }));
  }
  const index = (await createImageIndex(store, images)).indexDigest;
  const indexReference = 'mirror@' + index;
  const manifestReference = 'single@' + images[0].manifestDigest;
  await store.addRepoDigests(images[0].id, [indexReference, manifestReference]);
  const reopened = new ImageStore(root);
  await reopened.initialize();
  assert.deepEqual((await reopened.readIndex(index)).repoDigests, [indexReference]);
  assert.deepEqual((await reopened.find(images[0].id)).repoDigests, [indexReference, manifestReference].sort());
  assert.deepEqual((await reopened.find(images[1].id)).repoDigests, [indexReference]);
  assert.equal((await reopened.find(indexReference, 'linux/arm64')).id, images[1].id);
});
