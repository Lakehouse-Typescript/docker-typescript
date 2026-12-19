import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { containerFilesystemChanges, containerFilesystemSizes } from '../dist/containers/diff.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { commitContainerImage } from '../dist/images/commit.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Container commits retain parent layers and record OCI filesystem changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-commit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(join(source, 'app'), { recursive: true });
  await mkdir(join(source, 'etc'));
  await mkdir(join(source, 'volume'));
  for (const [path, content] of Object.entries({ 'app/keep': 'keep', 'app/change': 'old', 'app/remove': 'remove',
    'app/replace': 'file', 'etc/hosts': 'original hosts', 'volume/data': 'original volume' })) {
    await writeFile(join(source, path), content);
  }
  await symlink('keep', join(source, 'app/link'));
  const parent = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: { Env: ['BASE=1'] }, tags: ['base:latest'], history: [], createdBy: 'base layer' });
  const writable = join(root, 'writable');
  await prepareContainerRootfs(images, parent, writable);
  const container = { imageId: parent.id, imageConfig: parent.config, rootfsPath: writable,
    config: { Env: ['BASE=1', 'NEW=2'] }, mounts: [{ destination: '/volume' }] };
  assert.deepEqual(await containerFilesystemChanges(images, container), []);
  assert.equal((await containerFilesystemSizes(images, container)).SizeRw, 0);
  await writeFile(join(writable, 'app/change'), 'new');
  await chmod(join(writable, 'app/keep'), 0o600);
  await rm(join(writable, 'app/remove'));
  await rm(join(writable, 'app/replace'));
  await mkdir(join(writable, 'app/replace'));
  await writeFile(join(writable, 'app/replace/child'), 'child');
  await rm(join(writable, 'app/link'));
  await symlink('change', join(writable, 'app/link'));
  await link(join(writable, 'app/change'), join(writable, 'app/hardlink'));
  await writeFile(join(writable, 'etc/hosts'), 'runtime hosts');
  await writeFile(join(writable, 'volume/data'), 'mounted data');
  const changes = new Map((await containerFilesystemChanges(images, container)).map(({ Path, Kind }) => [Path, Kind]));
  assert.equal(changes.get('/app'), 0);
  assert.equal(changes.get('/app/change'), 0);
  assert.equal(changes.get('/app/keep'), 0);
  assert.equal(changes.get('/app/remove'), 2);
  assert.equal(changes.get('/app/replace'), 0);
  assert.equal(changes.get('/app/replace/child'), 1);
  assert.equal(changes.get('/app/hardlink'), 1);
  assert.equal(changes.has('/etc/hosts'), false);
  assert.equal(changes.has('/volume/data'), false);
  assert.equal((await containerFilesystemSizes(images, container)).SizeRw, 18);
  const committed = await commitContainerImage(images, container, { repository: 'result', tag: 'latest', author: 'Example', comment: 'changes' });
  assert.equal(committed.parentId, parent.id);
  assert.deepEqual(committed.manifest.layers.slice(0, -1), parent.manifest.layers);
  assert.deepEqual(committed.config.rootfs.diff_ids.slice(0, -1), parent.config.rootfs.diff_ids);
  assert.equal(committed.config.history.at(-1).comment, 'changes');
  assert.equal(committed.config.history.at(-1).author, 'Example');
  const layer = committed.manifest.layers.at(-1);
  const bytes = await readFile(images.blobPath(layer.digest));
  assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), committed.config.rootfs.diff_ids.at(-1));
  const listing = execFileSync('tar', ['-tf', images.blobPath(layer.digest)], { encoding: 'utf8' });
  assert.match(listing, /app\/.wh.remove/);
  assert.match(listing, /app\/.wh.replace/);
  assert.doesNotMatch(listing, /etc\/hosts|volume\/data/);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, committed, output);
  assert.equal(await readFile(join(output, 'app/change'), 'utf8'), 'new');
  assert.equal((await lstat(join(output, 'app/keep'))).mode & 0o777, 0o600);
  await assert.rejects(lstat(join(output, 'app/remove')), { code: 'ENOENT' });
  assert.equal(await readFile(join(output, 'app/replace/child'), 'utf8'), 'child');
  assert.equal(await readlink(join(output, 'app/link')), 'change');
  assert.equal((await lstat(join(output, 'app/change'))).ino, (await lstat(join(output, 'app/hardlink'))).ino);
  assert.equal(await readFile(join(output, 'etc/hosts'), 'utf8'), 'original hosts');
  assert.equal(await readFile(join(output, 'volume/data'), 'utf8'), 'original volume');
  const again = await commitContainerImage(images, { ...container, imageId: committed.id, imageConfig: committed.config, rootfsPath: output }, {});
  assert.equal(again.manifest.layers.length, committed.manifest.layers.length + 1);
  assert.equal(again.parentId, committed.id);
});

test('Container commits preserve and remove extended attributes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-commit-attrs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(join(source, 'app/mounted'), { recursive: true });
  await writeFile(join(source, 'app/file'), 'contents');
  await writeFile(join(source, 'app/mounted/data'), 'original');
  const attributes = (code, ...paths) => execFileSync('python3', ['-c', 'import os, sys\n' + code, ...paths], { encoding: 'utf8' });
  attributes("os.setxattr(sys.argv[1], 'user.directory', b'old')\nos.setxattr(sys.argv[2], 'user.file', b'old')", source + '/app', source + '/app/file');
  const parent = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: {}, tags: [], history: [], createdBy: 'base' });
  const writable = join(root, 'writable');
  await prepareContainerRootfs(images, parent, writable);
  assert.equal(attributes("print(os.getxattr(sys.argv[1], 'user.directory').decode())", writable + '/app').trim(), 'old');
  attributes("os.removexattr(sys.argv[1], 'user.directory')\nos.setxattr(sys.argv[2], 'user.file', b'new')", writable + '/app', writable + '/app/file');
  await writeFile(join(writable, 'app/mounted/data'), 'mounted');
  const committed = await commitContainerImage(images, { imageId: parent.id, imageConfig: parent.config,
    rootfsPath: writable, config: {}, mounts: [{ destination: '/app/mounted' }] }, {});
  const output = join(root, 'output');
  await prepareContainerRootfs(images, committed, output);
  assert.equal(attributes("print('user.directory' in os.listxattr(sys.argv[1]))", output + '/app').trim(), 'False');
  assert.equal(attributes("print(os.getxattr(sys.argv[1], 'user.file').decode())", output + '/app/file').trim(), 'new');
  assert.equal(await readFile(join(output, 'app/mounted/data'), 'utf8'), 'original');
});

test('Blob leases retain layers during collection and release them after failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const bytes = Buffer.from('layer');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  await assert.rejects(images.withBlobLease(async (retain) => {
    await images.withBlobTransaction(async () => {await images.putBlobBuffer(digest, bytes); retain(digest);});
    await images.garbageCollectBlobs();
    assert.equal(await images.hasBlob(digest), true);
    throw new Error('cancelled');
  }), /cancelled/);
  await images.garbageCollectBlobs();
  assert.equal(await images.hasBlob(digest), false);
});
