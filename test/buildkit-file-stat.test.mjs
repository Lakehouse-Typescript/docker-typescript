import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildkitFileStat, buildkitReadDir } from '../dist/daemon/buildkit-file-stat.js';

test('BuildKit directory reads preserve file types, links, modes and attributes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buildkit-file-stat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'dir');
  await mkdir(dir);
  await writeFile(join(dir, 'a.txt'), 'contents');
  await chmod(join(dir, 'a.txt'), 0o4750);
  await link(join(dir, 'a.txt'), join(dir, 'b.txt'));
  await symlink('a.txt', join(dir, 'link'));
  await mkdir(join(dir, 'nested'));
  const xattrs = execFileSync('python3', ['-c', `import os, sys
try:
    os.setxattr(sys.argv[1], 'user.buildkit', b'value')
    print('yes')
except OSError:
    print('no')`, join(dir, 'a.txt')], { encoding: 'utf8' }).trim() === 'yes';
  const entries = await buildkitReadDir(root, dir);
  assert.deepEqual(entries.map((entry) => entry.path), ['a.txt', 'b.txt', 'link', 'nested']);
  assert.equal(entries[0].mode & 0o777, 0o750);
  assert.ok(entries[0].mode & 0x00800000);
  assert.equal(entries[1].linkname, 'a.txt');
  assert.equal(entries[1].size, 0);
  assert.equal(entries[2].linkname, 'a.txt');
  assert.ok(entries[2].mode & 0x08000000);
  assert.ok(entries[3].mode & 0x80000000);
  if (xattrs) {assert.equal(entries[0].xattrs['user.buildkit'].toString(), 'value');}
  assert.deepEqual((await buildkitReadDir(root, dir, '*.txt')).map((entry) => entry.path), ['a.txt', 'b.txt']);
  assert.equal((await buildkitFileStat(root, join(dir, 'a.txt'))).size, 8);
});

test('BuildKit directory reads return an empty listing for empty directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buildkit-file-stat-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = join(root, 'empty');
  await mkdir(empty);
  assert.deepEqual(await buildkitReadDir(root, empty), []);
  assert.deepEqual(await buildkitReadDir(root, empty, '*.txt'), []);
});

test('BuildKit file stats include diagnostics from unexpected attribute errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buildkit-file-stat-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(buildkitFileStat(root, '\0'), /BuildKit file attributes failed:/);
});
