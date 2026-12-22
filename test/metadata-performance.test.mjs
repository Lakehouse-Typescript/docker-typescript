import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerStore } from '../dist/containers/store.js';
import { ImageStore } from '../dist/images/store.js';

const hex = (number) => number.toString(16).padStart(64, '0');
const digest = (number) => 'sha256:' + hex(number);

function container(number) {
  const id = hex(number);
  return {
    id, name: 'container-' + number, createdAt: '2026-01-01T00:00:00.000Z',
    imageReference: 'example:latest', imageId: digest(number), imageConfig: {},
    bundlePath: '/bundle/' + id, rootfsPath: '/rootfs/' + id, stdoutPath: '/stdout/' + id,
    stderrPath: '/stderr/' + id, runtimeLogPath: '/runtime/' + id, pidPath: '/pid/' + id,
    config: { Labels: { value: 'original' } }, hostConfig: {}, networkingConfig: {},
    network: {}, mounts: [], args: [], links: [], state: {},
  };
}

function image(number, tags = []) {
  const id = digest(number);
  return {
    id, configDigest: id, manifestDigest: id, indexDigest: null,
    registry: 'docker.io', repository: 'example', platform: { os: 'linux', architecture: 'amd64' },
    repoTags: tags, repoDigests: [], size: 1, lastTagTime: null,
    manifest: { schemaVersion: 2, config: { digest: id, size: 1, mediaType: 'test' }, layers: [] },
    config: { os: 'linux', architecture: 'amd64', config: { Labels: { value: 'original' } } },
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Container metadata loads once, updates its indexes, and detects atomic replacements', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  for (let n = 1; n <= 64; n++) {await store.save(container(n));}

  let reads = 0;
  const readRecord = store.readRecord.bind(store);
  store.readRecord = async (path) => {reads++; return readRecord(path);};
  await Promise.all(Array.from({ length: 16 }, () => store.get(hex(64))));
  assert.equal(reads, 64);
  const result = await store.get('container-64');
  result.config.Labels.value = 'changed';
  assert.equal((await store.get(hex(64))).config.Labels.value, 'original');
  const listed = await store.list();
  listed[0].state.changed = true;
  assert.equal((await store.get(listed[0].id)).state.changed, undefined);

  await store.rename(hex(64), 'renamed');
  await store.update('renamed', (current) => ({ ...current, state: { changed: true } }));
  await store.remove(hex(1));
  assert.equal((await store.get('renamed')).state.changed, true);
  await assert.rejects(store.get('container-64'), { statusCode: 404 });
  await assert.rejects(store.get(hex(1)), { statusCode: 404 });
  assert.equal(reads, 64);

  const path = join(store.containersDirectory, hex(64) + '.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path + '.replacement', JSON.stringify({ ...record, name: 'external' }));
  await rename(path + '.replacement', path);
  assert.equal((await store.get('external')).id, hex(64));
  await assert.rejects(store.get('renamed'), { statusCode: 404 });
});

test('Image metadata indexes track tags and isolate returned records', async (t) => {
  const root = await fixture(t);
  const writer = new ImageStore(root);
  await writer.initialize();
  for (let n = 1; n <= 32; n++) {await writer.commit(image(n, ['example:' + n]));}
  const committed = await writer.commit(image(32, ['extra:latest']));
  committed.tagImages['example:32'].config.config.Labels.value = 'changed';
  assert.equal((await writer.find('example:32')).config.config.Labels.value, 'original');

  const store = new ImageStore(root);
  await store.initialize();
  let reads = 0;
  const readRecord = store.readRecord.bind(store);
  store.readRecord = async (path) => {reads++; return readRecord(path);};
  await Promise.all(Array.from({ length: 16 }, () => store.find('example:32')));
  assert.equal(reads, 32);
  const found = await store.find(digest(32));
  found.config.config.Labels.value = 'changed';
  const summaries = await store.summary();
  summaries[0].RepoTags.push('unexpected');
  assert.equal((await store.find(digest(32))).config.config.Labels.value, 'original');
  assert.equal((await store.find(digest(1))).repoTags.includes('unexpected'), false);

  await store.tag('example:32', 'alias', 'latest');
  assert.equal((await store.find('alias:latest')).id, digest(32));
  assert.equal(reads, 32);
  await writer.commit(image(33, ['external:latest']));
  assert.equal((await store.find('external:latest')).id, digest(33));
  await store.remove('alias:latest');
  await assert.rejects(store.find('alias:latest'), { statusCode: 404 });
  assert.equal((await store.find('example:32')).id, digest(32));
});

test('Image index changes are visible to a second store', async (t) => {
  const root = await fixture(t);
  const writer = new ImageStore(root);
  await writer.initialize();
  const indexDigest = digest(1000);
  await writer.commit({ ...image(1, ['multi:latest']), indexDigest, indexBlobs: [] });
  const reader = new ImageStore(root);
  await reader.initialize();
  assert.equal((await reader.find('multi:latest')).id, digest(1));
  await writer.tag('multi:latest', 'multi', 'alias', true);
  assert.equal((await reader.find('multi:alias')).id, digest(1));
  await writer.remove('multi:latest');
  await assert.rejects(reader.find('multi:latest'), { statusCode: 404 });
  assert.equal((await reader.find('multi:alias')).id, digest(1));
});

test('Concurrent reads preserve serialized container updates', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  await store.save({ ...container(1), state: { exitCode: 0 } });
  await store.get(hex(1));
  await Promise.all([
    ...Array.from({ length: 25 }, () => store.update(hex(1), (current) => ({
      ...current, state: { ...current.state, exitCode: current.state.exitCode + 1 },
    }))),
    ...Array.from({ length: 25 }, () => store.list()),
  ]);
  assert.equal((await store.get(hex(1))).state.exitCode, 25);

  const broken = container(1);
  broken.config.self = broken.config;
  await assert.rejects(store.save(broken), TypeError);
  assert.equal((await store.get(hex(1))).state.exitCode, 25);
  await assert.rejects(store.save({ ...container(1), links: [{}] }), { statusCode: 500 });
  assert.equal((await store.list()).length, 1);
  await store.save(container(1));
  assert.equal((await store.get(hex(1))).name, 'container-1');
});

test('Reads keep the committed view while a metadata write is in progress', async (t) => {
  const root = await fixture(t);
  const store = new ContainerStore(root);
  await store.initialize();
  await store.save(container(1));
  await store.get(hex(1));
  let reads = 0;
  const readRecord = store.readRecord.bind(store);
  store.readRecord = async (path) => {reads++; return readRecord(path);};

  let enter, proceed;
  const entered = new Promise((resolve) => {enter = resolve;});
  const resume = new Promise((resolve) => {proceed = resolve;});
  const beginChange = store.records.beginChange.bind(store.records);
  const temp = join(store.containersDirectory, 'pending.tmp');
  store.records.beginChange = async () => {
    const snapshot = await beginChange();
    await writeFile(temp, 'pending');
    enter();
    await resume;
    return snapshot;
  };
  const update = store.update(hex(1), (current) => ({ ...current, name: 'updated' }));
  try {
    await entered;
    const results = await Promise.all(Array.from({ length: 16 }, () => store.get(hex(1))));
    assert.ok(results.every((item) => item.name === 'container-1'));
    assert.equal(reads, 0);
  } finally {
    await rm(temp, { force: true });
    proceed();
    await update;
  }
  assert.equal((await store.get(hex(1))).name, 'updated');
});
