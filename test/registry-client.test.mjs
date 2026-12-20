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
  for (const address of ['ftp://example.test', 'https://user@example.test', 'https://example.test/path', 'http://example.test', 'http://[broken']) {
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

test('Registry platform inspection handles empty and oversized config blobs', async (t) => {
  const inspectWithBlob = async (blob) => {
    const configDigest = hash(blob ?? Buffer.alloc(0));
    const manifest = jsonBytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: configDigest, size: blob?.length ?? 0 }, layers: [] });
    const manifestDigest = hash(manifest);
    const mocked = t.mock.method(globalThis, 'fetch', async (value) => {
      const url = new URL(value);
      if (url.pathname.includes('/blobs/')) {return new Response(blob);}
      return new Response(manifest, { headers: {
        'content-type': 'application/vnd.oci.image.manifest.v1+json', 'docker-content-digest': manifestDigest,
      } });
    });
    try {await inspectDistribution('example');}
    finally {mocked.mock.restore();}
  };
  await assert.rejects(inspectWithBlob(null), /invalid JSON for an image config/);
  await assert.rejects(inspectWithBlob(Buffer.alloc(16 * 1024 * 1024 + 1)), /exceeded the configured size limit/);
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

test('Registry blob uploads keep registry credentials on the registry origin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('private upload');
  const path = join(root, 'layer');
  await writeFile(path, bytes);
  const digest = hash(bytes);
  const requests = [];
  let uploadLocation = 'external';
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    requests.push({ origin: url.origin, method: options.method, authorization: new Headers(options.headers).get('authorization') });
    if (options.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (options.method === 'POST') {
      const location = uploadLocation === 'external'
        ? 'https://uploads.example.test/blob'
        : '/v2/app/blobs/uploads/id';
      return new Response(null, { status: 202, headers: { location } });
    }
    await new Response(options.body).arrayBuffer();
    return new Response(null, { status: 201, headers: { 'docker-content-digest': digest } });
  });

  const client = new RegistryClient('https://registry.example.test', { registryToken: 'registry-secret' });
  await client.pushBlob('app', digest, path, bytes.length);
  assert.deepEqual(requests.map(({ origin, method, authorization }) => [origin, method, authorization]), [
    ['https://registry.example.test', 'HEAD', 'Bearer registry-secret'],
    ['https://registry.example.test', 'POST', 'Bearer registry-secret'],
    ['https://uploads.example.test', 'PUT', null],
  ]);

  requests.length = 0;
  uploadLocation = 'same-origin';
  await client.pushBlob('app', digest, path, bytes.length);
  assert.equal(requests.at(-1).origin, 'https://registry.example.test');
  assert.equal(requests.at(-1).authorization, 'Bearer registry-secret');
});

test('Registry clients retry Basic and refresh-token challenges safely', async (t) => {
  const manifestBytes = jsonBytes({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', layers: [] });
  const manifestDigest = hash(manifestBytes);
  let mode = 'basic';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    const authorization = options.headers.get('authorization');
    calls.push({ url, authorization });
    if (mode === 'basic') {
      if (authorization === 'Basic ' + Buffer.from('user:pass').toString('base64')) {
        return new Response(manifestBytes, { headers: { 'docker-content-digest': manifestDigest } });
      }
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
    }
    if (mode === 'refresh' && url.hostname === 'auth.example.test') {
      assert.equal(url.searchParams.get('offline_token'), 'true');
      assert.equal(url.searchParams.get('refresh_token'), 'old-identity');
      assert.equal(authorization, null);
      return json({ access_token: 'new-access', refresh_token: 'rotated-identity', expires_in: 0 });
    }
    if (authorization === 'Bearer new-access') {return new Response(null, { status: 200 });}
    if (mode === 'retry-failure') {
      if (authorization?.startsWith('Basic ')) {throw new Error('retry offline');}
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
    }
    return new Response(null, { status: 401, headers: {
      'www-authenticate': 'Bearer realm="https://auth.example.test/token",service="registry",scope="repository:app:pull"',
    } });
  });

  const basic = new RegistryClient('https://registry.example.test', { username: 'user', password: 'pass' });
  assert.equal((await basic.fetchManifest('app', 'latest')).digest, manifestDigest);
  assert.equal(calls[1].authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'));

  mode = 'refresh';
  const refresh = new RegistryClient('https://registry.example.test', { identityToken: 'old-identity' });
  assert.equal(await refresh.authenticate(), 'rotated-identity');
  assert.equal(calls.at(-1).authorization, 'Bearer new-access');

  mode = 'retry-failure';
  await assert.rejects(basic.fetchManifest('app', 'latest'), { statusCode: 502 });
});

test('Registry clients enforce response limits and pagination boundaries', async (t) => {
  const digest = hash('body');
  let response;
  t.mock.method(globalThis, 'fetch', async () => response());
  const client = new RegistryClient('https://registry.example.test');
  response = () => new Response(new ReadableStream({
    start(controller) {controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)); controller.close();},
  }));
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 502 });

  response = () => new Response(null, { status: 500 });
  await assert.rejects(client.fetchReferrers('app', digest), { statusCode: 500 });
  response = () => json({ manifests: 'invalid' });
  await assert.rejects(client.fetchReferrers('app', digest), { statusCode: 502 });

  response = () => json({ tags: ['latest'] }, { link: '<https://other.example/v2/app/tags/list?n=10>; rel="next"' });
  await assert.rejects(client.listTags('app'), /outside the requested repository/);
});

test('Registry blob uploads validate sessions and authenticate streamed retries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('streamed layer');
  const path = join(root, 'layer');
  await writeFile(path, bytes);
  const digest = hash(bytes);
  let mode = 'exists';
  let uploadRequests = 0;
  t.mock.method(globalThis, 'fetch', async (_value, options) => {
    if (options.method === 'HEAD') {return new Response(null, { status: mode === 'exists' ? 200 : 404 });}
    if (options.method === 'POST') {
      const location = mode === 'invalid-url' ? 'http://[' : mode === 'unsupported-scheme' ? 'file:///tmp/upload' : '/v2/app/blobs/uploads/id';
      return new Response(null, { status: 202, headers: { location } });
    }
    uploadRequests++;
    const authorization = new Headers(options.headers).get('authorization');
    if (mode === 'stream-auth' && authorization !== 'Basic ' + Buffer.from('user:pass').toString('base64')) {
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
    }
    await new Response(options.body).arrayBuffer();
    return new Response(null, { status: 201, headers: { 'docker-content-digest': digest } });
  });

  const client = new RegistryClient('https://registry.example.test');
  assert.equal(await client.pushBlob('app', digest, path, bytes.length), true);
  mode = 'invalid-size';
  await assert.rejects(client.pushBlob('app', digest, path, -1), { statusCode: 500 });
  mode = 'invalid-url';
  await assert.rejects(client.pushBlob('app', digest, path, bytes.length), /invalid blob upload location/);
  mode = 'unsupported-scheme';
  await assert.rejects(client.pushBlob('app', digest, path, bytes.length), /must use HTTP or HTTPS/);

  mode = 'stream-auth';
  const authenticated = new RegistryClient('https://registry.example.test', { username: 'user', password: 'pass' });
  assert.equal(await authenticated.pushBlob('app', digest, path, bytes.length), false);
  assert.equal(uploadRequests, 2);
});

test('Registry Bearer challenges report malformed realms and token replies', async (t) => {
  let mode = 'missing-realm';
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (url.hostname === 'auth.example.test') {
      if (mode === 'token-network') {throw new Error('auth offline');}
      if (mode === 'invalid-json') {return new Response('not JSON');}
      if (mode === 'token-response-failure') {return new Response(null, { status: 503 });}
      if (mode === 'oversized-token') {
        return new Response(new ReadableStream({
          start(controller) {controller.enqueue(new Uint8Array(64 * 1024 + 1)); controller.close();},
        }));
      }
      if (mode === 'scalar-token') {return json(42);}
      if (mode === 'string-expires') {return json({ access_token: 'ok', refresh_token: 'identity', expires_in: '30' });}
      return json({});
    }
    if (mode === 'string-expires' && options.headers.get('authorization') === 'Bearer ok') {
      return new Response(null, { status: 200 });
    }
    const challenge = mode === 'missing-realm' ? 'Bearer realm=""' : mode === 'invalid-realm'
      ? 'Bearer realm="file:///tmp/token"' : mode === 'invalid-realm-syntax' ? 'Bearer realm="https://["'
        : mode === 'malformed-challenge' ? 'invalid' : 'Bearer realm="https://auth.example.test/token"';
    return new Response(null, { status: 401, headers: { 'www-authenticate': challenge } });
  });
  const client = new RegistryClient('https://registry.example.test');
  await assert.rejects(client.fetchManifest('app', 'latest'), /did not include a token realm/);
  mode = 'invalid-realm';
  await assert.rejects(client.fetchManifest('app', 'latest'), /must use HTTP or HTTPS/);
  mode = 'invalid-realm-syntax';
  await assert.rejects(client.fetchManifest('app', 'latest'), /invalid token realm/);
  mode = 'token-network';
  await assert.rejects(client.fetchManifest('app', 'latest'), /token request failed/);
  mode = 'token-response-failure';
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 500 });
  mode = 'oversized-token';
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 502 });
  mode = 'invalid-json';
  await assert.rejects(client.fetchManifest('app', 'latest'), /invalid JSON for a Bearer token/);
  mode = 'no-token';
  await assert.rejects(client.fetchManifest('app', 'latest'), /did not include a token/);
  mode = 'scalar-token';
  await assert.rejects(client.fetchManifest('app', 'latest'), /did not include a token/);
  mode = 'malformed-challenge';
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 401 });
  mode = 'string-expires';
  assert.equal(await client.authenticate(), 'identity');
});

test('Registry referrer fallback and manifest digest checks handle edge responses', async (t) => {
  const digest = hash('subject');
  let challenge = 'Digest realm="registry"';
  let tagsStatus = 200;
  let manifestUnauthorized = false;
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (url.pathname.includes('/referrers/')) {return new Response(null, { status: 405 });}
    if (options.method === 'PUT') {return new Response(null, { status: 201 });}
    if (url.pathname.includes('/manifests/')) {
      return manifestUnauthorized
        ? new Response(null, { status: 401, headers: { 'www-authenticate': challenge } })
        : json({ manifests: [{ digest }] });
    }
    if (url.pathname.endsWith('/tags/list')) {
      return tagsStatus === 200 ? json({ tags: ['latest'] }) : new Response(null, { status: tagsStatus });
    }
    return new Response(null, { status: 401, headers: { 'www-authenticate': challenge } });
  });
  const client = new RegistryClient('https://registry.example.test');
  assert.deepEqual(await client.fetchReferrers('app', digest), [{ digest }]);
  tagsStatus = 503;
  await assert.rejects(client.listTags('app'), { statusCode: 500 });

  challenge = 'Basic realm="registry"';
  manifestUnauthorized = true;
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 401 });
  const bytes = Buffer.from('manifest bytes');
  await assert.rejects(client.pushManifest('app', 'latest', 'application/json', hash('different'), bytes), { statusCode: 500 });
});

test('Registry clients handle missing fallback manifests and rejected manifest responses', async (t) => {
  let mode = 'missing-fallback';
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (url.pathname.includes('/referrers/')) {return new Response(null, { status: 405 });}
    if (url.pathname.includes('/manifests/') && options.method === 'GET') {
      if (mode === 'manifest-unauthorized') {return new Response(null, { status: 401 });}
      if (mode === 'unsupported-challenge') {
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="registry"' } });
      }
      return new Response(null, { status: mode === 'missing-fallback' ? 404 : 503 });
    }
    if (options.method === 'PUT') {return new Response('rejected', { status: 400 });}
    return new Response(null, { status: 401 });
  });
  const client = new RegistryClient('https://registry.example.test');
  assert.deepEqual(await client.fetchReferrers('app', hash('subject')), []);
  mode = 'fallback-failure';
  await assert.rejects(client.fetchReferrers('app', hash('subject')), { statusCode: 500 });
  mode = 'manifest-unauthorized';
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 401 });
  mode = 'unsupported-challenge';
  await assert.rejects(client.fetchManifest('app', 'latest'), { statusCode: 401 });
  await assert.rejects(client.pushManifest('app', 'latest', 'application/json', hash('manifest'), Buffer.from('manifest')),
    { statusCode: 500 });
});

test('Registry tag limits and streamed upload retries cover malformed responses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'layer');
  const bytes = Buffer.from('upload data');
  await writeFile(path, bytes);
  let mode = 'tag-too-large';
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (options.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (options.method === 'POST') {return new Response(null, { status: 202, headers: { location: '/v2/app/blobs/uploads/id' } });}
    if (options.method === 'PUT') {
      const authorization = new Headers(options.headers).get('authorization');
      if (mode === 'stream-network') {throw new Error('upload offline');}
      if (mode === 'stream-basic-retry' && !authorization) {
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
      }
      if (mode === 'stream-basic-retry') {throw new Error('retry offline');}
      if (mode === 'stream-no-challenge') {return new Response(null, { status: 401 });}
      if (mode === 'stream-unsupported-challenge') {
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="registry"' } });
      }
      return new Response(null, { status: 201 });
    }
    if (mode === 'tag-too-large') {
      return new Response(new ReadableStream({
        start(controller) {controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)); controller.close();},
      }));
    }
    if (mode === 'tag-array') {return json(['latest']);}
    if (mode === 'tag-malformed-link') {return json({ tags: ['latest'] }, { link: 'not a pagination link' });}
    return new Response(null, { status: 404 });
  });

  const client = new RegistryClient('https://registry.example.test');
  await assert.rejects(client.listTags('app'), { statusCode: 502 });
  mode = 'tag-array';
  assert.deepEqual(await client.listTags('app'), []);
  mode = 'tag-malformed-link';
  assert.deepEqual(await client.listTags('app'), ['latest']);
  const digest = hash(bytes);
  mode = 'stream-network';
  await assert.rejects(client.pushBlob('app', digest, path, bytes.length), { statusCode: 502 });
  mode = 'stream-no-challenge';
  await assert.rejects(client.pushBlob('app', digest, path, bytes.length), { statusCode: 401 });
  mode = 'stream-unsupported-challenge';
  await assert.rejects(client.pushBlob('app', digest, path, bytes.length), { statusCode: 401 });
  mode = 'stream-basic-retry';
  const authenticated = new RegistryClient('https://registry.example.test', { username: 'user', password: 'pass' });
  await assert.rejects(authenticated.pushBlob('app', digest, path, bytes.length), { statusCode: 502 });
});

test('Registry blob uploads retry Bearer challenges with repository scope', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-registry-bearer-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'layer');
  const bytes = Buffer.from('bearer upload');
  await writeFile(path, bytes);
  let tokenRequests = 0;
  const digest = hash(bytes);
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value);
    if (url.hostname === 'auth.example.test') {
      tokenRequests++;
      assert.equal(url.searchParams.get('scope'), 'repository:app:pull,push');
      return json({ access_token: 'upload-token' });
    }
    if (options.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (options.method === 'POST') {return new Response(null, { status: 202, headers: { location: '/v2/app/blobs/uploads/id' } });}
    if (new Headers(options.headers).get('authorization') !== 'Bearer upload-token') {
      return new Response(null, { status: 401, headers: {
        'www-authenticate': 'Bearer realm="https://auth.example.test/token",service="registry"',
      } });
    }
    assert.deepEqual(Buffer.from(await new Response(options.body).arrayBuffer()), bytes);
    return new Response(null, { status: 201, headers: { 'docker-content-digest': digest } });
  });
  const client = new RegistryClient('https://registry.example.test');
  assert.equal(await client.pushBlob('app', digest, path, bytes.length), false);
  assert.equal(tokenRequests, 1);
});
