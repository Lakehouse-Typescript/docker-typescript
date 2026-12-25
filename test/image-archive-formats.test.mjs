import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { completeImageIndex, linkBlobToPath, loadImageArchive, prepareImageArchive } from '../dist/images/archive.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-archive-formats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const layout = join(root, 'layout');
  await mkdir(layout);
  let sequence = 0;
  const pack = (...paths) => {
    const archive = join(root, 'archive-' + sequence++ + '.tar');
    execFileSync('tar', ['-cf', archive, '-C', layout, ...(paths.length ? paths : ['.'])]);
    return archive;
  };
  return { root, store, layout, pack };
}

test('Docker archives retain compressed layers, tags, and image identity', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'message'), 'hello\n');
  const layer = execFileSync('tar', ['-cf', '-', '-C', rootfs, '.']);
  const config = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64',
    created: '2025-01-01T00:00:00Z', author: 'Example', 'os.version': '1',
    rootfs: { type: 'layers', diff_ids: [digest(layer)] },
    config: { Cmd: ['hello'] }, history: [{ created_by: 'COPY', empty_layer: false }] }));
  await writeFile(join(layout, 'config.json'), config);
  await writeFile(join(layout, 'plain.tar'), layer);
  await writeFile(join(layout, 'compressed.tar'), gzipSync(layer));
  for (const [layerName, tag] of [['plain.tar', 'plain'], ['compressed.tar', 'gzip']]) {
    await writeFile(join(layout, 'manifest.json'), JSON.stringify([
      { Config: './config.json', RepoTags: ['example:' + tag, 'example:' + tag, null], Layers: [layerName] },
    ]));
    const [loaded] = await loadImageArchive(store, createReadStream(pack()));
    assert.equal(loaded.id, digest(config));
    assert.deepEqual(loaded.tags, ['example:' + tag]);
    const image = await store.find('example:' + tag);
    assert.equal(image.manifest.layers[0].mediaType, 'application/vnd.oci.image.layer.v1.tar' + (tag === 'gzip' ? '+gzip' : ''));
    assert.equal(image.config.history[0].created_by, 'COPY');
    const exported = await prepareImageArchive(store, ['example:' + tag]);
    try {
      const manifest = JSON.parse(await readFile(join(exported.directory, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest[0].RepoTags, ['example:' + tag]);
      assert.equal((await stat(join(exported.directory, manifest[0].Layers[0]))).size, image.manifest.layers[0].size);
      const archive = join(root, tag + '-docker.tar');
      execFileSync('tar', ['-cf', archive, '-C', exported.directory, 'manifest.json', manifest[0].Config, ...manifest[0].Layers]);
      const restored = new ImageStore(join(root, 'restored-' + tag));
      await restored.initialize();
      assert.equal((await loadImageArchive(restored, createReadStream(archive)))[0].id, image.id);
    } finally {await exported.cleanup();}
  }
  assert.equal((await store.find('example:plain')).id, (await store.find('example:gzip')).id);
});

test('Archive export resolves repository names, IDs, digests, and platforms', async (t) => {
  const { root, store } = await setup(t);
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'hello'), 'hello');
  const image = await saveFilesystemImage(store, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['example:one', 'example:two'], history: [], createdBy: 'base' });
  await store.addRepoDigests(image.id, ['example@' + image.manifestDigest]);
  for (const names of [[], ['example'], ['example:one', 'example:two'], [image.id.slice(7, 23)],
    ['example@' + image.manifestDigest]]) {
    const exported = await prepareImageArchive(store, names, '{"os":"linux","architecture":"amd64"}');
    try {
      const manifest = JSON.parse(await readFile(join(exported.directory, 'manifest.json'), 'utf8'));
      assert.equal(manifest.length, 1);
      assert.equal(manifest[0].Config, 'blobs/sha256/' + image.configDigest.slice(7));
      assert.deepEqual(exported.entries, ['blobs', 'index.json', 'manifest.json', 'oci-layout', 'repositories']);
      const { manifests } = JSON.parse(await readFile(join(exported.directory, 'index.json'), 'utf8'));
      if (names[0]?.startsWith('example:')) {
        assert.deepEqual(manifests.map((item) => item.annotations), ['one', 'two'].map((tag) => ({
          'io.containerd.image.name': 'docker.io/library/example:' + tag, 'org.opencontainers.image.ref.name': tag })));
      }
      assert.equal(JSON.parse(await readFile(join(exported.directory, 'oci-layout'), 'utf8')).imageLayoutVersion, '1.0.0');
    } finally {await exported.cleanup();}
  }
  await assert.rejects(prepareImageArchive(store, ['example:missing']), { statusCode: 404 });
  await assert.rejects(prepareImageArchive(store, ['000000000000']), { statusCode: 404 });
  await assert.rejects(prepareImageArchive(store, ['example:one'], '{"os":"windows","architecture":"amd64"}'), { statusCode: 404 });
  await assert.rejects(prepareImageArchive(store, ['example:one'], '{'), { statusCode: 400 });
  const destination = join(root, 'copy', 'blob');
  await linkBlobToPath(store, image.configDigest, destination, true);
  await linkBlobToPath(store, image.configDigest, destination);
  assert.equal(digest(await readFile(destination)), image.configDigest);
  const occupiedDirectory = join(root, 'occupied-directory');
  await mkdir(occupiedDirectory);
  await assert.rejects(linkBlobToPath(store, image.configDigest, occupiedDirectory), { code: 'EEXIST' });
  await assert.rejects(linkBlobToPath(store, 'sha256:' + '0'.repeat(64), join(root, 'missing')), { statusCode: 500 });
  assert.equal(await completeImageIndex(store, 'sha256:' + '0'.repeat(64), new Set()), undefined);
});

test('Archive export removes partial output and image indexes require complete selected content', async (t) => {
  const { root, store } = await setup(t);
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'message'), 'fixture');
  const image = await saveFilesystemImage(store, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['example:cleanup'], history: [], createdBy: 'test' });
  const hasBlob = store.hasBlob.bind(store);
  store.hasBlob = async (value, size) => value === image.configDigest ? false : hasBlob(value, size);
  await assert.rejects(prepareImageArchive(store, ['example:cleanup']), /missing verified blob/);
  store.hasBlob = hasBlob;
  assert.equal((await readdir(store.dataRoot)).some((name) => name.startsWith('.image-export-')), false);

  const putJson = async (value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const valueDigest = digest(bytes);
    await store.putBlobBuffer(valueDigest, bytes);
    return { bytes, descriptor: { mediaType: manifestType, digest: valueDigest, size: bytes.length } };
  };
  const child = await putJson({ schemaVersion: 2, mediaType: manifestType, config: { mediaType: configType,
    digest: digest(Buffer.from('{}')), size: 2 }, layers: [] });
  const rootIndex = await putJson({ schemaVersion: 2, mediaType: indexType, manifests: [child.descriptor] });
  const selected = await completeImageIndex(store, rootIndex.descriptor.digest, new Set([child.descriptor.digest]));
  assert.deepEqual(selected.blobs.map(({ digest: value }) => value), [rootIndex.descriptor.digest, child.descriptor.digest]);
  assert.equal(await completeImageIndex(store, rootIndex.descriptor.digest, new Set()), undefined);

  const nested = await putJson({ schemaVersion: 2, mediaType: indexType, manifests: [{ mediaType: manifestType,
    digest: 'sha256:' + 'f'.repeat(64), size: 2 }] });
  const outer = await putJson({ schemaVersion: 2, mediaType: indexType, manifests: [nested.descriptor] });
  assert.equal(await completeImageIndex(store, outer.descriptor.digest, new Set()), undefined);
  assert.equal(await completeImageIndex(store, 'sha256:' + '0'.repeat(64), new Set()), undefined);
  const malformed = Buffer.from('{');
  const malformedDigest = digest(malformed);
  await store.putBlobBuffer(malformedDigest, malformed);
  await assert.rejects(completeImageIndex(store, malformedDigest, new Set()), /not valid JSON/);
});

test('Stored indexes reject incomplete trees and missing attestation blobs', async (t) => {
  const { store } = await setup(t);
  const putJson = async (value, mediaType = indexType) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const valueDigest = digest(bytes);
    await store.putBlobBuffer(valueDigest, bytes);
    return { digest: valueDigest, mediaType, size: bytes.length };
  };

  const invalidRoot = await putJson({ schemaVersion: 1, manifests: [] });
  assert.equal(await completeImageIndex(store, invalidRoot.digest, new Set()), undefined);

  const invalidNested = await putJson({ schemaVersion: 2 });
  const nestedRoot = await putJson({ schemaVersion: 2, manifests: [invalidNested] });
  assert.equal(await completeImageIndex(store, nestedRoot.digest, new Set()), undefined);

  const subject = await putJson({ schemaVersion: 2, mediaType: manifestType,
    config: { mediaType: configType, digest: digest(Buffer.from('{}')), size: 2 }, layers: [] }, manifestType);
  const missingBlob = { mediaType: 'application/vnd.in-toto+json', digest: 'sha256:' + 'd'.repeat(64), size: 1 };
  const attestation = await putJson({ schemaVersion: 2, mediaType: manifestType,
    config: missingBlob, layers: [] }, manifestType);
  const root = await putJson({ schemaVersion: 2, manifests: [subject, {
    ...attestation,
    annotations: {
      'vnd.docker.reference.type': 'attestation-manifest',
      'vnd.docker.reference.digest': subject.digest,
    },
  }] });
  assert.equal(await completeImageIndex(store, root.digest, new Set([subject.digest])), undefined);
});

test('Stored index traversal enforces depth limits and retains selected attestation members', async () => {
  const indexes = new Map();
  const digests = Array.from({ length: 34 }, (_, index) => 'sha256:' + index.toString(16).padStart(64, '0'));
  for (let index = 0; index < digests.length; index += 1) {
    const manifests = index + 1 < digests.length
      ? [{ mediaType: indexType, digest: digests[index + 1], size: 1 }]
      : [];
    indexes.set(digests[index], Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests })));
  }
  const store = {
    async hasBlob(value) {return indexes.has(value);},
    async readBlob(value) {return indexes.get(value);},
  };
  assert.equal(await completeImageIndex(store, digests[0], new Set()), undefined);

  const subject = 'sha256:' + 'a'.repeat(64);
  const config = { mediaType: configType, digest: 'sha256:' + 'b'.repeat(64), size: 2 };
  const statement = { mediaType: 'application/vnd.in-toto+json', digest: 'sha256:' + 'c'.repeat(64), size: 3 };
  const attestationDigest = 'sha256:' + 'd'.repeat(64);
  const attestation = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config, layers: [statement] }));
  indexes.set(attestationDigest, attestation);
  indexes.set(digests[0], Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [{
    mediaType: manifestType, digest: attestationDigest, size: attestation.length,
    annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': subject },
  }] })));
  indexes.set(config.digest, Buffer.from('{}'));
  indexes.set(statement.digest, Buffer.from('statement'));
  const complete = await completeImageIndex(store, digests[0], new Set([subject]));
  assert.deepEqual(complete.blobs.map(({ digest: value }) => value), [digests[0], attestationDigest, config.digest, statement.digest]);
});

test('OCI archives skip unsupported descriptors and image config media types', async (t) => {
  const { store, layout, pack } = await setup(t);
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  const writeIndex = (manifests) => writeFile(join(layout, 'index.json'), JSON.stringify({
    schemaVersion: 2, mediaType: indexType, manifests,
  }));
  await writeIndex([{ mediaType: 'application/x-fixture', digest: 'sha256:' + 'a'.repeat(64), size: 1, data: 'eA==' }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), { statusCode: 404 });

  const configBytes = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64' }));
  const config = { mediaType: 'application/x-fixture-config', digest: digest(configBytes), size: configBytes.length,
    data: configBytes.toString('base64') };
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }));
  await writeIndex([{ mediaType: manifestType, digest: digest(manifestBytes), size: manifestBytes.length,
    data: manifestBytes.toString('base64') }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), { statusCode: 404 });
});

test('OCI archive readers reject deep indexes and absent or mismatched layer blobs', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  const inline = (value, mediaType) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { mediaType, digest: digest(bytes), size: bytes.length, data: bytes.toString('base64') };
  };
  const index = (manifests) => ({ schemaVersion: 2, mediaType: indexType, manifests });
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  let nested = inline(index([]), indexType);
  for (let depth = 0; depth < 32; depth += 1) {nested = inline(index([nested]), indexType);}
  await writeFile(join(layout, 'index.json'), JSON.stringify(index([nested])));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /nesting limit/);

  const config = inline({ os: 'linux', architecture: 'amd64' }, configType);
  const missingLayer = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: 'sha256:' + 'e'.repeat(64), size: 5 };
  const missingManifest = inline({ schemaVersion: 2, mediaType: manifestType, config, layers: [missingLayer] }, manifestType);
  await writeFile(join(layout, 'index.json'), JSON.stringify(index([missingManifest])));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /missing blob/);

  const layer = Buffer.from('layer bytes');
  const layerDigest = digest(layer);
  const mismatchedLayer = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layerDigest, size: layer.length + 1 };
  const mismatchedManifest = inline({ schemaVersion: 2, mediaType: manifestType, config, layers: [mismatchedLayer] }, manifestType);
  await mkdir(join(layout, 'blobs', 'sha256'), { recursive: true });
  await writeFile(join(layout, 'blobs', 'sha256', layerDigest.slice('sha256:'.length)), layer);
  await writeFile(join(layout, 'index.json'), JSON.stringify(index([mismatchedManifest])));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /does not match its OCI descriptor/);
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.image-load-')), []);
});

test('OCI archive readers validate config layer counts and inline size limits', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  const inline = (value, mediaType, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { mediaType, digest: digest(bytes), size: bytes.length, data: bytes.toString('base64'), ...extra };
  };
  const config = inline({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: ['sha256:' + 'a'.repeat(64)] } }, configType);
  const manifest = inline({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType);
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [manifest] }));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /layer count does not match/);

  const oversizedConfig = { ...config, size: 16 * 1024 * 1024 + 1 };
  const oversizedManifest = inline({ schemaVersion: 2, mediaType: manifestType, config: oversizedConfig, layers: [] }, manifestType);
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [oversizedManifest] }));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), { statusCode: 413 });
});

test('OCI readers skip attestation manifests and reject malformed image manifests', async (t) => {
  const { store, layout, pack } = await setup(t);
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  const inline = (value, mediaType) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { mediaType, digest: digest(bytes), size: bytes.length, data: bytes.toString('base64') };
  };
  const config = inline({ os: 'linux', architecture: 'amd64' }, configType);
  const imageManifest = inline({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType);
  const attestation = inline({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType);
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType,
    manifests: [{ ...attestation, annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } }, imageManifest] }));
  const loaded = await loadImageArchive(store, createReadStream(pack()));
  assert.equal(loaded.length, 1);
  assert.equal((await store.find(loaded[0].id)).platform.architecture, 'amd64');

  const invalid = Buffer.from('{');
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType,
    manifests: [{ mediaType: manifestType, digest: digest(invalid), size: invalid.length, data: invalid.toString('base64') }] }));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /image manifest is not valid JSON/);
});

test('OCI tar readers enforce entry limits and report extraction failures', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [] }));
  const archive = pack();
  const bin = join(root, 'tar-bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  const previousPath = process.env.PATH;
  const withTar = async (body, expected) => {
    await writeFile(tar, '#!/bin/sh\n' + body);
    await chmod(tar, 0o755);
    process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
    try {await assert.rejects(loadImageArchive(store, createReadStream(archive)), expected);}
    finally {
      if (previousPath === undefined) {delete process.env.PATH;}
      else {process.env.PATH = previousPath;}
    }
  };
  await withTar('if [ "$1" = "--list" ]; then head -c 134217729 /dev/zero; exit 0; fi\nexec /usr/bin/tar "$@"\n',
    { statusCode: 413 });
  await withTar('if [ "$1" = "--extract" ]; then head -c 67108865 /dev/zero; exit 0; fi\nexec /usr/bin/tar "$@"\n',
    { statusCode: 413 });
  await withTar('if [ "$1" = "--extract" ]; then echo "entry rejected" >&2; exit 19; fi\nexec /usr/bin/tar "$@"\n',
    /entry rejected/);
});

test('Docker archive readers report invalid tar data and recognize zstd layers', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  const invalidArchive = join(root, 'invalid.tar');
  await writeFile(invalidArchive, 'not a tar archive');
  await assert.rejects(loadImageArchive(store, createReadStream(invalidArchive)), { statusCode: 400 });

  const config = { os: 'linux', architecture: 'amd64' };
  const layer = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00]);
  await writeFile(join(layout, 'config.json'), JSON.stringify(config));
  await writeFile(join(layout, 'layer.tar'), layer);
  await writeFile(join(layout, 'manifest.json'), JSON.stringify([
    { Config: 'config.json', RepoTags: ['example:zstd'], Layers: ['layer.tar'] },
  ]));
  const [loaded] = await loadImageArchive(store, createReadStream(pack()));
  assert.deepEqual(loaded.tags, ['example:zstd']);
  assert.equal((await store.find('example:zstd')).manifest.layers[0].mediaType,
    'application/vnd.oci.image.layer.v1.tar+zstd');
});

test('Docker archive platform filters and incomplete archives report clear outcomes', async (t) => {
  const { store, layout, pack } = await setup(t);
  const configs = [
    ['amd64', 'one'], ['arm64', 'two'],
  ];
  const entries = [];
  for (const [architecture, tag] of configs) {
    const configPath = 'config-' + architecture + '.json';
    await writeFile(join(layout, configPath), JSON.stringify({ os: 'linux', architecture, rootfs: { type: 'layers', diff_ids: [] } }));
    entries.push({ Config: configPath, RepoTags: ['example:' + tag], Layers: [] });
  }
  await writeFile(join(layout, 'manifest.json'), JSON.stringify(entries));
  const loaded = await loadImageArchive(store, createReadStream(pack()), ['{"os":"linux","architecture":"arm64"}']);
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0].tags, ['example:two']);
  await assert.rejects(loadImageArchive(store, createReadStream(pack()), ['{}']), { statusCode: 400 });
  await assert.rejects(loadImageArchive(store, createReadStream(pack()), ['']), /platform requires os and architecture/);
  await assert.rejects(loadImageArchive(store, createReadStream(pack()), ['{"os":"windows","architecture":"amd64"}']),
    { statusCode: 404 });
  await assert.rejects(prepareImageArchive(store, [], '{"os":"linux"}'), { statusCode: 400 });
  await rm(join(layout, 'manifest.json'));
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /unrecognized image format: the archive has neither a manifest.json nor an OCI layout/);
});

test('Docker archives report invalid manifests, configurations, and layer counts', async (t) => {
  const { store, layout, pack } = await setup(t);
  const validConfig = { os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: [] } };
  const cases = [
    ['{', validConfig, /manifest.json is not valid JSON/],
    ['{}', validConfig, /must contain an array/],
    [JSON.stringify([{}]), validConfig, /invalid image entry/],
    [JSON.stringify([{ Config: 'missing', Layers: [] }]), validConfig, /missing config/],
    [JSON.stringify([{ Config: 'config.json', Layers: ['missing'] }]), validConfig, /missing layer/],
    [JSON.stringify([{ Config: 'config.json', Layers: [] }]), '{', /config is not valid JSON/],
    [JSON.stringify([{ Config: 'config.json', Layers: [] }]), { os: 'linux' }, /requires architecture and os/],
    [JSON.stringify([{ Config: 'config.json', Layers: [] }]), { ...validConfig, rootfs: { diff_ids: [123] } }, /invalid layer diff IDs/],
    [JSON.stringify([{ Config: 'config.json', Layers: [] }]), { ...validConfig, rootfs: { diff_ids: ['sha256:' + '0'.repeat(64)] } }, /layer count/],
    [JSON.stringify([{ Config: '../config.json', Layers: [] }]), validConfig, /unsafe path/],
  ];
  for (const [manifest, config, error] of cases) {
    await writeFile(join(layout, 'manifest.json'), manifest);
    await writeFile(join(layout, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
    await assert.rejects(loadImageArchive(store, createReadStream(pack())), error);
  }
  await writeFile(join(layout, 'manifest.json'), JSON.stringify([{ Config: 'config.json', Layers: [] }]));
  await assert.rejects(loadImageArchive(store, createReadStream(pack('manifest.json', 'manifest.json'))), /duplicate path/);
  await assert.rejects(loadImageArchive(store, createReadStream(pack()), ['{}']), { statusCode: 400 });
  assert.equal((await store.list()).length, 0);
});

test('OCI descriptors support inline content and validate platform and digest', async (t) => {
  const { store, layout, pack } = await setup(t);
  const encode = (value, mediaType, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { mediaType, digest: digest(bytes), size: bytes.length, data: bytes.toString('base64'), ...extra };
  };
  const config = encode({ os: 'linux', architecture: 'arm64', variant: 'v8', rootfs: { diff_ids: [] } }, configType);
  const manifest = encode({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType,
    { platform: { os: 'linux', architecture: 'arm64' }, annotations: { 'io.containerd.image.name': 'example:inline' } });
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  const writeIndex = (descriptors) => writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: descriptors }));
  await writeIndex([manifest]);
  const [loaded] = await loadImageArchive(store, createReadStream(pack()));
  assert.deepEqual(loaded.tags, ['example:inline']);
  assert.equal((await store.find('example:inline')).platform.variant, 'v8');
  assert.equal((await loadImageArchive(store, createReadStream(pack()),
    ['{"os":"linux","architecture":"aarch64"}']))[0].id, loaded.id);
  const exported = await prepareImageArchive(store, ['example:inline'], '{"os":"linux","architecture":"arm64","variant":"8"}');
  await exported.cleanup();
  await writeIndex([{ ...manifest, platform: { os: 'linux', architecture: 'aarch64', variant: '8' } }]);
  assert.equal((await loadImageArchive(store, createReadStream(pack())))[0].id, loaded.id);
  await writeIndex([{ ...manifest, platform: { os: 'linux', architecture: 'arm64', variant: 'v9' } }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /platform does not match/);
  await writeIndex([{ ...manifest, platform: { os: 'windows', architecture: 'arm64' } }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /platform does not match/);
  await writeIndex([{ ...manifest, size: manifest.size + 1 }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /does not match its OCI descriptor/);
  await writeIndex([{ ...manifest, annotations: { 'io.containerd.image.name': 'example@sha256:' + 'a'.repeat(64) } }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /Invalid OCI image reference/);
  await writeIndex([{ ...manifest, annotations: { 'org.opencontainers.image.ref.name': 'bad name' } }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /Invalid OCI image reference/);
  await writeIndex([{ ...manifest, data: undefined }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /missing image manifest/);
});

test('Archives of multi-platform images load and export with only the downloaded platform', async (t) => {
  const { root, store, layout, pack } = await setup(t);
  await mkdir(join(layout, 'blobs', 'sha256'), { recursive: true });
  const describe = async (value, mediaType, extra = {}, write = true) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    if (write) {await writeFile(join(layout, 'blobs', 'sha256', digest(bytes).slice(7)), bytes);}
    return { mediaType, digest: digest(bytes), size: bytes.length, ...extra };
  };
  const files = join(root, 'files');
  await mkdir(files);
  await writeFile(join(files, 'message'), 'hello');
  const layerBytes = execFileSync('tar', ['-cf', '-', '-C', files, 'message']);
  const variant = async (architecture, { manifest = true, content = true }) => {
    const config = await describe({ os: 'linux', architecture, rootfs: { type: 'layers', diff_ids: [digest(layerBytes)] } }, configType, {}, content);
    const layer = await describe(Buffer.concat([layerBytes, Buffer.alloc(content ? 0 : 512)]), 'application/vnd.oci.image.layer.v1.tar', {}, content);
    return describe({ schemaVersion: 2, mediaType: manifestType, config, layers: [layer] }, manifestType, { platform: { os: 'linux', architecture } }, manifest);
  };
  const available = await variant('amd64', {});
  const absent = [await variant('arm64', { manifest: false, content: false }), await variant('s390x', { content: false })];
  const name = { 'io.containerd.image.name': 'docker.io/library/example:3.22', 'org.opencontainers.image.ref.name': '3.22' };
  const writeIndex = async (manifests) => {
    const index = await describe({ schemaVersion: 2, mediaType: indexType, manifests }, indexType);
    await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests: [{ ...index, annotations: name }] }));
    return index;
  };
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await writeIndex(absent);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), { statusCode: 400, message: /missing blob/ });

  const index = await writeIndex([absent[0], available, absent[1]]);
  const loaded = await loadImageArchive(store, createReadStream(pack('blobs', 'index.json', 'oci-layout')));
  assert.deepEqual(loaded.map((image) => image.tags), [['example:3.22']]);
  assert.equal((await store.find('example:3.22')).platform.architecture, 'amd64');

  const exported = await prepareImageArchive(store, ['example:3.22']);
  try {
    const { manifests } = JSON.parse(await readFile(join(exported.directory, 'index.json'), 'utf8'));
    assert.deepEqual(manifests, [{ ...index, annotations: name }]);
    assert.deepEqual((await readdir(join(exported.directory, 'blobs', 'sha256'))).length, 4);
    const archive = join(root, 'exported.tar');
    execFileSync('tar', ['-cf', archive, '-C', exported.directory, ...exported.entries]);
    const restored = new ImageStore(join(root, 'restored'));
    await restored.initialize();
    assert.equal((await loadImageArchive(restored, createReadStream(archive)))[0].id, loaded[0].id);
  } finally {await exported.cleanup();}
});
