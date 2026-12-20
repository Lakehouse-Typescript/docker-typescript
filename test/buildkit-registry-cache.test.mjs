import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  exportNativeCache, exportRegistryCache, imageWithInlineCache, importRegistryCache,
  nativeCacheImporter, registryInstructionImporter,
} from '../dist/daemon/buildkit-cache.js';
import { BUILD_CACHE_ANNOTATION, getBuildInstructionCache, installBuildInstructionCache } from '../dist/images/build.js';
import { createImageIndex, saveFilesystemImage, saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const key = 'a'.repeat(64);
const instruction = 'b'.repeat(64);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'hello'), 'cached file');
  const images = new ImageStore(join(root, 'images'));
  await images.initialize();
  const image = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'fixture', manifestAnnotations: { [BUILD_CACHE_ANNOTATION]: key } });
  const layer = image.manifest.layers[0];
  const metadata = { version: 1, key: instruction, snapshotDigest: layer.digest.slice(7), snapshotSize: layer.size,
    config: {}, platform: image.platform, shell: ['/bin/sh', '-c'], history: [], description: 'COPY hello',
    createdAt: '2025-01-01T00:00:00Z', lastUsedAt: '2025-01-01T00:00:00Z', usageCount: 0 };
  await installBuildInstructionCache(images, instruction, metadata);
  const blobs = new Map();
  const manifests = new Map();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    assert.equal(new URL(url).hostname, 'registry.example.test');
    calls.push([init.method, path]);
    const blob = /^\/v2\/cache\/build\/blobs\/(sha256:[a-f0-9]+)$/.exec(path);
    const manifest = /^\/v2\/cache\/build\/manifests\/(.+)$/.exec(path);
    if (init.method === 'HEAD' && blob) {return new Response(null, { status: blobs.has(blob[1]) ? 200 : 404 });}
    if (init.method === 'POST' && path === '/v2/cache/build/blobs/uploads/') {
      return new Response(null, { status: 202, headers: { Location: '/upload' } });
    }
    if (init.method === 'PUT' && path === '/upload') {
      const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      const expected = new URL(url).searchParams.get('digest');
      assert.equal(digest(bytes), expected);
      blobs.set(expected, bytes);
      return new Response(null, { status: 201, headers: { 'Docker-Content-Digest': expected } });
    }
    if (init.method === 'PUT' && manifest) {
      const bytes = Buffer.from(init.body);
      const hash = digest(bytes);
      const mediaType = new Headers(init.headers).get('content-type');
      manifests.set(manifest[1], { bytes, mediaType });
      manifests.set(hash, { bytes, mediaType });
      return new Response(null, { status: 201, headers: { 'Docker-Content-Digest': hash } });
    }
    if (init.method === 'GET' && manifest && manifests.has(manifest[1])) {
      const { bytes, mediaType } = manifests.get(manifest[1]);
      return new Response(bytes, { headers: { 'Content-Type': mediaType, 'Docker-Content-Digest': digest(bytes) } });
    }
    if (init.method === 'GET' && blob && blobs.has(blob[1])) {return new Response(blobs.get(blob[1]));}
    return new Response('missing', { status: 404 });
  });
  const context = { images, signal: new AbortController().signal, insecureRegistries: [],
    auth: async () => undefined, local: () => {throw new Error('Unexpected local cache');} };
  return { root, images, image, layer, metadata, context, blobs, manifests, calls };
}

test('Registry caches round trip image layers and instruction snapshots', async (t) => {
  const f = await fixture(t);
  const entry = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:latest', mode: 'max', compression: 'gzip' } };
  const descriptor = await exportRegistryCache(f.context, entry, f.image, [instruction, 'c'.repeat(64)]);
  assert.ok(f.manifests.has('latest'));
  assert.ok(f.calls.some(([method, path]) => method === 'PUT' && path === '/upload'));
  const restored = new ImageStore(join(f.root, 'restored'));
  await restored.initialize();
  const context = { ...f.context, images: restored };
  const missing = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:missing' } };
  const result = await importRegistryCache(context, [missing, entry], key);
  assert.equal(result.id, f.image.id);
  assert.deepEqual(result.config.rootfs.diff_ids, f.image.config.rootfs.diff_ids);
  const importer = registryInstructionImporter(context, [missing, entry]);
  await importer(instruction);
  assert.deepEqual(await getBuildInstructionCache(restored.dataRoot, instruction), f.metadata);
  const instructionOnly = new ImageStore(join(f.root, 'instruction-only'));
  await instructionOnly.initialize();
  await registryInstructionImporter({ ...context, images: instructionOnly }, [missing, entry])(instruction);
  assert.deepEqual(await getBuildInstructionCache(instructionOnly.dataRoot, instruction), f.metadata);
  assert.equal(await importRegistryCache(context, [entry], 'c'.repeat(64)), undefined);
  assert.equal(await importRegistryCache(context, [entry], 'invalid'), undefined);
  assert.equal(descriptor.digest, digest(f.manifests.get('latest').bytes));
  await assert.rejects(exportRegistryCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build@' + descriptor.digest,
  } }, f.image), /requires a tag/);
  const imageWithoutCacheKey = { ...f.image, manifest: { ...f.image.manifest, annotations: {} } };
  await assert.rejects(exportRegistryCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:empty', mode: 'max',
  } }, imageWithoutCacheKey), /no reusable registry cache records/);
  await writeFile(join(f.images.dataRoot, 'build-cache-v2', 'snapshots', f.metadata.snapshotDigest + '.tar'),
    Buffer.alloc(f.metadata.snapshotSize));
  await assert.rejects(exportRegistryCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:corrupt', mode: 'max',
  } }, f.image, [instruction]), /Invalid build cache snapshot/);
});

test('Registry cache export writes distinct instruction layers', async (t) => {
  const f = await fixture(t);
  const otherRoot = join(f.root, 'other-snapshot');
  await mkdir(otherRoot);
  await writeFile(join(otherRoot, 'other'), 'separate snapshot content');
  const otherImage = await saveFilesystemImage(f.images, { rootfsPath: otherRoot,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [], history: [], createdBy: 'other snapshot' });
  const otherLayer = otherImage.manifest.layers[0];
  const otherKey = 'd'.repeat(64);
  await installBuildInstructionCache(f.images, otherKey, { ...f.metadata, key: otherKey,
    snapshotDigest: otherLayer.digest.slice(7), snapshotSize: otherLayer.size });
  await exportRegistryCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:distinct', mode: 'max',
  } }, f.image, [otherKey]);
  assert.ok(f.manifests.has('distinct'));
});

test('Local cache export writes blobs and an importable manifest', async (t) => {
  const f = await fixture(t);
  const blobs = new Map();
  const local = {
    async write(reference, size, stream) {
      const chunks = [];
      for await (const chunk of stream) {chunks.push(Buffer.from(chunk));}
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, size);
      blobs.set(reference, bytes);
    },
    async info(reference) {const bytes = blobs.get(reference); return bytes ? { size: bytes.length } : undefined;},
    async *read(reference) {const bytes = blobs.get(reference); if (bytes) {yield bytes;}},
  };
  const context = { ...f.context, local: () => local };
  const exported = await exportRegistryCache(context, { type: 'local', attrs: { dest: 'cache' } }, f.image);
  const restored = new ImageStore(join(f.root, 'local-restored'));
  await restored.initialize();
  const imported = await importRegistryCache({ ...context, images: restored }, [{ type: 'local', attrs: {
    src: 'cache', digest: exported.digest,
  } }], key);
  assert.equal(imported.id, f.image.id);
  assert.ok(blobs.size > 1);
});

test('Registry native and inline caches restore their layer graphs', async (t) => {
  const f = await fixture(t);
  const node = { digest: digest(Buffer.from('operation')), inputs: [],
    result: [{ descriptor: f.layer, diffId: f.image.config.rootfs.diff_ids[0] }] };
  const entry = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:native', 'oci-mediatypes': 'false' } };
  await exportNativeCache(f.context, entry, [node], f.image);
  await assert.rejects(exportNativeCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build@' + digest(Buffer.from('cache')),
  } }, [node]), /requires a tag/);
  assert.equal(f.manifests.get('native').mediaType, 'application/vnd.docker.distribution.manifest.list.v2+json');
  const restored = new ImageStore(join(f.root, 'restored'));
  await restored.initialize();
  const context = { ...f.context, images: restored };
  const importer = nativeCacheImporter(context, [entry]);
  const layers = await importer(node);
  assert.equal(layers[0].diffId, node.result[0].diffId);
  assert.equal(await importer({ ...node, digest: digest(Buffer.from('other')) }), undefined);

  const nativeManifest = JSON.parse(f.manifests.get('native').bytes);
  const cacheDescriptor = nativeManifest.manifests.find((item) => item.mediaType === 'application/vnd.buildkit.cacheconfig.v0');
  const cacheConfig = JSON.parse(f.blobs.get(cacheDescriptor.digest));
  cacheConfig.layers[0].annotations.diffID = 'sha256:' + 'f'.repeat(64);
  const badConfigBytes = Buffer.from(JSON.stringify(cacheConfig));
  const badConfigDigest = digest(badConfigBytes);
  f.blobs.set(badConfigDigest, badConfigBytes);
  nativeManifest.manifests = nativeManifest.manifests.map((item) => item.digest === cacheDescriptor.digest
    ? { ...item, digest: badConfigDigest, size: badConfigBytes.length } : item);
  const badManifestBytes = Buffer.from(JSON.stringify(nativeManifest));
  f.manifests.set('bad-diff', { bytes: badManifestBytes, mediaType: nativeManifest.mediaType });
  const badDiffImporter = nativeCacheImporter(context, [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:bad-diff', 'oci-mediatypes': 'false',
  } }]);
  await assert.rejects(badDiffImporter(node), /Invalid BuildKit cache layer diff ID/);
  const missingDiff = { digest: digest(Buffer.from('missing diff id')), inputs: [], result: [{ descriptor: f.layer }] };
  await assert.rejects(exportNativeCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:missing-diff',
  } }, [missingDiff]), /missing its diff ID/);
  const imageWithoutCacheKey = { ...f.image, manifest: { ...f.image.manifest, annotations: {} } };
  await exportNativeCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:no-image-cache',
  } }, [node], imageWithoutCacheKey);
  await assert.rejects(exportNativeCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:invalid-media', 'oci-mediatypes': 'false', 'image-manifest': 'true',
  } }, [node], f.image), /requires OCI media types/);

  const inlineRoot = { ...node, inlineResult: node.result };
  const inline = await imageWithInlineCache(f.images, f.image, [inlineRoot]);
  await imageWithInlineCache(f.images, f.image, [inlineRoot, inlineRoot]);
  const emptyRoot = { digest: digest(Buffer.from('empty cache')), inputs: [] };
  assert.equal(await imageWithInlineCache(f.images, f.image, [emptyRoot]), f.image);
  const emptyImage = { ...f.image, manifest: { ...f.image.manifest, layers: [] } };
  assert.equal(await imageWithInlineCache(f.images, emptyImage, [node]), emptyImage);
  for (const item of [inline.manifest.config, ...inline.manifest.layers]) {
    f.blobs.set(item.digest, await f.images.readBlob(item.digest));
  }
  f.manifests.set('inline', { bytes: await f.images.readBlob(inline.manifestDigest),
    mediaType: inline.manifest.mediaType });
  const inlineImporter = nativeCacheImporter(context, [{ type: 'registry', attrs: { ref: 'registry.example.test/cache/build:inline' } }]);
  assert.equal((await inlineImporter(node))[0].diffId, node.result[0].diffId);
  await assert.rejects(exportNativeCache(f.context, entry, []), /no reusable/);
});

test('Inline cache exports preserve layer prefixes and independent chains across an image index', async (t) => {
  const f = await fixture(t);
  const secondRoot = join(f.root, 'second');
  await mkdir(secondRoot);
  await writeFile(join(secondRoot, 'second'), 'second layer');
  const second = await saveFilesystemImage(f.images, { rootfsPath: secondRoot,
    platform: { os: 'linux', architecture: 'arm64' }, config: {}, tags: [], history: [], createdBy: 'second' });
  const firstBlob = { descriptor: f.layer, diffId: f.image.config.rootfs.diff_ids[0] };
  const secondBlob = { descriptor: second.manifest.layers[0], diffId: second.config.rootfs.diff_ids[0] };
  const layered = await saveLayeredBuildImage(f.images, { base: f.image, emptyRoot: secondRoot,
    layers: [{ createdBy: 'second', descriptor: secondBlob.descriptor, diffId: secondBlob.diffId }],
    platform: f.image.platform, config: {}, tags: [] });
  const prefix = { digest: digest(Buffer.from('prefix')), inputs: [], inlineResult: [firstBlob, secondBlob] };
  const chain = { digest: digest(Buffer.from('chain')), inputs: [], inlineResult: [secondBlob] };
  const inline = await imageWithInlineCache(f.images, layered, [prefix, chain]);
  const config = JSON.parse(await f.images.readBlob(inline.configDigest, 16 * 1024 * 1024));
  const records = JSON.parse(Buffer.from(config['moby.buildkit.cache.v0'], 'base64').toString());
  assert.ok(records.some((record) => record.layers?.length));
  assert.ok(records.some((record) => record.chains?.length));
  const arm = await imageWithInlineCache(f.images, second, [chain]);
  const index = await createImageIndex(f.images, [inline, arm]);
  for (const image of [inline, arm]) {
    f.manifests.set(image.manifestDigest, { bytes: await f.images.readBlob(image.manifestDigest, 16 * 1024 * 1024),
      mediaType: image.manifest.mediaType });
    for (const item of [image.manifest.config, ...image.manifest.layers]) {
      f.blobs.set(item.digest, await f.images.readBlob(item.digest, 16 * 1024 * 1024));
    }
  }
  f.manifests.set('multi', { bytes: await f.images.readBlob(index.indexDigest, 16 * 1024 * 1024),
    mediaType: 'application/vnd.oci.image.index.v1+json' });
  const restored = new ImageStore(join(f.root, 'restored'));
  await restored.initialize();
  const importer = nativeCacheImporter({ ...f.context, images: restored }, [{ type: 'registry',
    attrs: { ref: 'registry.example.test/cache/build:multi' } }]);
  assert.deepEqual((await importer(prefix)).map((blob) => blob.diffId), [firstBlob.diffId, secondBlob.diffId]);
  assert.deepEqual((await importer(chain)).map((blob) => blob.diffId), [secondBlob.diffId]);
});

test('Registry cache importer rejects altered metadata and missing image layers', async (t) => {
  const f = await fixture(t);
  const source = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:latest' } };
  await exportRegistryCache(f.context, source, f.image);
  const original = JSON.parse(f.manifests.get('latest').bytes);

  const setCacheManifest = (tag, editConfig, editManifest = (manifest) => manifest) => {
    const document = structuredClone(original);
    const config = JSON.parse(f.blobs.get(document.config.digest));
    editConfig(config);
    const configBytes = Buffer.from(JSON.stringify(config));
    const configDigest = digest(configBytes);
    f.blobs.set(configDigest, configBytes);
    document.config = { ...document.config, digest: configDigest, size: configBytes.length };
    editManifest(document);
    const bytes = Buffer.from(JSON.stringify(document));
    f.manifests.set(tag, { bytes, mediaType: document.mediaType });
  };

  setCacheManifest('bad-metadata', (config) => {
    const record = config.dockerTypescript.records[0];
    const manifest = JSON.parse(Buffer.from(record.manifest, 'base64').toString());
    manifest.annotations = { ...manifest.annotations, [BUILD_CACHE_ANNOTATION]: 'wrong-key' };
    record.manifest = Buffer.from(JSON.stringify(manifest)).toString('base64');
  });
  setCacheManifest('missing-layer', () => {}, (document) => {document.layers = [];});
  setCacheManifest('bad-layer-count', (config) => {
    const record = config.dockerTypescript.records[0];
    const imageConfig = JSON.parse(Buffer.from(record.config, 'base64').toString());
    imageConfig.rootfs.diff_ids = [];
    const imageConfigBytes = Buffer.from(JSON.stringify(imageConfig));
    const imageManifest = JSON.parse(Buffer.from(record.manifest, 'base64').toString());
    imageManifest.config = { ...imageManifest.config, digest: digest(imageConfigBytes), size: imageConfigBytes.length };
    record.config = imageConfigBytes.toString('base64');
    record.manifest = Buffer.from(JSON.stringify(imageManifest)).toString('base64');
  });
  setCacheManifest('oversized-metadata', (config) => {
    config.dockerTypescript.records[0].manifest = Buffer.alloc(16 * 1024 * 1024 + 1).toString('base64');
  });

  const restored = new ImageStore(join(f.root, 'restored'));
  await restored.initialize();
  const context = { ...f.context, images: restored };
  await assert.rejects(importRegistryCache(context, [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:bad-metadata',
  } }], key), /Invalid registry cache image metadata/);
  await assert.rejects(importRegistryCache(context, [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:missing-layer',
  } }], key), /missing an image layer/);
  await assert.rejects(importRegistryCache(context, [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:bad-layer-count',
  } }], key), /Invalid registry cache layer count/);
  await assert.rejects(importRegistryCache(context, [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build:oversized-metadata',
  } }], key), /metadata exceeds the size limit/);
});

test('Registry instruction cache importer validates blob references and layer descriptors', async (t) => {
  const f = await fixture(t);
  const base = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:source', mode: 'max' } };
  await exportRegistryCache(f.context, base, f.image, [instruction]);
  const original = JSON.parse(f.manifests.get('source').bytes);
  const publishVariant = (tag, editConfig, editManifest = () => {}) => {
    const document = structuredClone(original);
    const config = JSON.parse(f.blobs.get(document.config.digest));
    editConfig(config);
    const configBytes = Buffer.from(JSON.stringify(config));
    const configDigest = digest(configBytes);
    f.blobs.set(configDigest, configBytes);
    document.config = { ...document.config, digest: configDigest, size: configBytes.length };
    editManifest(document, config);
    const bytes = Buffer.from(JSON.stringify(document));
    f.manifests.set(tag, { bytes, mediaType: document.mediaType });
  };

  publishVariant('invalid-blob', (config) => {
    const snapshot = config.dockerTypescript.instructions[0].snapshotDigest;
    config.dockerTypescript.instructionBlobs[snapshot] = 'invalid';
  });
  publishVariant('missing-snapshot', () => {}, (document) => {document.layers = [];});
  publishVariant('unsupported-layer', () => {}, (document, config) => {
    const snapshot = config.dockerTypescript.instructions[0].snapshotDigest;
    const blob = config.dockerTypescript.instructionBlobs[snapshot];
    const descriptor = document.layers.find((layer) => layer.digest === blob);
    descriptor.mediaType = 'text/plain';
  });
  publishVariant('bad-size', (config) => {config.dockerTypescript.instructions[0].snapshotSize += 1;});

  const restored = new ImageStore(join(f.root, 'instruction-restored'));
  await restored.initialize();
  const context = { ...f.context, images: restored };
  for (const [tag, expected] of [
    ['invalid-blob', /Invalid registry instruction cache blob/],
    ['missing-snapshot', /missing its snapshot/],
    ['unsupported-layer', /Unsupported BuildKit cache layer media type/],
    ['bad-size', /Invalid registry instruction cache snapshot/],
  ]) {
    const importer = registryInstructionImporter(context, [{ type: 'registry', attrs: {
      ref: 'registry.example.test/cache/build:' + tag,
    } }]);
    await assert.rejects(importer(instruction), expected);
  }
});

test('Registry instruction cache installation rejects invalid records and missing snapshots', async (t) => {
  const f = await fixture(t);
  await assert.rejects(installBuildInstructionCache(f.images, instruction, {}), /Invalid registry instruction cache metadata/);
  const metadata = await getBuildInstructionCache(f.images.dataRoot, instruction);
  await assert.rejects(installBuildInstructionCache(f.images, instruction,
    { ...metadata, snapshotDigest: 'f'.repeat(64), snapshotSize: 0 }), /snapshot is missing/);

  const record = join(f.images.dataRoot, 'build-cache-v2', 'records', instruction + '.json');
  await writeFile(record, '{');
  assert.equal(await getBuildInstructionCache(f.images.dataRoot, instruction), undefined);
});
