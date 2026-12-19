import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectDistribution } from '../dist/images/distribution.js';
import { authenticateRegistry } from '../dist/images/login.js';
import { decodeRegistryAuthHeader } from '../dist/images/registry-auth.js';
import { digestBytes, encodeRepositoryPath, RegistryClient } from '../dist/images/registry-client.js';

const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const jsonBytes = (value) => Buffer.from(JSON.stringify(value));
const json = (value, headers = {}) => new Response(jsonBytes(value), { headers: { 'content-type': 'application/json', ...headers } });
const encoded = (value) => jsonBytes(value).toString('base64url');

test('Registry authentication decodes Docker headers and selects the requested registry', async (t) => {
  assert.equal(decodeRegistryAuthHeader(undefined, 'docker.io'), undefined);
  assert.deepEqual(decodeRegistryAuthHeader(encoded({ auth: Buffer.from('user:pass:word').toString('base64'),
    serveraddress: 'https://index.docker.io/v1/' }), 'docker.io'), {
    username: 'user', password: 'pass:word', serverAddress: 'https://index.docker.io/v1/',
  });
  assert.deepEqual(decodeRegistryAuthHeader(encoded({ identitytoken: 'identity', registrytoken: 'registry' }), 'example.test'),
    { identityToken: 'identity', registryToken: 'registry' });
  assert.equal(decodeRegistryAuthHeader(encoded({ username: 'user', serveraddress: 'other.test' }), 'example.test'), undefined);
  assert.equal(decodeRegistryAuthHeader(encoded({}), 'docker.io'), undefined);
  for (const value of ['!', encoded([]), 'x'.repeat(16385)]) {
    assert.throws(() => decodeRegistryAuthHeader(value, 'docker.io'), { statusCode: 400 });
  }
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {urls.push(String(url)); return new Response(null, { status: 200 });});
  assert.equal(await authenticateRegistry(undefined, undefined), '');
  assert.equal(await authenticateRegistry({ identityToken: 'identity' }, 'https://index.docker.io/v1/'), 'identity');
  assert.equal(await authenticateRegistry(undefined, 'http://localhost:5000', ['localhost:5000']), '');
  assert.deepEqual(urls, ['https://registry-1.docker.io/v2/', 'https://registry-1.docker.io/v2/', 'http://localhost:5000/v2/']);
  for (const address of ['ftp://example.test', 'https://user@example.test', 'https://example.test/path', 'http://example.test']) {
    await assert.rejects(authenticateRegistry(undefined, address), { statusCode: 400 });
  }
});

test('Registry bearer challenges reuse tokens and paginate tags', async (t) => {
  let tokenRequests = 0;
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (url.hostname === 'auth.example.test') {
      tokenRequests++;
      assert.equal(url.searchParams.get('scope'), 'repository:team/app:pull');
      assert.equal(options.headers.get('authorization'), 'Basic ' + Buffer.from('user:pass').toString('base64'));
      return json({ access_token: 'test-token', expires_in: 3600 });
    }
    if (options.headers.get('authorization') !== 'Bearer test-token') {
      return new Response(null, { status: 401, headers: {
        'www-authenticate': 'Bearer realm="https://auth.example.test/token",service="registry",scope="repository:team/app:pull"',
      } });
    }
    return url.searchParams.has('last') ? json({ tags: ['stable', 'latest'] })
      : json({ tags: ['v1', 'latest'] }, { link: '</v2/team/app/tags/list?last=v1>; rel="next"' });
  });
  const client = new RegistryClient('https://registry.example.test', { username: 'user', password: 'pass' });
  assert.deepEqual(await client.listTags('team/app'), ['latest', 'stable', 'v1']);
  assert.equal(tokenRequests, 1);
  assert.equal(encodeRepositoryPath('team/app'), 'team/app');
  assert.equal(digestBytes('sha256', Buffer.from('hello')), hash('hello'));
});

test('Registry manifests and platform inspection retain content descriptors', async (t) => {
  const config = jsonBytes({ os: 'Linux', architecture: 'AMD64', variant: 'v3', 'os.features': ['sse'] });
  const configDigest = hash(config);
  const manifest = jsonBytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { digest: configDigest, size: config.length }, layers: [] });
  const manifestDigest = hash(manifest);
  const mocked = t.mock.method(globalThis, 'fetch', async (value) => {
    const url = new URL(value);
    if (url.pathname.includes('/blobs/')) {return new Response(config);}
    return new Response(manifest, { headers: {
      'content-type': 'application/vnd.oci.image.manifest.v1+json; charset=utf-8', 'docker-content-digest': manifestDigest,
    } });
  });
  const result = await inspectDistribution('localhost:5000/team/app:latest', { insecureRegistries: ['localhost:5000'] });
  assert.deepEqual(result.Descriptor, { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: manifestDigest, size: manifest.length });
  assert.deepEqual(result.Platforms, [{ os: 'linux', architecture: 'amd64', variant: 'v3', 'os.features': ['sse'] }]);
  mocked.mock.restore();
  const index = { schemaVersion: 2, manifests: [
    { platform: { os: 'linux', architecture: 'arm64', 'os.version': '1' } },
    { platform: { os: 'unknown', architecture: 'unknown' } }, {},
  ] };
  t.mock.method(globalThis, 'fetch', async () => json(index));
  assert.deepEqual((await inspectDistribution('example')).Platforms, [{ os: 'linux', architecture: 'arm64', 'os.version': '1' }]);
});

test('Registry uploads and referrers use the expected HTTP operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('sample blob');
  const digest = hash(bytes);
  const path = join(root, 'blob');
  await writeFile(path, bytes);
  const operations = [];
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    operations.push([options.method, url.pathname]);
    if (options.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (options.method === 'POST') {return new Response(null, { status: 202, headers: { location: '/v2/team/app/blobs/uploads/id' } });}
    if (options.method === 'PUT' && url.pathname.includes('/uploads/')) {
      assert.equal(url.searchParams.get('digest'), digest);
      assert.deepEqual(Buffer.from(await new Response(options.body).arrayBuffer()), bytes);
      return new Response(null, { status: 201, headers: { 'docker-content-digest': digest } });
    }
    if (options.method === 'PUT') {return new Response(null, { status: 201, headers: { 'docker-content-digest': digest } });}
    return json({ manifests: [{ digest }] });
  });
  const client = new RegistryClient('http://registry.example.test');
  assert.equal(await client.pushBlob('team/app', digest, path, bytes.length), false);
  await client.pushManifest('team/app', 'latest', 'application/json', digest, bytes);
  assert.deepEqual(await client.fetchReferrers('team/app', digest), [{ digest }]);
  assert.deepEqual(operations.map(([method]) => method), ['HEAD', 'POST', 'PUT', 'PUT', 'GET']);
});

test('Registry errors and referrer fallback are surfaced to callers', async (t) => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const client = new RegistryClient('https://registry.example.test');
  for (const response of [
    () => {throw new Error('offline');},
    () => new Response(jsonBytes({ errors: [{ message: 'missing' }] }), { status: 404 }),
    () => new Response('not JSON'),
    () => json({ schemaVersion: 1 }),
  ]) {
    const mocked = t.mock.method(globalThis, 'fetch', async () => response());
    await assert.rejects(inspectDistribution('example'));
    mocked.mock.restore();
  }
  const mocked = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  assert.deepEqual(await client.fetchReferrers('team/app', digest), []);
  mocked.mock.restore();
});

test('Registry responses report failed uploads and inconsistent content', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('layer contents');
  const digest = hash(bytes);
  const otherDigest = hash('other contents');
  const path = join(root, 'layer');
  await writeFile(path, bytes);
  let respond;
  t.mock.method(globalThis, 'fetch', async (url, options) => respond(new URL(url), options));
  const client = new RegistryClient('https://registry.example.test');
  const cases = [
    { head: 503, error: /blob existence check/ },
    { post: 503, error: /blob upload initialization/ },
    { location: null, error: /did not return a blob upload location/ },
    { put: 503, error: /blob upload/ },
    { returnedDigest: otherDigest, error: /mismatched content digest/ },
  ];
  for (const scenario of cases) {
    respond = async (_url, options) => {
      if (options.method === 'HEAD') {return new Response(null, { status: scenario.head ?? 404 });}
      if (options.method === 'POST') {return new Response(null, { status: scenario.post ?? 202,
        headers: scenario.location === null ? {} : { location: '/v2/app/blobs/uploads/id' } });}
      await new Response(options.body).arrayBuffer();
      return new Response(null, { status: scenario.put ?? 201,
        headers: { 'docker-content-digest': scenario.returnedDigest ?? digest } });
    };
    await assert.rejects(client.pushBlob('app', digest, path, bytes.length), scenario.error);
  }
  respond = async () => new Response(null, { status: 201, headers: { 'docker-content-digest': otherDigest } });
  await assert.rejects(client.pushManifest('app', 'latest', 'application/json', digest, bytes), /mismatched content digest/);
  await assert.rejects(client.pushManifest('app', 'latest', 'application/json', otherDigest, bytes), /recorded digest/);
  respond = async () => new Response(null, { status: 404 });
  await assert.rejects(client.fetchBlob('app', digest), /blob request/);
  await assert.rejects(client.authenticate(), /login request/);
});

test('Registry indexes and tag pages report incomplete responses', async (t) => {
  const digest = hash('layer');
  let response;
  t.mock.method(globalThis, 'fetch', async () => response());
  const client = new RegistryClient('https://registry.example.test');
  for (const [makeResponse, statusCode] of [[() => new Response('invalid JSON'), 502], [() => json({}), 502],
    [() => new Response(null, { status: 503 }), 500]]) {
    response = makeResponse;
    await assert.rejects(client.fetchReferrers('app', digest), { statusCode });
  }
  response = () => new Response('invalid JSON');
  await assert.rejects(client.listTags('app'), /invalid JSON/);
  response = () => json({ tags: ['latest'] }, { link: '</v2/app/tags/list?n=100>; rel="next"' });
  await assert.rejects(client.listTags('app'), /did not make progress/);
  response = () => new Response('{"schemaVersion":2}', { headers: { 'docker-content-digest': digest } });
  await assert.rejects(client.fetchManifest('app', 'latest'), /mismatched content digest/);
});
