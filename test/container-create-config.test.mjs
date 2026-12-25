import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { containerFilesystemChanges } from '../dist/containers/diff.js';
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
  assert.equal(hosts, ['127.0.0.1\tlocalhost', '::1\tlocalhost ip6-localhost ip6-loopback', 'fe00::\tip6-localnet',
    'ff00::\tip6-mcastprefix', 'ff02::1\tip6-allnodes', 'ff02::2\tip6-allrouters', '192.0.2.4\tservice', '2001:db8::4\tipv6', ''].join('\n'));
  const marker = await stat(join(container.rootfsPath, '.dockerenv'));
  assert.deepEqual([marker.isFile(), marker.size, marker.mode & 0o777], [true, 0, 0o755]);
  assert.equal(await readlink(join(container.rootfsPath, 'etc', 'mtab')), '/proc/mounts');
  assert.deepEqual(await containerFilesystemChanges(images, container).then((changes) => changes.map(({ Path }) => Path)), ['/app', '/app/nested']);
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
  await assert.rejects(engine.create({ Image: 'fixture', HostConfig: pluginLogConfig }, 'plugin-stopped'), /error looking up logging plugin example:latest: plugin stopped/);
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
    [{ WorkingDir: '/file/nested' }, /^ImageEngineError: Cannot mkdir: \/file\/nested is not a directory$/],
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

test('Clients do not see the containers of a build, and a restarted daemon removes them', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-hidden-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(images.dataRoot);
  const engine = new ContainerEngine(images, store, { cdiSpecDirs: [] });
  await engine.initialize();
  const live = [];
  engine.events.subscribe((event) => live.push(event));
  const body = { Image: 'fixture', HostConfig: { NetworkMode: 'none' } };
  const { Id: hidden } = await engine.create(body, undefined, undefined, { hidden: true });
  const { Id: shown } = await engine.create(body, 'shown');
  const listed = async (from) => (await from.list(new URLSearchParams({ all: '1' }))).map((container) => container.Id);
  assert.deepEqual(await listed(engine), [shown]);
  assert.deepEqual([...(await store.idsByImage()).values()], [[shown]]);
  // The daemon itself waits for these events.
  assert.deepEqual(live.map((event) => [event.Action, event.Actor.ID, event.internal]), [['create', hidden, true], ['create', shown, undefined]]);
  assert.deepEqual(engine.events.since(0).map((event) => event.Actor.ID), [shown]);
  const restarted = new ContainerEngine(images, new ContainerStore(images.dataRoot), { cdiSpecDirs: [] });
  await restarted.initialize();
  await assert.rejects(restarted.containers.get(hidden), { statusCode: 404 });
  assert.deepEqual(await listed(restarted), [shown]);
});
