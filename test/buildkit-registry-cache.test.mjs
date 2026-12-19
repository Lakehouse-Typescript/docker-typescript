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
  const descriptor = await exportRegistryCache(f.context, entry, f.image, [instruction]);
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
  assert.equal(await importRegistryCache(context, [entry], 'c'.repeat(64)), undefined);
  assert.equal(await importRegistryCache(context, [entry], 'invalid'), undefined);
  assert.equal(descriptor.digest, digest(f.manifests.get('latest').bytes));
  await assert.rejects(exportRegistryCache(f.context, { type: 'registry', attrs: {
    ref: 'registry.example.test/cache/build@' + descriptor.digest,
  } }, f.image), /requires a tag/);
});

test('Registry native and inline caches restore their layer graphs', async (t) => {
  const f = await fixture(t);
  const node = { digest: digest(Buffer.from('operation')), inputs: [],
    result: [{ descriptor: f.layer, diffId: f.image.config.rootfs.diff_ids[0] }] };
  const entry = { type: 'registry', attrs: { ref: 'registry.example.test/cache/build:native', 'oci-mediatypes': 'false' } };
  await exportNativeCache(f.context, entry, [node], f.image);
  assert.equal(f.manifests.get('native').mediaType, 'application/vnd.docker.distribution.manifest.list.v2+json');
  const restored = new ImageStore(join(f.root, 'restored'));
  await restored.initialize();
  const context = { ...f.context, images: restored };
  const importer = nativeCacheImporter(context, [entry]);
  const layers = await importer(node);
  assert.equal(layers[0].diffId, node.result[0].diffId);
  assert.equal(await importer({ ...node, digest: digest(Buffer.from('other')) }), undefined);

  const inline = await imageWithInlineCache(f.images, f.image, [{ ...node, inlineResult: node.result }]);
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
