import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Swarm config files use image users and groups and clean up failed creation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-file-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'image');
  await mkdir(join(source, 'etc'), { recursive: true });
  await writeFile(join(source, 'etc', 'passwd'), 'root:x:0:0:root:/:/bin/sh\napp:x:1201:1301:app:/:/bin/sh\n');
  await writeFile(join(source, 'etc', 'group'), 'root:x:0:\nappgroup:x:1301:\n');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(join(root, 'data'));
  await store.initialize();
  const engine = new ContainerEngine(images, store);
  await engine.networks.initialize();
  await engine.volumes.initialize();
  engine.networkDns.refreshAll = async () => {};
  engine.networkDns.stop = async () => {};
  engine.runtime.remove = async () => {};
  const file = join(root, 'config');
  await writeFile(file, 'setting=value\n', { mode: 0o600 });
  const create = (name, user, mount) => engine.create({ Image: 'fixture', User: user,
    HostConfig: { NetworkMode: 'none' } }, name, undefined, { swarmFileMounts: [{ source: file, kind: 'config', mode: 0o440, ...mount }] });

  const rootConfig = await create('root-config', 'root:root', { uid: 'root', gid: 'root' });
  assert.equal((await lstat(file)).mode & 0o7777, 0o440);
  await engine.remove(rootConfig.Id, true);
  const defaultOwner = await create('default-owner', '', {});
  assert.equal((await lstat(file)).mode & 0o7777, 0o440);
  await engine.remove(defaultOwner.Id, true);
  await assert.rejects(create('missing-user', 'missing', {}), { statusCode: 400 });
  await assert.rejects(create('missing-group', 'root:missing', {}), { statusCode: 400 });
  await assert.rejects(create('invalid-id', 'root', { uid: '4294967296' }), { statusCode: 400 });
  await assert.rejects(create('missing-file-user', 'root', { uid: 'missing' }), { statusCode: 400 });
  if (process.getuid() === 0) {
    const appConfig = await create('app-config', 'app:appgroup', {});
    const info = await lstat(file);
    assert.deepEqual([info.uid, info.gid], [1201, 1301]);
    await engine.remove(appConfig.Id, true);
  } else {
    await assert.rejects(create('app-config', 'app:appgroup', {}), { statusCode: 501 });
    await assert.rejects(create('numeric-config', 'root', { uid: '1201', gid: '1301' }), { statusCode: 501 });
  }

  const currentUid = process.getuid();
  const currentGid = process.getgid();
  const originalGetuid = process.getuid;
  process.getuid = () => 0;
  let rootfulConfig;
  try {
    rootfulConfig = await create('rootful-config', 'root', { uid: String(currentUid), gid: String(currentGid) });
  } finally {
    process.getuid = originalGetuid;
  }
  assert.deepEqual([(await lstat(file)).uid, (await lstat(file)).gid], [currentUid, currentGid]);
  await engine.remove(rootfulConfig.Id, true);

  if (currentUid !== 0) {
    process.getuid = () => 0;
    try {
      await assert.rejects(create('rootful-chown-failure', 'root', { uid: '0', gid: '0' }), { statusCode: 501 });
    } finally {
      process.getuid = originalGetuid;
    }
  }
  assert.deepEqual(await store.list(), []);
});
