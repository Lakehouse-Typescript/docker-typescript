import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { cacheEntries, ignoreCacheExportError, importRegistryCache, nativeCacheImporter, registryInstructionImporter } from '../dist/daemon/buildkit-cache.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function inlineImporterFor(createRoot) {
  const documents = new Map();
  const blobs = new Map();
  const addDocument = (value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const reference = digest(bytes);
    documents.set(reference, bytes);
    return { mediaType: value?.mediaType ?? 'application/vnd.oci.image.manifest.v1+json', digest: reference, size: bytes.length };
  };
  const root = createRoot(addDocument, blobs);
  const rootDescriptor = addDocument(root);
  const store = {
    async info(reference) {const bytes = documents.get(reference); return bytes ? { size: bytes.length } : undefined;},
    async *read(reference) {const bytes = documents.get(reference); if (bytes) {yield bytes;}},
  };
  const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
    local: () => store, images: { withBlobTransaction: async (callback) => callback(), async hasBlob() {return true;},
      async readBlob(reference) {return blobs.get(reference) ?? Buffer.from('{}');} } };
  return nativeCacheImporter(context, [{ type: 'local', attrs: { src: 'inline', digest: rootDescriptor.digest } }]);
}

function localCacheImportersFor(document, imageConfig = Buffer.from('{}')) {
  const bytes = Buffer.from(JSON.stringify(document));
  const reference = digest(bytes);
  const store = {
    async info(value) {return value === reference ? { size: bytes.length } : undefined;},
    async *read(value) {if (value === reference) {yield bytes;}},
  };
  const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
    local: () => store, images: { withBlobTransaction: async (callback) => callback(), async hasBlob() {return true;},
      async readBlob() {return imageConfig;} } };
  const entry = { type: 'local', attrs: { src: 'cache', digest: reference } };
  return { instructions: registryInstructionImporter(context, [entry]), image: (key) => importRegistryCache(context, [entry], key) };
}

test('BuildKit cache options validate local stores and manifest formats', () => {
  assert.deepEqual(cacheEntries({ exports: [{ type: 'inline' }] }), { imports: [], exports: [{ type: 'inline' }] });
  const local = { type: 'local', attrs: { src: './cache', digest: 'sha256:' + 'a'.repeat(64) } };
  const output = { type: 'local', attrs: { dest: './cache', 'oci-mediatypes': 'False', 'image-manifest': '0' } };
  assert.deepEqual(cacheEntries({ imports: [local], exports: [output] }), { imports: [local], exports: [output] });
  assert.throws(() => cacheEntries({ imports: [{ type: 'local', attrs: { src: './cache' } }] }), /src and digest/);
  assert.throws(() => cacheEntries({ imports: [{ type: 'local' }] }), /source or destination/);
  assert.throws(() => cacheEntries({ imports: [{ type: 'local', attrs: { src: './cache', digest: 'invalid' } }] }));
  assert.throws(() => cacheEntries({ exports: [{ type: 'local', attrs: { dest: './cache',
    'oci-mediatypes': 'false', 'image-manifest': 'true' } }] }), /requires OCI/);
  for (const value of ['true', 'True', 'TRUE', '1', 't', 'T']) {
    assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': value } }), true);
  }
  assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': 'false' } }), false);
  assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': 'invalid' } }), false);
});

test('BuildKit cache options reject unsupported types, attributes, and formats', () => {
  assert.throws(() => cacheEntries({ imports: [{ type: 'gha' }] }), /Unsupported build cache type/);
  assert.throws(() => cacheEntries({ imports: [{ type: 'registry' }] }), /requires a ref/);
  assert.throws(() => cacheEntries({ imports: [{ type: 'registry', attrs: { ref: 'bad@@ref' } }] }));
  assert.throws(() => cacheEntries({ imports: [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache:latest', 'registry.insecure': 'maybe',
  } }] }), /Invalid registry cache boolean/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache:latest', unknown: 'value',
  } }] }), /Unsupported build cache option/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache:latest', mode: 'fast',
  } }] }), /Invalid registry cache mode/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'registry', attrs: {
    ref: 'registry.example.test/cache:latest', 'oci-mediatypes': 'invalid',
  } }] }), /Invalid registry cache boolean/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'inline', attrs: { unknown: 'value' } }] }), /Inline cache/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'local', attrs: { src: 'cache' } }] }), /requires dest/);
});

test('Registry cache importers propagate storage failures and ignore invalid keys', async () => {
  const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
    local: () => ({ async info() {throw new Error('cache store unavailable');} }),
    images: { withBlobTransaction: async (callback) => callback() } };
  const entry = { type: 'local', attrs: { src: 'cache', digest: 'sha256:' + 'a'.repeat(64) } };
  assert.equal(await registryInstructionImporter(context, [entry])('invalid'), undefined);
  await assert.rejects(registryInstructionImporter(context, [entry])('b'.repeat(64)), /cache store unavailable/);
  await assert.rejects(importRegistryCache(context, [entry], 'b'.repeat(64)), /cache store unavailable/);
});

test('Cache importers skip unsupported registry documents and records', async () => {
  const invalid = localCacheImportersFor({ schemaVersion: 1, mediaType: 'application/vnd.oci.image.index.v1+json' });
  await invalid.instructions('b'.repeat(64));
  assert.equal(await invalid.image('b'.repeat(64)), undefined);

  const cacheType = 'application/vnd.buildkit.cacheconfig.v0';
  const descriptor = { mediaType: cacheType, digest: 'sha256:' + 'c'.repeat(64), size: 2 };
  const empty = (config) => localCacheImportersFor({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: descriptor, layers: [] }, Buffer.from(JSON.stringify(config)));
  const unsupported = empty({ dockerTypescript: { version: 2, instructions: [] } });
  await unsupported.instructions('b'.repeat(64));
  assert.equal(await unsupported.image('b'.repeat(64)), undefined);
  const noRecord = empty({ dockerTypescript: { version: 1, instructions: [] } });
  await noRecord.instructions('b'.repeat(64));
});

test('Native cache importer skips a null registry document', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('null', {
    headers: { 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
  }));
  const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
    images: { withBlobTransaction: async (callback) => callback() } };
  const importer = nativeCacheImporter(context, [{ type: 'registry', attrs: { ref: 'registry.example.test/cache:latest' } }]);
  assert.equal(await importer({ digest: digest(Buffer.from('unmatched')), inputs: [] }), undefined);
});

test('Local cache importer validates the manifest record and content size', async () => {
  const key = 'sha256:' + 'a'.repeat(64);
  const node = { digest: 'sha256:' + 'b'.repeat(64), inputs: [] };
  const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const importerFor = (info, chunks, target = key) => {
    const store = {
      async info() {return info;},
      async *read() {for (const chunk of chunks) {yield chunk;}},
    };
    const context = {
      signal: new AbortController().signal,
      insecureRegistries: [],
      auth: async () => undefined,
      local: () => store,
      images: { withBlobTransaction: async (callback) => callback() },
    };
    return nativeCacheImporter(context, [{ type: 'local', attrs: { src: 'fixture', digest: target } }]);
  };

  assert.equal(await importerFor(undefined, [])(node), undefined);
  await assert.rejects(importerFor({ size: 16 * 1024 * 1024 + 1 }, [])(node), { statusCode: 502 });
  await assert.rejects(importerFor({ size: 2 }, [Buffer.from('{}!')])(node), { statusCode: 502 });
  await assert.rejects(importerFor({ size: 3 }, [Buffer.from('{}')])(node), { statusCode: 502 });
  await assert.rejects(importerFor({ size: 2 }, [Buffer.from('{}')], key)(node), { statusCode: 502 });
  assert.equal(await importerFor({ size: 2 }, [Buffer.from('{}')], digest(Buffer.from('{}')))(node), undefined);
});

test('Native cache importer rejects malformed descriptors and unsupported cache layers', async () => {
  const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const node = { digest: 'sha256:' + 'b'.repeat(64), inputs: [] };
  const importerForManifest = (document, images = { withBlobTransaction: async (callback) => callback() }) => {
    const bytes = Buffer.from(JSON.stringify(document));
    const store = { async info() {return { size: bytes.length };}, async *read() {yield bytes;} };
    const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
      local: () => store, images };
    return nativeCacheImporter(context, [{ type: 'local', attrs: { src: 'fixture', digest: digest(bytes) } }]);
  };

  for (const config of ['bad', { mediaType: 'application/vnd.buildkit.cacheconfig.v0' }]) {
    const importer = importerForManifest({ schemaVersion: 2, config, layers: [] });
    await assert.rejects(importer(node), /Invalid registry cache descriptor/);
  }
  const oversized = importerForManifest({ schemaVersion: 2, config: {
    mediaType: 'application/vnd.buildkit.cacheconfig.v0', digest: 'sha256:' + 'a'.repeat(64), size: 48 * 1024 * 1024 + 1,
  }, layers: [] });
  assert.equal(await oversized(node), undefined);

  const layerDigest = 'sha256:' + 'c'.repeat(64);
  const diffId = 'sha256:' + 'd'.repeat(64);
  const configBytes = Buffer.from(JSON.stringify({
    layers: [{ blob: layerDigest, parent: -1, annotations: { mediaType: 'text/plain', size: 0, diffID: diffId } }],
    records: [{ digest: node.digest, layers: [{ layer: 0 }] }],
  }));
  const cacheManifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config: {
    mediaType: 'application/vnd.buildkit.cacheconfig.v0', digest: digest(configBytes), size: configBytes.length,
  }, layers: [{ mediaType: 'text/plain', digest: layerDigest, size: 0 }] }));
  const store = { async info() {return { size: cacheManifest.length };}, async *read() {yield cacheManifest;} };
  const images = { withBlobTransaction: async (callback) => callback(), async hasBlob() {return true;},
    async readBlob() {return configBytes;} };
  const context = { signal: new AbortController().signal, insecureRegistries: [], auth: async () => undefined,
    local: () => store, images };
  await assert.rejects(nativeCacheImporter(context, [{ type: 'local', attrs: {
    src: 'fixture', digest: digest(cacheManifest),
  } }])(node), /Unsupported BuildKit cache layer media type/);
});

test('Inline cache importer validates nested manifests and image metadata', async () => {
  const node = { digest: digest(Buffer.from('unmatched operation')), inputs: [] };
  const run = (createRoot) => inlineImporterFor(createRoot)(node);
  for (const root of [{ schemaVersion: 1 }, { schemaVersion: 2 }]) {
    assert.equal(await run(() => root), undefined);
  }
  assert.equal(await run((addDocument) => ({ schemaVersion: 2, manifests: [
    { mediaType: 'text/plain', digest: 'sha256:' + 'a'.repeat(64), size: 0 },
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: 'sha256:' + 'b'.repeat(64), size: 0,
      annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } },
  ] })), undefined);

  const child = { schemaVersion: 2 };
  await assert.rejects(run((addDocument) => {
    const descriptor = addDocument(child);
    return { schemaVersion: 2, manifests: [{ ...descriptor, size: descriptor.size + 1 }] };
  }), /Invalid inline cache manifest size/);
  assert.equal(await run((addDocument) => ({ schemaVersion: 2, manifests: [addDocument(child)] })), undefined);

  const layer = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: 'sha256:' + 'c'.repeat(64), size: 0 };
  const makeChild = (addDocument, blobs, config, layers = [layer]) => {
    const bytes = Buffer.from(typeof config === 'string' ? config : JSON.stringify(config));
    const configDigest = digest(bytes);
    blobs.set(configDigest, bytes);
    const image = { schemaVersion: 2, config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: bytes.length }, layers };
    return { schemaVersion: 2, manifests: [addDocument(image)] };
  };
  const unsupported = await run((addDocument, blobs) => {
    const bytes = Buffer.from('{}');
    const configDigest = digest(bytes);
    blobs.set(configDigest, bytes);
    const image = { schemaVersion: 2, config: { mediaType: 'text/plain', digest: configDigest, size: bytes.length }, layers: [] };
    return { schemaVersion: 2, manifests: [addDocument(image)] };
  });
  assert.equal(unsupported, undefined);

  const oversized = await run((addDocument) => ({ schemaVersion: 2, manifests: [addDocument({ schemaVersion: 2,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: 'sha256:' + 'd'.repeat(64), size: 16 * 1024 * 1024 + 1 }, layers: [] })] }));
  assert.equal(oversized, undefined);

  assert.equal(await run((addDocument, blobs) => makeChild(addDocument, blobs, 'null', [])), undefined);
  const diffId = 'sha256:' + 'e'.repeat(64);
  assert.equal(await run((addDocument, blobs) => makeChild(addDocument, blobs,
    { rootfs: { diff_ids: [diffId] }, 'moby.buildkit.cache.v0': 'bad!' })), undefined);
  assert.equal(await run((addDocument, blobs) => makeChild(addDocument, blobs,
    { rootfs: { diff_ids: ['invalid'] }, 'moby.buildkit.cache.v0': Buffer.from('[]').toString('base64') })), undefined);
  await assert.rejects(run((addDocument, blobs) => makeChild(addDocument, blobs,
    { rootfs: { diff_ids: [diffId] }, 'moby.buildkit.cache.v0': Buffer.from('not json').toString('base64') })), /Invalid inline cache records/);
  assert.equal(await run((addDocument, blobs) => makeChild(addDocument, blobs,
    { rootfs: { diff_ids: [diffId] }, 'moby.buildkit.cache.v0': Buffer.from('[]').toString('base64') })), undefined);

  const capped = await run((addDocument) => {
    const manifests = [];
    for (let index = 0; index < 256; index += 1) {
      manifests.push(addDocument({ schemaVersion: 2, index }));
    }
    return { schemaVersion: 2, manifests };
  });
  assert.equal(capped, undefined);

  const deep = await run((addDocument) => {
    let child = { schemaVersion: 2 };
    for (let index = 0; index < 34; index += 1) {
      child = { schemaVersion: 2, manifests: [addDocument(child)] };
    }
    return { schemaVersion: 2, manifests: [addDocument(child)] };
  });
  assert.equal(deep, undefined);

  const duplicateChild = await run((addDocument, blobs) => {
    const image = { schemaVersion: 2, config: { mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: digest(Buffer.from('{}')), size: 2 }, layers: [] };
    const childDescriptor = addDocument(image);
    blobs.set(childDescriptor.digest, Buffer.from('{}'));
    return { schemaVersion: 2, manifests: [childDescriptor, childDescriptor] };
  });
  assert.equal(duplicateChild, undefined);
});
