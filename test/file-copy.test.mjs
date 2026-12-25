import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyFiles, createCopyDirectory } from '../dist/images/file-copy.js';
import { setOwnership, writeOwnership } from '../dist/images/root-ownership.js';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'docker-ts-file-copy-'));
  t.after(async () => {
    execFileSync('chmod', ['-R', 'u+rwx', base]);
    await rm(base, { recursive: true, force: true });
  });
  const [source, root, work] = ['source', 'root', 'work'].map((name) => join(base, name));
  for (const path of [source, root, work]) {await mkdir(path);}
  const owners = new Map();
  const copy = (from, to, options = {}) => copyFiles({ source: join(source, from), sourceRoot: source,
    target: { root, path: join(root, to), owners }, workDirectory: work, ...options });
  const mode = async (path) => ((await lstat(join(root, path))).mode & 0o7777).toString(8);
  return { source, root, work, owners, copy, mode };
}

test('Copied files keep their mode, time, links and content', async (t) => {
  const { source, root, work, copy, mode } = await fixture(t);
  await mkdir(join(source, 'tree/sub'), { recursive: true });
  await writeFile(join(source, 'tree/one'), 'one', { mode: 0o640 });
  await chmod(join(source, 'tree/one'), 0o4750);
  await link(join(source, 'tree/one'), join(source, 'tree/sub/same'));
  await symlink('../one', join(source, 'tree/sub/link'));
  execFileSync('mkfifo', [join(source, 'tree/pipe')]);
  await utimes(join(source, 'tree/one'), 1000, 1000);
  await chmod(join(source, 'tree/sub'), 0o555);
  await utimes(join(source, 'tree/sub'), 2000, 2000);

  await copy('tree', 'new/place');
  assert.deepEqual((await readdir(join(root, 'new/place'))).sort(), ['one', 'pipe', 'sub']);
  const [one, same] = await Promise.all(['one', 'sub/same'].map((path) => stat(join(root, 'new/place', path))));
  assert.equal(one.ino, same.ino, 'hard links stay hard links');
  assert.deepEqual([one.mtimeMs, one.nlink], [1_000_000, 2]);
  assert.equal(await mode('new/place/one'), '4750');
  assert.equal(await readlink(join(root, 'new/place/sub/link')), '../one');
  assert.ok((await lstat(join(root, 'new/place/pipe'))).isFIFO());
  assert.deepEqual([await mode('new'), await mode('new/place'), await mode('new/place/sub')], ['755', '755', '555']);
  assert.equal((await lstat(join(root, 'new/place/sub'))).mtimeMs, 2_000_000);
  assert.deepEqual(await readdir(work), [], 'nothing is left in the work directory');
});

test('A directory of the image keeps its mode, and its subdirectories take the new one', async (t) => {
  const { source, root, copy, mode } = await fixture(t);
  await mkdir(join(source, 'tree/sub'), { recursive: true });
  await writeFile(join(source, 'tree/sub/new'), 'new');
  await chmod(join(source, 'tree/sub'), 0o750);
  await mkdir(join(root, 'dir/sub'), { recursive: true });
  await writeFile(join(root, 'dir/sub/old'), 'old');
  await chmod(join(root, 'dir'), 0o711);
  await copy('tree', 'dir');
  assert.deepEqual([await mode('dir'), await mode('dir/sub')], ['711', '750']);
  assert.deepEqual((await readdir(join(root, 'dir/sub'))).sort(), ['new', 'old']);
});

test('New owners, modes and times apply to files and new directories', async (t) => {
  const { source, root, owners, copy, mode } = await fixture(t);
  await mkdir(join(source, 'tree'));
  await writeFile(join(source, 'tree/run.sh'), '#!/bin/sh');
  await symlink('run.sh', join(source, 'tree/link'));
  await mkdir(join(root, 'old'));
  await copy('tree', 'old/a/b', { owner: { uid: 7, gid: 8 }, mode: 0o4711, time: 5000 });
  assert.deepEqual([await mode('old/a'), await mode('old/a/b'), await mode('old/a/b/run.sh')], ['711', '711', '4711']);
  assert.equal((await lstat(join(root, 'old/a/b/link'))).mtimeMs, 5_000_000);
  assert.equal((await lstat(join(root, 'old/a'))).mtimeMs, 5_000_000);
  assert.deepEqual([...owners].sort(), ['old/a', 'old/a/b', 'old/a/b/link', 'old/a/b/run.sh'].map((path) => [path, { uid: 7, gid: 8 }]));
  await copy('tree', 'x/y', { owner: { uid: 7, gid: 8 }, classic: true });
  assert.deepEqual([owners.get('x'), owners.get('x/y')], [undefined, { uid: 7, gid: 8 }], 'the classic builder changes only the last directory');
  await copy('tree/run.sh', 'symbolic', { mode: 'u=rwx,go=r' });
  assert.equal(await mode('symbolic'), '744');
});

test('Recorded owners of the source are copied', async (t) => {
  const { source, owners, copy } = await fixture(t);
  await mkdir(join(source, 'tree'));
  await writeFile(join(source, 'tree/mine'), '');
  await writeFile(join(source, 'tree/roots'), '');
  const recorded = new Map();
  setOwnership(recorded, 'tree/mine', { uid: 1000, gid: 1001 });
  await writeOwnership(source, recorded);
  t.after(() => rm(source + '.ownership.json', { force: true }));
  await copy('tree', 'to');
  assert.deepEqual([...owners], [['to/mine', { uid: 1000, gid: 1001 }]]);
});

test('Files from a client lose their set-user-ID bits', async (t) => {
  const { source, copy, mode, root } = await fixture(t);
  await writeFile(join(source, 'tool'), 'x');
  await chmod(join(source, 'tool'), 0o6755);
  await utimes(join(source, 'tool'), 3000, 3000);
  await copy('tool', 'bin/tool', { received: true });
  assert.equal(await mode('bin/tool'), '755');
  assert.equal((await stat(join(root, 'bin/tool'))).mtimeMs, 3_000_000);
  await copy('tool', 'kept');
  assert.equal(await mode('kept'), '6755');
});

test('Filters copy only the directories that they need', async (t) => {
  const { source, root, copy } = await fixture(t);
  for (const path of ['a/b', 'empty', 'c']) {await mkdir(join(source, 'tree', path), { recursive: true });}
  for (const path of ['a/b/keep.txt', 'a/skip.md', 'c/skip.md']) {await writeFile(join(source, 'tree', path), path);}
  await copy('tree', '.', { includes: (path) => path.endsWith('.txt') });
  assert.deepEqual(await readdir(root), ['a']);
  assert.deepEqual(await readdir(join(root, 'a')), ['b']);
  await copy('tree', 'none', { includes: () => false });
  assert.deepEqual(await readdir(join(root, 'none')), []);
});

test('Entries of another type are an error, or are replaced', async (t) => {
  const { source, root, copy } = await fixture(t);
  await mkdir(join(source, 'tree/name'), { recursive: true });
  await writeFile(join(source, 'file'), 'new');
  await writeFile(join(root, 'name'), 'a file');
  await mkdir(join(root, 'directory'));
  await symlink('/nowhere', join(root, 'link'));
  await assert.rejects(copy('tree', '.'), { statusCode: 400, message: 'cannot copy to non-directory: /name' });
  await assert.rejects(copy('file', 'directory'), { statusCode: 400, message: 'cannot replace to directory /directory with file' });
  await assert.rejects(copy('file', 'name/child'), { statusCode: 400, message: 'mkdir /name: not a directory' });
  await assert.rejects(copy('file', 'name/child', { classic: true }),
    { statusCode: 400, message: 'failed to copy files: lstat /name/child: not a directory' });
  await assert.rejects(copy('tree', 'name', { classic: true }),
    { statusCode: 400, message: 'failed to copy files: failed to create new directory: mkdir /name: not a directory' });
  assert.equal(await readFile(join(root, 'name'), 'utf8'), 'a file', 'a failed copy changes nothing');
  await copy('tree', '.', { classic: true });
  assert.ok((await lstat(join(root, 'name'))).isDirectory());
  await copy('file', 'directory', { replace: true });
  assert.equal(await readFile(join(root, 'directory'), 'utf8'), 'new');
  await copy('file', 'link');
  assert.equal(await readFile(join(root, 'link'), 'utf8'), 'new', 'a link in the image is replaced and not followed');
});

test('Linked copies ignore what the image has on the way to the target', async (t) => {
  const { source, root, copy, mode } = await fixture(t);
  await writeFile(join(source, 'file'), 'new');
  await writeFile(join(root, 'way'), 'a file');
  await copy('file', 'way/to/file', { link: true });
  assert.equal(await readFile(join(root, 'way/to/file'), 'utf8'), 'new');
  await chmod(join(root, 'way/to'), 0o700);
  await copy('file', 'way/to/other', { link: true });
  assert.equal(await mode('way/to'), '755');
  assert.deepEqual((await readdir(join(root, 'way/to'))).sort(), ['file', 'other']);
});

test('Failed and cancelled copies leave no files behind', async (t) => {
  const { source, root, work, copy } = await fixture(t);
  await mkdir(join(source, 'tree/closed'), { recursive: true });
  await writeFile(join(source, 'tree/closed/file'), '');
  await assert.rejects(copy('tree', 'to', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  if (process.getuid() !== 0) {
    await chmod(join(source, 'tree/closed'), 0o000);
    await assert.rejects(copy('tree', 'to'), { statusCode: 500, message: /^Could not copy files: cp: / });
    await chmod(join(source, 'tree/closed'), 0o755);
  }
  assert.deepEqual([await readdir(root), await readdir(work)], [[], []]);
});

test('Directories for new files get the owner and the mode', async (t) => {
  const { root, owners, mode } = await fixture(t);
  await createCopyDirectory({ root, path: join(root, 'a/b'), owners }, { owner: { uid: 5, gid: 6 }, mode: 0o4700 });
  assert.deepEqual([await mode('a'), await mode('a/b')], ['700', '700']);
  assert.deepEqual([...owners.keys()], ['a', 'a/b']);
  await createCopyDirectory({ root, path: join(root, 'a/b') }, { mode: 0o777 });
  assert.equal(await mode('a/b'), '700', 'an existing directory keeps its mode');
});
