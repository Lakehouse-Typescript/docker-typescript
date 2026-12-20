import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { readLogBatch } from '../dist/containers/log-storage.js';
import { parseSplunkConfig, SplunkTransport } from '../dist/containers/splunk.js';

const execute = promisify(execFile);
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {server.closeAllConnections(); server.close();});
  return server.address().port;
}
async function body(request) {
  const chunks = [];
  for await (const chunk of request) {chunks.push(chunk);}
  return Buffer.concat(chunks);
}
async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-splunk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { id: '123456789012abcdef', name: 'web', path: '/bin/sh', args: [], imageId: 'sha256:1234',
    imageReference: 'web:latest', hostConfig: { LogConfig: config }, stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}

test('Splunk validates its endpoint and options', () => {
  const base = { 'splunk-url': 'https://localhost:8088', 'splunk-token': 'token' };
  assert.equal(parseSplunkConfig(base).url.pathname, '/services/collector/event/1.0');
  for (const options of [ {}, { ...base, 'splunk-url': 'ftp://localhost' }, { ...base, 'splunk-url': 'https://localhost/path' },
    { ...base, 'splunk-token': undefined }, { ...base, 'splunk-format': 'text' }, { ...base, 'splunk-gzip': 'yes' },
    { ...base, 'splunk-gzip-level': '10' }, { ...base, 'splunk-verify-connection': 'yes' } ]) {
    if (options['splunk-token'] === undefined) {delete options['splunk-token'];}
    assert.throws(() => parseLogConfig({ Type: 'splunk', Config: options }), { statusCode: 400 });
  }
});

for (const format of ['inline', 'json', 'raw']) {
  test('Splunk sends ' + format + ' events with gzip and caches logs', { timeout: 15000 }, async (t) => {
    const requests = [];
    const server = createServer((req, res) => {void (async () => {
      const bytes = await body(req);
      requests.push({ method: req.method, url: req.url, headers: req.headers, bytes });
      res.writeHead(200).end('{}');
    })().catch(() => res.destroy());});
    const port = await listen(t, server);
    const config = { Type: 'splunk', Config: { 'splunk-url': 'http://127.0.0.1:' + port, 'splunk-token': 'secret',
      'splunk-format': format, 'splunk-gzip': 'true', 'splunk-index-acknowledgment': 'true',
      'splunk-source': 'docker', 'splunk-sourcetype': 'container', 'splunk-index': 'main' } };
    const container = await fixture(t, config);
    const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config,
      { tag: 'web', team: 'core' }, 'default', { container });
    try {await write(writer.stdout, '{"answer":42}\n');}
    finally {await writer.close();}
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'OPTIONS');
    const post = requests[1];
    assert.equal(post.method, 'POST');
    assert.equal(post.url, '/services/collector/event/1.0');
    assert.equal(post.headers.authorization, 'Splunk secret');
    assert.equal(post.headers['content-encoding'], 'gzip');
    assert.match(post.headers['x-splunk-request-channel'], /^[a-f0-9-]{36}$/);
    const event = JSON.parse(gunzipSync(post.bytes).toString());
    assert.equal(event.source, 'docker');
    assert.equal(event.sourcetype, 'container');
    assert.equal(event.index, 'main');
    assert.match(event.time, /^\d+\.\d{6}$/);
    assert.ok(event.host);
    if (format === 'raw') {assert.equal(event.event, 'web team=core {"answer":42}');}
    else {assert.deepEqual(event.event, { line: format === 'json' ? { answer: 42 } : '{"answer":42}',
      source: 'stdout', tag: 'web', attrs: { team: 'core' } });}
    assert.equal((await readLogBatch(container, [1]))[0].content.toString(), '{"answer":42}\n');
  });
}

test('Splunk verifies startup and permits disabling verification', { timeout: 10000 }, async (t) => {
  let requests = 0;
  const server = createServer((req, res) => {requests++; res.writeHead(503).end('unavailable');});
  const port = await listen(t, server);
  const options = { 'splunk-url': 'http://127.0.0.1:' + port, 'splunk-token': 'secret' };
  await assert.rejects(SplunkTransport.open(options, {}, 'web'), /HTTP 503/);
  const transport = await SplunkTransport.open({ ...options, 'splunk-verify-connection': 'false' }, {}, 'web');
  await transport.close();
  assert.equal(requests, 1);
});

test('Splunk retries failed batches when closing', { timeout: 20000 }, async (t) => {
  let attempts = 0;
  let firstRequest;
  const first = new Promise((resolve) => {firstRequest = resolve;});
  const sent = [];
  const server = createServer((req, res) => {void (async () => {
    const bytes = await body(req);
    attempts++;
    if (attempts === 1) {res.writeHead(503).end('retry'); firstRequest();}
    else {sent.push(bytes.toString()); res.writeHead(200).end();}
  })().catch(() => res.destroy());});
  const port = await listen(t, server);
  const transport = await SplunkTransport.open({ 'splunk-url': 'http://127.0.0.1:' + port,
    'splunk-token': 'secret', 'splunk-verify-connection': 'false' }, {}, 'web');
  for (let i = 0; i < 1000; i++) {transport.send(1, Buffer.from('hello\n'), 1700000000000);}
  await first;
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (let i = 0; i < 20; i++) {transport.send(1, Buffer.from('more\n'), 1700000000000);}
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(attempts, 1);
  await transport.close();
  assert.equal(attempts, 3);
  assert.deepEqual(sent.map((body) => (body.match(/"event":/g) ?? []).length), [1000, 20]);
});

test('Splunk trusts a configured CA and server name', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-splunk-tls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = join(root, 'key.pem'), cert = join(root, 'cert.pem');
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=splunk.test', '-addext', 'subjectAltName=DNS:splunk.test']);
  const server = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => res.writeHead(200).end());
  const port = await listen(t, server);
  const options = { 'splunk-url': 'https://127.0.0.1:' + port, 'splunk-token': 'secret', 'splunk-capath': cert };
  await assert.rejects(SplunkTransport.open(options, {}, 'web'));
  const transport = await SplunkTransport.open({ ...options, 'splunk-caname': 'splunk.test' }, {}, 'web');
  await transport.close();
  const insecure = await SplunkTransport.open({ ...options, 'splunk-insecureskipverify': 'true' }, {}, 'web');
  await insecure.close();
});

test('Splunk drops empty raw records and stops accepting events after close', async (t) => {
  let posts = 0;
  const server = createServer((req, res) => {if (req.method === 'POST') {posts++;} res.writeHead(200).end();});
  const port = await listen(t, server);
  const transport = await SplunkTransport.open({ 'splunk-url': 'http://127.0.0.1:' + port,
    'splunk-token': 'secret', 'splunk-format': 'raw', 'splunk-verify-connection': 'false' }, {}, 'web');
  transport.send(1, Buffer.from('\n'), Date.now());
  assert.equal(transport.events.length, 0);
  transport.events = Array.from({ length: 10_000 }, () => ({ event: 'buffered', time: '0' }));
  transport.send(1, Buffer.from('dropped'), Date.now());
  assert.equal(transport.events.length, 10_000);
  transport.events.length = 0;
  await transport.close();
  assert.equal(posts, 0);
  assert.throws(() => transport.send(1, Buffer.from('after close'), Date.now()), /Splunk logging stopped/);
});

test('Splunk shares flushes and drops failed batches during cleanup', async (t) => {
  const transport = await SplunkTransport.open({ 'splunk-url': 'http://127.0.0.1:1',
    'splunk-token': 'secret', 'splunk-verify-connection': 'false' }, {}, 'web');
  const failures = [];
  t.mock.method(console, 'error', (...args) => failures.push(args));
  let release;
  const pending = new Promise((resolve) => {release = resolve;});
  transport.request = async () => pending;
  transport.events.push({ event: 'first', time: '0' });
  const first = transport.flush();
  assert.equal(transport.flush(), first);
  release();
  await first;

  transport.request = async () => {throw new Error('delivery failed');};
  transport.events = Array.from({ length: 10_000 }, () => ({ event: 'full', time: '0' }));
  await transport.flush();
  assert.equal(transport.events.length, 9_000);
  transport.events = [{ event: 'final', time: '0' }];
  await transport.close();
  await transport.close();
  assert.deepEqual(transport.events, []);
  assert.equal(failures.length, 2);
});
