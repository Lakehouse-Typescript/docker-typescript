import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { saveFilesystemImage } from '../dist/images/create.js';
import { saveFilesystemDiff } from '../dist/images/layer-diff.js';
import { ImageStore } from '../dist/images/store.js';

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
