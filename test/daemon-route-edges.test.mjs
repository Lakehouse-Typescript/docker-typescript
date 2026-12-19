import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createEngineRequestHandler } from '../dist/daemon/routes.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { ImageStore } from '../dist/images/store.js';

async function serverFor(t, { images = {}, containers = {}, swarm = {}, control = {}, worker = {}, plugins = {} } = {}) {
  const config = { ...defaultEngineConfig(), insecureRegistries: ['registry.example.test'] };
  const server = createServer(createEngineRequestHandler(config, {}, images, containers, swarm, control, worker, plugins, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (method, path, body) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path: '/v1.57' + path,
      ...(bytes ? { headers: { 'content-length': bytes.length } } : {}) }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.once('error', reject);
    req.end(bytes);
  });
}

test('Plugin routes pass options and validate request bodies', async (t) => {
  const calls = [];
  const plugins = {};
  for (const name of ['list', 'privileges', 'pull', 'createFromArchive', 'inspect', 'enable', 'disable', 'upgrade', 'push', 'set', 'remove']) {
    plugins[name] = async (...args) => {
      if (name === 'createFromArchive') {
        const chunks = [];
        for await (const chunk of args[1]) {chunks.push(chunk);}
        args[1] = Buffer.concat(chunks).toString();
      }
      calls.push([name, ...args]);
      return { method: name };
    };
  }
  const api = await serverFor(t, { plugins });
  const expect = async (method, path, status, body) => {
    const result = await api(method, path, body);
    assert.equal(result.status, status, method + ' ' + path + ' ' + result.text);
    return result;
  };
  await expect('GET', '/plugins', 200);
  await expect('GET', '/plugins/privileges', 400);
  await expect('GET', '/plugins/privileges?remote=sample', 200);
  await expect('POST', '/plugins/pull', 400);
  await expect('POST', '/plugins/pull?remote=sample&name=local', 204, [{ Name: 'network' }]);
  await expect('POST', '/plugins/create', 400);
  await expect('POST', '/plugins/create?name=local', 204, Buffer.from('archive'));
  await expect('GET', '/plugins/local/json', 200);
  await expect('POST', '/plugins/local/enable?timeout=invalid', 400);
  await expect('POST', '/plugins/local/enable?timeout=12', 200);
  await expect('POST', '/plugins/local/disable?force=1', 200);
  await expect('POST', '/plugins/local/upgrade', 400);
  await expect('POST', '/plugins/local/upgrade?remote=sample', 204);
  await expect('POST', '/plugins/local/push', 200);
  await expect('POST', '/plugins/local/set', 204, ['key=value']);
  await expect('DELETE', '/plugins/local?force=true', 200);
  assert.deepEqual(calls.map(([name]) => name), ['list', 'privileges', 'pull', 'createFromArchive', 'inspect',
    'enable', 'disable', 'upgrade', 'push', 'set', 'remove']);
  assert.deepEqual(calls[2], ['pull', 'sample', 'local', [{ Name: 'network' }], undefined]);
  assert.deepEqual(calls[3], ['createFromArchive', 'local', 'archive']);
  assert.deepEqual(calls[5], ['enable', 'local', 12]);
  assert.deepEqual(calls[6], ['disable', 'local', true]);
  assert.deepEqual(calls[7], ['upgrade', 'local', 'sample', [], undefined]);
  assert.deepEqual(calls[10], ['remove', 'local', true]);
});

test('Registry and image routes validate input and return their results', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.hostname === 'hub.docker.com') {
      return Response.json({ results: [{ repo_name: 'example', is_official: true, star_count: 3 }] });
    }
    assert.equal(url.hostname, 'registry.example.test');
    if (url.pathname === '/v2/') {return new Response(null, { status: 200 });}
    return Response.json({ schemaVersion: 2, manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } }, { platform: { os: 'unknown', architecture: 'unknown' } },
    ] }, { headers: { 'content-type': 'application/vnd.oci.image.index.v1+json' } });
  });
  const events = new EngineEventBus();
  const operations = [];
  const containers = { events, async prepareImageRemoval(ids, force) {assert.deepEqual(ids, ['image']); assert.equal(force, false);},
    async resizeExec(...args) {operations.push(['exec', ...args]);}, async resize(...args) {operations.push(['container', ...args]);},
    async update(...args) {operations.push(['update', ...args]); return { Warnings: [] };} };
  const images = {
    async find() {return { id: 'image', indexDigest: null, platform: { os: 'linux', architecture: 'amd64' } };},
    async removalCandidates() {return ['image'];},
    async history() {return [{ Id: 'layer' }];}, async remove() {return [{ Untagged: 'example:latest' }, { Deleted: 'image' }];},
  };
  const api = await serverFor(t, { images, containers });
  const expect = async (method, path, status, body) => {
    const result = await api(method, path, body);
    assert.equal(result.status, status, method + ' ' + path + ' ' + result.text);
    return result;
  };
  assert.equal((await expect('HEAD', '/_ping', 200)).text, '');
  assert.match((await expect('GET', '/', 200)).json().message, /Engine API/);
  assert.equal((await expect('PATCH', '/unknown', 405)).headers.allow, 'GET, HEAD, POST, PUT, DELETE');
  await expect('GET', '/unknown', 404);
  await expect('POST', '/auth', 400, []);
  await expect('POST', '/auth', 400, { username: 4 });
  const login = await expect('POST', '/auth', 200, { serveraddress: 'https://registry.example.test' });
  assert.equal(login.json().Status, 'Login Succeeded');
  assert.equal(login.json().IdentityToken, '');
  await expect('GET', '/images/search', 400);
  await expect('GET', '/images/search?term=x&limit=invalid', 400);
  assert.equal((await expect('GET', '/images/search?term=x', 200)).json()[0].name, 'example');
  const distribution = await expect('GET', '/distribution/registry.example.test%2Fteam%2Fapp%3Alatest/json', 200);
  assert.deepEqual(distribution.json().Platforms, [{ os: 'linux', architecture: 'amd64' }]);
  assert.ok(calls.includes('/v2/team/app/manifests/latest'));
  await expect('POST', '/exec/task/resize?h=20&w=40', 200);
  await expect('POST', '/containers/box/resize?h=20&w=40', 200);
  await expect('POST', '/containers/box/resize?h=-1&w=40', 400);
  assert.deepEqual((await expect('POST', '/containers/box/update', 200, { Memory: 42 })).json(), { Warnings: [] });
  assert.deepEqual(operations, [['exec', 'task', 20, 40], ['container', 'box', 20, 40], ['update', 'box', { Memory: 42 }]]);
  assert.deepEqual((await expect('GET', '/images/example/history', 200)).json(), [{ Id: 'layer' }]);
  await expect('GET', '/images/example/attestations?platform=a&platform=b', 400);
  assert.deepEqual((await expect('GET', '/images/example/attestations?platform=' + encodeURIComponent('{"os":"linux","architecture":"amd64"}'), 200)).json(), []);
  await expect('DELETE', '/images/example', 200);
  assert.deepEqual(events.since(0).map((event) => event.Action), ['untag', 'delete']);
});

test('Image push reports failures before and after progress begins', async (t) => {
  const events = new EngineEventBus();
  const image = { id: 'image', repoTags: ['registry.example.test/team/app:latest'],
    platform: { os: 'linux', architecture: 'amd64' } };
  let available = false;
  const images = {
    async list() {return available ? [image] : [];},
    async find() {throw new ImageEngineError(500, 'Image metadata could not be read');},
  };
  const api = await serverFor(t, { images, containers: { events } });
  const path = '/images/' + encodeURIComponent('registry.example.test/team/app') + '/push';
  const missing = await api('POST', path);
  assert.equal(missing.status, 404);
  available = true;
  const invalid = await api('POST', path + '?platform=' + encodeURIComponent('{'));
  assert.equal(invalid.status, 400);
  const failed = await api('POST', path);
  assert.equal(failed.status, 200);
  const lines = failed.text.trim().split('\n').map(JSON.parse);
  assert.match(lines[0].status, /push refers to repository/);
  assert.deepEqual(lines[1].errorDetail, { message: 'Image metadata could not be read', code: 500 });
  assert.equal(events.since(0).length, 0);
});

test('Image create imports uploaded and remote files and emits events', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'value'), 'imported');
  const archive = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const events = new EngineEventBus();
  const api = await serverFor(t, { images, containers: { events } });
  const call = (query, body) => api('POST', '/images/create?' + new URLSearchParams(query), body);
  assert.equal((await call({ fromSrc: '', fromImage: 'example' })).status, 400);
  assert.equal((await call({ fromSrc: '' })).status, 400);
  assert.equal((await call({})).status, 400);
  assert.equal((await call({ fromImage: 'example', repo: 'example' })).status, 400);
  const uploaded = await call([['fromSrc', '-'], ['repo', 'example'], ['tag', 'upload'], ['message', 'uploaded'],
    ['changes', 'ENV MODE=upload'], ['changes', 'CMD ["/value"]'], ['platform', 'linux/amd64']], archive);
  assert.equal(uploaded.status, 200, uploaded.text);
  const image = await images.find('example:upload');
  assert.equal(uploaded.json().id, image.id);
  assert.deepEqual(image.config.config.Env, ['MODE=upload']);
  assert.equal(image.config.history[0].comment, 'uploaded');
  t.mock.method(globalThis, 'fetch', async () => new Response(archive));
  const remote = await call({ fromSrc: 'https://example.test/rootfs.tar', repo: 'example', tag: 'remote' });
  assert.equal(remote.status, 200, remote.text);
  assert.equal((await images.find('example:remote')).id, remote.json().id);
  assert.deepEqual(events.since(0).map(({ Action }) => Action), ['import', 'tag', 'import', 'tag']);
});

test('Swarm initialization cleans up after an ingress conflict', async (t) => {
  const originalUid = process.getuid;
  process.getuid = () => 0;
  t.after(() => {process.getuid = originalUid;});
  const calls = [];
  let ingress;
  const swarm = { async init() {calls.push('init'); return 'node';},
    async info() {return { swarm: {}, cluster: { DataPathPort: 4790 } };},
    async join() {calls.push('join');}, async leave(force) {calls.push(['leave', force]);} };
  const containers = { async inspectNetwork() {
    if (!ingress) {throw new ImageEngineError(404, 'missing');}
    return ingress;
  }, async createNetwork(spec, state, port) {calls.push(['network', spec.Name, state, port]);} };
  const control = { async startIfActive() {calls.push('start');}, async stop() {calls.push('stop');} };
  const worker = { refresh() {calls.push('refresh');} };
  const api = await serverFor(t, { swarm, containers, control, worker });
  assert.equal((await api('POST', '/swarm/init', {})).status, 200);
  ingress = { Driver: 'overlay', Scope: 'swarm', Ingress: true };
  assert.equal((await api('POST', '/swarm/init', {})).status, 200);
  ingress = { Driver: 'bridge' };
  assert.equal((await api('POST', '/swarm/init', {})).status, 409);
  assert.equal((await api('POST', '/swarm/join', {})).status, 200);
  assert.deepEqual(calls, ['init', 'start', ['network', 'ingress', 'active', 4790], 'init', 'start',
    'init', 'start', 'stop', ['leave', true], 'join', 'refresh']);
});
