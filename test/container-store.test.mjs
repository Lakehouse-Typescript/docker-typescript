import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerStore } from '../dist/containers/store.js';

function record(name, id, createdAt = '2026-01-01T00:00:00.000Z') {
  return {
    id, name, createdAt, imageReference: 'example:latest', imageId: 'sha256:1234', imageConfig: {},
    bundlePath: '/bundles/' + id, rootfsPath: '/rootfs/' + id,
    stdoutPath: '/logs/' + id + '.out', stderrPath: '/logs/' + id + '.err', runtimeLogPath: '/logs/' + id + '.runtime',
    pidPath: '/pids/' + id, config: {}, hostConfig: {}, networkingConfig: {}, network: {}, mounts: [], args: [], links: [], state: {},
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-container-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  return { root, store };
}

test('Container store creates, resolves, updates, renames and removes records', async (t) => {
  const { store } = await fixture(t);
  await store.ensureNameAvailable('available');
  const first = await store.create(record('first', 'shared-one', '2026-01-01T00:00:00.000Z'));
  const second = await store.create({ ...record('second', undefined, '2026-01-02T00:00:00.000Z'), id: undefined });
  assert.match(second.id, /^[a-f0-9]{64}$/);
  assert.deepEqual((await store.list()).map((container) => container.name), ['second', 'first']);
  assert.equal((await store.get('/first')).id, first.id);
  assert.equal((await store.get(second.id.slice(0, 12))).id, second.id);

  await assert.rejects(store.get('  '), { statusCode: 404 });
  await assert.rejects(store.get('missing'), { statusCode: 404 });
  await assert.rejects(store.create(record('first', 'duplicate')), { statusCode: 409 });
  await assert.rejects(store.ensureNameAvailable('bad/'), { statusCode: 400 });
  await assert.rejects(store.ensureNameAvailable('first'), { statusCode: 409 });

  const updated = await store.update(first.id, (current) => ({ ...current, state: { Status: 'running' } }));
  assert.equal(updated.state.Status, 'running');
  await assert.rejects(store.update(first.id, (current) => ({ ...current, id: 'changed' })), { statusCode: 400 });
  const renamed = await store.rename(second.id, '/renamed');
  assert.equal(renamed.name, 'renamed');
  await assert.rejects(store.rename(first.id, 'bad/'), { statusCode: 400 });
  await assert.rejects(store.rename(first.id, 'renamed'), { statusCode: 409 });
  assert.equal((await store.remove('renamed')).id, second.id);
  await assert.rejects(store.get('renamed'), { statusCode: 404 });

  await store.create(record('prefix-one', 'shared-two'));
  await store.create(record('prefix-two', 'shared-three'));
  await assert.rejects(store.get('shared'), { statusCode: 400, message: 'multiple IDs found with provided prefix: shared' });
});

test('Container store upgrades legacy records and quarantines malformed metadata', async (t) => {
  const { store } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const legacy = record('legacy', 'legacy-id');
  delete legacy.links;
  await writeFile(join(store.containersDirectory, 'legacy.json'), JSON.stringify(legacy));
  await writeFile(join(store.containersDirectory, 'ignored.tmp'), 'not a record');
  await mkdir(join(store.containersDirectory, 'directory.json'));
  assert.deepEqual((await store.list())[0].links, []);

  const malformed = join(store.containersDirectory, 'malformed.json');
  await writeFile(malformed, '{');
  assert.deepEqual((await store.list()).map(({ name }) => name), ['legacy']);
  const quarantine = join(store.dataRoot, 'containers', 'quarantine');
  let files = await readdir(quarantine);
  assert.equal(await readFile(join(quarantine, files.find((name) => name.startsWith('malformed.json.'))), 'utf8'), '{');
  const invalid = join(store.containersDirectory, 'invalid.json');
  await writeFile(invalid, JSON.stringify({ ...record('invalid', 'invalid-id'), links: [{}] }));
  assert.equal((await store.list()).length, 1);
  files = await readdir(quarantine);
  assert.equal(JSON.parse(await readFile(join(quarantine, files.find((name) => name.startsWith('invalid.json.'))), 'utf8')).links.length, 1);
  await writeFile(invalid, '[]');
  assert.equal((await store.list()).length, 1);
});

test('Container store skips records removed during a directory listing', async (t) => {
  const { store } = await fixture(t);
  await store.save(record('raced', 'raced-id'));
  const readRecord = store.readRecord.bind(store);
  store.readRecord = async (path) => {
    await rm(path);
    return readRecord(path);
  };
  assert.deepEqual(await store.list(), []);
});

test('Container store releases write locks and removes failed temporary records', async (t) => {
  const { store } = await fixture(t);
  const broken = record('circular', 'circular-id');
  broken.config.self = broken.config;
  await assert.rejects(store.save(broken), TypeError);
  assert.deepEqual(await readdir(store.containersDirectory), []);
  await store.save(record('saved', 'saved-id'));
  assert.equal((await store.get('saved-id')).name, 'saved');
});
