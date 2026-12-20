import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GoogleAuth } from 'google-auth-library';
import { GcpLogsTransport } from '../dist/containers/gcplogs.js';
import { parseGcpLogsConfig } from '../dist/containers/gcplogs-config.js';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { readLogBatch } from '../dist/containers/log-storage.js';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.METADATA_SERVER_DETECTION = 'none';
async function listen(t, handler) {
  const server = createServer((req, res) => {void (async () => {
    const chunks = [];
    for await (const chunk of req) {chunks.push(chunk);}
    await handler(req, res, Buffer.concat(chunks));
  })().catch(() => res.destroy());});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {server.closeAllConnections(); server.close();});
  return 'http://127.0.0.1:' + server.address().port;
}
async function fixture(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-gcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { id: '123456789012abcdef', name: 'web', path: '/bin/sh', args: ['-c', 'hello'], imageId: 'sha256:1234',
    imageReference: 'web:latest', createdAt: '2026-01-01T00:00:00.000Z', config: {}, hostConfig: { LogConfig: config },
    stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));}

test('Google Cloud logging validates driver options and requires a project', async (t) => {
  assert.deepEqual(parseGcpLogsConfig({ 'gcp-project': 'project', 'gcp-meta-zone': 'zone', 'gcp-log-cmd': 'true' }),
    { project: 'project', logCommand: true, instance: { zone: 'zone' } });
  assert.equal(parseLogConfig({ Type: 'gcplogs', Config: { 'gcp-project': 'project' } }).storageType, 'local');
  assert.throws(() => parseLogConfig({ Type: 'gcplogs', Config: { tag: 'name' } }), { statusCode: 400 });
  const container = await fixture(t);
  await assert.rejects(GcpLogsTransport.open({}, container, {}), /project is required/);
  await assert.rejects(GcpLogsTransport.open({ 'gcp-project': 'invalid/path/extra' }, container, {}), /Invalid Google Cloud project/);
});

test('Google Cloud logs explicit instance metadata and caches output', { timeout: 15000 }, async (t) => {
  const calls = [];
  const endpoint = await listen(t, (req, res, bytes) => {calls.push(JSON.parse(bytes)); res.writeHead(200).end('{}');});
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ url, data }) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!response.ok) {throw new Error('HTTP ' + response.status);}
    return {};
  } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const open = GcpLogsTransport.open.bind(GcpLogsTransport);
  GcpLogsTransport.open = (options, container, attrs) => open(options, container, attrs, endpoint);
  t.after(() => {GcpLogsTransport.open = open;});
  const config = { Type: 'gcplogs', Config: { 'gcp-project': 'my-project', 'gcp-meta-zone': 'zone-a',
    'gcp-meta-name': 'vm', 'gcp-meta-id': '123', 'gcp-log-cmd': 'true' } };
  const container = await fixture(t, config);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, { team: 'core' }, 'default', { container });
  try {await write(writer.stdout, 'hello\n'); await write(writer.stderr, 'problem\n');}
  finally {await writer.close();}
  assert.equal(calls[0].logName, 'projects/my-project/logs/ping');
  assert.equal(calls[0].entries[0].textPayload, 'ping');
  assert.equal(calls[1].logName, 'projects/my-project/logs/gcplogs-docker-driver');
  assert.deepEqual(calls[1].resource, { type: 'gce_instance', labels: { project_id: 'my-project', instance_id: '123', zone: 'zone-a' } });
  const payload = calls[1].entries[0].jsonPayload;
  assert.deepEqual(payload.instance, { zone: 'zone-a', name: 'vm', id: '123' });
  assert.equal(payload.container.name, '/web');
  assert.equal(payload.container.command, '/bin/sh -c hello');
  assert.deepEqual(payload.container.metadata, { team: 'core' });
  assert.equal(payload.message, 'hello');
  assert.equal(calls[1].entries[1].jsonPayload.message, 'problem');
  assert.equal((await readLogBatch(container, [1]))[0].content.toString(), 'hello\n');
});

test('Google Cloud discovers instance metadata and uses application default credentials', { timeout: 20000 }, async (t) => {
  const calls = [];
  const endpoint = await listen(t, (req, res, bytes) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path.startsWith('/computeMetadata/v1/')) {
      const values = { '/computeMetadata/v1/project/project-id': 'discovered-project',
        '/computeMetadata/v1/instance/zone': 'projects/123/zones/us-central1-a', '/computeMetadata/v1/instance/name': 'vm-name',
        '/computeMetadata/v1/instance/id': '1234567890123456789',
        '/computeMetadata/v1/instance/service-accounts/default/token': '{"access_token":"local-token","expires_in":3600,"token_type":"Bearer"}' };
      res.writeHead(values[path] === undefined ? 404 : 200, { 'Metadata-Flavor': 'Google' }).end(values[path] ?? 'not found');
    } else {
      calls.push({ headers: req.headers, data: JSON.parse(bytes) }); res.writeHead(200).end('{}');
    }
  });
  const keys = ['METADATA_SERVER_DETECTION', 'GCE_METADATA_HOST', 'GCE_METADATA_IP', 'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_GHA_CREDS_PATH', 'CLOUDSDK_CONFIG'];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {for (const key of keys) {if (old[key] === undefined) {delete process.env[key];} else {process.env[key] = old[key];}}});
  const container = await fixture(t);
  process.env.METADATA_SERVER_DETECTION = 'assume-present';
  process.env.GCE_METADATA_HOST = new URL(endpoint).host;
  delete process.env.GCE_METADATA_IP; delete process.env.GOOGLE_APPLICATION_CREDENTIALS; delete process.env.GOOGLE_GHA_CREDS_PATH;
  process.env.CLOUDSDK_CONFIG = join(container.stdoutPath, '..', 'empty-config');
  const transport = await GcpLogsTransport.open({ 'gcp-project': 'override', 'gcp-meta-name': 'ignored' }, container, {}, endpoint);
  transport.send(1, Buffer.from('hello\n'), Date.now());
  await transport.close();
  assert.equal(calls[0].headers.authorization, 'Bearer local-token');
  assert.equal(calls[1].data.logName, 'projects/override/logs/gcplogs-docker-driver');
  assert.equal(calls[1].data.resource.labels.zone, 'us-central1-a');
  assert.equal(calls[1].data.resource.labels.instance_id, '1234567890123456789');
  assert.equal(calls[1].data.entries[0].jsonPayload.instance.name, 'vm-name');
});

test('Google Cloud retries transient writes and flushes full batches', { timeout: 10000 }, async (t) => {
  const calls = [];
  const endpoint = await listen(t, (req, res, bytes) => {
    const data = JSON.parse(bytes); calls.push(data);
    if (data.logName.endsWith('/gcplogs-docker-driver') && calls.length === 2) {res.writeHead(503).end();}
    else {res.writeHead(200).end('{}');}
  });
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ url, data }) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!response.ok) {throw Object.assign(new Error('HTTP ' + response.status), { response: { status: response.status } });}
    return {};
  } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const container = await fixture(t);
  const transport = await GcpLogsTransport.open({ 'gcp-project': 'project' }, container, {}, endpoint);
  for (let i = 0; i < 1000; i++) {transport.send(1, Buffer.from('line ' + i + '\n'), Date.now());}
  await transport.close();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].resource, { type: 'project', labels: { project_id: 'project' } });
  assert.deepEqual(calls[1], calls[2]);
  assert.equal(calls[2].entries.length, 1000);
});

test('Google Cloud reports authentication failures during startup', async (t) => {
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async () => {
    throw Object.assign(new Error('denied'), { response: { status: 403 } });
  } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const container = await fixture(t);
  await assert.rejects(GcpLogsTransport.open({ 'gcp-project': 'project' }, container, {}), /Unable to connect or authenticate/);
});

test('Google Cloud supports each resource parent type', async (t) => {
  const resources = [];
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ data }) => {resources.push(data.resource); return {}; } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const container = await fixture(t);
  for (const [parent, type, label, id] of [
    ['folders/folder-id', 'folder', 'folder_id', 'folder-id'],
    ['billingAccounts/account-id', 'billing_account', 'account_id', 'account-id'],
    ['organizations/org-id', 'organization', 'organization_id', 'org-id'],
  ]) {
    const transport = await GcpLogsTransport.open({ 'gcp-project': parent }, container, {});
    await transport.close();
    assert.deepEqual(resources.at(-1), { type, labels: { [label]: id } });
  }
});

test('Google Cloud reports exhausted delivery retries and stops after close', async (t) => {
  let writes = 0;
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ data }) => {
    if (data.logName.endsWith('/gcplogs-docker-driver')) {
      writes++;
      throw Object.assign(new Error('rate limited'), { response: { status: 429 } });
    }
    return {};
  } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const container = await fixture(t);
  const transport = await GcpLogsTransport.open({ 'gcp-project': 'project' }, container, {});
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  transport.send(1, Buffer.from('hello'), Date.now());
  await transport.close();
  await transport.close();
  assert.equal(writes, 3);
  assert.equal(logged.length, 1);
  assert.match(logged[0][0], /Google Cloud log delivery failed/);
  assert.throws(() => transport.send(1, Buffer.from('late'), Date.now()), /stopped/);
});

test('Google Cloud bounds its buffer and splits oversized batches', { timeout: 10000 }, async (t) => {
  let release;
  const original = GoogleAuth.prototype.getClient;
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ data }) => {
    if (data.logName.endsWith('/gcplogs-docker-driver') && !release) {
      return new Promise((resolve) => {release = resolve;});
    }
    return {};
  } });
  t.after(() => {GoogleAuth.prototype.getClient = original;});
  const container = await fixture(t);
  const transport = await GcpLogsTransport.open({ 'gcp-project': 'project' }, container, {});
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  for (let index = 0; index < 12000; index++) {transport.send(1, Buffer.from('line'), index);}
  assert.equal(logged.length, 1);
  assert.match(logged[0][0], /buffer is full/);
  release({});
  await transport.close();

  const batches = [];
  GoogleAuth.prototype.getClient = async () => ({ request: async ({ data }) => {
    if (data.logName.endsWith('/gcplogs-docker-driver')) {batches.push(data.entries);}
    return {};
  } });
  const split = await GcpLogsTransport.open({ 'gcp-project': 'project' }, container, {});
  const oversizedLine = Buffer.from('x'.repeat(5 * 1024 * 1024));
  split.send(1, oversizedLine, 1);
  split.send(1, oversizedLine, 2);
  await split.close();
  assert.deepEqual(batches.map((batch) => batch.length), [1, 1]);
});
