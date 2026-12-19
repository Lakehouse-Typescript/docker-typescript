import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
      assert.equal(manifest[0].Config, image.configDigest.slice(7) + '.json');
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
  await assert.rejects(linkBlobToPath(store, 'sha256:' + '0'.repeat(64), join(root, 'missing')), { statusCode: 500 });
  assert.equal(await completeImageIndex(store, 'sha256:' + '0'.repeat(64), new Set()), undefined);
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
  await writeIndex([{ ...manifest, annotations: { 'org.opencontainers.image.ref.name': 'bad name' } }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /Invalid OCI image reference/);
  await writeIndex([{ ...manifest, data: undefined }]);
  await assert.rejects(loadImageArchive(store, createReadStream(pack())), /missing image manifest/);
});
