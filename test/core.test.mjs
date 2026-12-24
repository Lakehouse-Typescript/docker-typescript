import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseArguments } from '../dist/cli-options.js';
import { defaultEngineConfig, parseListenTarget } from '../dist/daemon/config.js';
import {
  ApiVersionError, assertSupportedApiVersion, compareApiVersions, isSupportedApiVersion, parseApiVersion,
} from '../dist/engine/api-version.js';
import { EngineEventBus, eventMatches } from '../dist/engine/events.js';
import {
  InvalidImageReferenceError, getRegistryOrigin, imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference,
} from '../dist/images/reference.js';

const run = promisify(execFile);

test('CLI options preserve defaults and accept both argument forms', () => {
  assert.deepEqual(parseArguments(['-h']), { kind: 'help' });
  assert.deepEqual(parseArguments(['--help']), { kind: 'help' });
  assert.deepEqual(parseArguments(['--version']), { kind: 'version', version: defaultEngineConfig().serverVersion });
  const result = parseArguments([
    '-H', 'unix:///tmp/engine.sock', '--data-root=/tmp/data', '--ipv6',
    '--insecure-registry', 'localhost:5000', '--insecure-registry=example.test',
    '--cdi-spec-dir', 'relative-cdi', '--cdi-spec-dir=' + resolve('relative-cdi'),
    '--runc-binary', '/custom/runc', '--log-driver=local', '--log-opt', 'max-size=10m',
    '--log-opt=max-file=3', '--containerd-address', '/tmp/containerd.sock', '--ctr-binary=/custom/ctr',
    '--tlscacert=ca.pem', '--tls-cert', 'cert.pem', '--tlskey=key.pem',
  ]);
  assert.equal(result.kind, 'start');
  const config = result.config;
  assert.equal(config.host, 'unix:///tmp/engine.sock');
  assert.equal(config.dataRoot, '/tmp/data');
  assert.equal(config.ipv6, true);
  assert.deepEqual(config.insecureRegistries, ['localhost:5000', 'example.test']);
  assert.equal(config.cdiSpecDirs.filter((path) => path === resolve('relative-cdi')).length, 1);
  assert.equal(config.runcBinary, '/custom/runc');
  assert.deepEqual(config.logConfig, { Type: 'local', Config: { 'max-size': '10m', 'max-file': '3' } });
  assert.deepEqual(config.containerd, { address: '/tmp/containerd.sock', ctrBinary: '/custom/ctr' });
  assert.deepEqual(config.tls, { caCertPath: resolve('ca.pem'), certPath: resolve('cert.pem'), keyPath: resolve('key.pem') });

  const alternate = parseArguments([
    '--host=unix:///tmp/other.sock', '--data-root', '/tmp/other', '--runc-binary=/bin/runc',
    '--containerd-address=/tmp/c.sock', '--ctr-binary', 'ctr', '--log-driver', 'json-file',
    '--tls-ca-cert', 'ca', '--tlscert=cert', '--tls-key', 'key',
  ]);
  assert.equal(alternate.config.host, 'unix:///tmp/other.sock');
  assert.equal(alternate.config.containerd.ctrBinary, 'ctr');
  assert.equal(alternate.config.tls.keyPath, resolve('key'));
});

test('daemon version follows the npm package version', async () => {
  const packageMetadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(defaultEngineConfig().serverVersion, packageMetadata.version);
});

test('CLI option parsing skips missing slots in a sparse argument list', () => {
  assert.deepEqual(parseArguments([, '--version']), {
    kind: 'version', version: defaultEngineConfig().serverVersion,
  });
});

test('CLI reports missing and inconsistent options', () => {
  for (const args of [
    ['--unknown'], ['--host'], ['--data-root', '--ipv6'], ['--log-opt', 'invalid'],
    ['--log-opt==value'], ['--containerd-address='], ['--ctr-binary='],
    ['--ctr-binary', 'ctr'], ['--tls-ca-cert', 'ca'],
  ]) {
    assert.throws(() => parseArguments(args), TypeError, args.join(' '));
  }
});

test('Listener addresses and API versions are validated', () => {
  assert.deepEqual(parseListenTarget('unix:///tmp/engine.sock'), { kind: 'unix', path: '/tmp/engine.sock' });
  assert.deepEqual(parseListenTarget('tcp://localhost:2376'), { kind: 'tcp', host: 'localhost', port: 2376 });
  assert.deepEqual(parseListenTarget('tcp://[::1]:2376'), { kind: 'tcp', host: '::1', port: 2376 });
  for (const address of [
    '', 'unix://relative', 'tcp://host', 'tcp://host:0', 'tcp://host:99999',
    'tcp://host:2376/path', 'tcp://user@host:2376', 'tcp://host:2376?option=1', 'tcp://host:2376#fragment',
  ]) {
    assert.throws(() => parseListenTarget(address), TypeError, address);
  }
  assert.deepEqual(parseApiVersion('1.57'), { major: 1, minor: 57, text: '1.57' });
  assert.equal(compareApiVersions('1.40', '1.57'), -17);
  assert.equal(compareApiVersions('2.0', '1.57'), 1);
  assert.equal(assertSupportedApiVersion('1.40'), '1.40');
  for (const version of ['1.39', '1.58', '2.0', '01.40', '1.040', '1', '', '1.999999999999999999999']) {
    assert.equal(isSupportedApiVersion(version), false);
    assert.throws(() => assertSupportedApiVersion(version), ApiVersionError);
  }
});

test('Image references preserve registry, tag and digest semantics', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const official = parseImageReference('index.docker.io/library/alpine:3.20');
  assert.deepEqual(official, {
    registry: 'docker.io', registryHost: 'registry-1.docker.io', repository: 'library/alpine',
    familiarName: 'alpine', tag: '3.20', digest: undefined,
  });
  assert.equal(imageReferenceTag(official), 'alpine:3.20');
  assert.equal(imageReferenceDigest(official, digest), 'alpine@' + digest);
  assert.equal(getRegistryOrigin(official, ['https://index.docker.io/v1/']), 'http://registry-1.docker.io');
  const local = parseImageReference('localhost:5000/team/app', digest);
  assert.equal(local.digest, digest);
  assert.equal(local.familiarName, 'localhost:5000/team/app');
  assert.equal(getRegistryOrigin(local, []), 'https://localhost:5000');
  assert.equal(parseImageReference('team/app', 'stable').tag, 'stable');
  assert.equal(parseImageReference('alpine@' + digest).digest, digest);
  assert.equal(normalizeDigest('SHA256:' + 'A'.repeat(64)), digest);
  for (const value of ['', 'bad name', 'Uppercase', 'repo:', 'repo@sha256:abcd', 'repo@unknown:abcd']) {
    assert.throws(() => parseImageReference(value), InvalidImageReferenceError, value);
  }
});

test('Event history, subscriptions and filters follow Docker matching rules', () => {
  const events = new EngineEventBus();
  const received = [];
  const unsubscribe = events.subscribe((event) => received.push(event));
  const event = events.emit('container', 'health_status: healthy', 'abcdef', {
    name: 'web', image: 'alpine:latest', 'app.name': 'web', stage: 'prod',
  });
  assert.equal(events.listenerCount, 1);
  assert.equal(received[0], event);
  assert.equal(eventMatches(event, { type: ['container'], event: ['health_status'], container: ['abc'] }), true);
  assert.equal(eventMatches(event, { container: ['/web'], image: ['alpine'], scope: ['local'] }), true);
  assert.equal(eventMatches(event, { label: ['app.name=web', 'stage'] }), true);
  assert.equal(eventMatches(event, { label: ['app.name=web', 'stage=dev'] }), false);
  assert.equal(eventMatches(event, { network: ['web'] }), false);
  assert.equal(eventMatches(event, { stage: ['prod'] }), true);
  unsubscribe();
  assert.equal(events.listenerCount, 0);
  for (let i = 0; i < 520; i++) {events.emit('volume', 'create', String(i));}
  assert.equal(received.length, 1);
  assert.equal(events.since(0).length, 512);
  assert.equal(events.since(Number.MAX_SAFE_INTEGER * 1000).length, 0);
});

test('CLI displays help and version and rejects invalid options', { timeout: 30000 }, async () => {
  const cli = resolve('dist/cli.js');
  const [help, version] = await Promise.all([
    run(process.execPath, [cli, '--help']),
    run(process.execPath, [cli, '--version']),
  ]);
  assert.match(help.stdout, /Usage: dockerd-ts/);
  assert.equal(version.stdout, 'docker-typescript ' + defaultEngineConfig().serverVersion + '\n');
  await assert.rejects(run(process.execPath, [cli, '--unknown']), (error) => {
    assert.match(error.stderr, /Unknown option: --unknown/);
    return error.code === 1;
  });
});

test('CLI starts a Unix listener and shuts down on SIGTERM', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cli-'));
  const child = spawn(process.execPath, [resolve('dist/cli.js'), '--host=unix://' + join(root, 'engine.sock'), '--data-root=' + join(root, 'data')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
    await exit;
    await rm(root, { recursive: true, force: true });
  });
  let output = '';
  await new Promise((resolveReady, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('Data root ')) {resolveReady();}
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error('CLI exited before listening: ' + code)));
  });
  assert.match(output, /Listening on unix:\/\/\//);
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
});
