import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerStore } from '../dist/containers/store.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { createImageIndex, saveFilesystemImage, saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

function call(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('Forced image removal preserves stopped containers and their layers', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-removal-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'original');
  const image = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});
  const containers = new ContainerStore(dataRoot);
  const create = async (name) => {
    const result = await call(socket, 'POST', '/containers/create?name=' + name, { Image: 'fixture', HostConfig: { NetworkMode: 'none' } });
    assert.equal(result.status, 201);
    return result.body.Id;
  };
  const first = await create('first');
  const legacy = await create('legacy');
  await containers.update(legacy, ({ imageSnapshot: _snapshot, ...container }) => container);
  assert.equal((await call(socket, 'DELETE', '/images/' + image.id)).status, 409);
  const initial = await containers.get(first);
  await containers.update(first, (container) => ({ ...container, state: { ...container.state, running: true, status: 'running' } }));
  assert.equal((await call(socket, 'DELETE', '/images/' + image.id + '?force=1')).status, 409);
  await containers.update(first, (container) => ({ ...container, state: initial.state }));
  const removed = await call(socket, 'DELETE', '/images/' + image.id + '?force=1');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.at(-1).Deleted, image.id);
  assert.ok((await containers.get(legacy)).imageSnapshot);
  assert.equal((await call(socket, 'GET', '/images/' + image.id + '/json')).status, 404);
  assert.equal((await call(socket, 'POST', '/images/prune')).status, 200);
  for (const digest of [image.configDigest, image.manifestDigest, ...image.manifest.layers.map((layer) => layer.digest)]) {
    assert.equal(await images.hasBlob(digest), true);
  }
  for (const id of [first, legacy]) {
    const inspected = await call(socket, 'GET', '/containers/' + id + '/json?size=1');
    assert.equal(inspected.status, 200);
    assert.equal(inspected.body.Platform, 'linux/amd64');
    assert.equal((await call(socket, 'GET', '/containers/' + id + '/changes')).status, 200);
  }
  const committed = await call(socket, 'POST', '/commit?container=' + legacy + '&pause=0&repo=committed');
  assert.equal(committed.status, 201);
  for (const id of [first, legacy]) {assert.equal((await call(socket, 'DELETE', '/containers/' + id)).status, 204);}
  assert.equal((await call(socket, 'DELETE', '/images/' + committed.body.Id + '?force=1')).status, 200);
  assert.equal((await call(socket, 'POST', '/images/prune')).status, 200);
  assert.equal(await images.hasBlob(image.manifestDigest), false);
});

test('Image references and descendants determine deletion and prune order', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-children-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const platform = { os: 'linux', architecture: 'amd64' };
  const base = await saveLayeredBuildImage(images, { emptyRoot: root, layers: [], platform,
    config: { Cmd: ['base'] }, tags: ['base:one', 'base:two'] });
  await assert.rejects(images.remove(base.id), { statusCode: 409 });
  const child = await saveLayeredBuildImage(images, { base, emptyRoot: root, layers: [], platform,
    config: { Cmd: ['child'] }, tags: [] });
  await assert.rejects(images.remove(base.id, true), { statusCode: 409 });
  assert.deepEqual(await images.remove('base:one'), [{ Untagged: 'base:one' }]);
  assert.deepEqual(await images.remove('base:two'), [{ Untagged: 'base:two' }]);
  assert.equal((await images.find(base.id)).id, base.id);
  await images.remove(child.id, true);
  assert.equal((await images.remove(base.id)).at(-1).Deleted, base.id);
  const parent = await saveLayeredBuildImage(images, { emptyRoot: root, layers: [], platform,
    config: { Cmd: ['parent'] }, tags: [] });
  const descendant = await saveLayeredBuildImage(images, { base: parent, emptyRoot: root, layers: [], platform,
    config: { Cmd: ['descendant'] }, tags: [] });
  const socket = join(root, 'engine.sock');
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot: root, cdiSpecDirs: [] });
  try {
    const pruned = await call(socket, 'POST', '/images/prune');
    assert.equal(pruned.status, 200);
    assert.deepEqual(pruned.body.ImagesDeleted.filter((entry) => entry.Deleted).map((entry) => entry.Deleted), [descendant.id, parent.id]);
  } finally {await engine.close();}
});

test('Removing a digest preserves tags and removing the last tag clears its repository digest', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-refs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const image = await saveLayeredBuildImage(images, { emptyRoot: root, layers: [],
    platform: { os: 'linux', architecture: 'amd64' }, config: { Cmd: ['fixture'] }, tags: ['example:one', 'example:two'] });
  const reference = 'example@' + image.manifestDigest;
  await images.addRepoDigests(image.id, [reference]);
  assert.deepEqual(await images.remove(reference), [{ Untagged: reference }]);
  await assert.rejects(images.find(reference), { statusCode: 404 });
  await assert.rejects(images.find('unrelated@' + image.manifestDigest), { statusCode: 404 });
  assert.deepEqual((await images.find('example:one')).repoTags, ['example:one', 'example:two']);
  await images.addRepoDigests(image.id, [reference, 'other@' + image.manifestDigest]);
  assert.deepEqual(await images.remove('example:one'), [{ Untagged: 'example:one' }]);
  assert.deepEqual(await images.remove('example:two'), [{ Untagged: 'example:two' }, { Untagged: reference }]);
  assert.deepEqual((await images.find(image.id)).repoDigests, ['other@' + image.manifestDigest]);
  assert.deepEqual((await images.remove('other@' + image.manifestDigest)).at(-1), { Deleted: image.id });
});

test('Removing an index reference preserves its other platforms and tags', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-index-refs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const variants = [];
  for (const architecture of ['amd64', 'arm64']) {
    variants.push(await saveLayeredBuildImage(images, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [] }));
  }
  const index = (await createImageIndex(images, variants)).indexDigest;
  const reference = 'example@' + index;
  for (const variant of await images.indexVariants(index)) {
    await images.commit({ ...variant, repoTags: ['example:multi'], repoDigests: [reference] });
  }
  assert.deepEqual(await images.remove(reference), [{ Untagged: reference }]);
  await assert.rejects(images.find(reference), { statusCode: 404 });
  assert.equal((await images.find('example:multi', 'linux/arm64')).id, variants[1].id);
  assert.equal((await images.readIndex(index)).repoDigests.length, 0);
  const removed = await images.remove('example:multi');
  assert.equal(removed[0].Untagged, 'example:multi');
  assert.deepEqual(new Set(removed.slice(1).map((item) => item.Deleted)), new Set(variants.map((image) => image.id)));
  assert.equal(await images.readIndex(index), undefined);
});

test('Removing one of several references keeps images available to containers and image mounts', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-mounted-image-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const baseRoot = join(root, 'base');
  const assetRoot = join(root, 'assets');
  await mkdir(baseRoot);
  await mkdir(join(assetRoot, 'content'), { recursive: true });
  await writeFile(join(assetRoot, 'content/value'), 'mounted');
  const platform = { os: 'linux', architecture: 'amd64' };
  const base = await saveFilesystemImage(images, { rootfsPath: baseRoot, platform, config: { Cmd: ['/bin/sh'] },
    tags: ['base:one', 'base:two'], history: [], createdBy: 'base' });
  const assets = await saveFilesystemImage(images, { rootfsPath: assetRoot, platform, config: {},
    tags: ['assets:one', 'assets:two'], history: [], createdBy: 'assets' });
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});
  const created = await call(socket, 'POST', '/containers/create?name=mounted', { Image: 'base:one',
    HostConfig: { NetworkMode: 'none', Mounts: [{ Type: 'image', Source: 'assets:one', Target: '/assets',
      ImageOptions: { Subpath: 'content' } }] } });
  assert.equal(created.status, 201);
  const containers = new ContainerStore(dataRoot);
  const original = await containers.get(created.body.Id);
  const mount = original.mounts.find((entry) => entry.type === 'image');
  assert.equal(mount.imageId, assets.id);
  assert.equal(mount.readWrite, false);
  await containers.update(original.id, (container) => ({ ...container, state: { ...container.state, running: true, status: 'running' } }));

  try {
    for (const name of ['base:one', 'assets:one']) {
      const result = await call(socket, 'DELETE', '/images/' + name);
      assert.equal(result.status, 200, name);
      assert.deepEqual(result.body, [{ Untagged: name }]);
    }
    assert.equal((await images.find('base:two')).id, base.id);
    assert.equal((await images.find('assets:two')).id, assets.id);
    assert.equal((await call(socket, 'DELETE', '/images/base:two')).status, 409);
    assert.equal((await call(socket, 'DELETE', '/images/assets:two')).status, 409);
    for (const [name, image] of [['base:two', base], ['assets:two', assets]]) {
      const result = await call(socket, 'DELETE', '/images/' + name + '?force=1');
      assert.equal(result.status, 200, name);
      assert.deepEqual(result.body, [{ Untagged: name }]);
      assert.equal((await images.find(image.id)).id, image.id);
      await assert.rejects(images.find(name), { statusCode: 404 });
    }
    assert.equal((await call(socket, 'DELETE', '/images/' + base.id + '?force=1')).status, 409);
    assert.equal((await call(socket, 'DELETE', '/images/' + assets.id + '?force=1')).status, 409);
    assert.equal((await call(socket, 'POST', '/images/prune')).status, 200);
    assert.equal((await images.find(base.id)).id, base.id);
    assert.equal((await images.find(assets.id)).id, assets.id);
  } finally {
    await containers.update(original.id, (container) => ({ ...container, state: original.state }));
  }
  assert.equal((await call(socket, 'DELETE', '/containers/' + original.id)).status, 204);
  assert.equal((await call(socket, 'POST', '/images/prune?filters=' + encodeURIComponent('{"dangling":["true"]}'))).status, 200);
  await assert.rejects(images.find(base.id), { statusCode: 404 });
  await assert.rejects(images.find(assets.id), { statusCode: 404 });
});

test('Removing an index tag checks only the platform images that lose their last reference', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-index-use-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const variants = [];
  for (const architecture of ['amd64', 'arm64']) {
    variants.push(await saveLayeredBuildImage(images, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: ['fixture', architecture] }, tags: [] }));
  }
  const index = (await createImageIndex(images, variants)).indexDigest;
  for (const variant of await images.indexVariants(index)) {
    await images.commit({ ...variant, repoTags: ['multi:one'], repoDigests: [] });
  }
  await images.tag(variants[0].id, 'direct', 'one');
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});
  const created = await call(socket, 'POST', '/containers/create?name=index-user', { Image: 'direct:one',
    HostConfig: { NetworkMode: 'none' } });
  assert.equal(created.status, 201);
  const removed = await call(socket, 'DELETE', '/images/multi:one');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, [{ Untagged: 'multi:one' }, { Deleted: variants[1].id }]);
  assert.equal((await images.find('direct:one')).id, variants[0].id);
  await assert.rejects(images.find(variants[1].id), { statusCode: 404 });
  assert.equal((await call(socket, 'DELETE', '/images/direct:one')).status, 409);
  assert.equal((await call(socket, 'DELETE', '/containers/' + created.body.Id)).status, 204);
  assert.equal((await call(socket, 'DELETE', '/images/direct:one')).status, 200);
});

test('Image deletion prunes unreferenced parents unless requested otherwise', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-parent-prune-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const make = (name, base, tags = []) => saveLayeredBuildImage(images, { emptyRoot: root, layers: [],
    ...(base ? { base } : {}), platform: { os: 'linux', architecture: 'amd64' }, config: { Cmd: [name] }, tags });
  const base = await make('base');
  const middle = await make('middle', base);
  const child = await make('child', middle, ['child:latest']);
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});

  assert.equal((await call(socket, 'DELETE', '/images/child:latest?noprune=invalid')).status, 400);
  assert.equal((await images.find(child.id)).id, child.id);
  const preserved = await call(socket, 'DELETE', '/images/child:latest?noprune=1');
  assert.equal(preserved.status, 200);
  assert.deepEqual(preserved.body, [{ Untagged: 'child:latest' }, { Deleted: child.id }]);
  assert.equal((await images.find(middle.id)).id, middle.id);
  assert.equal((await images.find(base.id)).id, base.id);
  const pruned = await call(socket, 'DELETE', '/images/' + middle.id);
  assert.equal(pruned.status, 200);
  assert.deepEqual(pruned.body, [{ Deleted: middle.id }, { Deleted: base.id }]);
  await assert.rejects(images.find(base.id), { statusCode: 404 });

  const shared = await make('shared');
  const first = await make('first', shared);
  const second = await make('second', shared);
  const user = await call(socket, 'POST', '/containers/create?name=parent-user', { Image: shared.id,
    HostConfig: { NetworkMode: 'none' } });
  assert.equal(user.status, 201);
  assert.deepEqual((await call(socket, 'DELETE', '/images/' + first.id)).body, [{ Deleted: first.id }]);
  assert.deepEqual((await call(socket, 'DELETE', '/images/' + second.id)).body, [{ Deleted: second.id }]);
  assert.equal((await images.find(shared.id)).id, shared.id);
  assert.equal((await call(socket, 'DELETE', '/containers/' + user.body.Id)).status, 204);

  const tagged = await make('tagged', undefined, ['kept:latest']);
  const descendant = await make('descendant', tagged);
  assert.deepEqual((await call(socket, 'DELETE', '/images/' + descendant.id)).body, [{ Deleted: descendant.id }]);
  assert.equal((await images.find('kept')).id, tagged.id);
});
