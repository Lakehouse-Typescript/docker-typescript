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
    config: { Cmd: ['/bin/sh'], Env: ['REMOVE=base', 'KEEP=base', 'PRESERVE=base'], StopSignal: 'SIGTERM' },
    tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(images.dataRoot);
  const engine = new ContainerEngine(images, store, { cdiSpecDirs: [] });
  await engine.initialize();
  for (const DriverOpts of ['invalid', { mount: 1 }]) {
    await assert.rejects(engine.createVolume({ Name: 'bad-options', DriverOpts }), { statusCode: 400 });
  }
  const configuredVolume = await engine.createVolume({ Name: 'volume-options', DriverOpts: { type: 'tmpfs', device: 'tmpfs' } });
  assert.equal(configuredVolume.Name, 'volume-options');
  const host = { NetworkMode: 'none', ExtraHosts: ['service:192.0.2.4', 'ipv6:2001:db8::4'],
    Dns: ['192.0.2.53'], DnsSearch: ['example.test'], DnsOptions: ['ndots:2'] };
  const { Id } = await engine.create({ Image: 'fixture', Hostname: 'app', Domainname: 'example.test',
    WorkingDir: '/app/nested', Env: ['REMOVE', 'KEEP=overridden', 'PRESERVE='], HostConfig: host },
  'valid', 'linux/x86_64/v1');
  const container = await store.get(Id);
  assert.deepEqual(container.config.Env, ['KEEP=overridden', 'PRESERVE=']);
  assert.equal(container.config.StopSignal, 'SIGTERM');
  assert.ok((await stat(join(container.rootfsPath, 'app', 'nested'))).isDirectory());
  assert.equal(await readFile(join(container.rootfsPath, 'etc', 'hostname'), 'utf8'), 'app\n');
  const hosts = await readFile(join(container.rootfsPath, 'etc', 'hosts'), 'utf8');
  assert.match(hosts, /127\.0\.1\.1 app app\.example\.test/);
  assert.match(hosts, /192\.0\.2\.4 service/);
  assert.match(hosts, /2001:db8::4 ipv6/);
  assert.equal(await readFile(join(container.rootfsPath, 'etc', 'resolv.conf'), 'utf8'),
    'nameserver 192.0.2.53\nsearch example.test\noptions ndots:2\n');

  for (const entry of ['', '=value']) {
    await assert.rejects(engine.create({ Image: 'fixture', Env: [entry], HostConfig: host }, 'bad-environment'),
      { statusCode: 400, message: 'invalid environment variable: ' + entry });
  }
  await assert.rejects(engine.create(null), { statusCode: 400 });
  await assert.rejects(engine.create({}), /requires an Image/);
  await assert.rejects(engine.create({ Image: 'missing' }), /No such image/);
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['empty:latest'], history: [], createdBy: 'empty' });
  await assert.rejects(engine.create({ Image: 'empty', HostConfig: { NetworkMode: 'none' } }, 'no-command'), /No command was specified/);
  await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none' } }, 'wrong-platform', 'linux/arm64'),
    { statusCode: 404 });
  const originalFind = images.find.bind(images);
  const platformLookup = t.mock.method(images, 'find', async (reference) => originalFind(reference));
  await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none' } }, 'checked-platform', 'linux/arm64'),
    { statusCode: 404 });
  platformLookup.mock.restore();
  await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none',
    LogConfig: { Type: 'example:latest' } } }, 'plugin-unavailable'), /Logging plugins are unavailable/);
  for (const RestartPolicy of [null, 'always', { Name: 'sometimes' }, { MaximumRetryCount: -1 },
    { MaximumRetryCount: 1 }, { Name: 'on-failure', MaximumRetryCount: 1.5 }]) {
    await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none', RestartPolicy } }, 'bad-restart-policy'),
      { statusCode: 400 });
  }
  for (const config of [{ StopSignal: 15 }, { StopTimeout: 1.5 }]) {
    await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none' }, ...config }, 'bad-stop-options'),
      { statusCode: 400 });
  }
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'], StopSignal: 15 }, tags: ['invalid-stop:latest'], history: [], createdBy: 'invalid-stop' });
  await assert.rejects(engine.create({ Image: 'invalid-stop', HostConfig: { NetworkMode: 'none' } }, 'invalid-image-stop'),
    /Image StopSignal must be a string/);

  let socketUnavailable = true;
  let capabilityUnavailable = true;
  engine.setPluginClient({
    canonicalName: () => 'example:latest',
    socketPathForCapability() {if (socketUnavailable) {throw new Error('plugin stopped');} return '/tmp/plugin.sock';},
    loggingDirectoryForCapability: () => '/tmp/plugin-logs',
    async callForCapability() {if (capabilityUnavailable) {throw new Error('capabilities unavailable');} return { Cap: { ReadLogs: true } };},
  });
  const pluginLogConfig = { NetworkMode: 'none', LogConfig: { Type: 'example:latest' } };
  await assert.rejects(engine.create({ Image: 'fixture', HostConfig: pluginLogConfig }, 'plugin-stopped'), /Logging plugin is unavailable/);
  socketUnavailable = false;
  const { Id: writeOnlyId } = await engine.create({ Image: 'fixture', HostConfig: pluginLogConfig }, 'plugin-write-only');
  assert.equal((await store.get(writeOnlyId)).logPluginRead, undefined);
  await engine.remove(writeOnlyId, true, true);
  capabilityUnavailable = false;
  const { Id: readableId } = await engine.create({ Image: 'fixture', HostConfig: pluginLogConfig }, 'plugin-readable');
  assert.equal((await store.get(readableId)).logPluginRead, true);
  await engine.remove(readableId, true, true);

  for (const [config, message] of [
    [{ WorkingDir: 'relative' }, /absolute path/],
    [{ WorkingDir: '/../../outside' }, /escapes the container root filesystem/],
    [{ WorkingDir: '/file/nested' }, /non-directory/],
    [{ Hostname: 'invalid name' }, /Hostname must contain only letters/],
    [{ HostConfig: { NetworkMode: 'none', ExtraHosts: ['invalid'] } }, /hostname:ip-address/],
    [{ HostConfig: { NetworkMode: 'none', ExtraHosts: ['bad host:192.0.2.3'] } }, /hostname:ip-address/],
    [{ Healthcheck: { Test: ['CMD', 1] } }, /Healthcheck.Test must be an array of strings/],
  ]) {
    await assert.rejects(engine.create({ Image: 'fixture', HostConfig: { NetworkMode: 'none' }, ...config }, 'rejected'), message);
    assert.deepEqual((await store.list()).map((item) => item.id), [Id]);
  }
  await engine.remove(Id, true, true);
  await engine.shutdown();
});
