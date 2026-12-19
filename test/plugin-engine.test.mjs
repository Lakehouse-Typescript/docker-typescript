import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageStore } from '../dist/images/store.js';
import { PluginEngine } from '../dist/plugins/engine.js';

async function pluginFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-plugin-'));
  const runtime = join(root, 'runtime.mjs');
  const source = join(root, 'source');
  await mkdir(join(source, 'rootfs'), { recursive: true });
  await writeFile(join(source, 'rootfs', 'plugin'), 'fixture');
  const config = {
    Interface: { Types: ['docker.volumedriver/1.0', 'docker.logdriver/1.0'], Socket: 'plugin.sock' },
    Entrypoint: ['/plugin'],
    Network: { Type: 'host' },
    IpcHost: true,
    PidHost: true,
    Env: [{ Name: 'MODE', Description: '', Value: 'initial', Settable: ['value'] },
      { Name: 'FIXED', Description: '', Value: 'fixed', Settable: [] }],
    Mounts: [{ Name: 'Data', Description: '', Type: 'bind', Source: root, Destination: '/data', Settable: ['source'] }],
    Linux: { Devices: [{ Name: 'Device', Description: '', Path: '/dev/null', Settable: ['path'] }] },
    Args: { Name: 'args', Description: '', Value: [], Settable: ['value'] },
  };
  await writeFile(join(source, 'config.json'), JSON.stringify(config));
  await writeFile(runtime, await readFile(new URL('./fixtures/plugin-runtime.txt', import.meta.url)));
  await chmod(runtime, 0o700);
  const archive = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  const engineConfig = { ...defaultEngineConfig(), dataRoot: join(root, 'data'), runcBinary: runtime };
  const images = new ImageStore(engineConfig.dataRoot);
  await images.initialize();
  const events = new EngineEventBus();
  const plugins = new PluginEngine(engineConfig, images, events);
  await plugins.initialize();
  t.after(async () => {
    await plugins.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, archive, plugins, images, events, engineConfig, config };
}

test('Local plugins validate settings, activate, communicate and persist', { timeout: 30000 }, async (t) => {
  const { root, archive, plugins, images, events, engineConfig } = await pluginFixture(t);
  await plugins.createFromArchive('demo', Readable.from(archive));
  const [plugin] = await plugins.list({ enabled: ['false'] });
  assert.equal(plugin.Name, 'demo:latest');
  assert.equal(plugin.Enabled, false);
  assert.equal(plugins.canonicalName(plugin.Id.slice(0, 12)), 'demo:latest');
  assert.equal((await plugins.list({ capability: ['volumedriver'] })).length, 1);
  assert.equal((await plugins.list({ capability: ['networkdriver'] })).length, 0);
  assert.equal(plugins.referencedBlobDigests().length, 3);
  await assert.rejects(plugins.createFromArchive('demo', Readable.from(archive)), { statusCode: 409 });
  await assert.rejects(plugins.inspect('missing'), { statusCode: 404 });
  await assert.rejects(plugins.enable('missing'), { statusCode: 404 });
  await assert.rejects(plugins.call('demo', 'VolumeDriver.Get', {}), { statusCode: 503 });
  assert.throws(() => plugins.socketPathForCapability('demo', 'volumedriver'), { statusCode: 503 });
  assert.throws(() => plugins.socketPathForCapability('demo', 'networkdriver'), { statusCode: 501 });
  for (const values of [null, ['bad'], ['FIXED=changed'], ['unknown=value']]) {
    await assert.rejects(plugins.set('demo', values), { statusCode: 400 });
  }
  await plugins.set('demo', ['MODE=updated', 'Data=' + root, 'Device=/dev/null', 'args=one two']);
  const settings = (await plugins.inspect('demo')).Settings;
  assert.ok(settings.Env.includes('MODE=updated'));
  assert.deepEqual(settings.Args, ['one', 'two']);
  assert.equal(settings.Mounts[0].Source, root);
  assert.equal(settings.Devices[0].Path, '/dev/null');

  await plugins.enable('demo', 10);
  assert.equal((await plugins.inspect('demo')).Enabled, true);
  assert.ok(plugins.info().Volume.includes('demo:latest'));
  assert.ok(plugins.info().Log.includes('demo:latest'));
  assert.match(plugins.socketPathForCapability('demo', 'volumedriver'), /plugin\.sock$/);
  assert.match(plugins.loggingDirectoryForCapability('demo'), /logging$/);
  assert.deepEqual(await plugins.callForCapability('demo', 'volumedriver', 'VolumeDriver.Get', { Name: 'volume' }), {
    Name: 'volume', method: '/VolumeDriver.Get',
  });
  await assert.rejects(plugins.call('demo', 'bad/method', {}), { statusCode: 400 });
  await assert.rejects(plugins.call('demo', 'VolumeDriver.Fail', {}), { statusCode: 500 });
  await assert.rejects(plugins.call('demo', 'VolumeDriver.Invalid', {}), { statusCode: 502 });
  await assert.rejects(plugins.set('demo', ['MODE=other']), { statusCode: 409 });
  await assert.rejects(plugins.enable('demo'), { statusCode: 409 });
  await assert.rejects(plugins.remove('demo'), { statusCode: 409 });
  plugins.setUsageChecker(async () => true);
  await assert.rejects(plugins.disable('demo'), { statusCode: 409 });
  await assert.rejects(plugins.remove('demo'), { statusCode: 409 });
  await plugins.disable('demo', true);
  await assert.rejects(plugins.disable('demo'), { statusCode: 409 });
  assert.ok(events.since(0).some((event) => event.Action === 'enable'));

  const restored = new PluginEngine(engineConfig, images, events);
  await restored.initialize();
  try {
    assert.equal((await restored.inspect('demo')).Settings.Env.includes('MODE=updated'), true);
    await restored.remove('demo');
    assert.equal((await restored.list()).length, 0);
  } finally {
    await restored.shutdown();
  }
});

test('Plugin enable and disable restore runtime state when persistence fails', { timeout: 30000 }, async (t) => {
  const { archive, plugins } = await pluginFixture(t);
  await plugins.createFromArchive('rollback', Readable.from(archive));
  const save = plugins.save.bind(plugins);
  plugins.save = async () => {throw new Error('metadata unavailable');};
  try {
    await assert.rejects(plugins.enable('rollback', 10), /metadata unavailable/);
    assert.equal((await plugins.inspect('rollback')).Enabled, false);
    await assert.rejects(plugins.call('rollback', 'VolumeDriver.Get', {}), { statusCode: 503 });
  } finally {plugins.save = save;}
  await plugins.enable('rollback', 10);
  plugins.save = async () => {throw new Error('metadata unavailable');};
  try {
    await assert.rejects(plugins.disable('rollback', true), /metadata unavailable/);
    assert.equal((await plugins.inspect('rollback')).Enabled, true);
    assert.equal((await plugins.call('rollback', 'VolumeDriver.Get', { Name: 'restored' })).Name, 'restored');
  } finally {plugins.save = save;}
  await plugins.disable('rollback', true);
});

test('A crashed plugin restarts and disabling it cancels the pending restart', { timeout: 30000 }, async (t) => {
  const { archive, plugins, engineConfig } = await pluginFixture(t);
  const errors = [];
  t.mock.method(console, 'error', (...args) => {errors.push(args);});
  await plugins.createFromArchive('restart', Readable.from(archive));
  await plugins.enable('restart', 10);
  const plugin = await plugins.inspect('restart');
  const directory = join(engineConfig.dataRoot, 'plugins', plugin.Id);
  const pidPath = join(directory, 'init.pid');
  const until = async (condition) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await condition()) {return;}
      await delay(50);
    }
    assert.fail('Plugin did not reach the expected state');
  };
  const first = Number(await readFile(pidPath, 'utf8'));
  const rootfs = join(directory, 'rootfs');
  await rename(rootfs, rootfs + '.saved');
  process.kill(first, 'SIGKILL');
  try {await until(() => errors.some(([message]) => message === 'Plugin restart failed:'));}
  finally {await rename(rootfs + '.saved', rootfs);}
  await until(async () => {
    const next = Number(await readFile(pidPath, 'utf8').catch(() => '0'));
    if (!next || next === first) {return false;}
    try {await plugins.call('restart', 'VolumeDriver.Get', { Name: 'restarted' }); return true;}
    catch {return false;}
  });
  const second = Number(await readFile(pidPath, 'utf8'));
  process.kill(second, 'SIGKILL');
  await until(() => !plugins.processes.has(plugin.Id));
  await plugins.disable('restart', true);
  await assert.rejects(access(join(engineConfig.dataRoot, 'plugins', 'bundles', plugin.Id)), { code: 'ENOENT' });
  await delay(1200);
  assert.equal((await plugins.inspect('restart')).Enabled, false);
  await assert.rejects(plugins.call('restart', 'VolumeDriver.Get', {}), { statusCode: 503 });
});

test('Enabled plugins restore after shutdown and failed restores clean up', { timeout: 30000 }, async (t) => {
  const { archive, plugins, images, events, engineConfig } = await pluginFixture(t);
  await plugins.createFromArchive('restore', Readable.from(archive));
  await plugins.enable('restore', 10);
  const plugin = await plugins.inspect('restore');
  await plugins.shutdown();
  const restored = new PluginEngine(engineConfig, images, events);
  await restored.initialize();
  try {
    assert.equal((await restored.inspect('restore')).Enabled, true);
    assert.equal((await restored.call('restore', 'VolumeDriver.Get', { Name: 'restored' })).Name, 'restored');
  } finally {await restored.shutdown();}

  t.mock.method(console, 'error', () => {});
  const unavailable = new PluginEngine({ ...engineConfig, runcBinary: engineConfig.runcBinary + '-missing' }, images, events);
  try {
    await unavailable.initialize();
    assert.equal((await unavailable.inspect('restore')).Enabled, false);
    await assert.rejects(access(join(engineConfig.dataRoot, 'plugins', 'bundles', plugin.Id)), { code: 'ENOENT' });
  } finally {await unavailable.shutdown();}
});

test('Swarm plugin tasks share ownership and release the plugin after the last task', { timeout: 30000 }, async (t) => {
  const { root, plugins, config } = await pluginFixture(t);
  const publicConfig = { ...config, Network: { Type: 'null' }, IpcHost: false, PidHost: false, Mounts: [], Linux: {} };
  const hash = 'sha256:' + 'a'.repeat(64);
  t.mock.method(plugins, 'fetchPlugin', async (remote) => ({ pluginReference: remote, config: publicConfig,
    configDigest: hash, manifestDigest: hash, layers: [] }));
  t.mock.method(plugins, 'unpackPulledRootfs', async () => {
    const path = await mkdtemp(join(root, 'unpacked-'));
    await writeFile(join(path, 'plugin'), 'fixture');
    return path;
  });
  const spec = { Name: 'swarm-demo', Remote: 'demo:latest', PluginPrivilege: [], Disabled: true };
  await assert.rejects(plugins.prepareSwarmTask('', 'service', spec), { statusCode: 400 });
  await assert.rejects(plugins.prepareSwarmTask('task', 'service', { Remote: '' }), { statusCode: 400 });
  const first = await plugins.prepareSwarmTask('first', 'service', spec);
  assert.equal(first.Enabled, false);
  assert.equal(await plugins.swarmTaskMatches('first', 'service', true), true);
  await assert.rejects(plugins.prepareSwarmTask('other', 'another-service', spec), { statusCode: 409 });
  const second = await plugins.prepareSwarmTask('second', 'service', { ...spec, Disabled: false });
  assert.equal(second.Id, first.Id);
  assert.equal(second.Enabled, true);
  await plugins.releaseSwarmTask('first');
  assert.equal(await plugins.swarmTaskMatches('first', 'service', true), false);
  assert.equal(await plugins.swarmTaskMatches('second', 'service', false), true);
  await plugins.releaseStaleSwarmTasks([]);
  await assert.rejects(plugins.inspect('swarm-demo'), { statusCode: 404 });
});

test('Failed Swarm plugin activation removes the task-owned installation', async (t) => {
  const { root, plugins, config } = await pluginFixture(t);
  const publicConfig = { ...config, Network: { Type: 'null' }, IpcHost: false, PidHost: false, Mounts: [], Linux: {} };
  const hash = 'sha256:' + 'a'.repeat(64);
  t.mock.method(plugins, 'fetchPlugin', async (remote) => ({ pluginReference: remote, config: publicConfig,
    configDigest: hash, manifestDigest: hash, layers: [] }));
  t.mock.method(plugins, 'unpackPulledRootfs', async () => mkdtemp(join(root, 'unpacked-')));
  t.mock.method(plugins, 'enable', async () => {throw new Error('activation failed');});
  await assert.rejects(plugins.prepareSwarmTask('task', 'service', { Name: 'failed', Remote: 'demo:latest' }), /activation failed/);
  await assert.rejects(plugins.inspect('failed'), { statusCode: 404 });
});

test('Plugin archives reject missing and malformed configuration', async (t) => {
  const { root, plugins, config, engineConfig } = await pluginFixture(t);
  const source = join(root, 'invalid');
  await mkdir(join(source, 'rootfs'), { recursive: true });
  const archive = () => Readable.from(execFileSync('tar', ['-cf', '-', '-C', source, '.']));
  await assert.rejects(plugins.createFromArchive('invalid', archive()), { statusCode: 400 });
  for (const value of [
    null,
    { ...config, Interface: { Types: [], Socket: 'plugin.sock' } },
    { ...config, Interface: { Types: ['docker.volumedriver/1.0'], Socket: '../bad' } },
    { ...config, Entrypoint: [] },
    { ...config, Env: [{ Name: 'BAD-NAME', Description: '', Value: '' }] },
    { ...config, Linux: { Devices: [{ Name: 'bad', Description: '', Path: '/etc/file' }] } },
    { ...config, Mounts: [{ Name: 'bad', Description: '', Type: 'bind', Destination: 'relative' }] },
  ]) {
    await writeFile(join(source, 'config.json'), JSON.stringify(value));
    await assert.rejects(plugins.createFromArchive('invalid', archive()), { statusCode: 400 });
  }
  await writeFile(join(source, 'config.json'), JSON.stringify(config));
  const oversized = Readable.from([]);
  oversized.headers = { 'content-length': String(32 * 1024 ** 3 + 1) };
  await assert.rejects(plugins.createFromArchive('invalid', oversized), { statusCode: 413 });
  const duplicate = Readable.from(execFileSync('tar', ['-cf', '-', '-C', source, 'config.json', 'config.json', 'rootfs']));
  await assert.rejects(plugins.createFromArchive('invalid', duplicate), /duplicate path: config.json/);
  await writeFile(join(source, 'extra'), 'extra');
  await assert.rejects(plugins.createFromArchive('invalid', archive()), /unsupported path/);
  await rm(join(source, 'extra'));
  await rm(join(source, 'rootfs'), { recursive: true });
  await assert.rejects(plugins.createFromArchive('invalid', archive()), /does not contain a rootfs/);
  await writeFile(join(source, 'rootfs'), 'file');
  await assert.rejects(plugins.createFromArchive('invalid', archive()), /rootfs must be a directory/);
  assert.deepEqual(await readdir(join(engineConfig.dataRoot, 'plugins', 'tmp')), []);
});

test('Plugins push, install and upgrade through a local registry', { timeout: 30000 }, async (t) => {
  const { root, plugins, config, engineConfig } = await pluginFixture(t);
  const blobs = new Map();
  const manifests = new Map();
  const registry = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, 'http://registry.local');
      const blob = /^\/v2\/demo\/blobs\/([^/]+)$/.exec(url.pathname);
      const manifest = /^\/v2\/demo\/manifests\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'HEAD' && blob) {res.writeHead(blobs.has(decodeURIComponent(blob[1])) ? 200 : 404); res.end(); return;}
      if (req.method === 'POST' && url.pathname === '/v2/demo/blobs/uploads/') {
        res.writeHead(202, { Location: '/v2/demo/blobs/uploads/session' }); res.end(); return;
      }
      if (req.method === 'PUT' && (url.pathname === '/v2/demo/blobs/uploads/session' || manifest)) {
        const chunks = [];
        for await (const chunk of req) {chunks.push(chunk);}
        const bytes = Buffer.concat(chunks);
        const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
        if (manifest) {manifests.set(decodeURIComponent(manifest[1]), { bytes, digest });}
        else {assert.equal(url.searchParams.get('digest'), digest); blobs.set(digest, bytes);}
        res.writeHead(201, { 'Docker-Content-Digest': digest }); res.end(); return;
      }
      if (req.method === 'GET' && manifest && manifests.has(decodeURIComponent(manifest[1]))) {
        const { bytes, digest } = manifests.get(decodeURIComponent(manifest[1]));
        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json', 'Docker-Content-Digest': digest });
        res.end(bytes); return;
      }
      if (req.method === 'GET' && blob && blobs.has(decodeURIComponent(blob[1]))) {
        res.end(blobs.get(decodeURIComponent(blob[1]))); return;
      }
      res.writeHead(404); res.end();
    })().catch((error) => {res.writeHead(500); res.end(String(error));});
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const address = '127.0.0.1:' + registry.address().port;
  engineConfig.insecureRegistries = [address];
  const destinationConfig = { ...engineConfig, dataRoot: join(root, 'destination') };
  const images = new ImageStore(destinationConfig.dataRoot);
  await images.initialize();
  const destination = new PluginEngine(destinationConfig, images, new EngineEventBus());
  await destination.initialize();
  try {
    const source = join(root, 'source');
    const publicConfig = { ...config, Network: { Type: 'null' }, IpcHost: false, PidHost: false, Mounts: [], Linux: {} };
    await writeFile(join(source, 'config.json'), JSON.stringify(publicConfig));
    const archive = () => Readable.from(execFileSync('tar', ['-cf', '-', '-C', source, '.']));
    await plugins.createFromArchive(address + '/demo:v1', archive());
    await plugins.push(address + '/demo:v1');
    assert.deepEqual(await destination.privileges(address + '/demo:v1'), []);
    await destination.pull(address + '/demo:v1', 'copy', []);
    const installed = await destination.inspect('copy');
    const installedFile = join(destinationConfig.dataRoot, 'plugins', installed.Id, 'rootfs', 'plugin');
    assert.equal(await readFile(installedFile, 'utf8'), 'fixture');

    await writeFile(join(source, 'rootfs', 'plugin'), 'updated');
    await plugins.createFromArchive(address + '/demo:v2', archive());
    await plugins.push(address + '/demo:v2');
    const save = destination.save.bind(destination);
    destination.save = async () => {throw new Error('metadata unavailable');};
    try {await assert.rejects(destination.upgrade('copy', address + '/demo:v2', []), /metadata unavailable/);}
    finally {destination.save = save;}
    assert.equal(await readFile(installedFile, 'utf8'), 'fixture');
    await destination.upgrade('copy', address + '/demo:v2', []);
    assert.equal(await readFile(installedFile, 'utf8'), 'updated');
    assert.equal((await destination.inspect('copy')).PluginReference, address + '/demo:v2');
  } finally {
    await destination.shutdown();
    await new Promise((resolve) => registry.close(resolve));
  }
});

test('Plugin manifests validate mounts, devices, settings and runtime metadata', { timeout: 30000 }, async (t) => {
  const { root, plugins, config } = await pluginFixture(t);
  const source = join(root, 'manifest-cases');
  await mkdir(join(source, 'rootfs'), { recursive: true });
  const archive = () => Readable.from(execFileSync('tar', ['-cf', '-', '-C', source, '.']));
  const mount = { Name: 'data', Description: '', Type: 'bind', Source: root, Destination: '/data', Settable: ['source'] };
  const env = { Name: 'MODE', Description: '', Value: 'test', Settable: ['value'] };
  const device = { Name: 'device', Description: '', Path: '/dev/null', Settable: ['path'] };
  const invalid = [
    [{ Interface: { ...config.Interface, ProtocolScheme: 'other' } }, /ProtocolScheme/],
    [{ Entrypoint: ['/plugin', '\0'] }, /Entrypoint/], [{ Network: null }, /Network.Type/],
    [{ Linux: null }, /Linux config/], [{ Linux: { AllowAllDevices: 'yes' } }, /AllowAllDevices/],
    [{ IpcHost: 1 }, /IpcHost/], [{ PidHost: 'true' }, /PidHost/],
    [{ Linux: { Capabilities: [1] } }, /Capabilities/], [{ Linux: { Devices: [null] } }, /must be an object/],
    [{ Mounts: [null] }, /must be an object/], [{ Mounts: [{ ...mount, Description: null }] }, /Description/],
    [{ Mounts: [{ ...mount, Destination: '/data/../other' }] }, /back traversals/],
    [{ Mounts: [{ ...mount, Source: 1 }] }, /Source must be a string/],
    [{ Mounts: [{ ...mount, Source: 'relative' }] }, /Source must be an absolute/],
    [{ Mounts: [{ ...mount, Source: '/a\0b' }] }, /NUL bytes/],
    [{ Mounts: [{ ...mount, Type: 'volume' }] }, /Type must be bind/],
    [{ Mounts: [{ ...mount, Settable: ['destination'] }] }, /unsupported field/],
    [{ Mounts: [{ ...mount, Options: [1] }] }, /Options/], [{ Mounts: [mount, mount] }, /names must be unique/],
    [{ Env: [{ ...env, Settable: ['name'] }] }, /unsupported field/], [{ Env: [env, env] }, /names must be unique/],
    [{ Linux: { Devices: [{ ...device, Path: 3 }] } }, /Path must be a string/],
    [{ Linux: { Devices: [{ ...device, Path: '/dev/../etc/passwd' }] } }, /below \/dev/],
    [{ Linux: { Devices: [device, device] } }, /names must be unique/],
    [{ Args: null }, /Args must contain/], [{ Args: { Name: 'args', Description: '', Value: ['\0'] } }, /NUL bytes/],
    [{ WorkDir: 3 }, /WorkDir must be a string/], [{ WorkDir: '/a/../b' }, /safe absolute path/],
    [{ Description: 1 }, /Description must be a string/], [{ Documentation: false }, /Documentation must be a string/],
    [{ User: null }, /User must be an object/], [{ User: { UID: -1 } }, /User.UID/],
    [{ User: { GID: 2 ** 32 } }, /User.GID/], [{ PropagatedMount: 'relative' }, /safe absolute path/],
    [{ rootfs: { diff_ids: [1] } }, /diff_ids string array/], [{ rootfs: { diff_ids: ['invalid'] } }, /invalid diff ID/],
  ];
  for (const [changes, error] of invalid) {
    await writeFile(join(source, 'config.json'), JSON.stringify({ ...config, ...changes }));
    await assert.rejects(plugins.createFromArchive('invalid', archive()), error, JSON.stringify(changes));
  }
  await writeFile(join(source, 'config.json'), JSON.stringify({ ...config,
    Interface: { ...config.Interface, ProtocolScheme: 'moby.plugins.http/v1' },
    Linux: { AllowAllDevices: true, Capabilities: ['NET_BIND_SERVICE'], Devices: [device] },
    Mounts: [{ ...mount, Options: ['rbind', 'rw'] }], Env: [env], WorkDir: '/plugin',
    PropagatedMount: '/shared', User: { UID: 0, GID: 0 },
    rootfs: { diff_ids: ['sha256:' + '0'.repeat(64)] },
  }));
  await plugins.createFromArchive('valid-manifest', archive());
  const installed = await plugins.inspect('valid-manifest');
  assert.deepEqual(installed.Config.Mounts[0].Options, ['rbind', 'rw']);
  assert.deepEqual(installed.Config.Linux.Capabilities, ['NET_BIND_SERVICE']);
  assert.equal(installed.Config.User.UID, 0);
});

test('Plugin API creates, configures, enables and removes a local plugin', { timeout: 30000 }, async (t) => {
  const { root, archive, engineConfig } = await pluginFixture(t);
  const socketPath = join(root, 'engine.sock');
  const engine = await startEngine({ ...engineConfig, host: 'unix://' + socketPath, dataRoot: join(root, 'api-data') });
  const api = (method, path, body) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = request({ socketPath, method, path: '/v1.57' + path,
      headers: bytes ? { 'content-length': bytes.length } : {} }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end(bytes);
  });
  const expect = async (method, path, status, body) => {
    const response = await api(method, path, body);
    assert.equal(response.status, status, method + ' ' + path + ' ' + response.body.slice(0, 200));
    return response.body ? JSON.parse(response.body) : undefined;
  };
  try {
    await expect('GET', '/plugins/privileges', 400);
    await expect('POST', '/plugins/pull', 400);
    await expect('POST', '/plugins/create', 400);
    await expect('POST', '/plugins/create?name=demo', 204, archive);
    assert.equal((await expect('GET', '/plugins', 200))[0].Name, 'demo:latest');
    assert.equal((await expect('GET', '/plugins/demo/json', 200)).Enabled, false);
    await expect('POST', '/plugins/demo/set', 204, ['MODE=updated']);
    await expect('POST', '/plugins/demo/enable?timeout=bad', 400);
    await expect('POST', '/plugins/demo/enable?timeout=10', 200);
    assert.equal((await expect('GET', '/plugins/demo/json', 200)).Enabled, true);
    assert.equal((await expect('GET', '/plugins?filters=' + encodeURIComponent('{"enabled":["false"]}'), 200)).length, 0);
    await expect('POST', '/plugins/demo/upgrade', 400);
    await expect('POST', '/plugins/demo/disable', 200);
    await expect('DELETE', '/plugins/demo', 200);
    await expect('GET', '/plugins/demo/json', 404);
  } finally {await engine.close();}
});

test('Plugins publish, pull, upgrade and release Swarm ownership through a registry', { timeout: 60000 }, async (t) => {
  const { archive, plugins, images, engineConfig } = await pluginFixture(t);
  const blobs = new Map();
  const manifests = new Map();
  const registry = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url, 'http://registry');
      const blob = /\/blobs\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
      if (blob && (request.method === 'HEAD' || request.method === 'GET')) {
        const bytes = blobs.get(blob[1]);
        response.writeHead(bytes ? 200 : 404, bytes ? { 'content-length': bytes.length } : {});
        response.end(request.method === 'GET' ? bytes : undefined);
        return;
      }
      if (request.method === 'POST' && url.pathname.endsWith('/blobs/uploads/')) {
        response.writeHead(202, { location: '/v2/source/blobs/uploads/session' }).end();
        return;
      }
      if (request.method === 'PUT') {
        const chunks = [];
        for await (const chunk of request) {chunks.push(Buffer.from(chunk));}
        const bytes = Buffer.concat(chunks);
        const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
        if (url.searchParams.has('digest')) {
          assert.equal(url.searchParams.get('digest'), digest);
          blobs.set(digest, bytes);
        } else {
          manifests.set(url.pathname, { bytes, digest, type: request.headers['content-type'] });
        }
        response.writeHead(201, { 'docker-content-digest': digest }).end();
        return;
      }
      const manifest = manifests.get(url.pathname);
      if (request.method === 'GET' && manifest) {
        response.writeHead(200, { 'content-type': manifest.type, 'docker-content-digest': manifest.digest }).end(manifest.bytes);
        return;
      }
      response.writeHead(404).end();
    })().catch(() => response.destroy());
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  t.after(async () => {
    registry.closeAllConnections();
    await new Promise((resolve) => registry.close(resolve));
  });
  const host = '127.0.0.1:' + registry.address().port;
  engineConfig.insecureRegistries.push(host);
  const remote = host + '/source:latest';
  await plugins.createFromArchive(remote, Readable.from(archive));
  const manifestDigest = plugins.referencedBlobDigests()[1];
  await rm(images.blobPath(manifestDigest));
  await plugins.push(remote);
  assert.equal(await images.hasBlob(manifestDigest), true);
  const privileges = await plugins.privileges(remote);
  assert.deepEqual(privileges.map((entry) => entry.Name), [
    'network', 'host ipc namespace', 'host pid namespace', 'mount', 'device',
  ]);
  await assert.rejects(plugins.pull(remote, 'copy', []), { statusCode: 403 });
  await plugins.pull(remote, 'copy', privileges);
  await plugins.upgrade('copy', remote, privileges);
  assert.equal((await plugins.inspect('copy')).PluginReference, remote);
  const copy = await plugins.inspect('copy');
  const pluginRoot = join(engineConfig.dataRoot, 'plugins', copy.Id);
  await writeFile(join(pluginRoot, 'rootfs', 'local-marker'), 'original rootfs');
  const save = plugins.save.bind(plugins);
  plugins.save = async () => {throw new Error('metadata unavailable');};
  try {
    await assert.rejects(plugins.upgrade('copy', remote, privileges), /metadata unavailable/);
  } finally {plugins.save = save;}
  assert.equal(await readFile(join(pluginRoot, 'rootfs', 'local-marker'), 'utf8'), 'original rootfs');
  await assert.rejects(access(join(pluginRoot, 'rootfs-upgrade-backup')), { code: 'ENOENT' });
  assert.deepEqual(await plugins.inspect('copy'), copy);
  await plugins.prepareSwarmTask('task-one', 'service', { Name: 'swarm-plugin', Remote: remote, PluginPrivilege: privileges, Disabled: true });
  assert.equal(await plugins.swarmTaskMatches('task-one', 'service', true), true);
  await plugins.prepareSwarmTask('task-two', 'service', { Name: 'swarm-plugin', Remote: remote, PluginPrivilege: privileges, Disabled: true });
  await assert.rejects(plugins.prepareSwarmTask('task-three', 'other', {
    Name: 'swarm-plugin', Remote: remote, PluginPrivilege: privileges, Disabled: true,
  }), { statusCode: 409 });
  await plugins.releaseStaleSwarmTasks(['task-two']);
  assert.equal(await plugins.swarmTaskMatches('task-one', 'service', true), false);
  assert.equal(await plugins.swarmTaskMatches('task-two', 'service', true), true);
  await plugins.releaseSwarmTask('task-two');
  await assert.rejects(plugins.inspect('swarm-plugin'), { statusCode: 404 });
  await plugins.remove('copy');
  await plugins.remove(remote);
});

test('Plugin runtime specifications reflect settings and reject unavailable resources', { timeout: 30000 }, async (t) => {
  const { root, plugins, config, engineConfig } = await pluginFixture(t);
  const source = join(root, 'source');
  const file = join(root, 'file');
  await writeFile(file, 'fixture');
  const manifest = {
    ...config,
    Network: { Type: 'bridge' },
    IpcHost: false,
    PidHost: false,
    WorkDir: '/work',
    User: { UID: 123, GID: 456 },
    PropagatedMount: '/shared',
    Linux: { AllowAllDevices: true, Capabilities: ['CHOWN'], Devices: config.Linux.Devices },
    Mounts: [...config.Mounts, { Name: 'File', Description: '', Type: 'bind', Source: file,
      Destination: '/file', Options: ['bind', 'ro'], Settable: ['source'] }],
  };
  await writeFile(join(source, 'config.json'), JSON.stringify(manifest));
  const archive = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  await plugins.createFromArchive('runtime-spec', Readable.from(archive));
  for (const [setting, error] of [
    ['Data=relative', /mount paths must be absolute/],
    ['Data=' + join(root, 'missing'), /mount source does not exist/],
    ['Data=', /requires a source and destination/],
  ]) {
    await plugins.set('runtime-spec', [setting]);
    await assert.rejects(plugins.enable('runtime-spec'), error);
  }
  const deviceDirectory = await mkdtemp('/dev/shm/docker-ts-plugin-device-');
  t.after(() => rm(deviceDirectory, { recursive: true, force: true }));
  const ordinaryDevice = join(deviceDirectory, 'file');
  await writeFile(ordinaryDevice, 'fixture');
  await plugins.set('runtime-spec', ['Data=' + root, 'Device=' + ordinaryDevice]);
  await assert.rejects(plugins.enable('runtime-spec'), /must name a character or block device/);
  await plugins.set('runtime-spec', ['Device=/dev/null', 'MODE=runtime', 'args=one two']);
  await plugins.enable('runtime-spec', 10);
  const plugin = await plugins.inspect('runtime-spec');
  const spec = JSON.parse(await readFile(join(engineConfig.dataRoot, 'plugins', 'bundles', plugin.Id, 'config.json'), 'utf8'));
  assert.deepEqual(spec.process.user, { uid: 123, gid: 456, additionalGids: [] });
  assert.deepEqual(spec.process.args, ['/plugin', 'one', 'two']);
  assert.ok(spec.process.env.includes('MODE=runtime'));
  assert.equal(spec.process.cwd, '/work');
  assert.ok(spec.linux.namespaces.some((namespace) => namespace.type === 'network'));
  assert.ok(spec.linux.namespaces.some((namespace) => namespace.type === 'pid'));
  assert.ok(spec.linux.namespaces.some((namespace) => namespace.type === 'ipc'));
  assert.ok(spec.linux.resources.devices.some((device) => device.allow && device.access === 'rwm' && !device.type));
  assert.deepEqual(spec.mounts.find((mount) => mount.destination === '/file').options, ['bind', 'ro']);
  assert.equal(spec.mounts.find((mount) => mount.destination === '/data').source, root);
  assert.ok(spec.mounts.some((mount) => mount.destination === '/shared' && mount.options.includes('rshared')));
  assert.ok(spec.mounts.some((mount) => mount.destination === '/etc/resolv.conf'));
  await plugins.disable('runtime-spec');
  await plugins.remove('runtime-spec');
});
