import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { cacheEntries, exportNativeCache, exportRegistryCache, imageWithInlineCache, importRegistryCache, nativeCacheImporter, registryInstructionImporter } from '../dist/daemon/buildkit-cache.js';
import { BUILD_CACHE_ANNOTATION, buildImage, getBuildInstructionCache } from '../dist/images/build.js';
import { layerForExport } from '../dist/images/export-compression.js';
import { asOciLayerDescriptor } from '../dist/images/types.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createImageIndex, saveFilesystemImage } from '../dist/images/create.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { ImageStore } from '../dist/images/store.js';

const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const signal = new AbortController().signal;

function contentStore() {
  const data = new Map();
  return {
    data,
    async info(digest) {const bytes = data.get(digest); return bytes && { size: bytes.length };},
    read(digest) {if (!data.has(digest)) {throw new Error('Missing blob');} return Readable.from([data.get(digest)]);},
    async write(digest, size, source) {
      const chunks = [];
      for await (const chunk of source) {chunks.push(chunk);}
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, size);
      assert.equal(hash(bytes), digest);
      data.set(digest, bytes);
      return false;
    },
  };
}

test('Build cache compression options validate levels and force flags', () => {
  for (const compression of ['gzip', 'zstd', 'estargz', 'uncompressed']) {
    const entry = { type: 'local', attrs: { dest: 'cache', compression, 'force-compression': 'true', 'compression-level': '3' } };
    assert.deepEqual(cacheEntries({ exports: [entry] }).exports, [entry]);
  }
  assert.throws(() => cacheEntries({ exports: [{ type: 'local', attrs: { dest: 'cache', compression: 'unknown' } }] }), /compression/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'local', attrs: { dest: 'cache', 'force-compression': 'yes' } }] }), /force-compression/);
  assert.deepEqual(cacheEntries({ exports: [{ type: 'inline' }] }).exports, [{ type: 'inline' }]);
  assert.throws(() => cacheEntries({ exports: [{ type: 'inline', attrs: { mode: 'max' } }] }), /Inline cache/);
  assert.throws(() => cacheEntries({ imports: [{ type: 'inline' }] }), /Inline cache/);
});

test('Native cache layers round trip through every compression format', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cache-compression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fs = join(root, 'rootfs');
  await mkdir(fs);
  await writeFile(join(fs, 'hello'), 'hello cache');
  const images = new ImageStore(join(root, 'source'));
  await images.initialize();
  const image = await saveFilesystemImage(images, { rootfsPath: fs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'test' });
  const node = { digest: hash(Buffer.from('operation')), inputs: [],
    result: [{ descriptor: image.manifest.layers[0], diffId: image.config.rootfs.diff_ids[0] }] };
  const restored = new ImageStore(join(root, 'restored'));
  await restored.initialize();
  for (const compression of ['gzip', 'uncompressed', 'estargz', 'zstd']) {
    await t.test(compression, { skip: compression === 'zstd' && spawnSync('zstd', ['--version']).status !== 0 }, async () => {
      const local = contentStore();
      const context = { images, insecureRegistries: [], signal, auth: async () => undefined, local: () => local };
      const descriptor = await exportNativeCache(context, { type: 'local', attrs: {
        dest: 'cache', compression, 'force-compression': 'true', 'compression-level': '3',
      } }, [node]);
      const manifest = JSON.parse(local.data.get(descriptor.digest));
      const config = JSON.parse(local.data.get(manifest.config.digest));
      const layer = manifest.layers[0];
      const bytes = local.data.get(layer.digest);
      const raw = compression === 'zstd' ? spawnSync('zstd', ['-q', '-d', '-c'], { input: bytes }).stdout
        : compression === 'gzip' || compression === 'estargz' ? gunzipSync(bytes) : bytes;
      assert.equal(config.layers[0].annotations.diffID, hash(raw));
      assert.equal(config.layers[0].blob, layer.digest);
      assert.equal(!!layer.annotations?.['containerd.io/snapshot/stargz/toc.digest'], compression === 'estargz');
      const importer = nativeCacheImporter({ ...context, images: restored },
        [{ type: 'local', attrs: { src: 'cache', digest: descriptor.digest } }]);
      const result = await importer(node);
      assert.equal(result[0].diffId, hash(raw));
      assert.equal(hash(await readFile(restored.blobPath(result[0].descriptor.digest))), layer.digest);
      if (compression === 'estargz') {assert.notEqual(result[0].diffId, node.result[0].diffId);}
    });
  }
});

test('Compressed instruction snapshots restore into the local build cache', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-instruction-compression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'context');
  await mkdir(source);
  await writeFile(join(source, 'hello'), 'hello cache');
  const tar = join(root, 'context.tar');
  execFileSync('tar', ['-cf', tar, '-C', source, '.']);
  const images = new ImageStore(join(root, 'source'));
  await images.initialize();
  const keys = new Set();
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(tar), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY hello /hello\n', tags: [], quiet: true,
    buildArgs: {}, labels: {}, pull: false, onProgress() {}, exportBuildCache: true,
    onInstructionCache(key) {keys.add(key);},
  });
  assert.ok(keys.size);
  for (const compression of ['gzip', 'estargz', 'zstd']) {
    await t.test(compression, { skip: compression === 'zstd' && spawnSync('zstd', ['--version']).status !== 0 }, async () => {
      const local = contentStore();
      const context = { images, insecureRegistries: [], signal, auth: async () => undefined, local: () => local };
      const descriptor = await exportRegistryCache(context, { type: 'local', attrs: {
        dest: 'cache', mode: 'max', compression, 'force-compression': 'true',
      } }, image, [...keys]);
      const restored = new ImageStore(join(root, 'restored-' + compression));
      await restored.initialize();
      const importer = registryInstructionImporter({ ...context, images: restored },
        [{ type: 'local', attrs: { src: 'cache', digest: descriptor.digest } }]);
      for (const key of keys) {
        await importer(key);
        const before = await getBuildInstructionCache(images.dataRoot, key);
        const after = await getBuildInstructionCache(restored.dataRoot, key);
        assert.ok(before && after);
        assert.equal(after.snapshotDigest, before.snapshotDigest);
        assert.equal(after.snapshotSize, before.snapshotSize);
      }
    });
  }
});

test('Foreign layers retain their media types through zstd conversion', {
  skip: spawnSync('zstd', ['--version']).status !== 0,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-foreign-layer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fs = join(root, 'rootfs');
  await mkdir(fs);
  await writeFile(join(fs, 'hello'), 'hello foreign layer');
  const images = new ImageStore(join(root, 'images'));
  await images.initialize();
  const image = await saveFilesystemImage(images, { rootfsPath: fs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'test' });
  const original = { ...image.manifest.layers[0], mediaType: 'application/vnd.oci.image.layer.nondistributable.v1.tar' };
  const diffId = image.config.rootfs.diff_ids[0];
  const converted = await layerForExport(images, original, diffId, { compression: 'zstd', force: true, ociMediaTypes: false });
  assert.equal(converted.descriptor.mediaType, 'application/vnd.docker.image.rootfs.foreign.diff.tar.zstd');
  assert.equal(asOciLayerDescriptor(converted.descriptor).mediaType, 'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd');
  const restored = await layerForExport(images, converted.descriptor, converted.diffId,
    { compression: 'uncompressed', force: true, ociMediaTypes: true });
  assert.equal(restored.descriptor.mediaType, original.mediaType);
  assert.equal(restored.descriptor.digest, diffId);
});

test('Inline cache records restore image layers into a fresh build', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-inline-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'context');
  await mkdir(source);
  await writeFile(join(source, 'first'), 'one');
  await writeFile(join(source, 'second'), 'two');
  const tar = join(root, 'context.tar');
  execFileSync('tar', ['-cf', tar, '-C', source, '.']);
  const images = new ImageStore(join(root, 'source'));
  await images.initialize();
  let nodes;
  const options = { dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY first /first\nCOPY second /second\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {} };
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(tar), {
    ...options, nativeCache: { exportMode: 'min', onExport(value) {nodes = value;} },
  });
  assert.ok(nodes?.length);
  const inline = await imageWithInlineCache(images, image, nodes);
  assert.notEqual(inline.configDigest, image.configDigest);
  assert.deepEqual(inline.manifest.layers, image.manifest.layers);
  const records = JSON.parse(Buffer.from(inline.config['moby.buildkit.cache.v0'], 'base64').toString());
  assert.ok(records.some((record) => record.layers?.length));
  const local = contentStore();
  for (const blob of [inline.manifestDigest, inline.configDigest, ...inline.manifest.layers.map((layer) => layer.digest)]) {
    local.data.set(blob, await readFile(images.blobPath(blob)));
  }
  const restored = new ImageStore(join(root, 'restored'));
  await restored.initialize();
  const importer = nativeCacheImporter({ images: restored, insecureRegistries: [], signal,
    auth: async () => undefined, local: () => local },
  [{ type: 'local', attrs: { src: 'cache', digest: inline.manifestDigest } }]);
  const progress = [];
  const result = await buildImage(restored, {}, defaultEngineConfig(), createReadStream(tar), {
    ...options, quiet: false, onProgress(event) {progress.push(event.stream);}, nativeCache: { import: importer },
  });
  assert.equal(progress.filter((line) => line?.includes('Using cache')).length, 2);
  assert.deepEqual(result.config.rootfs.diff_ids, image.config.rootfs.diff_ids);
});

test('Legacy image caches restore each platform from local manifests and indexes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fs = join(root, 'rootfs');
  await mkdir(fs);
  await writeFile(join(fs, 'hello'), 'cached contents');
  const images = new ImageStore(join(root, 'source'));
  await images.initialize();
  const keys = ['a'.repeat(64), 'b'.repeat(64)];
  const variants = [];
  for (const [index, architecture] of ['amd64', 'arm64'].entries()) {
    variants.push(await saveFilesystemImage(images, {
      rootfsPath: fs, platform: { os: 'linux', architecture }, config: {}, tags: [], history: [], createdBy: 'test',
      manifestAnnotations: { [BUILD_CACHE_ANNOTATION]: keys[index] },
    }));
  }
  const image = await createImageIndex(images, variants);
  for (const [index, attrs] of [
    { dest: 'cache', mode: 'min' },
    { dest: 'cache', 'oci-mediatypes': 'false', 'image-manifest': 'false' },
    { dest: 'cache', 'oci-mediatypes': 'true', 'image-manifest': 'false' },
  ].entries()) {
    const local = contentStore();
    const context = { images, signal, insecureRegistries: [], auth: async () => undefined, local: () => local };
    const descriptor = await exportRegistryCache(context, { type: 'local', attrs }, image);
    const manifest = JSON.parse(local.data.get(descriptor.digest));
    assert.equal(descriptor.mediaType, index === 0 ? 'application/vnd.oci.image.manifest.v1+json'
      : index === 1 ? 'application/vnd.docker.distribution.manifest.list.v2+json' : 'application/vnd.oci.image.index.v1+json');
    assert.ok(manifest.layers ?? manifest.manifests);
    const restored = new ImageStore(join(root, 'restored-' + index));
    await restored.initialize();
    const source = [{ type: 'local', attrs: { src: 'cache', digest: descriptor.digest } }];
    for (const [variant, key] of keys.entries()) {
      const result = await importRegistryCache({ ...context, images: restored }, source, key);
      assert.equal(result.platform.architecture, ['amd64', 'arm64'][variant]);
      const output = join(root, 'output-' + index + '-' + variant);
      await prepareContainerRootfs(restored, result, output);
      assert.equal(await readFile(join(output, 'hello'), 'utf8'), 'cached contents');
    }
    assert.equal(await importRegistryCache({ ...context, images: restored }, source, 'c'.repeat(64)), undefined);
    assert.equal(await importRegistryCache({ ...context, images: restored }, source, 'invalid'), undefined);
  }
});
