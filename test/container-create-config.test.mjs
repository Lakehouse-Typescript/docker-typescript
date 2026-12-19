import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Container creation writes runtime configuration and cleans up rejected requests', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-create-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'content');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(images.dataRoot);
  const engine = new ContainerEngine(images, store, { cdiSpecDirs: [] });
  await engine.initialize();
  const host = { NetworkMode: 'none', ExtraHosts: ['service:192.0.2.4', 'ipv6:2001:db8::4'],
    Dns: ['192.0.2.53'], DnsSearch: ['example.test'], DnsOptions: ['ndots:2'] };
  const { Id } = await engine.create({ Image: 'fixture', Hostname: 'app', Domainname: 'example.test',
    WorkingDir: '/app/nested', HostConfig: host }, 'valid', 'linux/x86_64/v1');
  const container = await store.get(Id);
  assert.ok((await stat(join(container.rootfsPath, 'app', 'nested'))).isDirectory());
  assert.equal(await readFile(join(container.rootfsPath, 'etc', 'hostname'), 'utf8'), 'app\n');
  const hosts = await readFile(join(container.rootfsPath, 'etc', 'hosts'), 'utf8');
  assert.match(hosts, /127\.0\.1\.1 app app\.example\.test/);
  assert.match(hosts, /192\.0\.2\.4 service/);
  assert.match(hosts, /2001:db8::4 ipv6/);
  assert.equal(await readFile(join(container.rootfsPath, 'etc', 'resolv.conf'), 'utf8'),
    'nameserver 192.0.2.53\nsearch example.test\noptions ndots:2\n');

  for (const [config, message] of [
    [{ WorkingDir: 'relative' }, /absolute path/],
    [{ WorkingDir: '/file/nested' }, /non-directory/],
    [{ Hostname: 'invalid name' }, /RFC 1123/],
    [{ HostConfig: { NetworkMode: 'none', ExtraHosts: ['invalid'] } }, /hostname:ip-address/],
  ]) {
    await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none' }, ...config }, 'rejected'), message);
    assert.deepEqual((await store.list()).map((item) => item.id), [Id]);
  }
  await engine.remove(Id, true, true);
  await engine.shutdown();
});
