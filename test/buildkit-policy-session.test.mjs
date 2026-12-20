import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { resolveSourceMetadata, sourcePolicySession } from '../dist/daemon/buildkit-policy-session.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t, checkPolicy = async () => ({ decision: { action: 0 } })) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-policy-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'images'));
  await images.initialize();
  return {
    root,
    context: { images, config: defaultEngineConfig(), session: 'build', policySession: 'policy',
      sessions: { checkPolicy, async getSecret() {return undefined;} }, signal: new AbortController().signal, policies: [] },
  };
}

test('Policy source metadata validates requests and computes HTTP checksums', async (t) => {
  const { context } = await fixture(t);
  await assert.rejects(resolveSourceMetadata(context, {}), { status: 3 });
  await assert.rejects(resolveSourceMetadata(context, { source: { identifier: 'file:///tmp/data', attrs: {} } }), { status: 12 });
  assert.deepEqual((await readdir(context.images.dataRoot)).filter((name) => name.startsWith('.policy-meta-')), []);

  const content = Buffer.from('policy metadata content');
  const server = createServer((_request, response) => response.writeHead(200, {
    'content-disposition': 'attachment; filename="artifact.bin"',
    'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
  }).end(content));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const source = { identifier: 'http://127.0.0.1:' + server.address().port + '/download', attrs: {} };
  const metadata = await resolveSourceMetadata(context, { source });
  assert.equal(metadata.http.filename, 'artifact.bin');
  assert.equal(metadata.http.checksum, 'sha256:' + createHash('sha256').update(content).digest('hex'));
  assert.equal(metadata.http.lastModified.seconds, Date.parse('Wed, 21 Oct 2015 07:28:00 GMT') / 1000);

  const suffix = Buffer.from('suffix');
  const checked = await resolveSourceMetadata(context, { source, http: { checksumRequest: { algo: 1, suffix } } });
  assert.equal(checked.http.checksumResponse.digest,
    'sha384:' + createHash('sha384').update(content).update(suffix).digest('hex'));
  assert.deepEqual(checked.http.checksumResponse.suffix, suffix);
  await assert.rejects(resolveSourceMetadata(context, { source, http: { checksumRequest: { algo: 9 } } }), { status: 3 });

  let policyRequests = 0;
  context.sessions.checkPolicy = async (_session, input) => policyRequests++ === 0
    ? { request: { source: input.source.source, http: {} } }
    : { decision: { action: 0 } };
  const approved = await sourcePolicySession(context)(source);
  assert.equal(approved.attrs['http.checksum'], metadata.http.checksum);
  assert.equal(policyRequests, 2);

  let requests = 0;
  const mismatch = sourcePolicySession({ ...context, sessions: { async checkPolicy() {
    requests++;
    return { request: { source: { identifier: 'http://elsewhere.invalid/file', attrs: {} } } };
  } } });
  await assert.rejects(mismatch(source), /different source/);
  assert.equal(requests, 1);
  assert.deepEqual((await readdir(context.images.dataRoot)).filter((name) => name.startsWith('.policy-meta-')), []);
});

test('Policy image metadata uses cached platform images and validates checksums', async (t) => {
  const { context } = await fixture(t);
  const image = {
    manifestDigest: 'sha256:' + 'a'.repeat(64), indexDigest: null,
    configDigest: 'sha256:' + 'b'.repeat(64), repoDigests: [],
    registry: 'registry.example', repository: 'team/app',
  };
  const config = Buffer.from('{"architecture":"arm64"}');
  const calls = [];
  const images = {
    dataRoot: context.images.dataRoot,
    async find(...args) {calls.push(['find', ...args]); return image;},
    async readBlob(...args) {calls.push(['readBlob', ...args]); return config;},
  };
  const source = { identifier: 'docker-image://registry.example/team/app:latest',
    attrs: { 'image.checksum': image.manifestDigest } };
  const metadata = await resolveSourceMetadata({ ...context, images }, {
    source, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' }, image: { attestationChain: true },
  });
  assert.deepEqual(calls.map(([method]) => method), ['find', 'readBlob']);
  assert.deepEqual(calls[0], ['find', 'registry.example/team/app:latest', 'linux/arm64/v8']);
  assert.deepEqual(calls[1], ['readBlob', image.configDigest, 16 * 1024 * 1024]);
  assert.deepEqual(metadata.image, { digest: image.manifestDigest, config });

  const withoutConfig = await resolveSourceMetadata({ ...context, images }, {
    source, image: { noConfig: true, resolveAttestations: ['provenance'] },
  });
  assert.deepEqual(withoutConfig.image, {});
  assert.equal(calls.filter(([method]) => method === 'readBlob').length, 1);

  const mismatch = { ...source, attrs: { 'image.checksum': 'sha256:' + 'c'.repeat(64) } };
  await assert.rejects(resolveSourceMetadata({ ...context, images }, { source: mismatch }), { status: 3 });
});

test('Source policy sessions handle decisions, cancellations and shared requests', async (t) => {
  const source = { identifier: 'local://context', attrs: {} };
  let mode = 'allow';
  let calls = 0;
  const { context } = await fixture(t, async () => {
    calls++;
    if (mode === 'shared') {await new Promise((resolve) => setTimeout(resolve, 10));}
    if (mode === 'missing') {return {};}
    if (mode === 'deny') {return { decision: { action: 1, denyMessages: [{ message: 'blocked' }, {}] } };}
    if (mode === 'invalid') {return { decision: { action: 4 } };}
    if (mode === 'repeat') {return { decision: { action: 2, update: { identifier: source.identifier } } };}
    return { decision: { action: 0 } };
  });

  const evaluate = sourcePolicySession(context);
  assert.deepEqual(await evaluate(source), source);
  mode = 'missing';
  await assert.rejects(sourcePolicySession(context)(source), /no decision/);
  mode = 'deny';
  await assert.rejects(sourcePolicySession(context)(source), /denied by policy: blocked/);
  mode = 'invalid';
  await assert.rejects(sourcePolicySession(context)(source), /Invalid policy decision/);
  mode = 'repeat';
  await assert.rejects(sourcePolicySession(context)(source), /Too many source policy requests/);

  mode = 'shared';
  const shared = sourcePolicySession(context);
  const first = shared(source, { os: 'linux', architecture: 'amd64' });
  const second = shared(source, { os: 'linux', architecture: 'amd64' });
  assert.equal(first, second);
  await Promise.all([first, second]);
  assert.equal(calls, 15);

  const cancelled = new AbortController();
  cancelled.abort();
  const aborted = sourcePolicySession({ ...context, signal: cancelled.signal });
  await assert.rejects(aborted(source), { name: 'AbortError' });
});

test('Policy metadata follows Git references and attaches the resolved checksum', { timeout: 30000 }, async (t) => {
  const { root, context } = await fixture(t);
  const repository = join(root, 'repository');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repository]);
  await mkdir(join(repository, 'nested'));
  await writeFile(join(repository, 'nested', 'file'), 'policy source');
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '--quiet', '-m', 'initial']);
  const portServer = createSocketServer();
  portServer.listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  const daemon = spawn('git', ['daemon', '--verbose', '--reuseaddr', '--listen=127.0.0.1', '--port=' + port,
    '--base-path=' + root, '--export-all', root], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {if (daemon.exitCode === null) {daemon.kill(); await once(daemon, 'exit');}});
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.once('exit', (code) => reject(new Error('Git daemon exited: ' + code)));
    daemon.stderr.on('data', (data) => {if (data.toString().includes('Ready to rumble')) {resolve();}});
  });

  const remote = 'git://127.0.0.1:' + port + '/repository';
  const source = { identifier: remote, attrs: { 'git.fullurl': remote } };
  const metadata = await resolveSourceMetadata(context, { source, git: { returnObject: true } });
  assert.match(metadata.git.checksum, /^[a-f0-9]{40,64}$/);
  assert.match(metadata.git.commitObject.toString(), /^tree /);
  let checks = 0;
  context.sessions.checkPolicy = async (_session, input) => checks++ === 0
    ? { request: { source: input.source.source, git: { returnObject: false } } }
    : { decision: { action: 0 } };
  const approved = await sourcePolicySession(context)(source);
  assert.equal(approved.attrs['git.checksum'], metadata.git.checksum);
  assert.equal(checks, 2);
});

test('Policy image metadata propagates lookup and authentication errors', async (t) => {
  const { context } = await fixture(t);
  const source = { identifier: 'docker-image://example.test/app:latest', attrs: {} };
  const unavailable = { dataRoot: context.images.dataRoot, async find() {throw new ImageEngineError(500, 'image lookup failed');} };
  await assert.rejects(resolveSourceMetadata({ ...context, images: unavailable }, { source }), /image lookup failed/);

  const notFound = { dataRoot: context.images.dataRoot,
    async find() {throw new ImageEngineError(404, 'image not found');} };
  const sessions = { ...context.sessions, async registryAuth() {throw new Error('registry credentials unavailable');} };
  await assert.rejects(resolveSourceMetadata({ ...context, images: notFound, sessions },
    { source, resolveMode: 'pull' }), /registry credentials unavailable/);
});
