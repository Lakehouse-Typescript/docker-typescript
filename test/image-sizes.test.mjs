import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { systemDiskUsage } from '../dist/daemon/disk-usage.js';
import { imageManifestSummaries, inspectedImage, listedImage, mergePlatforms } from '../dist/daemon/image-responses.js';
import { saveLayeredBuildImage, createImageIndex } from '../dist/images/create.js';
import { estimateLayerSize } from '../dist/images/layer-size.js';
import { hostOciPlatform } from '../dist/images/platform.js';
import { layerDiffId } from '../dist/images/pull.js';
import { ImageStore } from '../dist/images/store.js';

const GZIP = 'application/vnd.oci.image.layer.v1.tar+gzip';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-typescript-sizes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = async () => {
    const store = new ImageStore(join(root, 'data'));
    await store.initialize();
    return store;
  };
  const store = await open();
  const layer = async (content, compress = gzipSync, mediaType = GZIP) => {
    const descriptor = { mediaType, ...await store.putBlobStream(Readable.from([compress(content)])) };
    return { createdBy: 'layer', diffId: await layerDiffId(store, descriptor), descriptor };
  };
  const save = (architecture, layers, tags) => saveLayeredBuildImage(store, { emptyRoot: root, layers,
    platform: { os: 'linux', architecture }, config: {}, tags });
  return { store, open, layer, save };
}

test('Older layers tell their size at the end of the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-typescript-sizes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'layer');
  const size = async (bytes, mediaType = GZIP) => {
    await writeFile(path, bytes);
    return estimateLayerSize(path, { mediaType, digest: '', size: bytes.length });
  };
  assert.equal(await size(gzipSync(Buffer.alloc(50_000))), 50_000);
  assert.equal(await size(Buffer.alloc(700), 'application/vnd.oci.image.layer.v1.tar'), 700);
  // The last of several parts does not tell the size of all, so the size of the file is the best answer.
  const parts = Buffer.concat([gzipSync(Buffer.from(Array.from({ length: 9_000 }, (_value, index) => index * 7 % 251))), gzipSync('end')]);
  assert.equal(await size(parts), parts.length);
  const layer = { mediaType: GZIP, digest: '', size: 2 };
  await truncate(path, 2);
  assert.equal(await estimateLayerSize(path, layer), 2);
  assert.equal(await estimateLayerSize(join(root, 'missing'), layer), 2);
});

test('Images show the size of their files and keep it after a restart', async (t) => {
  const { store, open, layer, save } = await fixture(t);
  const [shared, own, zstd] = await Promise.all([layer(Buffer.alloc(40_000)), layer(Buffer.alloc(2_000, 1)),
    layer(Buffer.alloc(9_000, 2), zstdCompressSync, 'application/vnd.oci.image.layer.v1.tar+zstd')]);
  const first = await save('amd64', [shared, own, zstd], ['size:first']);
  await save('amd64', [shared], ['size:second']);
  for (const images of [store, await open()]) {
    // The daemon forgets the sizes that it measured, but not those of its images.
    await images.commit({ ...await images.find(first.id), layerSizes: [1, 2, 3], repoTags: ['size:again'] });
    const summaries = new Map((await images.summary({ sharedSize: true })).map((summary) => [summary.Id, summary]));
    assert.equal(summaries.get(first.id).Size, 51_000);
    assert.equal(summaries.get(first.id).SharedSize, 40_000);
    assert.equal((await images.inspect(first.id)).Size, 51_000);
    assert.deepEqual((await images.history('size:first')).map(({ Size }) => Size), [9_000, 2_000, 40_000]);
    assert.equal(await images.layersSize(), 51_000);
  }
});

test('Platforms that share a tag are one image with the size of all', async (t) => {
  const { store, layer, save } = await fixture(t);
  const [first, second] = await Promise.all([layer(Buffer.alloc(3_000)), layer(Buffer.alloc(4_000, 1))]);
  const host = hostOciPlatform().architecture;
  const images = [await save('s390x', [first], []), await save(host, [second], [])];
  const index = await createImageIndex(store, images);
  await store.tag(index.id, 'both', '1', true);
  const metadata = await store.listMetadata({ sharedSize: true });
  const used = metadata.summaries.map((summary) => ({ ...summary, Containers: 1 }));
  const merged = mergePlatforms(used, metadata);
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].Id, merged[0].Size, merged[0].SharedSize, merged[0].Containers], [images[1].id, 7_000, 0, 2]);
  assert.equal(mergePlatforms(used.map((summary) => ({ ...summary, SharedSize: -1 })), metadata)[0].SharedSize, -1);
  // A tag that only one of them has keeps them apart.
  assert.equal(mergePlatforms(used.map((summary, index) => index ? summary : { ...summary, RepoTags: [] }), metadata).length, 2);

  const details = await imageManifestSummaries(store, await store.find('both:1'), new Map([[images[1].id, ['user']]]));
  assert.deepEqual(details.map(({ ImageData }) => [ImageData.Platform.architecture, ImageData.Size.Unpacked, ImageData.Containers]),
    [['s390x', 3_000, []], [host, 4_000, ['user']]]);
});

test('Disk usage counts shared layers once and suits the version of the client', async (t) => {
  const { store, layer, save } = await fixture(t);
  const [shared, own] = await Promise.all([layer(Buffer.alloc(40_000)), layer(Buffer.alloc(2_000, 1))]);
  const used = await save('amd64', [shared, own], ['size:used']);
  await save('amd64', [shared], ['size:unused']);
  const stored = [{ imageId: used.id, mounts: [{ type: 'volume', name: 'data' }, { type: 'bind' }] }];
  const containers = {
    containers: { async list() {return stored;} },
    async list(query) {
      assert.equal(query.get('size'), '1');
      return [{ State: 'running', SizeRw: 5 }, { State: 'exited', SizeRw: 7 }, { State: 'exited' }];
    },
    async listVolumes() {return { Volumes: null };},
  };
  const usage = (version, query = '') => systemDiskUsage(store, containers, new URLSearchParams(query), version);
  const lists = ['LayersSize', 'Images', 'Containers', 'Volumes', 'BuildCache'];
  const summaries = ['ImageUsage', 'ContainerUsage', 'VolumeUsage', 'BuildCacheUsage'];
  assert.deepEqual(Object.keys(await usage('1.51')), lists);
  assert.deepEqual(Object.keys(await usage('1.41', 'type=volume')), lists);
  assert.deepEqual(Object.keys(await usage('1.42', 'type=volume')), ['Volumes']);
  assert.deepEqual(Object.keys(await usage('1.52', 'verbose=0')), [...lists, ...summaries]);
  const detailed = await usage('1.57', 'verbose=1');
  assert.deepEqual(Object.keys(detailed), summaries);
  const { Items, ...images } = detailed.ImageUsage;
  assert.deepEqual(images, { ActiveCount: 1, TotalCount: 2, Reclaimable: 40_000, TotalSize: 42_000 });
  assert.deepEqual(Items.map(({ Containers }) => Containers).sort(), [0, 1]);
  const { Items: listed, ...containerUsage } = detailed.ContainerUsage;
  assert.equal(listed.length, 3);
  assert.deepEqual(containerUsage, { ActiveCount: 1, TotalCount: 3, Reclaimable: 7, TotalSize: 12 });
  assert.deepEqual([detailed.VolumeUsage, detailed.BuildCacheUsage], [{}, {}]);
  await assert.rejects(usage('1.57', 'type=image&type=other'), { statusCode: 400, message: 'unknown object type: other' });
});

test('Image listings and disk usage measure the same snapshot as their records', async (t) => {
  const { store, layer, save } = await fixture(t);
  const first = await save('amd64', [await layer(Buffer.alloc(42_000))], ['snapshot:first']);
  const records = await store.list();
  let reads = 0;
  store.storedImages = async () => ++reads === 1 ? records : [];
  const metadata = await store.listMetadata({ sharedSize: true, includeManifests: true });
  assert.deepEqual(metadata.summaries.map(({ Id }) => Id), [first.id]);
  assert.deepEqual(metadata.records.map(({ id }) => id), [first.id]);
  assert.equal(reads, 1);
  reads = 0;
  const usage = await systemDiskUsage(store, { containers: { list: async () => [] } }, new URLSearchParams('type=image'), '1.57');
  assert.equal(usage.LayersSize, 42_000);
  assert.equal(usage.Images[0].Size, 42_000);
  assert.equal(reads, 1);
});

test('Volume usage counts distinct containers and reports external driver sizes as unknown', async (t) => {
  const { store } = await fixture(t);
  const mount = { type: 'volume', name: 'shared' };
  const containers = {
    containers: { list: async () => [{ mounts: [mount, mount] }, { mounts: [mount] }, { hidden: true, mounts: [mount] }] },
    listVolumes: async () => ({ Volumes: [{ Name: 'shared', Driver: 'external', Mountpoint: store.dataRoot }] }),
  };
  const usage = await systemDiskUsage(store, containers, new URLSearchParams('type=volume'), '1.57');
  assert.deepEqual(usage.Volumes[0].UsageData, { RefCount: 2, Size: -1 });
});

test('Image answers have the fields of each API version', () => {
  const image = { Id: 'id', Size: 5, Containers: 2, Descriptor: {}, Author: '', GraphDriver: {}, Parent: '' };
  const fields = (answer, versions) => versions.map((version) => Object.keys(answer(image, version)).filter((key) => !['Id', 'Size'].includes(key)).sort());
  const old = ['Author', 'DockerVersion', 'GraphDriver', 'Parent'];
  assert.deepEqual(fields(inspectedImage, ['1.43', '1.47', '1.51', '1.52']), [['Author', 'Container', 'ContainerConfig', 'Containers',
    'DockerVersion', 'GraphDriver', 'Parent', 'VirtualSize'], ...[[...old], ['Descriptor', ...old]].map((list) => [...list, 'Containers'].sort()),
  ['Containers', 'Descriptor']]);
  assert.equal(inspectedImage({ ...image, Author: 'someone' }, '1.57').Author, 'someone');
  const pulled = { ...image, RepoDigests: ['alpine', 'alpine', 'example.test/a/b'].map((name, index) => name + '@sha256:' + String(index).repeat(64)) };
  assert.equal(inspectedImage(pulled, '1.52').Identity, undefined);
  assert.deepEqual(inspectedImage(pulled, '1.53').Identity, { Pull: [{ Repository: 'docker.io/library/alpine' }, { Repository: 'example.test/a/b' }] });
  const listing = ({ Author: _author, GraphDriver: _driver, Parent: _parent, ...rest }, version) => listedImage(rest, version);
  assert.deepEqual(fields(listing, ['1.43', '1.47', '1.48']), [['Containers', 'VirtualSize'], ['Containers'], ['Containers', 'Descriptor']]);
  assert.deepEqual(['1.50', '1.51'].map((version) => listedImage(image, version).Containers), [-1, 2]);
});
