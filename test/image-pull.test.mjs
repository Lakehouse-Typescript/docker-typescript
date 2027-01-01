import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  assertPlatformMatches, layerDiffId, parseImageConfiguration, parseManifestOrIndex,
  parsePlatform, pullImage, selectPlatformManifest, verifyLayerDiffId,
} from '../dist/images/pull.js';
import { ImageStore } from '../dist/images/store.js';
import { completeImageIndex } from '../dist/images/archive.js';

const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';
const tarType = 'application/vnd.oci.image.layer.v1.tar';
const gzipType = tarType + '+gzip';
const statementType = 'application/vnd.in-toto+json';
const platform = { os: 'linux', architecture: 'amd64' };
const reference = 'registry.example.test/team/app';
const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-pull-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(root);
  await store.initialize();
  const documents = new Map();
  const tags = new Map();
  const requests = [];
  const put = (value, mediaType, extra = {}) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    const descriptor = { mediaType, digest: digest(bytes), size: bytes.length, ...extra };
    documents.set(descriptor.digest, { bytes, mediaType });
    return descriptor;
  };
  const raw = Buffer.from('uncompressed layer contents');
  const compressed = put(gzipSync(raw), gzipType);
  const plain = put(Buffer.from('second layer contents'), tarType);
  const config = put({ ...platform, created: '2025-01-01T00:00:00Z',
    config: { Cmd: ['hello'] }, rootfs: { type: 'layers', diff_ids: [digest(raw), plain.digest] } }, configType);
  const manifest = put({ schemaVersion: 2, mediaType: manifestType, config, layers: [compressed, plain] }, manifestType);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'registry.example.test');
    assert.equal(init.method, 'GET');
    requests.push(parsed.pathname);
    if (parsed.pathname === '/v2/team/app/tags/list') {
      return Response.json({ tags: [...tags.keys()] });
    }
    const match = /^\/v2\/team\/app\/(manifests|blobs)\/(.+)$/.exec(parsed.pathname);
    const key = match && decodeURIComponent(match[2]);
    const entry = documents.get(tags.get(key)?.digest ?? key);
    if (!entry) {return new Response('missing', { status: 404 });}
    return new Response(entry.bytes, { headers: {
      'Content-Type': entry.mediaType, 'Docker-Content-Digest': digest(entry.bytes),
    } });
  });
  return { store, put, tags, requests, raw, compressed, plain, config, manifest };
}

test('Pulls nested indexes, keeps matching attestations and reuses stored layers', async (t) => {
  const f = await fixture(t);
  const inlineConfig = f.put({}, configType, { data: 'e30=' });
  const statementBytes = Buffer.from(JSON.stringify({ predicateType: 'provenance' }));
  const statement = f.put(statementBytes, statementType, { data: statementBytes.toString('base64') });
  const attestation = f.put({ schemaVersion: 2, mediaType: manifestType, config: inlineConfig, layers: [statement] }, manifestType, {
    annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': f.manifest.digest },
  });
  const inner = f.put({ schemaVersion: 2, mediaType: indexType,
    manifests: [{ ...f.manifest, platform }, attestation] }, indexType);
  const outer = f.put({ schemaVersion: 2, mediaType: indexType, manifests: [inner, attestation] }, indexType);
  f.tags.set('latest', outer);
  const events = [];
  const [image] = await pullImage(f.store, reference + ':latest', {
    platform: 'linux/x86_64', onProgress: async (event) => {events.push(event);},
  });
  assert.equal(image.indexDigest, outer.digest);
  assert.equal(image.manifestDigest, f.manifest.digest);
  assert.deepEqual(image.platform, platform);
  assert.deepEqual(image.attestationManifests, [attestation]);
  assert.deepEqual(image.attestationBlobs, [inlineConfig, statement]);
  assert.deepEqual(image.repoTags, [reference + ':latest']);
  assert.ok(events.some((event) => event.progressDetail?.current > 0));
  assert.ok(events.some((event) => event.status === 'Pull complete'));
  assert.equal(f.requests.filter((path) => path.includes('/blobs/')).length, 3);
  assert.equal(await layerDiffId(f.store, f.compressed), digest(f.raw));
  assert.equal(await layerDiffId(f.store, f.plain), f.plain.digest);

  const before = f.requests.length;
  const repeated = [];
  await pullImage(f.store, reference + ':latest', { platform: 'linux/amd64', onProgress: (event) => {repeated.push(event);} });
  assert.ok(f.requests.slice(before).every((path) => !path.includes('/blobs/')));
  assert.deepEqual(repeated.map((event) => event.status), ['Pulling from ' + reference, 'Digest: ' + outer.digest,
    'Status: Image is up to date for ' + reference + ':latest']);
  await f.store.garbageCollectBlobs();
  assert.ok(await f.store.hasBlob(inner.digest, inner.size), 'nested index must survive collection');
  const complete = await completeImageIndex(f.store, outer.digest, new Set([f.manifest.digest]));
  assert.ok(complete?.members.has(inner.digest));
  await assert.rejects(verifyLayerDiffId(f.store, f.plain, 'sha256:' + '0'.repeat(64)), /does not match/);
  await assert.rejects(verifyLayerDiffId(f.store, f.plain, 'invalid'), /invalid layer diff ID/);
  await assert.rejects(layerDiffId(f.store, { ...f.plain, digest: 'sha256:' + 'f'.repeat(64) }),
    (error) => error.statusCode === 502 && error.cause?.code === 'ENOENT');
});

test('Pulls all tags in order and supports digest-only references', async (t) => {
  const f = await fixture(t);
  f.tags.set('z', f.manifest);
  f.tags.set('a', f.manifest);
  const images = await pullImage(f.store, reference, { platform: 'linux/amd64' });
  assert.equal(images.length, 2);
  assert.deepEqual(images[0].repoTags, [reference + ':a']);
  assert.deepEqual(images[1].repoTags, [reference + ':a', reference + ':z']);
  const [byDigest] = await pullImage(f.store, reference + '@' + f.manifest.digest, { platform: 'linux/amd64' });
  assert.ok(byDigest.repoDigests.includes(reference + '@' + f.manifest.digest));
  const [override] = await pullImage(f.store, reference, { tag: 'a', platform: 'linux/amd64' });
  assert.ok(override.repoTags.includes(reference + ':a'));
});

test('Selects and pulls equivalent platform variants', async (t) => {
  const f = await fixture(t);
  const config = f.put({ os: 'linux', architecture: 'arm64', rootfs: { type: 'layers', diff_ids: [] } }, configType);
  const manifest = f.put({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType);
  const index = f.put({ schemaVersion: 2, mediaType: indexType, manifests: [
    { ...f.manifest, platform: { os: 'linux', architecture: 'arm64', variant: 'v9' } },
    { ...manifest, platform: { os: 'linux', architecture: 'aarch64', variant: 'v8' } },
  ] }, indexType);
  f.tags.set('arm', index);
  const [image] = await pullImage(f.store, reference + ':arm', { platform: 'linux/aarch64/v8.0' });
  assert.equal(image.manifestDigest, manifest.digest);
  assert.equal((await f.store.find(reference + ':arm', 'linux/arm64/8')).id, image.id);
  await assert.rejects(pullImage(f.store, reference + ':arm', { platform: 'linux/arm64/v10' }), /No matching manifest/);
  assert.deepEqual(parsePlatform('linux/armhf'), { os: 'linux', architecture: 'arm', variant: 'v7' });
  assert.deepEqual(parsePlatform('linux/armel'), { os: 'linux', architecture: 'arm', variant: 'v6' });
  assert.doesNotThrow(() => assertPlatformMatches({ os: 'darwin', architecture: 'amd64' },
    { os: 'macos', architecture: 'x86_64', variant: 'v1' }, 'example'));
});

test('Reports missing tags, platforms, invalid descriptors and layer differences', async (t) => {
  const f = await fixture(t);
  await assert.rejects(pullImage(f.store, reference), /No tags found/);
  const index = f.put({ schemaVersion: 2, mediaType: indexType,
    manifests: [{ ...f.manifest, platform: { os: 'linux', architecture: 'arm64' } }] }, indexType);
  f.tags.set('wrong-platform', index);
  await assert.rejects(pullImage(f.store, reference + ':wrong-platform', { platform: 'linux/amd64' }), /No matching manifest/);
  const badSize = f.put({ schemaVersion: 2, mediaType: indexType,
    manifests: [{ ...f.manifest, size: f.manifest.size + 1, platform }] }, indexType);
  f.tags.set('bad-size', badSize);
  await assert.rejects(pullImage(f.store, reference + ':bad-size', { platform: 'linux/amd64' }), /unexpected size/);
  const wrongConfig = f.put({ ...platform, rootfs: { type: 'layers', diff_ids: [] } }, configType);
  const wrongCount = f.put({ schemaVersion: 2, mediaType: manifestType, config: wrongConfig, layers: [f.plain] }, manifestType);
  f.tags.set('bad-count', wrongCount);
  await assert.rejects(pullImage(f.store, reference + ':bad-count', { platform: 'linux/amd64' }), /layer count/);
  const wrongDiffConfig = f.put({ ...platform, rootfs: { type: 'layers', diff_ids: ['sha256:' + '0'.repeat(64)] } }, configType);
  const wrongDiff = f.put({ schemaVersion: 2, mediaType: manifestType, config: wrongDiffConfig, layers: [f.plain] }, manifestType);
  f.tags.set('bad-diff', wrongDiff);
  await assert.rejects(pullImage(f.store, reference + ':bad-diff', { platform: 'linux/amd64' }), /does not match/);
  f.tags.set('manifest', f.manifest);
  await assert.rejects(pullImage(f.store, reference + ':manifest', { platform: 'linux/arm64' }), /does not provide platform/);
});

test('Image attestations validate descriptors, enforce statement limits and fetch missing blobs', async (t) => {
  const f = await fixture(t);
  const addIndex = (tag, descriptors) => {
    const index = f.put({ schemaVersion: 2, mediaType: indexType,
      manifests: [{ ...f.manifest, platform }, ...descriptors] }, indexType);
    f.tags.set(tag, index);
  };
  const attestation = (value) => f.put(value, manifestType, {
    annotations: {
      'vnd.docker.reference.type': 'attestation-manifest',
      'vnd.docker.reference.digest': f.manifest.digest,
    },
  });

  const wrongSize = attestation({ schemaVersion: 2, mediaType: manifestType, config: f.config, layers: [] });
  addIndex('wrong-attestation-size', [{ ...wrongSize, size: wrongSize.size + 1 }]);
  await assert.rejects(pullImage(f.store, reference + ':wrong-attestation-size', { platform: 'linux/amd64' }),
    /attestation manifest with an unexpected size/);

  const nestedIndex = attestation({ schemaVersion: 2, mediaType: indexType, manifests: [] });
  addIndex('index-attestation', [nestedIndex]);
  await assert.rejects(pullImage(f.store, reference + ':index-attestation', { platform: 'linux/amd64' }),
    /Attestation descriptor must reference an image manifest/);

  const oversized = attestation({ schemaVersion: 2, mediaType: manifestType, config: f.config,
    layers: [{ mediaType: statementType, digest: 'sha256:' + 'a'.repeat(64), size: 80 * 1024 * 1024 + 1 }] });
  addIndex('oversized-attestation', [oversized]);
  await assert.rejects(pullImage(f.store, reference + ':oversized-attestation', { platform: 'linux/amd64' }),
    /exceeds the 80 MiB size limit/);

  const invalidInline = attestation({ schemaVersion: 2, mediaType: manifestType,
    config: { mediaType: configType, digest: 'sha256:' + 'b'.repeat(64), size: 100, data: 'eA==' }, layers: [] });
  addIndex('invalid-inline-attestation', [invalidInline]);
  await assert.rejects(pullImage(f.store, reference + ':invalid-inline-attestation', { platform: 'linux/amd64' }),
    /Inline image descriptor data does not match its declared size/);

  const statementBytes = Buffer.from('{"predicateType":"provenance"}');
  const statement = f.put(statementBytes, statementType);
  const fetched = attestation({ schemaVersion: 2, mediaType: manifestType, config: f.config, layers: [statement] });
  addIndex('fetched-attestation', [fetched]);
  const [image] = await pullImage(f.store, reference + ':fetched-attestation', { platform: 'linux/amd64' });
  assert.deepEqual(image.attestationBlobs, [f.config, statement]);
  assert.ok(f.requests.some((path) => decodeURIComponent(path).endsWith('/blobs/' + statement.digest)));
});

test('Parses OCI documents and platform aliases with useful errors', () => {
  const descriptor = { mediaType: tarType, digest: 'sha256:' + '1'.repeat(64), size: 10,
    urls: ['https://example.test/layer'], data: 'eA==', artifactType: 'application/example',
    platform: { os: 'Linux', architecture: 'aarch64', variant: 'v8', 'os.version': '1', 'os.features': ['a'] },
    annotations: { example: 'value' } };
  const parsed = parseManifestOrIndex({ schemaVersion: 2, manifests: [descriptor], annotations: { key: 'value' } }, indexType);
  assert.deepEqual(parsed.manifests[0].platform, { os: 'linux', architecture: 'arm64', variant: 'v8', osVersion: '1', osFeatures: ['a'] });
  assert.equal(selectPlatformManifest(parsed, parsePlatform('linux/aarch64/v8'), 'example').digest, descriptor.digest);
  assert.deepEqual(parsePlatform('linux/x86_64'), platform);
  assert.deepEqual(parsePlatform('linux/i686'), { os: 'linux', architecture: '386' });
  assert.deepEqual(parsePlatform('linux'), { os: 'linux', architecture: platform.architecture });
  assert.deepEqual(parsePlatform('arm64'), { os: 'linux', architecture: 'arm64' });
  assert.deepEqual(parsePlatform('armhf'), { os: 'linux', architecture: 'arm', variant: 'v7' });
  assert.deepEqual(parsePlatform('linux/arm64/v8'), { os: 'linux', architecture: 'arm64', variant: 'v8' });
  for (const [value, message] of [['nonsense', '"nonsense": unknown operating system or architecture: invalid argument'],
    ['linux/amd64/v1/x', '"linux/amd64/v1/x": cannot parse platform specifier: invalid argument'],
    ['linux/am*', '"linux/am*": wildcards not yet supported: invalid argument'],
    ['linux/', '"" is an invalid component of "linux/": platform specifier component must match "^[A-Za-z0-9_.-]+$": invalid argument']]) {
    assert.throws(() => parsePlatform(value), { statusCode: 400, message });
  }
  assert.throws(() => assertPlatformMatches(platform, { ...platform, variant: 'v2' }, 'example'), /does not provide platform/);
  assert.throws(() => selectPlatformManifest(parsed, platform, 'example'), /No matching manifest/);
  for (const [value, error] of [
    [null, /not a JSON object/], [{ schemaVersion: 1 }, /schema version/],
    [{ schemaVersion: 2, mediaType: 'application/unknown' }, /media type/],
    [{ schemaVersion: 2, mediaType: manifestType }, /invalid image manifest/],
    [{ schemaVersion: 2, mediaType: indexType, manifests: [null] }, /invalid descriptor/],
    [{ schemaVersion: 2, mediaType: indexType, manifests: [{ ...descriptor, size: -1 }] }, /missing/],
  ]) {assert.throws(() => parseManifestOrIndex(value, manifestType), error);}
  for (const [value, error] of [
    ['{', /invalid JSON/], ['[]', /JSON object/], ['{}', /operating system or architecture/],
    ['{"os":"linux","architecture":"amd64","rootfs":{"diff_ids":[1]}}', /invalid layer digest/],
  ]) {assert.throws(() => parseImageConfiguration(Buffer.from(value)), error);}
  const config = parseImageConfiguration(Buffer.from(JSON.stringify({
    os: 'Linux', architecture: 'x64', variant: 'v1', 'os.version': '1', author: 'author', created: 'today',
    history: [{ created: 'today', created_by: 'RUN', author: 'author', comment: 'note', empty_layer: true }, null],
  })));
  assert.equal(config.architecture, 'amd64');
  assert.deepEqual(config.history, [{ created: 'today', created_by: 'RUN', author: 'author', comment: 'note', empty_layer: true }]);
});

test('A missing zstd executable returns a layer verification error', async (t) => {
  const empty = await mkdtemp(join(tmpdir(), 'docker-ts-no-zstd-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const previous = process.env.PATH;
  process.env.PATH = empty;
  try {
    await assert.rejects(layerDiffId({ blobPath: () => join(empty, 'blob') },
      { mediaType: 'application/vnd.oci.image.layer.v1.tar+zstd', digest: 'layer' }),
    (error) => error.statusCode === 502 && error.cause.code === 'ENOENT');
  } finally {process.env.PATH = previous;}
});
