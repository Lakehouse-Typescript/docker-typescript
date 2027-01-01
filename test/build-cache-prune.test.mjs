import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireRunCacheMountLock, activateRunCacheMount, buildCacheUsage, getBuildInstructionCache,
  isRunCacheMountActive, lockRunCaches, pruneBuildCache,
} from '../dist/images/build.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cache-prune-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'].map((value) => value.repeat(64));
  const records = join(root, 'build-cache-v2', 'records');
  const snapshots = join(root, 'build-cache-v2', 'snapshots');
  const mounts = join(root, 'build-cache-v2', 'run-mounts');
  const legacy = join(root, 'build-cache-v1');
  await Promise.all([records, snapshots, mounts, legacy].map((path) => mkdir(path, { recursive: true })));
  const data = Buffer.from('shared snapshot');
  const digest = createHash('sha256').update(data).digest('hex');
  const snapshot = join(snapshots, digest + '.tar');
  await writeFile(snapshot, data);
  const metadata = (key, extra = {}) => ({
    version: 1, key, snapshotDigest: digest, snapshotSize: data.length, config: {},
    platform: { os: 'linux', architecture: 'amd64' }, shell: ['/bin/sh', '-c'], history: [],
    description: 'COPY source', createdAt: '2025-01-01T00:00:00.000Z',
    lastUsedAt: '2025-01-02T00:00:00.000Z', usageCount: 2, ...extra,
  });
  for (const [key, value] of [
    [keys[0], metadata(keys[0])],
    [keys[1], metadata(keys[1], { parentKey: keys[0] })],
    [keys[2], metadata(keys[2], { snapshotDigest: '0'.repeat(64) })],
    [keys[3], { invalid: true }],
  ]) {await writeFile(join(records, key + '.json'), JSON.stringify(value));}
  await writeFile(join(legacy, keys[4] + '.json'), JSON.stringify({ version: 1, key: keys[4], imageId: 'sha256:legacy' }));
  await writeFile(join(records, 'ignored'), 'ignored');
  const mount = join(mounts, keys[5]);
  await mkdir(mount);
  await writeFile(join(mount, 'file'), 'mount content');
  await symlink(join(root, 'outside'), join(mount, 'link'));
  return { root, keys, records, snapshot, mount, data };
}

test('Build cache usage counts shared snapshots and active mounts once', async (t) => {
  const { root, keys, records, snapshot, mount, data } = await fixture(t);
  await mkdir(join(root, 'build-cache-v1', '9'.repeat(64) + '.json'));
  await mkdir(join(records, '7'.repeat(64) + '.json'));
  const symlinkedKey = '8'.repeat(64);
  const symlinkedMetadata = join(root, 'symlinked-metadata.json');
  await writeFile(symlinkedMetadata, JSON.stringify({ version: 1, key: symlinkedKey,
    snapshotDigest: 'f'.repeat(64), snapshotSize: 0, config: {}, platform: { os: 'linux', architecture: 'amd64' },
    shell: [], history: [], description: 'symlinked record', createdAt: '2025-01-01T00:00:00.000Z',
    lastUsedAt: '2025-01-01T00:00:00.000Z', usageCount: 0 }));
  await symlink(symlinkedMetadata, join(records, symlinkedKey + '.json'));
  await symlink(symlinkedMetadata, join(root, 'build-cache-v1', symlinkedKey + '.json'));
  await symlink(mount, join(root, 'build-cache-v2', 'run-mounts', '9'.repeat(64)));
  const release1 = activateRunCacheMount(mount);
  const release2 = activateRunCacheMount(mount);
  t.after(() => {release1(); release2();});
  const usage = await buildCacheUsage(root);
  assert.equal(usage.TotalCount, 4);
  assert.equal(usage.ActiveCount, 1);
  assert.equal(usage.Items.filter((item) => item.Shared).length, 2);
  assert.deepEqual(usage.Items.find((item) => item.ID === keys[1]).Parents, [keys[0]]);
  const recordBytes = await Promise.all([keys[0], keys[1]].map(async (key) => (await stat(join(records, key + '.json'))).size));
  const legacyBytes = (await stat(join(root, 'build-cache-v1', keys[4] + '.json'))).size;
  const mountSize = usage.Items.find((item) => item.ID === keys[5]).Size;
  assert.equal(usage.TotalSize, recordBytes[0] + recordBytes[1] + legacyBytes + data.length + mountSize);
  assert.equal(usage.Reclaimable, usage.TotalSize - mountSize);
  assert.equal((await getBuildInstructionCache(root, keys[0])).key, keys[0]);
  assert.equal(await getBuildInstructionCache(root, keys[2]), undefined);
  await assert.rejects(access(join(records, keys[2] + '.json')));
  assert.equal(await getBuildInstructionCache(root, keys[3]), undefined);
  assert.equal(await getBuildInstructionCache(root, 'bad'), undefined);
  release1();
  assert.equal(isRunCacheMountActive(mount), true);
  release2();
  release2();
  assert.equal(isRunCacheMountActive(mount), false);
  await access(snapshot);
});

test('Empty cache usage and incomplete records report only usable entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-empty-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await buildCacheUsage(root), { ActiveCount: 0, TotalCount: 0, Reclaimable: 0, TotalSize: 0, Items: [] });
  const legacy = join(root, 'build-cache-v1');
  const records = join(root, 'build-cache-v2', 'records');
  const mounts = join(root, 'build-cache-v2', 'run-mounts');
  await Promise.all([legacy, records, mounts].map((path) => mkdir(path, { recursive: true })));
  await writeFile(join(legacy, 'a'.repeat(64) + '.json'), '{');
  await writeFile(join(records, 'b'.repeat(64) + '.json'), JSON.stringify({ version: 1, key: 'b'.repeat(64),
    snapshotDigest: 'c'.repeat(64), snapshotSize: 2 }));
  await writeFile(join(mounts, 'd'.repeat(64)), 'not a mount');
  assert.deepEqual(await buildCacheUsage(root), { ActiveCount: 0, TotalCount: 0, Reclaimable: 0, TotalSize: 0, Items: [] });
  assert.equal((await pruneBuildCache(root, { all: true })).CachesDeleted.length, 2);
});

test('Build cache pruning reports unreadable record directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cache-prune-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'build-cache-v2'), { recursive: true });
  await writeFile(join(root, 'build-cache-v2', 'records'), 'not a directory');
  await assert.rejects(pruneBuildCache(root, { all: true }), { code: 'ENOTDIR' });
});

test('Build cache pruning respects references, filters, capacity and active mounts', async (t) => {
  const { root, keys, snapshot, mount } = await fixture(t);
  const release = activateRunCacheMount(mount);
  t.after(release);
  assert.deepEqual((await pruneBuildCache(root, { maxUsedSpace: 1_000_000 })).CachesDeleted, []);
  assert.deepEqual((await pruneBuildCache(root, { until: [0] })).CachesDeleted, []);
  const first = await pruneBuildCache(root, { filters: { id: [keys[0].slice(0, 12)], shared: ['true'] } });
  assert.deepEqual(first.CachesDeleted, [keys[0]]);
  await access(snapshot);
  const second = await pruneBuildCache(root, { filters: { parent: [keys[0]], private: ['1'], type: ['regular'] } });
  assert.deepEqual(second.CachesDeleted, [keys[1]]);
  await assert.rejects(access(snapshot));
  const remaining = await pruneBuildCache(root, { all: true, filters: { inuse: ['false'], description: ['Build result'] } });
  assert.deepEqual(remaining.CachesDeleted, [keys[4]]);
  assert.deepEqual((await pruneBuildCache(root, { all: true, filters: { type: ['exec.cachemount'] } })).CachesDeleted, []);
  await access(join(mount, 'file'));
  release();
  assert.deepEqual((await pruneBuildCache(root)).CachesDeleted, [keys[2], keys[3]]);
  const final = await pruneBuildCache(root, { all: true, minFreeSpace: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(final.CachesDeleted, [keys[5]]);
  assert.ok(final.SpaceReclaimed > 0);
  await assert.rejects(readFile(join(mount, 'file')));
});

test('Run cache mount locks serialize callers and release cancelled waiters', async () => {
  const key = 'cache-mount-lock-fixture';
  const release = await acquireRunCacheMountLock(key);
  const controller = new AbortController();
  const cancelled = acquireRunCacheMountLock(key, controller.signal);
  const next = acquireRunCacheMountLock(key);
  controller.abort(new Error('cancelled'));
  await assert.rejects(cancelled, /cancelled/);
  let acquired = false;
  void next.then(() => {acquired = true;});
  await Promise.resolve();
  assert.equal(acquired, false);
  release();
  release();
  const releaseNext = await next;
  assert.equal(acquired, true);
  releaseNext();
});

test('Pre-aborted cache lock waiters remove their abandoned lock after the owner releases', async () => {
  const key = 'cache-mount-pre-aborted-fixture';
  const release = await acquireRunCacheMountLock(key);
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  await assert.rejects(acquireRunCacheMountLock(key, controller.signal), /already cancelled/);
  release();
  await new Promise((resolve) => setImmediate(resolve));

  const nextRelease = await acquireRunCacheMountLock(key);
  nextRelease();
});

test('Build cache pruning ignores unknown filters and stops at its capacity target', async (t) => {
  const { root, keys, records } = await fixture(t);
  assert.deepEqual((await pruneBuildCache(root, { filters: { unknown: ['value'] } })).CachesDeleted, []);
  assert.deepEqual((await pruneBuildCache(root, { filters: { id: [], unknown: ['value'] } })).CachesDeleted, []);

  await Promise.all(keys.slice(2, 4).map((key) => rm(join(records, key + '.json'))));
  const sameTime = new Date('2025-01-01T00:00:00Z');
  for (const key of keys.slice(0, 2)) {await utimes(join(records, key + '.json'), sameTime, sameTime);}
  const usage = await buildCacheUsage(root);
  const firstRecordSize = (await stat(join(records, keys[0] + '.json'))).size;
  const pruned = await pruneBuildCache(root, { all: true, maxUsedSpace: usage.TotalSize - firstRecordSize });
  assert.deepEqual(pruned.CachesDeleted, [keys[0]]);
  assert.equal((await buildCacheUsage(root)).TotalSize, usage.TotalSize - firstRecordSize);
});

test('Build cache pruning preserves the reserved capacity when a record is too large', async (t) => {
  const { root, keys, records, mount } = await fixture(t);
  await Promise.all(keys.slice(1, 4).map((key) => rm(join(records, key + '.json'))));
  await rm(join(root, 'build-cache-v1'), { recursive: true, force: true });
  await rm(mount, { recursive: true, force: true });
  const usage = await buildCacheUsage(root);
  assert.deepEqual((await pruneBuildCache(root, { all: true, reservedSpace: usage.TotalSize - 1 })).CachesDeleted, []);
});

test('Build cache usage and pruning surface malformed cache directories', async (t) => {
  const roots = [];
  const root = async () => {
    const value = await mkdtemp(join(tmpdir(), 'docker-ts-cache-invalid-root-'));
    roots.push(value);
    return value;
  };
  t.after(() => Promise.all(roots.map((value) => rm(value, { recursive: true, force: true }))));

  const legacyFile = await root();
  await writeFile(join(legacyFile, 'build-cache-v1'), 'not a directory');
  await assert.rejects(buildCacheUsage(legacyFile), { code: 'ENOTDIR' });
  await assert.rejects(pruneBuildCache(legacyFile), { code: 'ENOTDIR' });

  const recordsFile = await root();
  await mkdir(join(recordsFile, 'build-cache-v1'));
  await mkdir(join(recordsFile, 'build-cache-v2'));
  await writeFile(join(recordsFile, 'build-cache-v2', 'records'), 'not a directory');
  await assert.rejects(buildCacheUsage(recordsFile), { code: 'ENOTDIR' });

  const mountsFile = await root();
  await Promise.all(['build-cache-v1', 'build-cache-v2/records', 'build-cache-v2/snapshots']
    .map((path) => mkdir(join(mountsFile, path), { recursive: true })));
  await writeFile(join(mountsFile, 'build-cache-v2', 'run-mounts'), 'not a directory');
  await assert.rejects(buildCacheUsage(mountsFile), { code: 'ENOTDIR' });
  await assert.rejects(pruneBuildCache(mountsFile), { code: 'ENOTDIR' });
});

test('Opposite cache mount orders serialize and cancellation releases partial locks', async () => {
  const signal = AbortSignal.timeout(3000);
  const acquire = (ids, abort = signal) => lockRunCaches('cache-test', ids, abort);
  const run = async (ids) => {
    const release = await acquire(ids);
    try {await new Promise(resolve => setImmediate(resolve));} finally {release();}
  };
  await Promise.all([run(['a', 'b', 'a']), run(['b', 'a'])]);
  const release = await acquire(['b']);
  const controller = new AbortController();
  const waiting = acquire(['a', 'b'], controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await run(['a']);
  release();
});
