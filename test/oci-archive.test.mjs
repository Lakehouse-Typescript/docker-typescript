import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadImageArchive, prepareImageArchive } from '../dist/images/archive.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { pushImage, pushImageByDigest } from '../dist/images/push.js';
import { createImageIndex, saveFilesystemImage } from '../dist/images/create.js';
import { importPreparedBuildImage } from '../dist/daemon/buildkit-image-export.js';

const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';
const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function fixture(root, badDiff = false, padding = 0) {
  const layout = join(root, 'layout');
  const layerRoot = join(root, 'layer');
  await mkdir(join(layout, 'blobs', 'sha256'), { recursive: true });
  await mkdir(layerRoot);
  await writeFile(join(layerRoot, 'hello'), 'hello from OCI\n');
  const layerBytes = Buffer.concat([execFileSync('tar', ['-cf', '-', '-C', layerRoot, '.']), Buffer.alloc(padding)]);
  const blob = async (bytes, mediaType, extra = {}) => {
    const digest = hash(bytes);
    await writeFile(join(layout, 'blobs', 'sha256', digest.slice(7)), bytes);
    return { mediaType, digest, size: bytes.length, ...extra };
  };
  const json = (value, mediaType, extra) => blob(Buffer.from(JSON.stringify(value)), mediaType, extra);
  const layer = await blob(gzipSync(layerBytes), 'application/vnd.oci.image.layer.v1.tar+gzip');
  const manifests = [];
  for (const architecture of ['amd64', 'arm64']) {
    const config = await json({
      os: 'linux', architecture, rootfs: { type: 'layers', diff_ids: [badDiff === true || badDiff === architecture ? 'sha256:' + '0'.repeat(64) : hash(layerBytes)] },
      config: { Cmd: ['hello'] },
    }, configType);
    manifests.push(await json({ schemaVersion: 2, mediaType: manifestType, config, layers: [layer] }, manifestType,
      { platform: { os: 'linux', architecture } }));
  }
  const index = await json({ schemaVersion: 2, mediaType: indexType, manifests }, indexType,
    { annotations: { 'org.opencontainers.image.ref.name': 'example:multi' } });
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [index] }));
  const archive = join(root, 'layout.tar');
  execFileSync('tar', ['-cf', archive, '-C', layout, '.']);
  return { archive, index, manifests };
}

test('BuildKit image exports retain subprocess output while the loader waits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-export-stream-'));
  try {
    await fixture(root);
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    const transaction = store.withBlobTransaction.bind(store);
    let delayed = false;
    store.withBlobTransaction = async (operation) => {
      if (!delayed) {delayed = true; await new Promise((resolve) => setTimeout(resolve, 150));}
      return transaction(operation);
    };
    const image = await importPreparedBuildImage(store, { directory: join(root, 'layout'),
      paths: ['oci-layout', 'index.json', 'blobs'] }, new AbortController().signal);
    assert.equal(image.platform.os, 'linux');
    assert.equal((await store.list()).length, 2);
  } finally {await rm(root, { recursive: true, force: true });}
});

test('OCI layouts load nested multi-platform images and retain their index', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-'));
  try {
    const { archive, index } = await fixture(root);
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    const loaded = await loadImageArchive(store, createReadStream(archive));
    assert.equal(loaded.length, 2);
    const images = await store.list();
    assert.deepEqual(images.map((image) => image.platform.architecture).sort(), ['amd64', 'arm64']);
    assert.ok(images.every((image) => image.indexDigest === index.digest && image.repoTags.includes('example:multi')));
    assert.equal((await store.find('example:multi', 'linux/arm64')).platform.architecture, 'arm64');
    await assert.rejects(store.find('example:multi', 'linux/s390x'), /not available for platform/);
    await store.tag('example:multi', 'example', 'copy');
    assert.ok((await store.list()).every((image) => image.repoTags.includes('example:copy')));
    assert.deepEqual(await store.remove('example:copy', true), [{ Untagged: 'example:copy' }]);
    assert.ok((await store.list()).every((image) => image.repoTags.includes('example:multi')));
    await store.garbageCollectBlobs();
    assert.equal(await store.hasBlob(index.digest), true);
    const filteredStore = new ImageStore(join(root, 'filtered'));
    await filteredStore.initialize();
    const filtered = await loadImageArchive(filteredStore, createReadStream(archive), ['{"os":"linux","architecture":"arm64"}']);
    assert.equal(filtered.length, 1);
    assert.equal((await filteredStore.list())[0].platform.architecture, 'arm64');
    await assert.rejects(loadImageArchive(filteredStore, createReadStream(archive), ['{"os":"windows","architecture":"amd64"}']), /No matching image platform/);
    const exported = await prepareImageArchive(store, ['example:multi']);
    try {
      const tar = join(root, 'export.tar');
      execFileSync('tar', ['-cf', tar, '-C', exported.directory, '.']);
      const restored = new ImageStore(join(root, 'restored'));
      await restored.initialize();
      assert.equal((await loadImageArchive(restored, createReadStream(tar))).length, 2);
      assert.ok((await restored.list()).every((image) => image.indexDigest === index.digest));
    } finally {await exported.cleanup();}
  } finally {await rm(root, { recursive: true, force: true });}
});

test('OCI layouts reject a layer whose uncompressed digest differs from the config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-invalid-'));
  try {
    const { archive } = await fixture(root, true);
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    await assert.rejects(loadImageArchive(store, createReadStream(archive)), /diff ID/);
    assert.equal((await store.list()).length, 0);
  } finally {await rm(root, { recursive: true, force: true });}
});

test('a corrupt later OCI image leaves existing tags unchanged', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { archive } = await fixture(root, 'arm64');
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const original = await saveFilesystemImage(store, { rootfsPath: join(root, 'layer'),
    platform: { os: 'linux', architecture: 'amd64' }, config: { Cmd: ['original'] },
    tags: ['example:multi'], history: [], createdBy: 'original' });
  await assert.rejects(loadImageArchive(store, createReadStream(archive)), /diff ID/);
  assert.equal((await store.find('example:multi')).id, original.id);
  assert.equal((await store.list()).length, 1);
});

test('a corrupt later Docker archive entry leaves existing tags unchanged', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-docker-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = join(root, 'layout');
  await mkdir(layout);
  await writeFile(join(layout, 'config.json'), JSON.stringify({ os: 'linux', architecture: 'amd64',
    rootfs: { type: 'layers', diff_ids: [] }, config: { Cmd: ['new'] } }));
  await writeFile(join(layout, 'manifest.json'), JSON.stringify([
    { Config: 'config.json', RepoTags: ['example:multi'], Layers: [] },
    { Config: 'missing.json', RepoTags: ['example:other'], Layers: [] },
  ]));
  const archive = join(root, 'images.tar');
  execFileSync('tar', ['-cf', archive, '-C', layout, '.']);
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const original = await saveFilesystemImage(store, { rootfsPath: layout,
    platform: { os: 'linux', architecture: 'amd64' }, config: { Cmd: ['original'] },
    tags: ['example:multi'], history: [], createdBy: 'original' });
  await assert.rejects(loadImageArchive(store, createReadStream(archive)), /missing config/);
  assert.equal((await store.find('example:multi')).id, original.id);
  assert.equal((await store.list()).length, 1);
});

test('Existing image metadata is migrated into persistent index records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { archive, index } = await fixture(root);
  const directory = join(root, 'store');
  const store = new ImageStore(directory);
  await store.initialize();
  await loadImageArchive(store, createReadStream(archive));
  await rm(join(directory, 'images/indexes'), { recursive: true });
  const reopened = new ImageStore(directory);
  await reopened.initialize();
  assert.equal((await reopened.find('example:multi', 'linux/arm64')).indexDigest, index.digest);
  assert.equal((await reopened.indexVariants(index.digest)).length, 2);
});

test('Overlapping image indexes retain their own tags and platforms across export and removal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-overlapping-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const variants = [];
  for (const architecture of ['amd64', 'arm64', 's390x']) {
    const source = join(root, architecture);
    await mkdir(source);
    await writeFile(join(source, 'architecture'), architecture);
    variants.push(await saveFilesystemImage(store, { rootfsPath: source, platform: { os: 'linux', architecture },
      config: {}, tags: [], history: [], createdBy: 'base' }));
  }
  const first = await createImageIndex(store, [variants[0], variants[1]]);
  await store.tag(first.id, 'example:first', undefined, true);
  const second = await createImageIndex(store, [variants[0], variants[2]]);
  await store.tag(second.id, 'example:second', undefined, true);
  await store.tag(variants[0].id, 'example:single');
  assert.notEqual(first.indexDigest, second.indexDigest);
  assert.equal((await store.find('example:first', 'linux/arm64')).id, variants[1].id);
  assert.equal((await store.find('example:second', 'linux/s390x')).id, variants[2].id);
  await assert.rejects(store.find('example:first', 'linux/s390x'), /not available/);
  assert.equal((await store.find('example:single')).indexDigest, null);
  const untagged = await prepareImageArchive(store, [variants[0].id, variants[1].id], undefined, first.indexDigest);
  try {
    const exportedIndex = JSON.parse(await readFile(join(untagged.directory, 'index.json'), 'utf8'));
    assert.ok(exportedIndex.manifests.some((descriptor) => descriptor.digest === first.indexDigest
      && descriptor.annotations === undefined));
  } finally {await untagged.cleanup();}
  const reopened = new ImageStore(join(root, 'store'));
  await reopened.initialize();
  assert.equal((await reopened.find('example:first', 'linux/arm64')).indexDigest, first.indexDigest);
  assert.equal((await reopened.find('example:second', 'linux/s390x')).indexDigest, second.indexDigest);
  const exported = await prepareImageArchive(store, ['example:first', 'example:second', 'example:single']);
  try {
    const archive = join(root, 'overlapping.tar');
    execFileSync('tar', ['-cf', archive, '-C', exported.directory, '.']);
    const restored = new ImageStore(join(root, 'restored'));
    await restored.initialize();
    await loadImageArchive(restored, createReadStream(archive));
    assert.equal((await restored.find('example:first', 'linux/arm64')).indexDigest, first.indexDigest);
    assert.equal((await restored.find('example:second', 'linux/s390x')).indexDigest, second.indexDigest);
    assert.equal((await restored.find('example:single')).indexDigest, null);
  } finally {await exported.cleanup();}
  await store.remove('example:first');
  await store.garbageCollectBlobs();
  assert.equal((await store.find('example:second', 'linux/s390x')).id, variants[2].id);
  assert.equal((await store.find('example:single')).id, variants[0].id);
  await assert.rejects(store.find('example:first'), /No such image/);
});

test('Indexes retain distinct manifests for the same image configuration', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-manifests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const variants = [];
  for (const architecture of ['amd64', 'arm64', 's390x']) {
    const source = join(root, architecture);
    await mkdir(source);
    await writeFile(join(source, 'architecture'), architecture);
    variants.push(await saveFilesystemImage(store, { rootfsPath: source, platform: { os: 'linux', architecture },
      config: {}, tags: [], history: [], createdBy: 'base' }));
  }
  const first = await createImageIndex(store, variants.slice(0, 2));
  await store.tag(first.id, 'example:plain', undefined, true);
  const original = variants[0];
  await store.tag(original.id, 'example:single-plain');
  const compressed = gzipSync(await readFile(store.blobPath(original.manifest.layers[0].digest)));
  const layer = { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: hash(compressed), size: compressed.length };
  await store.putBlobBuffer(layer.digest, compressed);
  const manifest = { ...original.manifest, layers: [layer] };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const manifestDigest = hash(manifestBytes);
  await store.putBlobBuffer(manifestDigest, manifestBytes);
  const compressedImage = await store.commit({ ...original, manifest, manifestDigest });
  await store.tag(compressedImage.id, 'example:single-compressed');
  const second = await createImageIndex(store, [compressedImage, variants[2]]);
  await store.tag(second.id, 'example:compressed', undefined, true);
  await store.garbageCollectBlobs();
  assert.equal((await store.find('example:plain', 'linux/amd64')).manifestDigest, original.manifestDigest);
  assert.equal((await store.find('example:compressed', 'linux/amd64')).manifestDigest, manifestDigest);
  assert.equal((await store.find('example:single-plain')).manifestDigest, original.manifestDigest);
  assert.equal((await store.find('example:single-compressed')).manifestDigest, manifestDigest);
  assert.equal(await store.hasBlob(original.manifestDigest), true);
  const exported = await prepareImageArchive(store, ['example:plain', 'example:compressed', 'example:single-plain', 'example:single-compressed']);
  try {
    const archive = join(root, 'manifests.tar');
    execFileSync('tar', ['-cf', archive, '-C', exported.directory, '.']);
    const restored = new ImageStore(join(root, 'restored'));
    await restored.initialize();
    await loadImageArchive(restored, createReadStream(archive));
    assert.equal((await restored.find('example:plain', 'linux/amd64')).manifestDigest, original.manifestDigest);
    assert.equal((await restored.find('example:compressed', 'linux/amd64')).manifestDigest, manifestDigest);
    assert.equal((await restored.find('example:single-plain')).manifestDigest, original.manifestDigest);
    assert.equal((await restored.find('example:single-compressed')).manifestDigest, manifestDigest);
  } finally {await exported.cleanup();}
});

test('pushing a complete multi-platform image publishes its index after its manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-push-'));
  const uploads = [];
  const registry = createServer((request, response) => {
    if (request.method === 'HEAD') {response.writeHead(404).end(); return;}
    if (request.method === 'POST') {response.writeHead(202, { location: '/v2/example/blobs/uploads/one' }).end(); return;}
    if (request.method === 'PUT') {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) {chunks.push(chunk);}
        const bytes = Buffer.concat(chunks);
        uploads.push({ path: request.url, digest: hash(bytes), type: request.headers['content-type'] });
        response.writeHead(201, { 'docker-content-digest': hash(bytes) }).end();
      })().catch(() => response.destroy());
      return;
    }
    response.writeHead(404).end();
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  try {
    const { archive, index, manifests } = await fixture(root);
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    await loadImageArchive(store, createReadStream(archive));
    const host = '127.0.0.1:' + registry.address().port;
    await store.tag('example:multi', host + '/example', 'multi');
    await assert.rejects(pushImage(store, host + '/example', { tag: 'sha256:' + 'a'.repeat(64) }), /tag must be a valid image tag/);
    await assert.rejects(pushImage(store, host + '/missing', { tag: 'stable' }), /No such image/);
    for (const platform of ['invalid', '[]', '{"os":"linux"}', '{"os":"linux","architecture":"amd64","variant":1}']) {
      await assert.rejects(pushImage(store, host + '/example', { platform }), /platform/);
    }
    await assert.rejects(pushImage(store, host + '/example', {
      tag: 'multi', platform: '{"os":"linux","architecture":"s390x"}',
    }), /No such image/);
    const thirdRoot = join(root, 'third');
    await mkdir(thirdRoot);
    const third = await saveFilesystemImage(store, { rootfsPath: thirdRoot, platform: { os: 'linux', architecture: 's390x' },
      config: {}, tags: [], history: [], createdBy: 'third' });
    const shared = await store.find('example:multi', 'linux/amd64');
    const other = await createImageIndex(store, [shared, third]);
    await store.tag(other.id, host + '/example', 'other', true);
    await assert.rejects(pushImage(store, host + '/example:multi', { tag: 'other' }), { statusCode: 400 });
    await assert.rejects(pushImage(store, host + '/example@' + index.digest), { statusCode: 400 });
    await pushImage(store, host + '/example:multi', { insecureRegistries: [host] });
    assert.equal(uploads.some(entry => entry.path.endsWith('/manifests/other')), false);
    const manifestUploads = uploads.filter((entry) => entry.path.includes('/manifests/'));
    assert.deepEqual(new Set(manifestUploads.slice(0, -1).map((entry) => entry.digest)), new Set(manifests.map((entry) => entry.digest)));
    assert.equal(manifestUploads.at(-1).path, '/v2/example/manifests/multi');
    assert.equal(manifestUploads.at(-1).digest, index.digest);
    assert.equal(manifestUploads.at(-1).type, indexType);
    uploads.length = 0;
    await pushImage(store, host + '/example', { tag: 'other', insecureRegistries: [host] });
    assert.equal(uploads.filter((entry) => entry.path.includes('/manifests/')).at(-1).digest, other.indexDigest);
    uploads.length = 0;
    await pushImage(store, host + '/example', { tag: 'multi', platform: '{"os":"linux","architecture":"aarch64","variant":"v8"}', insecureRegistries: [host] });
    const selected = uploads.filter((entry) => entry.path.includes('/manifests/'));
    assert.equal(selected.length, 1);
    assert.equal(selected[0].digest, manifests[1].digest);
    uploads.length = 0;
    await pushImage(store, host + '/example', { tag: 'multi',
      platform: '{"os":"linux","architecture":"aarch64","variant":"v8"}', pushByDigest: true,
      insecureRegistries: [host] });
    assert.equal(decodeURIComponent(uploads.filter((entry) => entry.path.includes('/manifests/')).at(-1).path)
      .endsWith(manifests[1].digest), true);
  } finally {
    await new Promise((resolve) => registry.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('image push reports missing local blobs before publishing a manifest', async () => {
  const registry = createServer((_request, response) => {response.writeHead(200).end();});
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  try {
    const host = '127.0.0.1:' + registry.address().port;
    const repository = host + '/example';
    const image = {
      id: hash(Buffer.from('config')),
      repoTags: [repository + ':latest'],
      platform: { os: 'linux', architecture: 'amd64' },
      manifestDigest: hash(Buffer.from('manifest')),
      manifest: { mediaType: manifestType, config: { mediaType: configType, digest: hash(Buffer.from('config')), size: 6 }, layers: [] },
    };
    const missingBlobStore = {
      async withBlobTransaction(operation) {return operation();},
      async list() {return [image];},
      async find() {return image;},
      async hasBlob() {return false;},
      blobPath() {return '/unused';},
    };
    const options = { insecureRegistries: [host] };
    await assert.rejects(pushImage(missingBlobStore, repository, options), /missing verified blob/);
    await assert.rejects(pushImageByDigest(missingBlobStore, repository, image, options), /missing verified blob/);

    const missingManifestStore = {
      async withBlobTransaction(operation) {return operation();},
      async list() {return [image];},
      async find() {return image;},
      async hasBlob(digest) {return digest !== image.manifestDigest;},
      blobPath() {return '/unused';},
    };
    await assert.rejects(pushImage(missingManifestStore, repository, { ...options, tag: 'latest' }), /missing its verified manifest/);
    await assert.rejects(pushImageByDigest(missingManifestStore, repository, image, options), /missing its verified manifest/);
  } finally {
    registry.close();
    await once(registry, 'close');
  }
});

test('Image pushes skip duplicate layer descriptors in tagged and digest pushes', async () => {
  const registry = createServer((_request, response) => {response.writeHead(200).end();});
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  try {
    const host = '127.0.0.1:' + registry.address().port;
    const repository = host + '/example';
    const sharedDigest = hash(Buffer.from('shared config and layer'));
    const manifestDigest = hash(Buffer.from('manifest unavailable'));
    const image = {
      id: hash(Buffer.from('image')),
      repoTags: [repository + ':latest'],
      platform: { os: 'linux', architecture: 'amd64' },
      manifestDigest,
      manifest: { mediaType: manifestType, config: { mediaType: configType, digest: sharedDigest, size: 22 },
        layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: sharedDigest, size: 22 }] },
    };
    const store = {
      async withBlobTransaction(operation) {return operation();},
      async list() {return [image];},
      async find() {return image;},
      async hasBlob(digest) {return digest !== manifestDigest;},
      blobPath() {return '/unused';},
    };
    const options = { insecureRegistries: [host] };
    await assert.rejects(pushImage(store, repository, options), /missing its verified manifest/);
    await assert.rejects(pushImageByDigest(store, repository, image, options), /missing its verified manifest/);
  } finally {
    registry.close();
    await once(registry, 'close');
  }
});

test('concurrent rootfs preparation consumes the entire padded layer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-padded-'));
  try {
    const { archive } = await fixture(root, false, 8 * 1024 * 1024);
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    await loadImageArchive(store, createReadStream(archive));
    const image = await store.find('example:multi', 'linux/amd64');
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      prepareContainerRootfs(store, image, join(root, 'containers', String(index)))));
  } finally {await rm(root, { recursive: true, force: true });}
});
