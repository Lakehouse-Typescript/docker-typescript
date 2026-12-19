import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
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
  assert.equal(await readFile(join(target, 'metadata', 'unchanged'), 'utf8'), 'keep');
  assert.equal(await readFile(join(target, 'independent'), 'utf8'), 'preserved');
  await assert.rejects(lstat(join(target, 'removed')), { code: 'ENOENT' });
});
