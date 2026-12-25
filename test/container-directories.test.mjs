import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerDirectories, childInfo, readRootfsFile } from '../dist/containers/container-directories.js';
import { resolveContainerUser } from '../dist/containers/user.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-directories-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(join(rootfs, 'etc'), { recursive: true });
  await writeFile(join(root, 'host'), 'host:x:1:1::/:\n');
  return { root, rootfs, etc: (name) => join(rootfs, 'etc', name) };
}

test('Files of a root filesystem are read without leaving it', async (t) => {
  const { root, rootfs, etc } = await fixture(t);
  const read = (name) => readRootfsFile(rootfs, '/etc/' + name);
  await writeFile(etc('plain'), 'text');
  await symlink('/etc/plain', etc('absolute'));
  await symlink('../../../etc/absolute', etc('relative'));
  await symlink('loop-b', etc('loop-a'));
  await symlink('loop-a', etc('loop-b'));
  await symlink(join(root, 'host'), etc('outside'));
  await symlink('../../host', etc('above'));
  await mkdir(etc('directory'));
  await symlink('/etc', join(rootfs, 'linked'));
  assert.equal(await read('plain'), 'text');
  assert.equal(await read('absolute'), 'text');
  assert.equal(await read('relative'), 'text');
  assert.equal(await readRootfsFile(rootfs, '/linked/absolute'), 'text');
  for (const name of ['loop-a', 'outside', 'above', 'directory', 'missing', 'missing/file', 'plain/file']) {
    assert.equal(await read(name), undefined, name);
  }
});

test('A pipe in the place of the user list does not stop the daemon', { timeout: 5000 }, async (t) => {
  const { rootfs, etc } = await fixture(t);
  for (const name of ['passwd', 'group']) {execFileSync('mkfifo', [etc(name)]);}
  assert.deepEqual(await resolveContainerUser('0', rootfs), { uid: 0, gid: 0, additionalGids: (await resolveContainerUser('0', rootfs)).additionalGids });
  await assert.rejects(resolveContainerUser('app', rootfs), /unable to find user app/);
  const large = await open(etc('large'), 'w');
  await large.truncate(20 * 1024 * 1024);
  await large.close();
  assert.equal(await readRootfsFile(rootfs, '/etc/large'), undefined, 'a file of any size would fill the memory');
});

test('Directories are opened one by one, through links and mounts of the container', async (t) => {
  const { root, rootfs } = await fixture(t);
  const volume = join(root, 'volume');
  await mkdir(join(volume, 'inner'), { recursive: true });
  await writeFile(join(volume, 'inner', 'file'), 'x');
  await symlink('/v/inner', join(rootfs, 'to-volume'));
  await symlink('../../../..', join(rootfs, 'up'));
  const mount = { type: 'volume', name: 'v', source: volume, destination: '/v', readWrite: true };
  const missing = { type: 'bind', source: join(root, 'gone'), destination: '/gone', readWrite: true };
  const directories = new ContainerDirectories({ rootfsPath: rootfs, mounts: [mount, missing], state: { running: false, pid: 0 } });
  const at = (path, create) => directories.use(path, async (directory) => [directory.path, directory.mount?.destination], create);
  assert.deepEqual(await at('/to-volume'), ['/v/inner', '/v']);
  assert.deepEqual(await at('/up'), ['/', undefined]);
  assert.deepEqual(await at('/v/inner/../../etc'), ['/etc', undefined]);
  assert.equal(await at('/etc/new'), undefined);
  assert.equal(await at('/gone/below'), undefined);
  assert.deepEqual(await at('/etc/new/deep', true), ['/etc/new/deep', undefined]);
  await writeFile(join(rootfs, 'file'), '');
  await assert.rejects(at('/file/x'), { statusCode: 400, message: 'file: not a directory' });

  const link = await directories.openEntry('/to-volume');
  assert.ok((await childInfo(link.directory, link.name)).isSymbolicLink(), 'the last part is not followed');
  await link.close();
  const entry = await directories.openEntry('/to-volume/file');
  assert.equal(entry.path, '/v/inner/file');
  await entry.close();
  const top = await directories.openEntry('/v');
  assert.deepEqual([top.name, top.path, top.directory.mount?.destination], ['.', '/v', '/v']);
  await top.close();
  assert.equal(await directories.openEntry('/gone'), undefined);
  assert.deepEqual(directories.mountsBelow('/').map((item) => item.destination), ['/v', '/gone']);
  assert.deepEqual(directories.mountsBelow('/v'), []);
});
