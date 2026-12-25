import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { moveEntry, setAsideManagedPaths } from '../dist/containers/managed-paths.js';
import { addOwnershipChanges, carryOwnership, filesystemChanges, indexFilesystem, parentsOf } from '../dist/images/filesystem-index.js';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'docker-ts-managed-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  await mkdir(join(root, 'etc'), { recursive: true });
  return { base, root, storage: join(base, 'storage') };
}

test('Files of the daemon do not reach the image', async (t) => {
  const { root, storage } = await fixture(t);
  await writeFile(join(root, 'etc/hosts'), 'of the image');
  await utimes(join(root, 'etc'), 1000, 1000);
  const managed = await setAsideManagedPaths(root, storage, ['/cache/deep', '/etc/hosts']);
  assert.ok(managed.paths.includes('etc/hosts') && managed.paths.includes('etc/resolv.conf') && managed.paths.includes('cache/deep'));
  await writeFile(join(root, 'etc/hosts'), 'of the daemon');
  await writeFile(join(root, 'etc/resolv.conf'), 'of the daemon');
  await mkdir(join(root, 'cache/deep'), { recursive: true });
  await managed.restore();
  await managed.restoreTimes({ changed: new Set(), removed: new Set() });
  assert.deepEqual(await readdir(join(root, 'etc')), ['hosts']);
  assert.equal(await readFile(join(root, 'etc/hosts'), 'utf8'), 'of the image');
  assert.equal((await lstat(join(root, 'etc'))).mtimeMs, 1_000_000);
  assert.deepEqual(await readdir(root), ['etc'], 'directories that only hold a mount disappear');
});

test('Parents of a mount stay when the command put files into them', async (t) => {
  const { root, storage } = await fixture(t);
  await utimes(join(root, 'etc'), 1000, 1000);
  const managed = await setAsideManagedPaths(root, storage, ['/cache/deep']);
  await mkdir(join(root, 'cache/deep'), { recursive: true });
  await writeFile(join(root, 'cache/result'), '');
  await writeFile(join(root, 'etc/new'), '');
  await managed.restore();
  await managed.restoreTimes({ changed: new Set(['etc/new', 'cache/result']), removed: new Set() });
  assert.deepEqual(await readdir(join(root, 'cache')), ['result']);
  assert.notEqual((await lstat(join(root, 'etc'))).mtimeMs, 1_000_000, 'the command wrote to this directory');
});

test('A parent that became a link is not followed', async (t) => {
  const { base, root, storage } = await fixture(t);
  await mkdir(join(base, 'outside/deep'), { recursive: true });
  await writeFile(join(base, 'outside/deep/precious'), '');
  const managed = await setAsideManagedPaths(root, storage, ['/cache/deep']);
  await symlink(join(base, 'outside'), join(root, 'cache'));
  await managed.restore();
  assert.deepEqual(await readdir(join(base, 'outside/deep')), ['precious']);

  await rm(join(root, 'cache'));
  await mkdir(join(root, 'cache/deep'), { recursive: true });
  const replaced = await setAsideManagedPaths(root, storage, ['/cache/deep']);
  await rm(join(root, 'cache'), { recursive: true });
  await symlink(join(base, 'outside'), join(root, 'cache'));
  await assert.rejects(replaced.restore(), { statusCode: 400, message: 'Build mount destination traverses a non-directory: /cache/deep' });
  assert.deepEqual(await readdir(join(base, 'outside/deep')), ['precious']);
});

test('Mount targets must be inside the root filesystem', async (t) => {
  const { root, storage } = await fixture(t);
  await assert.rejects(setAsideManagedPaths(root, storage, ['/']), { statusCode: 400 });
  await assert.rejects(setAsideManagedPaths(root, storage, ['relative']), { statusCode: 400 });
  await assert.rejects(setAsideManagedPaths(root, storage, ['/a/../../b']), { statusCode: 400 });
});

test('Read-only directories move with their mode', async (t) => {
  const { base, root } = await fixture(t);
  await mkdir(join(root, 'closed'));
  await chmod(join(root, 'closed'), 0o555);
  await moveEntry(join(root, 'closed'), join(base, 'moved'));
  assert.equal((await lstat(join(base, 'moved'))).mode & 0o7777, 0o555);
  await assert.rejects(moveEntry(join(root, 'closed'), join(base, 'again')), { code: 'ENOENT' });
});

test('Two indexes of a tree show what changed', async (t) => {
  const { root } = await fixture(t);
  for (const name of ['same', 'content', 'mode', 'gone', 'type', 'moved']) {await writeFile(join(root, 'etc', name), 'aa');}
  const before = await indexFilesystem(root);
  await writeFile(join(root, 'etc/content'), 'bb');
  await chmod(join(root, 'etc/mode'), 0o600);
  await rm(join(root, 'etc/gone'));
  await rm(join(root, 'etc/type'));
  await mkdir(join(root, 'etc/type'));
  await mkdir(join(root, 'run/lock'), { recursive: true });
  const { rename } = await import('node:fs/promises');
  await rename(join(root, 'etc/moved'), join(root, 'etc/renamed'));
  const after = await indexFilesystem(root);
  const { changed, removed } = filesystemChanges(before, after, ['/run']);
  assert.deepEqual([...changed].sort(), ['etc', 'etc/content', 'etc/mode', 'etc/renamed', 'etc/type']);
  assert.deepEqual([...removed].sort(), ['etc/gone', 'etc/moved', 'etc/type']);
  assert.deepEqual(parentsOf('a/b/c'), ['a/b', 'a']);

  const owners = new Map([['etc/moved', { uid: 5, gid: 5 }], ['etc/type', { uid: 6, gid: 6 }], ['etc/same', { uid: 7, gid: 7 }]]);
  const carried = carryOwnership(before, owners, after);
  assert.deepEqual([...carried].sort(), [['etc/renamed', { uid: 5, gid: 5 }], ['etc/same', { uid: 7, gid: 7 }]]);
  const changes = { changed: new Set(), removed: new Set() };
  addOwnershipChanges(changes, owners, carried, after);
  assert.deepEqual([...changes.changed].sort(), ['etc/renamed', 'etc/type']);
  await assert.rejects(async () => {
    const abort = AbortSignal.abort();
    for (let index = 0; index < 3000; index += 1) {await writeFile(join(root, 'etc', 'many' + index), '');}
    await indexFilesystem(root, abort);
  }, { name: 'AbortError' });
});
