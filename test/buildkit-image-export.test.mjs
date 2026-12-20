import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import test from 'node:test';
import { importPreparedBuildImage, prepareBuildImageExport } from '../dist/daemon/buildkit-image-export.js';
import { saveFilesystemImage, saveLayeredBuildImage } from '../dist/images/create.js';
import { imageForEpoch, imageForExport, layerForExport, parseImageExportOptions } from '../dist/images/export-compression.js';
import { loadImageArchive } from '../dist/images/archive.js';
import { ImageStore } from '../dist/images/store.js';

const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const blob = (directory, digest) => join(directory, 'blobs', ...digest.split(':'));
const signal = new AbortController().signal;

async function fixture(root) {
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const fs = join(root, 'rootfs');
  await mkdir(fs);
  await writeFile(join(fs, 'large'), Buffer.alloc(5 * 1024 * 1024 + 17, 0x61));
  await writeFile(join(fs, 'hello'), 'hello world');
  await symlink('hello', join(fs, 'link'));
  const image = await saveFilesystemImage(store, { rootfsPath: fs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['example:source'], history: [], createdBy: 'test' });
  return { store, image };
}

async function readOutput(output) {
  const index = JSON.parse(await readFile(join(output.directory, 'index.json')));
  const manifest = JSON.parse(await readFile(blob(output.directory, output.digest)));
  const config = JSON.parse(await readFile(blob(output.directory, output.configDigest)));
  return { index, manifest, config };
}

test('BuildKit exports gzip, uncompressed and zstd layers with matching digests', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-export-'));
  try {
    const { store, image } = await fixture(root);
    for (const compression of ['gzip', 'uncompressed', 'zstd']) {
      await t.test(compression, { skip: compression === 'zstd' && spawnSync('zstd', ['--version']).status !== 0 }, async () => {
      const output = await prepareBuildImageExport(store, [image], 'oci',
        { compression, 'force-compression': 'true', name: 'example:export' }, signal);
      try {
        const { index, manifest, config } = await readOutput(output);
        assert.equal(index.manifests[0].digest, output.digest);
        assert.equal(index.manifests[0].annotations['org.opencontainers.image.ref.name'], 'example:export');
        assert.equal(hash(await readFile(blob(output.directory, output.digest))), output.digest);
        const layer = manifest.layers[0];
        const bytes = await readFile(blob(output.directory, layer.digest));
        assert.equal(hash(bytes), layer.digest);
        const raw = compression === 'gzip' ? gunzipSync(bytes) : compression === 'zstd'
          ? execFileSync('zstd', ['-q', '-d', '-c'], { input: bytes, maxBuffer: 16 * 1024 * 1024 }) : bytes;
        assert.equal(hash(raw), config.rootfs.diff_ids[0]);
        assert.equal(layer.mediaType, 'application/vnd.oci.image.layer.v1.tar' + (compression === 'uncompressed' ? '' : '+' + compression));
        const tar = join(root, compression + '.tar');
        execFileSync('tar', ['-cf', tar, '-C', output.directory, ...output.paths]);
        const restored = new ImageStore(join(root, 'restored-' + compression));
        await restored.initialize();
        assert.equal((await loadImageArchive(restored, createReadStream(tar))).length, 1);
      } finally {await output.cleanup();}
      });
    }
    assert.equal((await store.find('example:source')).manifestDigest, image.manifestDigest);
  } finally {await rm(root, { recursive: true, force: true });}
});

test('BuildKit eStargz exports seekable chunks and updates the config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-estargz-'));
  try {
    const { store, image } = await fixture(root);
    const output = await prepareBuildImageExport(store, [image], 'oci', { compression: 'estargz', 'force-compression': 'true' }, signal);
    try {
      const { manifest, config } = await readOutput(output);
      const layer = manifest.layers[0];
      const bytes = await readFile(blob(output.directory, layer.digest));
      const raw = gunzipSync(bytes);
      assert.equal(hash(raw), config.rootfs.diff_ids[0]);
      assert.notEqual(output.configDigest, image.configDigest);
      const footer = bytes.subarray(-51);
      assert.equal(footer.subarray(12, 14).toString(), 'SG');
      assert.equal(footer.subarray(32, 38).toString(), 'STARGZ');
      const tocOffset = parseInt(footer.subarray(16, 32).toString(), 16);
      const tocTar = gunzipSync(bytes.subarray(tocOffset, -51));
      const tocJson = execFileSync('tar', ['-xOf', '-', 'stargz.index.json'], { input: tocTar });
      assert.equal(hash(tocJson), layer.annotations['containerd.io/snapshot/stargz/toc.digest']);
      assert.equal(String(raw.length), layer.annotations['io.containers.estargz.uncompressed-size']);
      const toc = JSON.parse(tocJson);
      assert.equal(toc.version, 1);
      const large = toc.entries.find((entry) => entry.name.replace(/^\.\//, '') === 'large' && entry.type === 'reg');
      const chunk = toc.entries.find((entry) => entry.name.replace(/^\.\//, '') === 'large' && entry.type === 'chunk');
      assert.ok(large && chunk);
      assert.equal(large.digest, hash(Buffer.alloc(5 * 1024 * 1024 + 17, 0x61)));
      assert.equal(hash(gunzipSync(bytes.subarray(large.offset, chunk.offset))), large.chunkDigest);
      assert.equal(chunk.chunkOffset, 4 * 1024 * 1024);
      assert.equal(toc.entries.find((entry) => entry.name.replace(/^\.\//, '') === 'link').linkName, 'hello');
      const tar = join(root, 'export.tar');
      execFileSync('tar', ['-cf', tar, '-C', output.directory, ...output.paths]);
      const restored = new ImageStore(join(root, 'restored'));
      await restored.initialize();
      assert.equal((await loadImageArchive(restored, createReadStream(tar))).length, 1);
      const imported = (await restored.list())[0];
      const converted = await imageForExport(restored, imported, parseImageExportOptions({
        compression: 'gzip', 'force-compression': 'true',
      }, true), signal);
      const plain = gunzipSync(await readFile(restored.blobPath(converted.manifest.layers[0].digest)));
      assert.equal(hash(plain), image.config.rootfs.diff_ids[0]);
      assert.equal(converted.config.rootfs.diff_ids[0], hash(plain));
      assert.equal(converted.manifest.layers[0].annotations?.['containerd.io/snapshot/stargz/toc.digest'], undefined);
    } finally {await output.cleanup();}
  } finally {await rm(root, { recursive: true, force: true });}
});

test('Export converts seekable layers back to ordinary gzip and tar', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-layer-conversion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { store, image } = await fixture(root);
  const original = image.manifest.layers[0];
  const diffId = image.config.rootfs.diff_ids[0];
  const options = (compression) => ({ compression, force: true, ociMediaTypes: true });
  const seekable = await layerForExport(store, original, diffId, options('estargz'), false, signal);
  assert.ok(seekable.descriptor.annotations['containerd.io/snapshot/stargz/toc.digest']);
  const detected = await layerForExport(store, { ...seekable.descriptor, annotations: undefined }, seekable.diffId,
    options('uncompressed'), false, signal);
  assert.equal(detected.descriptor.mediaType, 'application/vnd.oci.image.layer.v1.tar');
  for (const compression of ['gzip', 'uncompressed']) {
    const converted = await layerForExport(store, seekable.descriptor, seekable.diffId, options(compression), false, signal);
    const bytes = await store.readBlob(converted.descriptor.digest, 16 * 1024 * 1024);
    const raw = compression === 'gzip' ? gunzipSync(bytes) : bytes;
    assert.equal(hash(raw), diffId);
    assert.equal(converted.diffId, diffId);
    assert.equal(converted.descriptor.annotations?.['containerd.io/snapshot/stargz/toc.digest'], undefined);
  }
  for (const bytes of [Buffer.alloc(10), Buffer.alloc(51)]) {
    const digest = hash(bytes);
    await store.putBlobBuffer(digest, bytes);
    const invalid = { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest, size: bytes.length,
      annotations: { 'containerd.io/snapshot/stargz/toc.digest': digest } };
    await assert.rejects(layerForExport(store, invalid, diffId, options('uncompressed')), /Invalid eStargz footer/);
  }
  const invalidOffset = Buffer.alloc(51);
  invalidOffset[0] = 31;
  invalidOffset[1] = 139;
  invalidOffset[3] = 4;
  invalidOffset.write('SG', 12);
  invalidOffset.write('0000000000000000', 16);
  invalidOffset.write('STARGZ', 32);
  const invalidOffsetDigest = hash(invalidOffset);
  await store.putBlobBuffer(invalidOffsetDigest, invalidOffset);
  await assert.rejects(layerForExport(store, {
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: invalidOffsetDigest, size: invalidOffset.length,
    annotations: { 'containerd.io/snapshot/stargz/toc.digest': invalidOffsetDigest },
  }, diffId, options('uncompressed')), /Invalid eStargz TOC offset/);
  await assert.rejects(layerForExport(store, { ...original, mediaType: 'application/example' }, diffId,
    options('gzip')), /Unsupported image layer media type/);
  const incomplete = { ...image, config: { ...image.config, rootfs: { type: 'layers', diff_ids: [] } } };
  await assert.rejects(imageForExport(store, incomplete, options('gzip')), /inconsistent filesystem layers/);
  await assert.rejects(imageForEpoch(store, incomplete, {
    'source-date-epoch': '1000', 'rewrite-timestamp': 'true',
  }), /inconsistent filesystem layers/);
});

test('Layer export handles ordinary gzip, codec failures and missing base images', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-export-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { store, image } = await fixture(root);
  const original = image.manifest.layers[0];
  const diffId = image.config.rootfs.diff_ids[0];
  const options = (compression, force = true) => ({ compression, force, ociMediaTypes: true });
  const compressed = gzipSync(await store.readBlob(original.digest));
  const compressedDigest = hash(compressed);
  await store.putBlobBuffer(compressedDigest, compressed);
  const gzipLayer = { ...original, digest: compressedDigest, size: compressed.length,
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', annotations: undefined };
  const converted = await layerForExport(store, gzipLayer, diffId, options('uncompressed'), false, signal);
  assert.equal(converted.diffId, diffId);
  const preserved = await layerForExport(store, gzipLayer, diffId, options('gzip', false), false, signal);
  assert.equal(preserved.descriptor.digest, gzipLayer.digest);

  const invalidGzip = Buffer.from('not a gzip stream');
  const invalidGzipDigest = hash(invalidGzip);
  await store.putBlobBuffer(invalidGzipDigest, invalidGzip);
  await assert.rejects(layerForExport(store, { ...gzipLayer, digest: invalidGzipDigest, size: invalidGzip.length },
    diffId, options('uncompressed'), false, signal));

  const bin = join(root, 'bin');
  await mkdir(bin);
  const zstd = join(bin, 'zstd');
  await writeFile(zstd, '#!/bin/sh\ncat >/dev/null\nprintf "zstd rejected by fixture\\n" >&2\nexit 23\n');
  await chmod(zstd, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    const zstdBytes = Buffer.from('fixture zstd bytes');
    const zstdDigest = hash(zstdBytes);
    await store.putBlobBuffer(zstdDigest, zstdBytes);
    await assert.rejects(layerForExport(store, { ...gzipLayer, digest: zstdDigest, size: zstdBytes.length,
      mediaType: 'application/vnd.oci.image.layer.v1.tar+zstd' }, diffId, options('uncompressed'), false, signal),
    /zstd decoding failed: zstd rejected by fixture/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }

  const orphan = { ...image, parentId: 'missing-parent' };
  const parentless = await imageForExport(store, orphan, options('uncompressed', false), signal);
  assert.equal(parentless.manifest.layers.length, image.manifest.layers.length);
  const find = store.find.bind(store);
  store.find = async () => {throw new Error('parent lookup failed');};
  try {
    await assert.rejects(imageForExport(store, orphan, options('uncompressed', false), signal), /parent lookup failed/);
  } finally {
    store.find = find;
  }
});

test('Docker archives contain uncompressed legacy layers and validate options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-docker-export-'));
  try {
    const { store, image } = await fixture(root);
    const output = await prepareBuildImageExport(store, [image], 'docker', { name: 'example:out' }, signal);
    try {
      const manifest = JSON.parse(await readFile(join(output.directory, 'manifest.json')))[0];
      const config = JSON.parse(await readFile(join(output.directory, manifest.Config)));
      assert.deepEqual(manifest.RepoTags, ['example:out']);
      assert.equal(hash(await readFile(join(output.directory, manifest.Layers[0]))), config.rootfs.diff_ids[0]);
    } finally {await output.cleanup();}
    assert.throws(() => parseImageExportOptions({ compression: 'estargz' }, false), /OCI media types/);
    assert.throws(() => parseImageExportOptions({ 'force-compression': 'yes' }, true), /Invalid/);
    assert.throws(() => parseImageExportOptions({ 'compression-level': '10' }, true), /Invalid/);
    assert.equal(parseImageExportOptions({ 'force-compression': '' }, true).force, true);
    await assert.rejects(prepareBuildImageExport(store, [], 'oci', {}, signal), /no platforms/);
    await assert.rejects(prepareBuildImageExport(store, [image, image], 'docker', {}, signal), /multiple platforms/);
    await assert.rejects(prepareBuildImageExport(store, [image], 'oci', { 'annotation-unknown.example': 'value' }, signal),
      /Unrecognized annotation type/);
  } finally {await rm(root, { recursive: true, force: true });}
});

test('BuildKit image imports stop the archive process when the solve is cancelled', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-export-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const directory = join(root, 'archive');
  await mkdir(directory);
  await writeFile(join(directory, 'manifest.json'), '[]');
  await assert.rejects(importPreparedBuildImage(store, { directory, paths: ['manifest.json'] },
    AbortSignal.abort(new Error('solve cancelled'))), { name: 'AbortError' });
});

test('Multi-platform OCI exports bind attestations to the converted manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-multi-export-'));
  try {
    const { store, image } = await fixture(root);
    const arm = await saveFilesystemImage(store, { rootfsPath: join(root, 'rootfs'),
      platform: { os: 'linux', architecture: 'arm64' }, config: {}, tags: [], history: [], createdBy: 'test' });
    const { newProvenance, provenanceOptions } = await import('../dist/daemon/buildkit-provenance.js');
    const options = provenanceOptions({ 'attest:provenance': 'mode=min' });
    const records = [image, arm].map(() => ({ provenance: newProvenance(options, {}, 'FROM scratch') }));
    const output = await prepareBuildImageExport(store, [image, arm], 'oci', {
      compression: 'estargz', 'force-compression': 'true', name: 'example:multi',
      'annotation.test.key': 'all', 'annotation-manifest[linux/arm64].test.key': 'arm',
      'annotation-index.test.index': 'index',
    }, signal, records, true);
    try {
      const index = JSON.parse(await readFile(blob(output.directory, output.digest)));
      assert.equal(index.annotations['test.index'], 'index');
      const images = index.manifests.filter((entry) => entry.platform.architecture !== 'unknown');
      const attestations = index.manifests.filter((entry) => entry.platform.architecture === 'unknown');
      assert.equal(images.length, 2);
      assert.equal(attestations.length, 2);
      for (const image of images) {
        const manifest = JSON.parse(await readFile(blob(output.directory, image.digest)));
        assert.equal(manifest.annotations['test.key'], image.platform.architecture === 'arm64' ? 'arm' : 'all');
        const attestation = attestations.find((entry) => entry.annotations['vnd.docker.reference.digest'] === image.digest);
        assert.ok(attestation);
        const attestationManifest = JSON.parse(await readFile(blob(output.directory, attestation.digest)));
        const statement = JSON.parse(await readFile(blob(output.directory, attestationManifest.layers[0].digest)));
        assert.equal(statement.subject[0].digest.sha256, image.digest.slice(7));
      }
      assert.equal(output.descriptor.digest, output.digest);
      const loaded = await importPreparedBuildImage(store, output, signal);
      assert.equal(loaded.indexDigest, output.digest);
      assert.equal((await store.find('example:multi', 'linux/arm64')).platform.architecture, 'arm64');
      assert.equal((await store.find('example:source')).manifestDigest, image.manifestDigest);
    } finally {await output.cleanup();}
  } finally {await rm(root, { recursive: true, force: true });}
});

test('BuildKit source dates clamp image history and optionally layer timestamps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-epoch-'));
  try {
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    const fs = join(root, 'rootfs');
    await mkdir(fs);
    await writeFile(join(fs, 'older'), 'old');
    await writeFile(join(fs, 'newer'), 'new');
    await utimes(join(fs, 'older'), 100, 100);
    await utimes(join(fs, 'newer'), 2000, 2000);
    const image = await saveFilesystemImage(store, { rootfsPath: fs, platform: { os: 'linux', architecture: 'amd64' },
      config: {}, tags: [], history: [], createdBy: 'test' });
    for (const rewrite of [false, true]) {
      const output = await prepareBuildImageExport(store, [image], 'oci', {
        'source-date-epoch': '1000', 'rewrite-timestamp': String(rewrite), compression: 'uncompressed', 'force-compression': 'true',
      }, signal);
      try {
        const { manifest, config } = await readOutput(output);
        assert.equal(config.created, new Date(1000 * 1000).toISOString());
        assert.equal(config.history.at(-1).created, config.created);
        const layer = await readFile(blob(output.directory, manifest.layers[0].digest));
        assert.equal(hash(layer), config.rootfs.diff_ids[0]);
        assert.equal(config.rootfs.diff_ids[0] === image.config.rootfs.diff_ids[0], !rewrite);
        const extracted = join(root, 'extracted-' + rewrite);
        await mkdir(extracted);
        execFileSync('tar', ['-xf', '-', '-C', extracted], { input: layer });
        assert.equal(Math.round((await stat(join(extracted, 'older'))).mtimeMs / 1000), 100);
        assert.equal(Math.round((await stat(join(extracted, 'newer'))).mtimeMs / 1000), rewrite ? 1000 : 2000);
      } finally {await output.cleanup();}
    }
    await assert.rejects(prepareBuildImageExport(store, [image], 'oci', { 'source-date-epoch': 'oops' }, signal), /source-date-epoch/);
    const missingTimestamps = { ...image, config: { ...image.config, created: undefined, history: [{ created_by: 'missing time' }] } };
    const clamped = await imageForEpoch(store, missingTimestamps, { 'source-date-epoch': '0' }, signal);
    assert.equal(clamped.config.created, new Date(0).toISOString());
    assert.equal(clamped.config.history[0].created, new Date(0).toISOString());
    await assert.rejects(imageForEpoch(store, image, { 'source-date-epoch': String(Number.MAX_SAFE_INTEGER) }, signal),
      /Invalid source-date-epoch/);
  } finally {await rm(root, { recursive: true, force: true });}
});

test('BuildKit retains base layer compression unless forced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-base-compression-'));
  try {
    const { store, image } = await fixture(root);
    const derived = await saveLayeredBuildImage(store, { base: image, emptyRoot: join(root, 'rootfs'), layers: [],
      platform: image.platform, config: {}, tags: [] });
    for (const force of [false, true]) {
      const converted = await imageForExport(store, derived, parseImageExportOptions({
        compression: 'gzip', 'force-compression': String(force),
      }, true), signal);
      assert.equal(converted.manifest.layers[0].mediaType, 'application/vnd.oci.image.layer.v1.tar' + (force ? '+gzip' : ''));
      assert.equal(converted.config.rootfs.diff_ids[0], image.config.rootfs.diff_ids[0]);
    }
  } finally {await rm(root, { recursive: true, force: true });}
});

test('Source dates preserve base layers and rewrite new or seekable layers once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-epoch-layers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const baseRoot = join(root, 'base');
  const upper = join(root, 'upper');
  await mkdir(baseRoot);
  await writeFile(join(baseRoot, 'base'), 'base');
  await utimes(join(baseRoot, 'base'), 2000, 2000);
  const base = await saveFilesystemImage(store, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [], history: [], createdBy: 'base' });
  await cp(baseRoot, upper, { recursive: true, preserveTimestamps: true });
  await writeFile(join(upper, 'new'), 'new');
  await utimes(join(upper, 'new'), 2000, 2000);
  const derived = await saveLayeredBuildImage(store, { base, emptyRoot: baseRoot,
    layers: [{ rootfs: upper, createdBy: 'copy' }], platform: base.platform, config: {}, tags: [] });
  const attrs = { 'source-date-epoch': '1000', 'rewrite-timestamp': 'true' };
  const rewritten = await imageForEpoch(store, derived, attrs, signal);
  assert.deepEqual(rewritten.manifest.layers[0], base.manifest.layers[0]);
  assert.deepEqual(rewritten.config.history[0], base.config.history[0]);
  assert.equal(rewritten.config.history.at(-1).created, new Date(1000000).toISOString());
  assert.equal(rewritten.manifest.layers[1].annotations['buildkit/rewritten-timestamp'], '1000');
  assert.equal(rewritten.config.rootfs.diff_ids[1], hash(await store.readBlob(rewritten.manifest.layers[1].digest)));
  const repeated = await imageForEpoch(store, rewritten, attrs, signal);
  assert.deepEqual(repeated.manifest.layers, rewritten.manifest.layers);

  const seekable = await imageForExport(store, derived, parseImageExportOptions({
    compression: 'estargz', 'force-compression': 'true',
  }, true), signal);
  const converted = await imageForEpoch(store, { ...seekable, parentId: undefined }, attrs, signal);
  for (const [index, layer] of converted.manifest.layers.entries()) {
    assert.equal(layer.mediaType, 'application/vnd.oci.image.layer.v1.tar');
    assert.equal(layer.annotations['containerd.io/snapshot/stargz/toc.digest'], undefined);
    assert.equal(hash(await store.readBlob(layer.digest)), converted.config.rootfs.diff_ids[index]);
  }
  await assert.rejects(imageForEpoch(store, derived, { ...attrs, 'rewrite-timestamp': 'invalid' }), /rewrite-timestamp/);
});

test('Blob collection allows nested export transactions to finish', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-blob-transaction-'));
  try {
    const store = new ImageStore(join(root, 'store'));
    await store.initialize();
    let enter;
    let resume;
    const entered = new Promise((resolve) => {enter = resolve;});
    const gate = new Promise((resolve) => {resume = resolve;});
    const transaction = store.withBlobTransaction(async () => {
      enter();
      await gate;
      return store.withBlobTransaction(async () => 'finished');
    });
    await entered;
    const collection = store.garbageCollectBlobs();
    await Promise.resolve();
    resume();
    assert.equal(await transaction, 'finished');
    await collection;
  } finally {await rm(root, { recursive: true, force: true });}
});

test('Converted image exports can be loaded while preserving source tags', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-converted-load-'));
  try {
    const { store, image } = await fixture(root);
    const archive = await prepareBuildImageExport(store, [image], 'oci', {
      compression: 'gzip', 'force-compression': 'true', name: 'example:converted',
    }, signal);
    try {
      const loaded = await importPreparedBuildImage(store, archive, signal);
      assert.equal(loaded.manifestDigest, archive.digest);
      assert.equal((await store.find('example:converted')).manifestDigest, archive.digest);
      assert.equal((await store.find('example:source')).manifestDigest, image.manifestDigest);
    } finally {await archive.cleanup();}
  } finally {await rm(root, { recursive: true, force: true });}
});
