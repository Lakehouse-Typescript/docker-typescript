import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { saveFilesystemImage } from '../dist/images/create.js';
import { saveFilesystemDiff } from '../dist/images/layer-diff.js';
import { ImageStore } from '../dist/images/store.js';
import { withTarRootOwnership } from '../dist/images/tar-ownership.js';

test('tar ownership mapping handles rootful users and root groups', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-tar-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(process, 'getuid', () => 0);
  t.mock.method(process, 'getgid', () => 0);
  assert.deepEqual(await withTarRootOwnership(root, async (args) => args), []);

  t.mock.restoreAll();
  const uid = process.getuid();
  t.mock.method(process, 'getuid', () => uid);
  t.mock.method(process, 'getgid', () => 0);
  const args = await withTarRootOwnership(root, async (ownership) => {
    assert.equal(ownership.length, 1);
    assert.match(ownership[0], /^--owner-map=/);
    const map = ownership[0].slice('--owner-map='.length);
    assert.equal(await readFile(map, 'utf8'), '+' + uid + ' +0\n');
    return ownership;
  });
  assert.equal(args.length, 1);
  assert.deepEqual(await readdir(root), []);
});

test('rootless image layers record engine-owned files as container root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-tar-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const lower = join(root, 'lower');
  const upper = join(root, 'upper');
  await mkdir(lower);
  await mkdir(upper);
  await writeFile(join(upper, 'file'), 'contents');
  const image = await saveFilesystemImage(images, { rootfsPath: upper, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'fixture' });
  const diff = await saveFilesystemDiff(images, lower, upper, []);
  const ownership = (digest) => JSON.parse(execFileSync('python3', ['-c',
    'import json,sys,tarfile\nwith tarfile.open(sys.argv[1]) as t:\n m=next(m for m in t if m.name.removeprefix("./")=="file"); print(json.dumps([m.uid,m.gid]))',
    images.blobPath(digest)], { encoding: 'utf8' }));
  assert.deepEqual(ownership(image.manifest.layers[0].digest), [0, 0]);
  assert.deepEqual(ownership(diff.digest), [0, 0]);
});
