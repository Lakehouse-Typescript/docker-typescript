import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { ServerResponse, createServer, request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createEngineRequestHandler, resumeSwarmTasks, startAssignedSwarmTask, startSwarmTaskReconciler, stopAssignedSwarmTask } from '../dist/daemon/routes.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

async function serverFor(t, { images = {}, containers = {}, swarm = {}, control = {}, worker = {}, plugins = {}, buildSessions = {}, apiVersion = '1.57' } = {}) {
  const config = { ...defaultEngineConfig(), insecureRegistries: ['registry.example.test'] };
  const server = createServer(createEngineRequestHandler(config, {}, images, containers, swarm, control, worker, plugins, buildSessions));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const requestHeaders = { ...(bytes ? { 'content-length': bytes.length } : {}), ...headers };
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path: '/v' + apiVersion + path,
      ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}) }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString();
        resolve({ status: res.statusCode, headers: res.headers, bytes, text, json: () => JSON.parse(text) });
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
  await expect('POST', '/plugins/pull?remote=sample&name=local', 413, Buffer.alloc(8 * 1024 * 1024 + 1));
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
    async createExec(...args) {operations.push(['createExec', ...args]); return { Id: 'created-exec' };},
    async resizeExec(...args) {operations.push(['exec', ...args]);}, async resize(...args) {operations.push(['container', ...args]);},
    async update(...args) {operations.push(['update', ...args]); return { Warnings: [] };},
    async commitImage(...args) {operations.push(['commit', ...args]); return { Id: 'committed' };} };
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
  await expect('POST', '/containers/box/exec', 400);
  await expect('POST', '/containers/box/exec', 400, Buffer.from('{'));
  await expect('POST', '/containers/box/exec', 413, Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.deepEqual((await expect('POST', '/containers/box/exec', 201, { Cmd: ['true'] })).json(), { Id: 'created-exec' });
  await expect('POST', '/containers/%ZZ/exec', 400);
  assert.equal((await expect('POST', '/commit?container=box', 201)).json().Id, 'committed');
  await expect('POST', '/commit?container=box', 400, Buffer.from('{'));
  await expect('POST', '/commit?container=box', 413, Buffer.alloc(8 * 1024 * 1024 + 1));
  const login = await expect('POST', '/auth', 200, { serveraddress: 'https://registry.example.test' });
  assert.equal(login.json().Status, 'Login Succeeded');
  assert.equal(login.json().IdentityToken, '');
  await expect('GET', '/images/search', 400);
  await expect('GET', '/images/search?term=x&limit=invalid', 400);
  assert.equal((await expect('GET', '/images/search?term=x', 200)).json()[0].name, 'example');
  assert.equal((await expect('GET', '/images/search?term=x&limit=1', 200)).json()[0].name, 'example');
  await expect('GET', '/images/%ZZ/history', 400);
  const distribution = await expect('GET', '/distribution/registry.example.test%2Fteam%2Fapp%3Alatest/json', 200);
  assert.deepEqual(distribution.json().Platforms, [{ os: 'linux', architecture: 'amd64' }]);
  await expect('GET', '/distribution/' + encodeURIComponent('invalid reference') + '/json', 400);
  assert.ok(calls.includes('/v2/team/app/manifests/latest'));
  await expect('POST', '/exec/task/resize?h=20&w=40', 200);
  await expect('POST', '/exec/task/resize?w=40', 400);
  await expect('POST', '/containers/box/resize?h=&w=40', 400);
  await expect('POST', '/containers/box/resize?h=20&w=40', 200);
  await expect('POST', '/containers/box/resize?h=-1&w=40', 400);
  assert.deepEqual((await expect('POST', '/containers/box/update', 200, { Memory: 42 })).json(), { Warnings: [] });
  assert.deepEqual(operations, [
    ['createExec', 'box', { Cmd: ['true'] }], ['commit', 'box', { config: {} }, true],
    ['exec', 'task', 20, 40], ['container', 'box', 20, 40], ['update', 'box', { Memory: 42 }],
  ]);
  assert.deepEqual((await expect('GET', '/images/example/history', 200)).json(), [{ Id: 'layer' }]);
  await expect('GET', '/images/example/attestations?platform=a&platform=b', 400);
  assert.deepEqual((await expect('GET', '/images/example/attestations?platform=' + encodeURIComponent('{"os":"linux","architecture":"amd64"}'), 200)).json(), []);
  await expect('DELETE', '/images/example', 200);
  assert.deepEqual(events.since(0).map((event) => event.Action), ['untag', 'delete']);
});

test('Registry authentication cancels its request when the client disconnects', async (t) => {
  let started;
  const fetchStarted = new Promise((resolve) => {started = resolve;});
  let observedAbort;
  const aborted = new Promise((resolve) => {observedAbort = resolve;});
  t.mock.method(globalThis, 'fetch', async (_input, init) => {
    started();
    return await new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        observedAbort(init.signal.reason?.message);
        reject(init.signal.reason);
      }, { once: true });
    });
  });
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, {}, {}, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const req = request({ host: '127.0.0.1', port: server.address().port, path: '/v1.57/auth', method: 'POST',
    headers: { 'content-type': 'application/json' } });
  req.on('error', () => {});
  req.end(JSON.stringify({ username: 'user', password: 'pass', serveraddress: 'registry.example.test' }));
  await fetchStarted;
  req.destroy();
  assert.equal(await aborted, 'Client closed the registry authentication connection');
});

test('Container attach routes stream output and close the response', async (t) => {
  const api = await serverFor(t, { containers: { async prepareAttach() {
    return { contentType: 'application/vnd.docker.multiplexed-stream', async run(_request, write) {
      await write(Buffer.from('attached output'));
    } };
  } } });
  const response = await api('POST', '/containers/box/attach?stream=1&stdout=1');
  assert.equal(response.status, 200, response.text);
  assert.equal(response.text, 'attached output');
  assert.equal(response.headers['content-type'], 'application/vnd.docker.multiplexed-stream');
});

test('Container attach ignores output after the client disconnects', async (t) => {
  let announceRun;
  let finishWrite;
  const runStarted = new Promise((resolve) => {announceRun = resolve;});
  const writeFinished = new Promise((resolve) => {finishWrite = resolve;});
  let lateWrites = 0;
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, {}, {
    async prepareAttach() {
      return { contentType: 'application/vnd.docker.raw-stream', async run(_request, write, signal) {
        announceRun();
        await new Promise((resolve) => {
          if (signal.aborted) {resolve();}
          else {signal.addEventListener('abort', resolve, { once: true });}
        });
        await write(Buffer.from('late output'));
        lateWrites += 1;
        finishWrite();
      } };
    },
  }, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const client = request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
    path: '/v1.57/containers/box/attach?stream=1' });
  client.on('error', () => undefined);
  const responseReady = once(client, 'response');
  client.end();
  await runStarted;
  const [response] = await responseReady;
  response.destroy();
  await writeFinished;
  assert.equal(lateWrites, 1);
});

test('Image pruning validates filters and removes only eligible dangling images', async (t) => {
  const events = new EngineEventBus();
  const summaries = [
    { Id: 'eligible', RepoTags: ['<none>:<none>'], Created: 0, Labels: { keep: 'yes' }, ParentId: '' },
    { Id: 'parent', RepoTags: ['<none>:<none>'], Created: 0, Labels: { keep: 'yes' }, ParentId: '' },
    { Id: 'child', RepoTags: ['<none>:<none>'], Created: 0, Labels: { keep: 'yes' }, ParentId: 'parent' },
    { Id: 'tagged', RepoTags: ['app:latest'], Created: 0, Labels: { keep: 'yes' }, ParentId: '' },
    { Id: 'in-use', RepoTags: ['<none>:<none>'], Created: 0, Labels: { keep: 'yes' }, ParentId: '' },
    { Id: 'too-new', RepoTags: ['<none>:<none>'], Created: 10, Labels: { keep: 'yes' }, ParentId: '' },
    { Id: 'label-mismatch', RepoTags: ['<none>:<none>'], Created: 0, Labels: { keep: 'no' }, ParentId: '' },
  ];
  const removed = [];
  const images = {
    async summary() {return summaries;},
    async remove(id) {removed.push(id); return [{ Deleted: id }];},
    async garbageCollectBlobs(referenced) {assert.deepEqual(await referenced(), []); return 17;},
  };
  const containers = {
    events,
    async isImageInUse(id) {return id === 'in-use';},
  };
  const plugins = { referencedBlobDigests() {return [];} };
  const api = await serverFor(t, { images, containers, plugins });
  const filters = (value) => encodeURIComponent(JSON.stringify(value));
  assert.equal((await api('POST', '/images/prune?filters=' + filters({ dangling: ['maybe'] }))).status, 400);
  assert.equal((await api('POST', '/images/prune?filters=' + filters({ until: ['not-a-duration'] }))).status, 400);
  const result = await api('POST', '/images/prune?filters=' + filters({
    dangling: ['true'], until: ['0'], label: ['keep=yes'],
  }));
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.json(), { ImagesDeleted: [{ Deleted: 'eligible' }, { Deleted: 'child' }, { Deleted: 'parent' }], SpaceReclaimed: 17 });
  assert.deepEqual(removed, ['eligible', 'child', 'parent']);
  assert.deepEqual(events.since(0).map(({ Action }) => Action), ['delete', 'delete', 'delete', 'prune']);
});

test('Image lists keep tagged parents and match references by repository and tag', async (t) => {
  const image = (Id, RepoTags, extra = {}) => ({ Id, RepoTags, RepoDigests: [], ParentId: '', Labels: {}, Created: 1, Size: 1, ...extra });
  const summaries = [image('base', ['team/app:1', 'app:latest', 'app:2']), image('intermediate', [], { ParentId: 'base' }),
    image('child', ['child:1'], { ParentId: 'intermediate', Labels: { stage: 'final' } })];
  const images = { async listMetadata() {return { summaries, records: [], indexDigests: new Map() };} };
  const api = await serverFor(t, { images, containers: { containers: { async imageUsageCounts() {return new Map();} } } });
  const list = async (filters, query = '') => (await api('GET', '/images/json?filters=' + encodeURIComponent(JSON.stringify(filters)) + query)).json();
  assert.deepEqual((await list({})).map(({ Id }) => Id), ['base', 'child']);
  assert.deepEqual((await list({}, '&all=1')).map(({ Id }) => Id), ['base', 'intermediate', 'child']);
  for (const [reference, tags] of [['app', ['app:latest', 'app:2']], ['app:2', ['app:2']], ['*/app', ['team/app:1']],
    ['a*', ['app:latest', 'app:2']], ['pp', []]]) {
    assert.deepEqual((await list({ reference: [reference] })).flatMap(({ RepoTags }) => RepoTags), tags, reference);
  }
  assert.deepEqual((await list({ 'label!': ['stage'] })).map(({ Id }) => Id), ['base']);
});

test('API versions and log formats are reported in the Docker form', async (t) => {
  const containers = {
    async hasTerminal(id) {return id === 'terminal';},
    async logs() {return Buffer.from('');},
  };
  const type = async (apiVersion, id) => (await (await serverFor(t, { containers, apiVersion }))('GET', '/containers/' + id + '/logs')).headers['content-type'];
  assert.equal(await type('1.57', 'plain'), 'application/vnd.docker.multiplexed-stream');
  assert.equal(await type('1.57', 'terminal'), 'application/vnd.docker.raw-stream');
  assert.equal(await type('1.41', 'plain'), 'application/vnd.docker.raw-stream');
  for (const [apiVersion, message] of [
    ['1.99', 'client version 1.99 is too new. Maximum supported API version is 1.57'],
    ['1.10', 'client version 1.10 is too old. Minimum supported API version is 1.40, please upgrade your client to a newer version'],
  ]) {
    const response = await (await serverFor(t, { apiVersion }))('GET', '/version');
    assert.equal(response.status, 400);
    assert.equal(response.json().message, message);
  }
  const { Os, Arch, Components } = (await (await serverFor(t))('GET', '/version')).json();
  assert.equal(Components[0].Details.Os, Os);
  assert.equal(Components[0].Details.Arch, Arch);
  assert.ok(Object.values(Components[0].Details).every((value) => typeof value === 'string' && value));
});

test('Image manifest summaries include image, attestation and unavailable blob details', async (t) => {
  const digest = (character) => 'sha256:' + character.repeat(64);
  const indexDigest = digest('a');
  const rootManifestDigest = digest('b');
  const imageManifestDigest = digest('c');
  const attestationDigest = digest('d');
  const unknownDigest = digest('e');
  const configDigest = digest('f');
  const layerDigest = digest('0');
  const missingDigest = digest('1');
  const manifest = (config, layers = []) => Buffer.from(JSON.stringify({ config, layers }));
  const rootManifest = manifest({ mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: 2 }, [
    { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layerDigest, size: 3 },
    { mediaType: 'application/octet-stream', digest: missingDigest, size: 4 },
  ]);
  const imageManifest = manifest({ mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: 2,
    data: Buffer.from('inline').toString('base64') });
  const attestationManifest = manifest({ mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: 2 }, []);
  const index = Buffer.from(JSON.stringify({ mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: imageManifestDigest, size: imageManifest.length,
      platform: { os: 'linux', architecture: 'amd64', variant: 'v2', 'os.version': '1', 'os.features': ['feature'], extra: true },
      urls: ['https://example.test/manifest'], annotations: { title: 'image', ignored: 1 } },
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: attestationDigest, size: attestationManifest.length,
      artifactType: 'application/vnd.in-toto+json', annotations: { 'vnd.docker.reference.digest': imageManifestDigest } },
    { mediaType: 'application/vnd.oci.artifact.manifest.v1+json', digest: unknownDigest, size: 7, data: 'inline' },
  ] }));
  const blobs = new Map([[indexDigest, index], [rootManifestDigest, rootManifest],
    [imageManifestDigest, imageManifest], [attestationDigest, attestationManifest]]);
  const image = { id: 'index-image', indexDigest, manifestDigest: rootManifestDigest,
    manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' },
    platform: { os: 'linux', architecture: 'amd64' }, repoTags: ['example:latest'], repoDigests: [] };
  const summary = { Id: image.id, ParentId: '', RepoTags: ['example:latest'], RepoDigests: [], Created: 1,
    Size: 0, SharedSize: 0, Labels: {}, Containers: 0 };
  const images = {
    dataRoot: '/unused', async listMetadata({ includeManifests }) {
      return { summaries: [summary], indexDigests: new Map(image.indexDigest ? [[image.id, image.indexDigest]] : []),
        records: includeManifests ? [image] : [] };
    },
    async readBlob(value) {return blobs.get(value) ?? Buffer.alloc(0);},
    async hasBlob(value) {return value !== missingDigest;},
  };
  const api = await serverFor(t, { images, containers: { containers: { async imageUsageCounts() {return new Map();} } } });
  const response = await api('GET', '/images/json?all=1&manifests=true&identity=true&digests=true');
  assert.equal(response.status, 200, response.text);
  const [result] = response.json();
  assert.equal(result.Descriptor.digest, indexDigest);
  assert.equal(result.RepoDigests.length, 0);
  assert.deepEqual(result.Manifests.map(({ Kind }) => Kind), ['image', 'image', 'attestation', 'unknown']);
  assert.equal(result.Manifests[0].Available, false);
  assert.equal(result.Manifests[0].Size.Content, rootManifest.length + 5);
  assert.equal(result.Manifests[2].Available, true);
  assert.equal(result.Manifests[3].Size.Content, 7);
  assert.deepEqual(result.Manifests[0].ImageData, {
    Platform: { os: 'linux', architecture: 'amd64' }, Containers: [], Size: { Unpacked: 0 },
  });
  assert.deepEqual(result.Manifests[1].ImageData, {
    Platform: { os: 'linux', architecture: 'amd64', variant: 'v2', 'os.version': '1', 'os.features': ['feature'] },
    Containers: [], Size: { Unpacked: 0 },
  });
  assert.equal(result.Manifests[2].ImageData, undefined);
  // The Docker CLI reads this field without checking it when it lists images.
  assert.deepEqual(result.Manifests.map(({ AttestationData }) => AttestationData), [undefined, undefined, { For: imageManifestDigest }, undefined]);
  assert.deepEqual(result.Manifests[1].Descriptor.platform, {
    os: 'linux', architecture: 'amd64', variant: 'v2', 'os.version': '1', 'os.features': ['feature'],
  });
  assert.deepEqual(result.Manifests[1].Descriptor.annotations, { title: 'image' });

  blobs.set(indexDigest, Buffer.from(JSON.stringify({ mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: JSON.parse(index.toString()).manifests.filter(({ digest: value }) => value !== rootManifestDigest) })));
  const supplemented = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(supplemented.status, 200, supplemented.text);
  assert.equal(supplemented.json()[0].Manifests[0].Descriptor.digest, rootManifestDigest);
  blobs.set(indexDigest, index);

  const referenceFilter = encodeURIComponent(JSON.stringify({
    dangling: ['false'], reference: ['example:lat?st'],
  }));
  const filtered = await api('GET', '/images/json?filters=' + referenceFilter);
  assert.equal(filtered.status, 200, filtered.text);
  assert.deepEqual(filtered.json().map(({ Id }) => Id), ['index-image']);
  assert.equal((await api('GET', '/images/json?filters=' + encodeURIComponent('{"unknown":["ignored"]}'))).status, 400);
  const beforeSelf = encodeURIComponent(JSON.stringify({ before: ['index-image'] }));
  assert.deepEqual((await api('GET', '/images/json?filters=' + beforeSelf)).json(), []);

  blobs.set(indexDigest, Buffer.from('{'));
  const invalidIndex = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(invalidIndex.status, 500);
  blobs.set(indexDigest, Buffer.from(JSON.stringify({ manifests: [{}] })));
  const invalidDescriptor = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(invalidDescriptor.status, 500);
  blobs.set(indexDigest, index);
  blobs.set(rootManifestDigest, Buffer.from('{'));
  const invalidManifest = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(invalidManifest.status, 500);

  image.indexDigest = null;
  image.manifestDigest = imageManifestDigest;
  const singleManifest = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(singleManifest.status, 200, singleManifest.text);
  assert.equal(singleManifest.json()[0].Manifests[0].Descriptor.digest, imageManifestDigest);
  blobs.set(imageManifestDigest, Buffer.from(JSON.stringify({ config: {}, layers: {} })));
  const invalidShape = await api('GET', '/images/json?all=1&manifests=true');
  assert.equal(invalidShape.status, 500);
});

test('Task refresh completes stopped jobs and synchronizes manager network state', async (t) => {
  const calls = [];
  const task = { ID: 'task', ServiceID: 'service', NodeID: 'node', DesiredState: 'running',
    Status: { State: 'running', ContainerStatus: { ContainerID: 'container' } }, Spec: { ContainerSpec: { Image: 'fixture' } } };
  const pluginTask = { ID: 'plugin-task', ServiceID: 'service', NodeID: 'node', DesiredState: 'running',
    Status: { State: 'running' }, Spec: { Runtime: 'plugin', PluginSpec: { Disabled: false } } };
  const network = { Id: 'network', Name: 'app-net', Scope: 'swarm', Driver: 'overlay' };
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: true } };},
    async listTasks() {return [task, pluginTask];},
    async inspectService(id) {assert.equal(id, 'service'); return { Spec: { Mode: { ReplicatedJob: {} } } };},
    async updateTaskRuntime(id, value) {calls.push(['task', id, value]);},
    async dispatcherNetworkReservations() {return { network: [{ IPv4Address: '172.20.0.4' }] };},
    async dispatcherNetworkDnsRecords() {return [{ networkId: 'network', name: 'app', ipv4: ['172.20.0.4'] }];},
    async dispatcherNetworkRoutingTargets() {return { network: [{ virtualIP: '172.20.0.2' }] };},
  };
  const containers = {
    async inspect(id) {assert.equal(id, 'container'); return { State: { Running: false, ExitCode: 0, Pid: 45 } };},
    async listNetworks() {return [network];},
    async updateSwarmNetworkDnsRecords(records) {calls.push(['dns', records]);},
    async updateSwarmNetworkReservations(id, values) {calls.push(['reservations', id, values]);},
    async updateSwarmNetworkRoutingTargets(id, values) {calls.push(['routes', id, values]);},
    async refreshSwarmNetworkRoutes() {calls.push(['refresh']);},
  };
  const plugins = {
    async swarmTaskMatches(id, serviceId, disabled) {assert.deepEqual([id, serviceId, disabled], ['plugin-task', 'service', false]); return false;},
    async releaseSwarmTask(id) {calls.push(['release', id]);},
  };
  const api = await serverFor(t, { swarm, containers, plugins });
  const response = await api('GET', '/tasks');

  assert.equal(response.status, 200, response.text);
  assert.ok(calls.some(([kind, id, value]) => kind === 'task' && id === 'task'
    && value.state === 'complete' && value.desiredState === 'complete' && value.pid === 45));
  assert.ok(calls.some(([kind, value]) => kind === 'dns' && value[0].networkId === 'network'));
  assert.ok(calls.some(([kind, id, value]) => kind === 'task' && id === 'plugin-task'
    && value.state === 'failed' && /no longer matches/.test(value.message)));
  assert.ok(calls.some(([kind, id]) => kind === 'release' && id === 'plugin-task'));
  assert.deepEqual(calls.find(([kind]) => kind === 'reservations'), ['reservations', 'network', [{ IPv4Address: '172.20.0.4' }]]);
  assert.deepEqual(calls.find(([kind]) => kind === 'routes'), ['routes', 'network', [{ virtualIP: '172.20.0.2' }]]);
  assert.deepEqual(calls.at(-1), ['refresh']);
});

test('Service removal tolerates missing tasks and reports container cleanup failures', async (t) => {
  const calls = [];
  const events = new EngineEventBus();
  const tasks = [
    { ID: 'plugin-task', Spec: { Runtime: 'plugin' } },
    { ID: 'container-task', Spec: { ContainerSpec: {} } },
  ];
  let failure = 'missing';
  const swarm = {
    async info() {return { swarm: { ControlAvailable: false } };},
    async inspectService(id) {return { ID: id, Spec: { Name: 'fixture' } };},
    async listTasks() {return tasks;},
    async removeService() {return ['container'];},
  };
  const containers = {
    events,
    async stop(id) {calls.push(['stop', id]); if (failure === 'stop') {throw new ImageEngineError(500, 'stop failed');}
      if (failure === 'missing') {throw new ImageEngineError(404, 'gone');}},
    async remove(id) {calls.push(['remove', id]); if (failure === 'remove') {throw new ImageEngineError(500, 'remove failed');}
      if (failure === 'missing') {throw new ImageEngineError(404, 'gone');}},
    async listNetworks() {return [];},
  };
  const plugins = { async releaseSwarmTask(id) {calls.push(['release', id]);} };
  const api = await serverFor(t, { swarm, containers, plugins });

  assert.equal((await api('DELETE', '/services/service')).status, 200);
  assert.deepEqual(calls, [['stop', 'container'], ['remove', 'container'], ['release', 'plugin-task']]);

  failure = 'stop';
  assert.equal((await api('DELETE', '/services/service')).status, 500);
  failure = 'remove';
  assert.equal((await api('DELETE', '/services/service')).status, 500);
});

test('Swarm task reconciler logs errors and can be stopped', async (t) => {
  let logged;
  const failureLogged = new Promise((resolve) => {logged = resolve;});
  const calls = [];
  t.mock.method(console, 'error', (...args) => {calls.push(args); logged();});
  t.mock.method(globalThis, 'setInterval', (callback) => {
    queueMicrotask(callback);
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});

  const stop = startSwarmTaskReconciler(defaultEngineConfig(), {}, {}, {
    async info() {throw new Error('swarm unavailable');},
  }, {});
  await failureLogged;
  stop();
  assert.deepEqual(calls, [['Swarm task reconciliation failed:', 'swarm unavailable']]);
});

test('Assigned Swarm tasks import networks and report rejected task specifications', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => {errors.push(args);});
  const imports = [];
  const reports = [];
  const containers = {
    events: new EngineEventBus(),
    containers: { dataRoot: '/unused' },
    async importSwarmNetwork(...args) {imports.push(args);},
    async list() {return [];},
  };
  const result = await startAssignedSwarmTask({
    task: { ID: 'task', NodeID: 'node', ServiceID: 'service', Name: 'fixture', Spec: { ContainerSpec: {} } },
    service: { Spec: {} },
    resources: [],
    networks: [{ Id: 'network' }],
    dataPathPort: 4791,
  }, {
    async info() {return { swarm: { NodeID: 'node' } };},
    async localNodeDescription() {return { Hostname: 'node', Platform: { Architecture: 'amd64', OS: 'linux' } };},
  }, {}, containers, {}, defaultEngineConfig(), async (id, status) => {
    reports.push([id, status]);
    if (status.state === 'rejected') {throw new Error('worker disconnected');}
  });
  assert.equal(result, undefined);
  assert.deepEqual(imports, [[{ Id: 'network' }, 4791, 'node']]);
  assert.deepEqual(reports.map(([id, status]) => [id, status.state]), [['task', 'preparing'], ['task', 'rejected']]);
  assert.ok(errors.some(([message, id]) => message === 'Swarm worker task status update failed:' && id === 'task'));
});

test('Assigned Swarm task stop releases plugins and propagates non-not-found cleanup errors', async () => {
  const released = [];
  const plugins = { async releaseSwarmTask(id) {released.push(id);} };
  await stopAssignedSwarmTask('missing', undefined, { async list() {return [];} }, plugins);
  assert.deepEqual(released, ['missing']);

  await assert.rejects(stopAssignedSwarmTask('task', 'container', {
    async stop() {throw new ImageEngineError(500, 'container cannot stop');},
  }, plugins), /container cannot stop/);
  assert.deepEqual(released, ['missing', 'task']);
});

test('Service creation leaves an unclaimed worker task pending', async (t) => {
  const calls = [];
  const service = { Spec: { Name: 'fixture', Networks: [{ Target: 'host' }],
    TaskTemplate: { ContainerSpec: { Image: 'fixture', Networks: [{ Target: 'host' }] } } } };
  const task = { ID: 'task', NodeID: 'node', ServiceID: 'service', Name: 'fixture.1',
    Spec: { Networks: [{ Target: 'host' }], ContainerSpec: { Image: 'fixture' } } };
  const events = new EngineEventBus();
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async createService() {return { ID: 'service', Warnings: [] };},
    async inspectService() {return service;},
    async scheduleService() {return [task];},
    async claimTask(id) {calls.push(['claim', id]); return false;},
    async reserveServiceNetworkVirtualIPs() {},
    async removeService() {},
  };
  const containers = { events, async listNetworks() {return [];}, async create() {assert.fail('unclaimed task is not created');} };
  const api = await serverFor(t, { swarm, containers });
  const response = await api('POST', '/services/create', service.Spec);
  assert.equal(response.status, 201, response.text);
  assert.deepEqual(response.json().Warnings, []);
  assert.deepEqual(calls, [['claim', 'task']]);
});

test('Service creation removes a record after network reservation fails', async (t) => {
  const calls = [];
  const events = new EngineEventBus();
  const spec = { Name: 'network-failure', TaskTemplate: { ContainerSpec: { Image: 'fixture' } },
    Networks: [{ Target: 'overlay-id' }] };
  const swarm = {
    async createService() {return { ID: 'service-id', Warnings: [] };},
    async inspectService() {return { ID: 'service-id', Spec: spec };},
    async reserveServiceNetworkVirtualIPs() {throw new Error('reservation failed');},
    async removeService(id) {calls.push(['remove', id]); throw new Error('cleanup failed');},
  };
  const containers = { events, async inspectNetwork() {return { Id: 'overlay-id', Name: 'overlay', Scope: 'swarm', Driver: 'overlay' };} };
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const api = await serverFor(t, { swarm, containers });
  const response = await api('POST', '/services/create', spec);
  assert.equal(response.status, 500);
  assert.deepEqual(calls, [['remove', 'service-id']]);
  assert.match(errors[0][0], /Failed to remove incomplete service/);
});

test('Assigned Swarm tasks preserve network reservations and reject invalid secret targets', async () => {
  const reports = [];
  let createOptions;
  const containers = {
    events: new EngineEventBus(),
    containers: { dataRoot: '/unused' },
    async list() {return [];},
    async create(options, _name, _hostConfig, extra) {createOptions = { options, extra }; return { Id: 'container', Warnings: [] };},
    async start() {},
    async inspect() {return { State: { Running: true, Pid: 42 }, NetworkSettings: {} };},
  };
  const swarm = {
    async info() {return { swarm: { NodeID: 'node' } };},
    async localNodeDescription() {return { Hostname: 'node', Platform: { Architecture: 'amd64', OS: 'linux' } };},
  };
  const task = { ID: 'reserved-task', NodeID: 'node', ServiceID: 'service', Name: 'service.1',
    NetworkReservations: { network: { IPv4Address: '192.0.2.2', IPv6Address: '2001:db8::2',
      IPv4Addresses: ['192.0.2.3'], IPv6Addresses: ['2001:db8::3'] } },
    Spec: { Networks: [{ Target: 'host' }], ContainerSpec: { Image: 'fixture' } } };
  const envelope = { task, service: { Spec: { Name: 'service' } }, resources: [] };
  const id = await startAssignedSwarmTask(envelope, swarm, { async find() {return { id: 'image' };} }, containers, {},
    defaultEngineConfig(), async (taskId, status) => reports.push([taskId, status]));
  assert.equal(id, 'container', JSON.stringify(reports));
  assert.deepEqual(createOptions.extra.swarmTaskNetworkReservations, { network: {
    IPv4Address: '192.0.2.2', IPv6Address: '2001:db8::2', IPv4Addresses: ['192.0.2.3'], IPv6Addresses: ['2001:db8::3'],
  } });
  assert.deepEqual(reports.map(([, status]) => status.state), ['preparing', 'starting', 'running']);

  const rejected = await startAssignedSwarmTask({ ...envelope, task: { ...task, ID: 'invalid-secret',
    Spec: { Networks: [{ Target: 'host' }], ContainerSpec: { Image: 'fixture',
      Secrets: [{ SecretID: 'secret', File: { Name: 'invalid/' } }] } } } }, {
    ...swarm,
    async inspectSecret() {return { Spec: { Name: 'secret' } };},
  }, { async find() {return { id: 'image' };} }, containers, {}, defaultEngineConfig(), async (taskId, status) => {
    reports.push([taskId, status]);
  });
  assert.equal(rejected, undefined);
  assert.equal(reports.at(-1)[1].state, 'rejected');
  assert.match(reports.at(-1)[1].error, /target must name an absolute file path/);
});

test('Unstarted task recovery waits for scheduler assignment', async () => {
  const calls = [];
  const swarm = {
    async info() {return { cluster: {}, swarm: { NodeID: 'node', ControlAvailable: false } };},
    async listTasks() {return [task];},
    async updateTaskRuntime(id, value) {calls.push([id, value]);},
  };
  const task = { ID: 'plugin-task', NodeID: 'node', DesiredState: 'running',
    Status: { State: 'assigned' }, Spec: { Runtime: 'plugin', PluginSpec: {} } };
  await resumeSwarmTasks(defaultEngineConfig(), {}, { events: new EngineEventBus() }, swarm, {});
  assert.deepEqual(calls, []);
});

test('Routes reject a WebSocket attach request without an upgrade', async (t) => {
  const api = await serverFor(t);
  const response = await api('GET', '/containers/example/attach/ws');
  assert.equal(response.status, 400);
  assert.match(response.text, /WebSocket upgrade is required/);
});

test('Task status refresh skips remote and unassigned tasks and reports inspection failures', async (t) => {
  const remoteTask = { ID: 'remote', NodeID: 'other', DesiredState: 'running', Status: { State: 'running' } };
  const unassignedTask = { ID: 'unassigned', NodeID: 'node', DesiredState: 'running', Status: { State: 'running' } };
  const tasks = [remoteTask, unassignedTask];
  const inspected = [];
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async listTasks() {return tasks;},
  };
  const containers = {
    async inspect(id) {inspected.push(id); throw new ImageEngineError(500, 'inspect unavailable');},
    async listNetworks() {return [];},
  };
  const api = await serverFor(t, { swarm, containers });
  const skipped = await api('GET', '/tasks');
  assert.equal(skipped.status, 200, skipped.text);
  assert.deepEqual(inspected, []);

  tasks.push({ ID: 'broken', NodeID: 'node', DesiredState: 'running',
    Status: { State: 'running', ContainerStatus: { ContainerID: 'container' } } });
  const failed = await api('GET', '/tasks');
  assert.equal(failed.status, 500, failed.text);
  assert.deepEqual(inspected, ['container']);
});

test('Swarm secret, config and network routes forward engine operations', async (t) => {
  const calls = [];
  const api = await serverFor(t, {
    swarm: {
      async inspectSecret(id) {calls.push(['secret', id]); return { ID: id};},
      async inspectConfig(id) {calls.push(['config', id]); return { ID: id};},
      async info() {return { swarm: { LocalNodeState: 'active' }, cluster: { DataPathPort: 4791 } };},
    },
    containers: {
      async createNetwork(...args) {calls.push(['createNetwork', ...args]); return { Id: 'created-network'};},
      async pruneNetworks(query) {calls.push(['pruneNetworks', query.get('filters')]); return { NetworksDeleted: []};},
      async connectNetwork(...args) {calls.push(['connectNetwork', ...args]);},
      async disconnectNetwork(...args) {calls.push(['disconnectNetwork', ...args]);},
      async inspectNetwork(id) {calls.push(['inspectNetwork', id]); return { Id: id};},
      async removeNetwork(id) {calls.push(['removeNetwork', id]);},
    },
  });

  assert.deepEqual((await api('GET', '/secrets/token')).json(), { ID: 'token' });
  assert.deepEqual((await api('GET', '/configs/settings')).json(), { ID: 'settings' });
  assert.equal((await api('POST', '/networks/create', { Name: 'app' })).status, 201);
  assert.deepEqual((await api('POST', '/networks/prune?filters={}')).json(), { NetworksDeleted: [] });
  assert.equal((await api('POST', '/networks/app/connect', { Container: 'box' })).status, 200);
  assert.equal((await api('POST', '/networks/app/disconnect', { Container: 'box' })).status, 200);
  assert.deepEqual((await api('GET', '/networks/app')).json(), { Id: 'app' });
  assert.equal((await api('DELETE', '/networks/app')).status, 204);
  assert.deepEqual(calls, [
    ['secret', 'token'], ['config', 'settings'],
    ['createNetwork', { Name: 'app' }, 'active', 4791], ['pruneNetworks', '{}'],
    ['connectNetwork', 'app', { Container: 'box' }], ['disconnectNetwork', 'app', { Container: 'box' }],
    ['inspectNetwork', 'app'], ['removeNetwork', 'app'],
  ]);
});

test('Container pruning skips missing IDs and totals writable layer sizes', async (t) => {
  const removed = [];
  const containers = {
    async list(query) {
      assert.equal(query.get('all'), '1');
      return [
        { State: 'created' },
        { Id: 'running', State: 'running', SizeRw: 20 },
        { Id: 'paused', State: 'paused', SizeRw: 20 },
        { Id: 'restarting', State: 'restarting', SizeRw: 20 },
        { Id: 'started', State: 'exited', SizeRw: 20 },
        { Id: 'gone', State: 'dead', SizeRw: 20 },
        { Id: 'stopped', State: 'exited', SizeRw: 13 },
      ];
    },
    async remove(id) {
      if (id === 'broken') {throw new ImageEngineError(500, 'fixture failure');}
      if (id !== 'stopped') {throw new ImageEngineError(id === 'gone' ? 404 : 409, 'changed since the listing');}
      removed.push(id);
    },
  };
  const api = await serverFor(t, { containers });
  const response = await api('POST', '/containers/prune');
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.json(), { ContainersDeleted: ['stopped'], SpaceReclaimed: 13 });
  assert.deepEqual(removed, ['stopped']);
  containers.list = async () => [{ Id: 'broken', State: 'exited' }];
  assert.equal((await api('POST', '/containers/prune')).status, 500);
});

test('Route handlers destroy a response when a stream fails after headers are sent', async () => {
  class Response extends EventEmitter {
    headersSent = false;
    destroyed = false;
    writableEnded = false;
    error;
    setHeader() {}
    flushHeaders() {this.headersSent = true;}
    write() {return true;}
    end() {this.writableEnded = true; this.emit('finish');}
    destroy(error) {this.destroyed = true; this.error = error; this.emit('close');}
  }
  const containers = {
    async hasTerminal() {return false;},
    async validateLogs() {},
    async *streamLogs() {yield Buffer.from('before failure'); throw new Error('log stream disconnected');},
  };
  const request = Object.assign(new EventEmitter(), { method: 'GET', url: '/containers/example/logs?follow=1', headers: {} });
  const response = new Response();
  const closed = once(response, 'close');
  createEngineRequestHandler({}, {}, {}, containers, {}, {}, {}, {}, {})(request, response);
  await closed;
  assert.equal(response.destroyed, true);
  assert.match(response.error.message, /log stream disconnected/);
  assert.equal(request.listenerCount('aborted'), 0);
  assert.equal(response.listenerCount('close'), 0);
});

test('Follow log streams abort and release listeners after either client close signal', async () => {
  class Response extends EventEmitter {
    headersSent = false;
    destroyed = false;
    writableEnded = false;
    setHeader() {}
    flushHeaders() {this.headersSent = true;}
    write() {return true;}
    end() {this.writableEnded = true; this.emit('finish');}
  }
  const signals = [];
  const containers = {
    async hasTerminal() {return false;},
    async validateLogs() {},
    async *streamLogs(_id, _query, signal) {
      signals.push(signal);
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  for (const close of ['request', 'response']) {
    const request = Object.assign(new EventEmitter(), { method: 'GET', url: '/containers/example/logs?follow=1', headers: {} });
    const response = new Response();
    const finished = once(response, 'finish');
    createEngineRequestHandler({}, {}, {}, containers, {}, {}, {}, {}, {})(request, response);
    while (signals.length < (close === 'request' ? 1 : 2)) {await new Promise((resolve) => setImmediate(resolve));}
    if (close === 'request') {request.emit('aborted');} else {response.emit('close');}
    await finished;
    assert.equal(signals.at(-1).aborted, true);
    assert.equal(request.listenerCount('aborted'), 0);
    assert.equal(response.listenerCount('close'), 0);
  }
});

test('Container wait cancels after its response socket closes', async () => {
  class Response extends EventEmitter {
    headersSent = false;
    destroyed = false;
    writableEnded = false;
    setHeader() {}
    flushHeaders() {this.headersSent = true;}
    end() {this.writableEnded = true; this.emit('finish');}
    close() {this.destroyed = true; this.emit('close');}
  }
  let signal;
  let started;
  const waiting = new Promise((resolve) => {started = resolve;});
  const containers = {
    async wait(_id, _condition, requestSignal, ready) {
      signal = requestSignal;
      ready();
      started();
      await new Promise((resolve) => requestSignal.addEventListener('abort', resolve, { once: true }));
      return { StatusCode: 0 };
    },
  };
  const request = Object.assign(new EventEmitter(), { method: 'POST', url: '/containers/example/wait', headers: {} });
  const response = new Response();
  createEngineRequestHandler({}, {}, {}, containers, {}, {}, {}, {}, {})(request, response);
  await waiting;
  response.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, true);
  assert.equal(request.listenerCount('aborted'), 0);
  assert.equal(response.listenerCount('close'), 0);
});

test('Image inspect selects requested platform variants and validates platform JSON', async (t) => {
  const image = { id: 'inspect-image', indexDigest: null, platform: { os: 'linux', architecture: 'amd64' } };
  const indexDigest = 'sha256:' + 'a'.repeat(64);
  const manifestDigest = 'sha256:' + 'c'.repeat(64);
  const index = Buffer.from(JSON.stringify({ mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: manifestDigest, size: 4,
      platform: { os: 'linux', architecture: 'amd64' } },
  ] }));
  const indexed = { id: 'indexed-image', indexDigest, manifestDigest,
    manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' }, platform: { os: 'linux', architecture: 'amd64' } };
  let indexBytes = index;
  let malformedSummaryRead = false;
  let indexReadCount = 0;
  let requested = image;
  let variants = [];
  const images = {
    async find() {return requested;},
    async indexVariants() {return variants;},
    async inspect(id) {const selected = variants.find((variant) => variant.id === id) ?? image; return { Id: id, Platform: selected.platform };},
    async readIndex() {return { tags: ['indexed:latest'], repoDigests: ['indexed@sha256:' + 'b'.repeat(64)] };},
    async readBlob(digest) {
      if (digest === indexDigest) {
        indexReadCount += 1;
        if (malformedSummaryRead && indexReadCount === 2) {return Buffer.from('{');}
        return indexBytes;
      }
      assert.equal(digest, manifestDigest);
      return Buffer.from('{"schemaVersion":2,"config":{},"layers":[]}');
    },
    async hasBlob() {return false;},
  };
  const api = await serverFor(t, { images });
  const inspect = (query = '') => api('GET', '/images/example/json' + query);
  assert.equal((await inspect()).status, 200);
  assert.equal((await inspect('?platform=%7B')).status, 400);
  assert.equal((await inspect('?platform=' + encodeURIComponent('{}'))).status, 400);
  assert.equal((await inspect('?platform=' + encodeURIComponent(JSON.stringify({ os: 'linux', architecture: 'x86_64' })))).status, 200);
  assert.equal((await inspect('?platform=' + encodeURIComponent(JSON.stringify({ os: 'linux', architecture: 'arm64' })))).status, 404);
  assert.equal((await inspect('?manifests=true&platform=' + encodeURIComponent('{"os":"linux","architecture":"amd64"}'))).status, 400);
  requested = indexed;
  variants = [{ ...indexed, id: 'arm64-variant', platform: { os: 'linux', architecture: 'arm64' } }];
  const fallback = await inspect();
  assert.equal(fallback.status, 200, fallback.text);
  assert.equal(fallback.json().Id, 'arm64-variant');
  assert.equal(fallback.json().Descriptor.digest, indexDigest);
  assert.deepEqual(fallback.json().RepoTags, ['indexed:latest']);
  variants = [image, { ...indexed, id: 'arm64-variant', platform: { os: 'linux', architecture: 'arm64' } }];
  const selected = await inspect('?platform=' + encodeURIComponent(JSON.stringify({ os: 'linux', architecture: 'x86_64' })));
  assert.equal(selected.json().Id, image.id);
  variants = [indexed];
  const withManifests = await inspect('?manifests=true');
  assert.equal(withManifests.status, 200, withManifests.text);
  assert.equal(withManifests.json().Manifests[0].Descriptor.digest, manifestDigest);
  indexBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [] }));
  const recoveredManifest = await inspect('?manifests=true');
  assert.equal(recoveredManifest.status, 200, recoveredManifest.text);
  assert.equal(recoveredManifest.json().Manifests[0].Descriptor.digest, manifestDigest);
  indexReadCount = 0;
  malformedSummaryRead = true;
  const invalidSummary = await inspect('?manifests=true');
  assert.equal(invalidSummary.status, 500);
  malformedSummaryRead = false;
  indexBytes = Buffer.from('{');
  const invalidManifests = await inspect('?manifests=true');
  assert.equal(invalidManifests.status, 500);
});

test('Image export closes its stream when tar fails before producing an archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-get-tar-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'file'), 'archive fixture');
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['archive-fixture:latest'], history: [], createdBy: 'archive fixture' });

  const binaryDirectory = join(root, 'bin');
  await mkdir(binaryDirectory);
  const tar = join(binaryDirectory, 'tar');
  await writeFile(tar, '#!/bin/sh\nprintf "archive fixture failed" >&2\nexit 7\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  const api = await serverFor(t, { images });
  try {
    process.env.PATH = binaryDirectory + ':' + (previousPath ?? '');
    const result = await api('GET', '/images/archive-fixture/get');
    assert.equal(result.status, 200, result.text);
    assert.equal(result.text, '');
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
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

test('Swarm log routes skip vanished containers and merge followed streams', async (t) => {
  const task = (id) => ({ ID: 'task-' + id, Status: { ContainerStatus: { ContainerID: id } } });
  let failLogs = false;
  const swarm = {
    async inspectService() {return { ID: 'service' };},
    async listTasks() {return [task('missing'), task('one'), task('two')];},
    async inspectTask() {return task('missing');},
  };
  const containers = {
    async hasTerminal(id) {
      if (id === 'missing') {throw new ImageEngineError(404, 'container disappeared');}
      return false;
    },
    async logs(id) {
      if (failLogs) {throw new ImageEngineError(500, 'log storage failed');}
      if (id === 'missing') {throw new ImageEngineError(404, 'container disappeared');}
      return Buffer.from(id);
    },
    async *streamLogs(id) {
      if (id !== 'missing') {yield Buffer.from(id);}
    },
  };
  const api = await serverFor(t, { swarm, containers });
  let forcedDrains = 0;
  const originalWrite = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = originalWrite.apply(this, args);
    if (String(args[0]) === 'one') {
      forcedDrains++;
      queueMicrotask(() => this.emit('drain'));
      return false;
    }
    return result;
  });

  const serviceLogs = await api('GET', '/services/service/logs');
  assert.equal(serviceLogs.status, 200);
  assert.equal(serviceLogs.text, 'onetwo');
  const taskLogs = await api('GET', '/tasks/missing/logs');
  assert.equal(taskLogs.status, 200);
  assert.equal(taskLogs.text, '');

  const followed = await api('GET', '/services/service/logs?follow=true');
  assert.equal(followed.status, 200);
  assert.equal(followed.text.length, 6);
  assert.equal(forcedDrains, 1);
  failLogs = true;
  assert.equal((await api('GET', '/services/service/logs')).status, 500);
});

test('Followed Swarm logs stop reading after the client disconnects', async (t) => {
  let observedAbort;
  const aborted = new Promise((resolve) => {observedAbort = resolve;});
  let observedLateYield;
  const lateYielded = new Promise((resolve) => {observedLateYield = resolve;});
  let observedFinished;
  const finished = new Promise((resolve) => {observedFinished = resolve;});
  const swarm = {
    async inspectService() {return { ID: 'service' };},
    async listTasks() {return [{ ID: 'task', Status: { ContainerStatus: { ContainerID: 'container' } } }];},
  };
  const containers = {
    async hasTerminal() {return false;},
    async *streamLogs(_id, _query, signal) {
      signal.addEventListener('abort', () => observedAbort(signal.reason?.message), { once: true });
      try {
        yield Buffer.from('first log line\n');
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        observedLateYield();
        yield Buffer.from('late log line\n');
      } finally {
        observedFinished();
      }
    },
  };
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, {}, containers, swarm, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  let writtenChunks = 0;
  const originalWrite = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    writtenChunks++;
    return originalWrite.apply(this, args);
  });

  const req = request({ host: '127.0.0.1', port: server.address().port,
    path: '/v1.57/services/service/logs?follow=1', method: 'GET' });
  req.once('response', (response) => response.once('data', () => req.destroy()));
  req.end();
  assert.equal(await aborted, 'Swarm log stream closed');
  await lateYielded;
  await finished;
  assert.equal(writtenChunks, 1);
});

test('Image push streams progress and completes registry uploads under backpressure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-push-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'value'), 'pushed');
  const image = await saveFilesystemImage(images, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['registry.example.test/team/app:latest'],
    history: [], createdBy: 'route push' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    calls.push([init.method, url.pathname]);
    if (init.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (init.method === 'POST') {
      return new Response(null, { status: 202, headers: { location: '/v2/team/app/blobs/uploads/session' } });
    }
    if (init.method === 'PUT') {return new Response(null, { status: 201 });}
    return new Response(null, { status: 404 });
  });
  const events = new EngineEventBus();
  const api = await serverFor(t, { images, containers: { events } });
  let forcedDrains = 0;
  const originalWrite = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = originalWrite.apply(this, args);
    if (String(args[0]).includes('"status"')) {
      forcedDrains++;
      queueMicrotask(() => this.emit('drain'));
      return false;
    }
    return result;
  });
  const path = '/images/' + encodeURIComponent('registry.example.test/team/app') + '/push';
  const response = await api('POST', path);
  assert.equal(response.status, 200, response.text);
  const lines = response.text.trim().split('\n').map(JSON.parse);
  assert.match(lines[0].status, /push refers to repository/);
  assert.ok(lines.some(({ status }) => status === 'Pushed'));
  assert.ok(forcedDrains > 0);
  assert.ok(calls.some(([method, requestPath]) => method === 'PUT' && requestPath.endsWith('/manifests/latest')));
  assert.deepEqual(events.since(0).map(({ Action, Actor }) => [Action, Actor.ID]), [['push', image.id]]);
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

test('Image create cancels a remote import when the client disconnects', async (t) => {
  let markFetchStarted;
  let markAborted;
  const fetchStarted = new Promise((resolve) => {markFetchStarted = resolve;});
  const fetchAborted = new Promise((resolve) => {markAborted = resolve;});
  t.mock.method(globalThis, 'fetch', (_input, options) => {
    markFetchStarted();
    return new Promise((_resolve, reject) => {
      const abort = () => {markAborted(options.signal.reason?.message); reject(options.signal.reason);};
      if (options.signal.aborted) {abort();}
      else {options.signal.addEventListener('abort', abort, { once: true });}
    });
  });
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-import-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, images, {}, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const client = request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
    path: '/v1.57/images/create?fromSrc=' + encodeURIComponent('https://example.test/rootfs.tar') });
  client.on('error', () => undefined);
  client.end();
  await fetchStarted;
  client.destroy();
  assert.equal(await fetchAborted, 'Client closed the image import connection');
});

test('Image create streams registry pull progress and emits a pull event', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-pull-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const configBytes = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux',
    rootfs: { type: 'layers', diff_ids: [] }, config: {} }));
  const configDigest = 'sha256:' + createHash('sha256').update(configBytes).digest('hex');
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length }, layers: [] }));
  const manifestDigest = 'sha256:' + createHash('sha256').update(manifestBytes).digest('hex');
  const calls = [];
  const registryFetch = t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname === '/v2/team/app/manifests/latest') {
      return new Response(manifestBytes, { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json',
        'docker-content-digest': manifestDigest } });
    }
    if (url.pathname === '/v2/team/app/blobs/' + encodeURIComponent(configDigest)) {return new Response(configBytes);}
    return new Response('missing', { status: 404 });
  });
  const events = new EngineEventBus();
  const api = await serverFor(t, { images, containers: { events } });
  let forcedDrains = 0;
  const originalWrite = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = originalWrite.apply(this, args);
    if (String(args[0]).includes('Pulling from registry.example.test/team/app')) {
      forcedDrains++;
      queueMicrotask(() => this.emit('drain'));
      return false;
    }
    return result;
  });
  const response = await api('POST', '/images/create?fromImage=registry.example.test/team/app:latest');
  assert.equal(response.status, 200, response.text);
  assert.ok(forcedDrains > 0);
  assert.deepEqual(calls, ['/v2/team/app/manifests/latest', '/v2/team/app/blobs/' + encodeURIComponent(configDigest)], response.text);
  assert.match(response.text, /Pulling from registry\.example\.test\/team\/app/);
  assert.match(response.text, /Downloaded newer image/);
  assert.ok((await images.find('registry.example.test/team/app:latest')).id);
  assert.deepEqual(events.since(0).map(({ Action }) => Action), ['pull']);
  registryFetch.mock.restore();
  t.mock.method(globalThis, 'fetch', async () => new Response('missing manifest', { status: 404 }));
  const failed = await api('POST', '/images/create?fromImage=registry.example.test/team/missing:latest');
  assert.equal(failed.status, 200);
  const failureLines = failed.text.trim().split('\n').map(JSON.parse);
  assert.match(failureLines[0].status, /Pulling from/);
  assert.equal(failureLines[1].errorDetail.code, 404);
  assert.match(failureLines[1].error, /^manifest for registry\.example\.test\/team\/missing:latest not found/);
});

test('Image pulls explain refused registry requests like Docker', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-pull-refused-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const api = await serverFor(t, { images, containers: { events: new EngineEventBus() } });
  const pull = async (status, query) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ errors: [{ message: 'registry reason' }] }, { status }));
    return (await api('POST', '/images/create?fromImage=registry.example.test/team/app' + query)).text.trim().split('\n').map(JSON.parse).at(-1);
  };
  for (const query of ['&tag=1', '']) {
    const denied = await pull(403, query);
    assert.equal(denied.error, "pull access denied for registry.example.test/team/app, repository does not exist or may require 'docker login': registry reason");
    assert.equal(denied.errorDetail.code, 404);
  }
  const digest = 'sha256:' + 'a'.repeat(64);
  assert.equal((await pull(404, '&tag=' + encodeURIComponent(digest))).error, 'manifest for registry.example.test/team/app@' + digest + ' not found: registry reason');
  assert.match((await pull(500, '&tag=1')).error, /HTTP 500: registry reason/);
});

test('Distribution inspection cancels its registry request when the client disconnects', async (t) => {
  let markFetchStarted;
  let markAborted;
  const fetchStarted = new Promise((resolve) => {markFetchStarted = resolve;});
  const fetchAborted = new Promise((resolve) => {markAborted = resolve;});
  t.mock.method(globalThis, 'fetch', (_input, options) => {
    markFetchStarted();
    return new Promise((_resolve, reject) => {
      const abort = () => {markAborted(options.signal.reason.message); reject(options.signal.reason);};
      if (options.signal.aborted) {abort();}
      else {options.signal.addEventListener('abort', abort, { once: true });}
    });
  });
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, {}, {}, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = request({ host: '127.0.0.1', port: server.address().port,
    path: '/v1.57/distribution/registry.example.test%2Fteam%2Fapp%3Alatest/json' });
  client.on('error', () => undefined);
  client.end();
  await fetchStarted;
  client.destroy();
  assert.equal(await fetchAborted, 'Client closed the distribution inspection connection');
});

test('Image push cancels its registry request when the client disconnects', async (t) => {
  let markFetchStarted;
  let markAborted;
  const fetchStarted = new Promise((resolve) => {markFetchStarted = resolve;});
  const fetchAborted = new Promise((resolve) => {markAborted = resolve;});
  t.mock.method(globalThis, 'fetch', (_input, options) => {
    markFetchStarted();
    return new Promise((_resolve, reject) => {
      const abort = () => {markAborted(options.signal.reason.message); reject(options.signal.reason);};
      if (options.signal.aborted) {abort();}
      else {options.signal.addEventListener('abort', abort, { once: true });}
    });
  });
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-push-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'file'), 'content');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['registry.example.test/team/app:latest'], history: [], createdBy: 'fixture' });
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, images, {}, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
    path: '/v1.57/images/registry.example.test%2Fteam%2Fapp/push?tag=latest' });
  client.on('error', () => undefined);
  client.end();
  await fetchStarted;
  client.destroy();
  assert.equal(await fetchAborted, 'Client closed the image push connection');
});

test('Image archive routes stream stored images by query and path reference', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'hello.txt'), 'hello archive');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const api = await serverFor(t, { images });
  const query = await api('GET', '/images/get?names=fixture%3Alatest');
  assert.equal(query.status, 200, query.text);
  assert.equal(query.headers['content-type'], 'application/x-tar');
  const queryArchive = join(root, 'query.tar');
  await writeFile(queryArchive, query.bytes);
  assert.match(execFileSync('tar', ['-tf', queryArchive], { encoding: 'utf8' }), /manifest\.json/);

  const path = await api('GET', '/images/fixture%3Alatest/get');
  assert.equal(path.status, 200, path.text);
  assert.equal((await api('GET', '/images/get?names=fixture%3Alatest&platform=linux')).status, 400);
});

test('Image archive routes cap accumulated tar diagnostics', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-export-stderr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'hello.txt'), 'hello archive');
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const bin = join(root, 'bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nhead -c 131072 /dev/zero >&2\nexit 0\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  t.after(() => {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  });
  const api = await serverFor(t, { images });
  const response = await api('GET', '/images/get?names=fixture%3Alatest');
  assert.equal(response.status, 200, response.text);
  assert.equal(response.bytes.length, 0);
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

test('Swarm ingress setup skips non-root daemons and defaults the datapath port', async (t) => {
  const originalUid = process.getuid;
  let uid = 1000;
  process.getuid = () => uid;
  t.after(() => {process.getuid = originalUid;});
  let inspectFailure;
  const calls = [];
  const swarm = {
    async init() {return 'node';}, async info() {calls.push('info'); return { swarm: {}, cluster: {} };},
    async leave(force) {calls.push(['leave', force]);},
  };
  const containers = {
    async inspectNetwork() {calls.push('inspect'); if (inspectFailure) {throw inspectFailure;} throw new ImageEngineError(404, 'missing');},
    async createNetwork(_spec, _state, port) {calls.push(['create', port]);},
  };
  const control = { async startIfActive() {calls.push('start');}, async stop() {calls.push('stop');} };
  const api = await serverFor(t, { swarm, containers, control });
  assert.equal((await api('POST', '/swarm/init', {})).status, 200);
  assert.deepEqual(calls, ['start']);
  uid = 0;
  assert.equal((await api('POST', '/swarm/init', {})).status, 200);
  assert.deepEqual(calls.slice(1), ['start', 'info', 'inspect', ['create', 4789]]);
  inspectFailure = new ImageEngineError(500, 'network unavailable');
  assert.equal((await api('POST', '/swarm/init', {})).status, 500);
  assert.deepEqual(calls.slice(-4), ['info', 'inspect', 'stop', ['leave', true]]);
});

test('Route query validation covers build cache, plugin, swarm and event timestamp boundaries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-route-query-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginTimeouts = [];
  const privilegeInputs = [];
  const swarmVersions = [];
  const containerCalls = [];
  const events = new EngineEventBus();
  const api = await serverFor(t, {
    images: { dataRoot: root },
    containers: {
      events,
      async stop(...args) {containerCalls.push(['stop', ...args]);},
      async resize(...args) {containerCalls.push(['resize', ...args]);},
      async resizeExec(...args) {containerCalls.push(['resizeExec', ...args]);},
      async startExec(_id, body, _request, response) {containerCalls.push(['startExec', body]); response.end();},
    },
    plugins: {
      async enable(name, timeout) {pluginTimeouts.push([name, timeout]);},
      async pull(_remote, _name, privileges) {privilegeInputs.push(privileges);},
    },
    swarm: { async update(version) {swarmVersions.push(version);} },
  });

  const cachePrune = (query) => api('POST', '/build/prune?' + new URLSearchParams(query));
  assert.equal((await cachePrune({ filters: '{' })).status, 400);
  assert.equal((await cachePrune({ filters: '[]' })).status, 400);
  assert.equal((await cachePrune({ filters: JSON.stringify({ unknown: 'value' }) })).status, 400);
  assert.equal((await cachePrune({ filters: JSON.stringify({ shared: 'sometimes' }) })).status, 400);
  assert.equal((await cachePrune({ filters: JSON.stringify({ until: 'not-a-duration' }) })).status, 400);
  assert.equal((await cachePrune({ 'reserved-space': '-1' })).status, 400);
  assert.equal((await cachePrune({ 'max-used-space': '9007199254740992' })).status, 400);
  assert.equal((await cachePrune({ all: 'sometimes' })).status, 400);
  const pruned = await cachePrune({ all: 'true', 'reserved-space': '10', 'max-used-space': '20', 'min-free-space': '30',
    filters: JSON.stringify({ until: ['24h'], shared: ['TRUE'], private: ['0'], inuse: ['1'], id: ['cache-id'] }) });
  assert.equal(pruned.status, 200, pruned.text);

  assert.equal((await api('POST', '/plugins/local/enable?timeout=')).status, 200);
  assert.equal((await api('POST', '/plugins/local/enable?timeout=9007199254740992')).status, 400);
  assert.deepEqual(pluginTimeouts, [['local', 0]]);
  assert.equal((await api('POST', '/plugins/pull?remote=registry&name=local')).status, 204);
  assert.equal((await api('POST', '/plugins/pull?remote=registry&name=local', Buffer.from('{'))).status, 400);
  assert.deepEqual(privilegeInputs, [[]]);

  assert.equal((await api('POST', '/swarm/update')).status, 400);
  assert.equal((await api('POST', '/swarm/update?version=7', Buffer.from('{'))).status, 400);
  assert.equal((await api('POST', '/swarm/update?version=7', Buffer.alloc(8 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await api('POST', '/swarm/update?version=-1', {})).status, 400);
  assert.equal((await api('POST', '/swarm/update?version=9007199254740992', {})).status, 400);
  assert.equal((await api('POST', '/swarm/update?version=7', {})).status, 200);
  assert.deepEqual(swarmVersions, [7]);

  assert.equal((await api('POST', '/containers/box/stop')).status, 204);
  assert.equal((await api('POST', '/containers/box/stop?t=')).status, 204);
  assert.equal((await api('POST', '/containers/box/stop?t=0')).status, 204);
  assert.equal((await api('POST', '/containers/box/stop?t=not-a-number')).status, 400);
  assert.equal((await api('POST', '/containers/box/resize?h=0&w=65535')).status, 200);
  assert.equal((await api('POST', '/containers/box/resize?h=65536&w=1')).status, 400);
  assert.equal((await api('POST', '/exec/process/resize?h=1&w=2')).status, 200);
  assert.equal((await api('POST', '/exec/process/start')).status, 200);
  assert.equal((await api('POST', '/exec/process/start', Buffer.from('{'))).status, 400);
  assert.equal((await api('POST', '/exec/process/start', Buffer.alloc(8 * 1024 * 1024 + 1))).status, 413);
  assert.deepEqual(containerCalls, [
    ['stop', 'box', undefined, undefined], ['stop', 'box', undefined, 10], ['stop', 'box', undefined, 0],
    ['resize', 'box', 0, 65535], ['resizeExec', 'process', 1, 2], ['startExec', {}],
  ]);

  const invalidVersionApi = await serverFor(t, { apiVersion: '0.0' });
  assert.equal((await invalidVersionApi('GET', '/version')).status, 400);

  for (const since of ['1.25', '100000000000', '100000000000000', '2025-01-01T00:00:00Z', '1h']) {
    assert.equal((await api('GET', '/events?' + new URLSearchParams({ since, until: '0' }))).status, 200, since);
  }
  assert.equal((await api('GET', '/events?since=not-a-time')).status, 400);
});

test('Build routes validate output settings, maps, sessions and runtime limits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const api = await serverFor(t, { containers: { events: new EngineEventBus() }, images,
    plugins: { referencedBlobDigests() {return [];} } });
  const output = (attrs, Type = 'moby') => encodeURIComponent(JSON.stringify([{ Type, Attrs: attrs }]));
  for (const [query, expected] of [
    ['version=3', 400],
    ['version=2&outputs=%5B', 400],
    ['version=2&outputs=%5B%5D', 400],
    ['version=2&outputs=' + output({}, 'containerimage'), 501],
    ['version=2&outputs=' + output({ name: 4 }), 400],
    ['version=2&outputs=' + output({ name: ' , ' }), 400],
    ['version=2&outputs=' + output({ type: 'oci' }), 501],
    ['version=2&outputs=' + output({ push: 'maybe' }), 400],
    ['version=2&outputs=' + output({ 'push-by-digest': 'maybe' }), 400],
    ['version=2&outputs=' + output({ 'name-canonical': 'maybe' }), 400],
    ['version=2&outputs=' + output({ push: 'true' }), 400],
    ['session=', 400],
    ['buildargs=%5B', 400],
    ['buildargs=null', 400],
    ['buildargs=%5B%5D', 400],
    ['labels=' + encodeURIComponent('{"key":4}'), 400],
    ['labels=null', 400],
    ['labels=%5B%5D', 400],
    ['cachefrom=%5B', 400],
    ['cachefrom=null', 400],
    ['cachefrom=%5B1%5D', 400],
    ['memory=invalid', 400],
    ['cpuquota=-2', 400],
  ]) {
    const response = await api('POST', '/build?' + query);
    assert.equal(response.status, expected, query + ' ' + response.text);
  }
  const invalidRegistryConfig = Buffer.from('[]').toString('base64');
  const rejectedRegistryConfig = await api('POST', '/build', undefined, { 'x-registry-config': invalidRegistryConfig });
  assert.equal(rejectedRegistryConfig.status, 400, rejectedRegistryConfig.text);
  assert.match(rejectedRegistryConfig.text, /must contain a JSON object/);
});

test('Build route streams image output, canonical tags, and post-progress errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-route-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const events = new EngineEventBus();
  const sessions = [];
  const containers = { events, async create() {return { Id: 'runner' };}, async start() {}, async wait() {return { StatusCode: 3 };},
    async logs() {return Buffer.alloc(0);}, async kill() {}, async remove() {} };
  const api = await serverFor(t, { containers, images,
    plugins: { referencedBlobDigests() {return [];} }, buildSessions: { secretProvider(id) {
      sessions.push(id);
      return { async getSecret() {return undefined;}, async listenSshAgent() {return undefined;} };
    } } });
  const cleanupLogs = [];
  t.mock.method(images, 'garbageCollectBlobs', async () => {throw new Error('fixture cleanup failure');});
  t.mock.method(console, 'error', (...args) => cleanupLogs.push(args));
  let forcedDrains = 0;
  const originalWrite = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = originalWrite.apply(this, args);
    if (String(args[0]).includes('"stream"')) {
      forcedDrains++;
      queueMicrotask(() => this.emit('drain'));
      return false;
    }
    return result;
  });

  const outputs = encodeURIComponent(JSON.stringify([{ Type: 'moby', Attrs: {
    name: 'example.test/build:route', 'name-canonical': 'true',
  } }]));
  const built = await api('POST', '/build?version=2&session=route-session&cachefrom=%5B%5D&outputs=' + outputs
    + '&memory=0&memswap=-1&cpushares=2&cpuperiod=10&cpuquota=-1&shmsize=0&cpusetcpus=0-2'
    + '&extrahosts=one.test%3A1%2Ctwo.test%3A2&extrahosts=three.test%3A3', archive);
  assert.equal(built.status, 200, built.text);
  assert.deepEqual(sessions, ['route-session']);
  assert.ok(forcedDrains > 0);
  assert.equal((await images.find('example.test/build:route')).repoTags[0], 'example.test/build:route');
  assert.ok((await images.list())[0].repoDigests.some((value) => value.includes('@sha256:')));
  assert.ok(built.text.trim().split('\n').map(JSON.parse).some((event) => event.aux?.ID));
  assert.deepEqual(events.since(0).map(({ Action }) => Action), ['create']);

  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY missing /missing\n');
  const invalidArchive = execFileSync('tar', ['-cf', '-', '-C', context, '.']);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nRUN fail\n');
  const command = await api('POST', '/build', execFileSync('tar', ['-cf', '-', '-C', context, '.']));
  const message = 'RUN failed at Dockerfile line 2 with exit code 3';
  assert.deepEqual(command.text.trim().split('\n').map(JSON.parse).at(-1), { error: message, errorDetail: { message, code: 3 } });
  cleanupLogs.length = 1;
  const failed = await api('POST', '/build?t=example.test/build:failure', invalidArchive);
  assert.equal(failed.status, 200, failed.text);
  const failure = failed.text.trim().split('\n').map(JSON.parse).at(-1);
  assert.match(failure.error, /did not match any files/);
  assert.deepEqual(failure.errorDetail, { message: failure.error });
  assert.equal(cleanupLogs.length, 2);
  assert.deepEqual(cleanupLogs[0], ['Image build blob cleanup failed:', 'fixture cleanup failure']);
});

test('Build route resolves and cleans a remote tar context', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-remote-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const api = await serverFor(t, { images, containers: { events: new EngineEventBus() },
    plugins: { referencedBlobDigests() {return [];} } });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    calls.push(String(input));
    return new Response(archive, { headers: { 'content-type': 'application/x-tar' } });
  });
  const response = await api('POST', '/build?remote=' + encodeURIComponent('https://example.test/context.tar')
    + '&t=example.test/remote:latest');
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(calls, ['https://example.test/context.tar']);
  assert.ok((await images.find('example.test/remote:latest')).id);
});

test('Event streams preserve API-version compatibility for restart attributes', async (t) => {
  const event = { Type: 'container', Action: 'die', Actor: { ID: 'container', Attributes: { restarting: 'true', name: 'example' } },
    scope: 'local', time: 0, timeNano: 1 };
  const events = { since() {return [event];}, subscribe() {return () => undefined;} };
  const containers = { events };
  const until = 1;
  const previousApi = await serverFor(t, { containers, apiVersion: '1.56' });
  const currentApi = await serverFor(t, { containers, apiVersion: '1.57' });
  const previous = await previousApi('GET', '/events?since=0&until=' + until);
  const current = await currentApi('GET', '/events?since=0&until=' + until);
  const olderAttributes = JSON.parse(previous.text.trim()).Actor.Attributes;
  const currentAttributes = JSON.parse(current.text.trim()).Actor.Attributes;
  assert.deepEqual(olderAttributes, { name: 'example' });
  assert.deepEqual(currentAttributes, { restarting: 'true', name: 'example' });
});

test('Event routes skip writes after a client disconnects', async (t) => {
  const event = { Type: 'container', Action: 'die', Actor: { ID: 'container', Attributes: {} },
    scope: 'local', time: 0, timeNano: 1 };
  const events = { since() {return [event];}, subscribe() {return () => undefined;} };
  const server = createServer(createEngineRequestHandler(defaultEngineConfig(), {}, {}, { events }, {}, {}, {}, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  let writes = 0;
  const originalWrite = ServerResponse.prototype.write;
  const originalFlushHeaders = ServerResponse.prototype.flushHeaders;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    if (this.getHeader('Content-Type') === 'application/jsonl') {writes += 1;}
    return originalWrite.apply(this, args);
  });
  t.mock.method(ServerResponse.prototype, 'flushHeaders', function (...args) {
    const result = originalFlushHeaders.apply(this, args);
    if (this.getHeader('Content-Type') === 'application/jsonl') {this.destroy();}
    return result;
  });

  await new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/v1.57/events?since=0&until=1' });
    req.once('error', resolve);
    req.once('close', resolve);
    req.end();
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 0);
});

test('System data usage counts volume files and handles links, sockets and missing paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-volume-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const volume = join(root, 'volume');
  await mkdir(join(volume, 'nested'), { recursive: true });
  await writeFile(join(volume, 'top'), 'four');
  await writeFile(join(volume, 'nested', 'child'), 'abc');
  const outside = join(root, 'outside');
  await writeFile(outside, 'external');
  const link = join(root, 'volume-link');
  await symlink(outside, link);
  const socketPath = join(root, 'volume-socket');
  const socket = createNetServer();
  socket.listen(socketPath);
  await once(socket, 'listening');
  t.after(() => new Promise((resolve) => socket.close(resolve)));

  const api = await serverFor(t, {
    images: { dataRoot: root, async summary() {return [];} },
    containers: {
      containers: { async list() {return [];} },
      async list() {return [];},
      async listVolumes() {return { Volumes: [
        { Name: 'directory', Mountpoint: volume },
        { Name: 'link', Mountpoint: link },
        { Name: 'socket', Mountpoint: socketPath },
        { Name: 'missing', Mountpoint: join(root, 'missing') },
        { Name: 'unknown-size' },
      ] };},
    },
  });
  const response = await api('GET', '/system/df?type=volume&verbose=true');
  assert.equal(response.status, 200, response.text);
  const usage = response.json().VolumeUsage;
  assert.equal(usage.TotalCount, 5);
  assert.equal(usage.TotalSize, 7);
  assert.deepEqual(usage.Items.map((item) => item.UsageData.Size), [7, 0, 0, -1, -1]);
  assert.equal((await api('GET', '/system/df?type=invalid')).status, 400);
});

test('System data usage reads only the requested resource types', async (t) => {
  const calls = [];
  const api = await serverFor(t, {
    images: { async summary() {calls.push('images'); return [];} },
    containers: {
      containers: { async list() {calls.push('containers'); return [];} },
      async list() {throw new Error('Container summaries were not requested');},
      async listVolumes() {throw new Error('Volumes were not requested');},
    },
  });
  const response = await api('GET', '/system/df?type=image');
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(calls.sort(), ['containers', 'images']);
  assert.deepEqual(Object.keys(response.json()), ['ImageUsage']);
});
