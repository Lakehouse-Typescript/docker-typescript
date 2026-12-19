import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getImageAttestations } from '../dist/images/attestations.js';
import { loadImageArchive, prepareImageArchive } from '../dist/images/archive.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';
const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

test('Flat OCI manifests with the same tag retain a generated index and attestations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-flat-oci-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = join(root, 'layout');
  await mkdir(join(layout, 'blobs', 'sha256'), { recursive: true });
  const blob = async (value, mediaType, inline = false, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const digest = hash(bytes);
    if (!inline) {await writeFile(join(layout, 'blobs', 'sha256', digest.slice(7)), bytes);}
    return { mediaType, digest, size: bytes.length, ...(inline ? { data: bytes.toString('base64') } : {}), ...extra };
  };
  const manifests = [];
  for (const architecture of ['amd64', 'arm64']) {
    const config = await blob({ os: 'linux', architecture, rootfs: { type: 'layers', diff_ids: [] },
      config: { Cmd: [architecture] } }, configType, true);
    manifests.push(await blob({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType,
      architecture === 'arm64', { platform: { os: 'linux', architecture },
        annotations: { 'org.opencontainers.image.ref.name': 'example:flat' } }));
  }
  const statement = await blob({ predicateType: 'example/provenance', predicate: { builder: 'fixture' } },
    'application/vnd.in-toto+json');
  const attestationConfig = await blob({}, configType, true);
  const attestation = await blob({ schemaVersion: 2, mediaType: manifestType, config: attestationConfig,
    layers: [statement] }, manifestType, false, { platform: { os: 'unknown', architecture: 'unknown' },
    annotations: { 'vnd.docker.reference.type': 'attestation-manifest',
      'vnd.docker.reference.digest': manifests[0].digest } });
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: indexType,
    manifests: [...manifests, attestation] }));
  const pack = (directory, name) => {
    const archive = join(root, name + '.tar');
    execFileSync('tar', ['-cf', archive, '-C', directory, '.']);
    return archive;
  };
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const loaded = await loadImageArchive(store, createReadStream(pack(layout, 'flat')));
  assert.equal(loaded.length, 2);
  assert.ok(loaded[0].indexDigest);
  assert.equal(loaded[0].indexDigest, loaded[1].indexDigest);
  const index = JSON.parse(await store.readBlob(loaded[0].indexDigest));
  assert.deepEqual(index.manifests.map((item) => item.digest), [...manifests, attestation].map((item) => item.digest));
  assert.equal((await store.find('example:flat', 'linux/arm64')).platform.architecture, 'arm64');
  const attestations = await getImageAttestations(store, 'example:flat', {
    platform: '{"os":"linux","architecture":"amd64"}', types: [], includeStatement: true,
  });
  assert.equal(attestations[0].Statement.predicate.builder, 'fixture');
  await store.garbageCollectBlobs();
  assert.equal(hash(await store.readBlob(statement.digest)), statement.digest);
  const exported = await prepareImageArchive(store, ['example:flat']);
  try {
    const restored = new ImageStore(join(root, 'restored'));
    await restored.initialize();
    await loadImageArchive(restored, createReadStream(pack(exported.directory, 'export')));
    assert.equal((await restored.find('example:flat', 'linux/arm64')).platform.architecture, 'arm64');
    assert.equal(hash(await readFile(join(exported.directory, 'blobs', 'sha256', statement.digest.slice(7)))), statement.digest);
  } finally {await exported.cleanup();}
});

test('OCI layout metadata reports missing and invalid indexes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-oci-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = join(root, 'layout');
  await mkdir(layout);
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const archive = join(root, 'layout.tar');
  const load = () => {
    execFileSync('tar', ['-cf', archive, '-C', layout, '.']);
    return loadImageArchive(store, createReadStream(archive));
  };
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '2.0.0' }));
  await assert.rejects(load(), /Unsupported OCI image layout version/);
  await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  await assert.rejects(load(), /missing index.json/);
  await writeFile(join(layout, 'index.json'), '[]');
  await assert.rejects(load(), /must contain a JSON object/);
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 1, manifests: [] }));
  await assert.rejects(load(), /must contain an OCI image index/);
  await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{}] }));
  await assert.rejects(load(), /invalid OCI descriptor/);
});

test('Hybrid Docker archives retain matching OCI manifests and validate their layers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-hybrid-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  const images = [];
  for (const name of ['one', 'two']) {
    const source = join(root, name);
    await mkdir(source);
    await writeFile(join(source, 'value'), name);
    images.push(await saveFilesystemImage(store, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
      config: { Cmd: [name] }, tags: [name + ':latest'], history: [], createdBy: name }));
  }
  const exported = await prepareImageArchive(store, ['one', 'two']);
  t.after(() => exported.cleanup());
  const indexPath = join(exported.directory, 'index.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  const missing = { mediaType: manifestType, digest: 'sha256:' + '0'.repeat(64), size: 1 };
  index.manifests.unshift(missing);
  await writeFile(indexPath, JSON.stringify(index));
  const archive = join(root, 'hybrid.tar');
  const pack = () => execFileSync('tar', ['-cf', archive, '--hard-dereference', '--exclude=./oci-layout', '-C', exported.directory, '.']);
  pack();
  const restored = new ImageStore(join(root, 'restored'));
  await restored.initialize();
  const loaded = await loadImageArchive(restored, createReadStream(archive));
  assert.deepEqual(loaded.map(({ id }) => id).sort(), images.map(({ id }) => id).sort());
  for (const image of images) {
    assert.equal((await restored.find(image.id)).manifestDigest, image.manifestDigest);
  }

  const manifest = structuredClone(images[0].manifest);
  manifest.layers[0].size++;
  const bytes = Buffer.from(JSON.stringify(manifest));
  const digest = hash(bytes);
  await writeFile(join(exported.directory, 'blobs', 'sha256', digest.slice(7)), bytes);
  const descriptor = index.manifests.find((item) => item.digest === images[0].manifestDigest);
  Object.assign(descriptor, { digest, size: bytes.length });
  await writeFile(indexPath, JSON.stringify(index));
  pack();
  await assert.rejects(loadImageArchive(restored, createReadStream(archive)), /does not match its Docker image layers/);
});
