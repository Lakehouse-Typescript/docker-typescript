import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createImageIndex, saveFilesystemImage, saveLayeredBuildImage, withImageConfiguration } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Image configuration replacement preserves filesystem layers and validates inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const options = { emptyRoot: root, layers: [], platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [] };
  const base = await saveLayeredBuildImage(images, options);
  assert.equal((await withImageConfiguration(images, base, Buffer.from(JSON.stringify(base.config)))).id, base.id);
  const supplied = { ...base.config, variant: 'v3', config: { Cmd: ['/app'] }, rootfs: { type: 'layers', diff_ids: ['ignored'] } };
  const updated = await withImageConfiguration(images, base, Buffer.from(JSON.stringify(supplied)));
  assert.notEqual(updated.id, base.id);
  assert.deepEqual(updated.config.rootfs, base.config.rootfs);
  assert.deepEqual(updated.manifest.layers, base.manifest.layers);
  assert.deepEqual(updated.platform, { os: 'linux', architecture: 'amd64', variant: 'v3' });
  assert.deepEqual((await images.find(updated.id)).config.config.Cmd, ['/app']);
  for (const [bytes, message] of [
    [Buffer.from('{'), /Invalid image configuration/], [Buffer.from('null'), /operating system and architecture/],
    [Buffer.from('{"os":"linux"}'), /operating system and architecture/],
    [Buffer.alloc(16 * 1024 * 1024 + 1), /size limit/],
  ]) {await assert.rejects(withImageConfiguration(images, base, bytes), message);}
  await assert.rejects(createImageIndex(images, [base]), /multiple platforms/);
  await assert.rejects(createImageIndex(images, [base, base]), /Duplicate image platform/);
  await assert.rejects(saveLayeredBuildImage(images, { ...options,
    base: { ...base, manifest: { ...base.manifest, layers: [{ mediaType: 'layer', digest: 'sha256:' + 'a'.repeat(64), size: 1 }] } },
  }), /inconsistent filesystem layers/);
  await assert.rejects(saveLayeredBuildImage(images, { ...options,
    base: { ...base, config: { ...base.config, history: [{ created_by: 'layer' }] } },
  }), /inconsistent history/);
  await assert.rejects(saveLayeredBuildImage(images, { ...options,
    layers: [{ descriptor: { mediaType: 'layer', digest: 'sha256:' + 'a'.repeat(64), size: 1 }, createdBy: 'copy' }],
  }), /missing its uncompressed digest/);
});

test('Filesystem image creation cleans up failed archive operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-create-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'images'));
  await images.initialize();
  const rootfsPath = join(root, 'rootfs');
  await mkdir(rootfsPath);
  const options = { rootfsPath, platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [], history: [], createdBy: 'test' };

  const putBlobStream = images.putBlobStream;
  images.putBlobStream = async () => {throw new Error('blob upload interrupted');};
  await assert.rejects(saveFilesystemImage(images, options), /blob upload interrupted/);
  images.putBlobStream = putBlobStream;

  await assert.rejects(saveFilesystemImage(images, { ...options, rootfsPath: join(root, 'missing-rootfs') }),
    (error) => error.statusCode === 500 && /Could not archive the image root filesystem|Cannot open/.test(error.message));
});
