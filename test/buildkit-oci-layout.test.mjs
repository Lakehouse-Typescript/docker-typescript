import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadOciLayout } from '../dist/daemon/buildkit-oci-layout.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const indexType = 'application/vnd.oci.image.index.v1+json';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

test('OCI layout sources import nested indexes, reuse blobs and report incomplete layouts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = new ImageStore(join(root, 'source'));
  const target = new ImageStore(join(root, 'target'));
  await source.initialize();
  await target.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'message'), 'hello');
  const platform = { os: 'linux', architecture: 'amd64' };
  const image = await saveFilesystemImage(source, { rootfsPath: rootfs, platform, config: {}, tags: [], history: [], createdBy: 'fixture' });
  const put = async (value, mediaType, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const descriptor = { mediaType, digest: digest(bytes), size: bytes.length, ...extra };
    await source.putBlobBuffer(descriptor.digest, bytes);
    return descriptor;
  };
  const manifest = { mediaType: manifestType, digest: image.manifestDigest,
    size: (await stat(source.blobPath(image.manifestDigest))).size, platform };
  const inner = await put({ schemaVersion: 2, mediaType: indexType, manifests: [manifest] }, indexType);
  const outer = await put({ schemaVersion: 2, mediaType: indexType, manifests: [inner] }, indexType);
  const reads = [];
  const store = {
    async info(value) {
      try {return { size: (await stat(source.blobPath(value))).size };}
      catch (error) {if (error.code === 'ENOENT') {return undefined;} throw error;}
    },
    read(value) {reads.push(value); return createReadStream(source.blobPath(value));},
  };
  const sessions = { contentStore(session, name) {
    assert.equal(session, 'layout-session');
    assert.equal(name, 'oci:layout');
    return store;
  } };
  const signal = new AbortController().signal;
  const attrs = { 'oci.session': 'layout-session', 'oci.store': 'layout' };
  const load = (value, options = attrs, requested = 'linux/amd64', cancellation = signal) =>
    loadOciLayout(target, sessions, 'default-session', 'oci-layout://example/layout@' + value, options, requested, cancellation);
  const loaded = await load(outer.digest);
  assert.equal(loaded.digest, outer.digest);
  assert.equal(loaded.image.manifestDigest, image.manifestDigest);
  assert.deepEqual(loaded.image.indexBlobs.map((entry) => entry.digest), [inner.digest, image.manifestDigest]);
  const readCount = reads.length;
  assert.equal((await load(outer.digest)).image.id, image.id);
  assert.equal(reads.length, readCount);

  await assert.rejects(load(outer.digest, { ...attrs, extra: 'value' }), { statusCode: 400 });
  await assert.rejects(load(outer.digest, {}), { statusCode: 400 });
  await assert.rejects(load('sha256:' + '0'.repeat(64)), { statusCode: 404 });
  await assert.rejects(load(outer.digest, attrs, 'linux/arm64'), { statusCode: 404 });
  const wrongSize = await put({ schemaVersion: 2, mediaType: indexType, manifests: [{ ...manifest, size: manifest.size + 1 }] }, indexType);
  await assert.rejects(load(wrongSize.digest), /blob size mismatch/);
  const oversizedStore = { async info() {return { size: 16 * 1024 * 1024 + 1 };}, async *read() {throw new Error('unexpected read');} };
  const oversizedSessions = { contentStore() {return oversizedStore;} };
  await assert.rejects(loadOciLayout(target, oversizedSessions, 'default-session',
    'oci-layout://example/layout@' + outer.digest, attrs, 'linux/amd64', signal), /metadata exceeds the size limit/);
  const wrongLayers = await put({ ...image.manifest, layers: [] }, manifestType);
  await assert.rejects(load(wrongLayers.digest), /layer count mismatch/);
  const cancelled = new AbortController();
  cancelled.abort(new Error('cancelled layout'));
  await assert.rejects(load(outer.digest, attrs, 'linux/amd64', cancelled.signal), /cancelled layout/);
});
