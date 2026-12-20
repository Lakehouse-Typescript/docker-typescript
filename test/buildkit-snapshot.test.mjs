import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, chown, lstat, lutimes, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applySnapshotLayer, copyArchiveEntry } from '../dist/daemon/buildkit-snapshot.js';
import { readOwnership, setOwnership, writeOwnership } from '../dist/images/root-ownership.js';

test('Snapshot layers preserve unrelated files and apply deletions and ownership changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower'), upper = join(root, 'upper'), target = join(root, 'target');
  await mkdir(lower);
  await writeFile(join(lower, 'value'), 'old');
  await mkdir(target);
  await writeFile(join(target, 'unrelated'), 'keep');
  const signal = new AbortController().signal;
  await applySnapshotLayer({ lower }, target, signal);
  assert.deepEqual(await readdir(target), ['unrelated']);
  await applySnapshotLayer({ upper: lower }, target, signal);
  assert.equal(await readFile(join(target, 'value'), 'utf8'), 'old');
  assert.equal(await readFile(join(target, 'unrelated'), 'utf8'), 'keep');

  execFileSync('cp', ['-a', lower, upper]);
  if (process.getuid() !== 0) {
    const owners = new Map();
    setOwnership(owners, 'value', { uid: 123, gid: 456 });
    await writeOwnership(upper, owners);
    await applySnapshotLayer({ lower, upper }, target, signal);
    assert.deepEqual((await readOwnership(target)).get('value'), { uid: 123, gid: 456 });
  }
  await applySnapshotLayer({ lower: upper }, target, signal);
  assert.deepEqual(await readdir(target), ['unrelated']);
  assert.equal((await readOwnership(target)).has('value'), false);
  await assert.rejects(applySnapshotLayer({ upper: join(lower, 'value') }, target, signal), /root must be a directory/);
  const cancelled = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(applySnapshotLayer({ upper: lower }, target, cancelled), /cancelled/);
  await assert.rejects(copyArchiveEntry(join(root, 'missing'), join(root, 'copy'), signal), /filesystem copy failed/);
  assert.ok((await lstat(join(target, 'unrelated'))).isFile());
});

test('Snapshot layers apply content, metadata, links and file type changes independently', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshot-diff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower'), upper = join(root, 'upper'), target = join(root, 'target');
  await mkdir(join(lower, 'dir-to-file'), { recursive: true });
  await mkdir(join(lower, 'metadata'));
  await mkdir(join(lower, 'removed'));
  await writeFile(join(lower, 'dir-to-file', 'child'), 'old');
  await writeFile(join(lower, 'removed', 'child'), 'old');
  await writeFile(join(lower, 'file-to-dir'), 'old');
  await writeFile(join(lower, 'same-size'), 'old');
  await writeFile(join(lower, 'metadata', 'unchanged'), 'keep');
  await utimes(join(lower, 'same-size'), 1700000000, 1700000000);
  await symlink('old-target', join(lower, 'link'));
  await symlink('old-target', join(lower, 'link-to-file'));
  execFileSync('cp', ['-a', lower, upper]);
  execFileSync('cp', ['-a', lower, target]);
  await writeFile(join(target, 'independent'), 'preserved');

  await rm(join(upper, 'dir-to-file'), { recursive: true });
  await writeFile(join(upper, 'dir-to-file'), 'new file');
  await rm(join(upper, 'file-to-dir'));
  await mkdir(join(upper, 'file-to-dir'));
  await writeFile(join(upper, 'file-to-dir', 'child'), 'new child');
  await rm(join(upper, 'removed'), { recursive: true });
  await writeFile(join(upper, 'same-size'), 'new');
  await utimes(join(upper, 'same-size'), 1700000000, 1700000000);
  await chmod(join(upper, 'metadata'), 0o750);
  if (process.getuid() === 0) {await chown(join(upper, 'metadata'), 65534, 65534);}
  await rm(join(upper, 'link'));
  await symlink('new-target', join(upper, 'link'));
  await rm(join(upper, 'link-to-file'));
  await writeFile(join(upper, 'link-to-file'), 'regular');

  await applySnapshotLayer({ lower, upper }, target, new AbortController().signal);
  assert.equal(await readFile(join(target, 'same-size'), 'utf8'), 'new');
  assert.equal(await readFile(join(target, 'dir-to-file'), 'utf8'), 'new file');
  assert.equal(await readFile(join(target, 'file-to-dir', 'child'), 'utf8'), 'new child');
  assert.equal(await readlink(join(target, 'link')), 'new-target');
  assert.equal(await readFile(join(target, 'link-to-file'), 'utf8'), 'regular');
  assert.equal((await lstat(join(target, 'metadata'))).mode & 0o777, 0o750);
  if (process.getuid() === 0) {assert.equal((await lstat(join(target, 'metadata'))).uid, 65534);}
  assert.equal(await readFile(join(target, 'metadata', 'unchanged'), 'utf8'), 'keep');
  assert.equal(await readFile(join(target, 'independent'), 'utf8'), 'preserved');
  await assert.rejects(lstat(join(target, 'removed')), { code: 'ENOENT' });
});

test('Snapshot diff compares Unix sockets and available device nodes', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshot-special-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower'), upper = join(root, 'upper'), target = join(root, 'target');
  await Promise.all([lower, upper, target].map((path) => mkdir(path)));
  const servers = [];
  for (const directory of [lower, upper]) {
    const server = createServer();
    server.listen(join(directory, 'socket'));
    await once(server, 'listening');
    servers.push(server);
  }
  t.after(() => Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))));
  const fixed = new Date('2025-01-01T00:00:00.000Z');
  for (const directory of [lower, upper]) {
    await utimes(join(directory, 'socket'), fixed, fixed);
  }
  try {
    for (const directory of [lower, upper]) {execFileSync('mknod', [join(directory, 'character'), 'c', '1', '3'], { stdio: 'ignore' });}
    for (const directory of [lower, upper]) {await utimes(join(directory, 'character'), fixed, fixed);}
  } catch {
    await Promise.all([join(lower, 'character'), join(upper, 'character')].map((path) => rm(path, { force: true })));
  }
  await Promise.all([lower, upper].map((directory) => utimes(directory, fixed, fixed)));
  await applySnapshotLayer({ lower, upper }, target, new AbortController().signal);
  assert.deepEqual(await readdir(target), []);
});

test('Snapshot layers support empty, image and rootless ownership paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshot-rootless-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contents = join(root, 'contents');
  const upper = join(root, 'upper');
  await mkdir(contents);
  await writeFile(join(contents, 'value'), 'snapshot');

  const imageRoot = join(root, 'image-root');
  await applySnapshotLayer({ imageLayer: contents }, imageRoot, new AbortController().signal);
  assert.equal(await readFile(join(imageRoot, 'value'), 'utf8'), 'snapshot');

  const emptyTarget = join(root, 'empty-target');
  await mkdir(emptyTarget);
  await applySnapshotLayer({ lower: join(root, 'missing-lower'), upper: join(root, 'missing-upper') }, emptyTarget,
    new AbortController().signal);
  assert.deepEqual(await readdir(emptyTarget), []);

  execFileSync('cp', ['-a', contents, upper]);
  const copiedTarget = join(root, 'copied-target');
  await mkdir(copiedTarget);
  await applySnapshotLayer({ upper }, copiedTarget, new AbortController().signal);
  assert.equal(await readFile(join(copiedTarget, 'value'), 'utf8'), 'snapshot');

  const originalGetuid = process.getuid;
  process.getuid = () => 1000;
  t.after(() => {process.getuid = originalGetuid;});
  const lower = join(root, 'lower');
  const target = join(root, 'target');
  execFileSync('cp', ['-a', contents, lower]);
  await writeFile(join(lower, 'kept'), 'same');
  await writeFile(join(lower, 'removed'), 'remove');
  await symlink('same-target', join(lower, 'same-link'));
  execFileSync('mkfifo', [join(lower, 'fifo')]);
  execFileSync('cp', ['-a', contents, target]);
  await writeFile(join(target, 'kept'), 'same');
  await writeFile(join(target, 'removed'), 'remove');
  await symlink('same-target', join(target, 'same-link'));
  execFileSync('mkfifo', [join(target, 'fifo')]);
  await writeFile(join(upper, 'kept'), 'same');
  await symlink('same-target', join(upper, 'same-link'));
  execFileSync('mkfifo', [join(upper, 'fifo')]);
  await writeFile(join(upper, 'value'), 'changed snapshot');
  const lowerOwners = new Map(), upperOwners = new Map();
  setOwnership(lowerOwners, 'value', { uid: 11, gid: 12 });
  setOwnership(lowerOwners, 'kept', { uid: 31, gid: 32 });
  setOwnership(lowerOwners, 'removed', { uid: 41, gid: 42 });
  setOwnership(upperOwners, 'value', { uid: 21, gid: 22 });
  setOwnership(upperOwners, 'kept', { uid: 31, gid: 32 });
  await writeOwnership(lower, lowerOwners);
  await writeOwnership(upper, upperOwners);
  await writeOwnership(target, lowerOwners);
  await applySnapshotLayer({ lower, upper }, target, new AbortController().signal);
  assert.deepEqual((await readOwnership(target)).get('value'), { uid: 21, gid: 22 });
  assert.deepEqual((await readOwnership(target)).get('kept'), { uid: 31, gid: 32 });
  assert.equal((await readOwnership(target)).has('removed'), false);
  assert.equal(await readFile(join(target, 'value'), 'utf8'), 'changed snapshot');
  assert.equal(await readlink(join(target, 'same-link')), 'same-target');

  const lowerFile = join(root, 'lower-file');
  const upperDirectory = join(root, 'upper-directory');
  await writeFile(lowerFile, 'root replacement');
  await mkdir(upperDirectory);
  await assert.rejects(applySnapshotLayer({ lower: lowerFile, upper: upperDirectory }, join(root, 'root-target'),
    new AbortController().signal), /root must be a directory/);

  await assert.rejects(applySnapshotLayer({ lower: join(lowerFile, 'child'), upper: join(upperDirectory, 'child') },
    join(root, 'invalid-parent-target'), new AbortController().signal), { code: 'ENOTDIR' });
});

test('Snapshot layers omit unchanged links and FIFOs and retain a directory root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshot-unchanged-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower'), upper = join(root, 'upper'), target = join(root, 'target');
  await Promise.all([lower, upper, target].map((path) => mkdir(path)));
  await symlink('same-target', join(lower, 'link'));
  await symlink('same-target', join(upper, 'link'));
  execFileSync('mkfifo', [join(lower, 'pipe')]);
  execFileSync('mkfifo', [join(upper, 'pipe')]);
  for (const name of ['link', 'pipe']) {
    await lutimes(join(lower, name), 1700000000, 1700000000);
    await lutimes(join(upper, name), 1700000000, 1700000000);
  }

  await applySnapshotLayer({ lower, upper }, target, new AbortController().signal);
  assert.deepEqual(await readdir(target), []);
  await assert.rejects(applySnapshotLayer({ lower, upper: join(root, 'missing-upper') }, join(root, 'removed-root'),
    new AbortController().signal), /root must be a directory/);
});
