import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generate } from 'selfsigned';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { ContainerdSnapshotter } from '../dist/containers/containerd-snapshotter.js';

async function temporaryRoot() {
  return mkdtemp(join(tmpdir(), 'docker-ts-startup-'));
}

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, credentials, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port, path: '/_ping', method: 'GET', ...credentials, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end();
  });
}

function upgrade(port, credentials, origin, path = '/') {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port, path, ...credentials, headers: {
      connection: 'Upgrade', upgrade: 'websocket', origin,
    } });
    req.once('response', (res) => {res.resume(); resolve(res.statusCode);});
    req.once('upgrade', (res, socket) => {socket.destroy(); resolve(res.statusCode);});
    req.once('error', reject);
    req.end();
  });
}

test('Daemon rejects incompatible listener settings and preserves a running socket', { timeout: 30000 }, async (t) => {
  const root = await temporaryRoot();
  let first;
  t.after(async () => {await first?.close(); await rm(root, { recursive: true, force: true });});
  const config = { ...defaultEngineConfig(), dataRoot: join(root, 'data'), host: 'unix://' + join(root, 'engine.sock') };
  const tls = { caCertPath: 'missing-ca', certPath: 'missing-cert', keyPath: 'missing-key' };
  await assert.rejects(startEngine({ ...config, host: 'tcp://127.0.0.1:2376' }), /require mutual TLS/);
  await assert.rejects(startEngine({ ...config, tls }), /require a TCP listener/);
  first = await startEngine(config);
  await assert.rejects(startEngine({ ...config, dataRoot: join(root, 'other-data') }), { code: 'EADDRINUSE' });
  assert.equal(first.server.listening, true);
  await Promise.all([first.close(), first.close()]);
  const restarted = await startEngine(config);
  await restarted.close();
});

test('Mutual TLS listener accepts same-origin requests and closes cleanly', { timeout: 30000 }, async (t) => {
  const root = await temporaryRoot();
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const certificate = await generate([{ name: 'commonName', value: 'localhost' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', digitalSignature: true, keyCertSign: true },
      { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
    ],
  });
  const caCertPath = join(root, 'ca.pem');
  const certPath = join(root, 'cert.pem');
  const keyPath = join(root, 'key.pem');
  await Promise.all([writeFile(caCertPath, certificate.cert), writeFile(certPath, certificate.cert),
    writeFile(keyPath, certificate.private, { mode: 0o600 })]);
  const port = await availablePort();
  engine = await startEngine({ ...defaultEngineConfig(), host: 'tcp://127.0.0.1:' + port,
    dataRoot: join(root, 'data'), tls: { caCertPath, certPath, keyPath } });
  const credentials = { ca: await readFile(caCertPath), cert: await readFile(certPath), key: await readFile(keyPath) };
  assert.deepEqual(await request(port, credentials), { status: 200, body: 'OK' });
  assert.equal((await request(port, credentials, { origin: 'https://127.0.0.1:' + port })).status, 200);
  assert.equal((await request(port, credentials, { origin: 'https://example.test' })).status, 403);
  assert.equal((await request(port, credentials, { origin: 'null' })).status, 403);
  assert.equal(await upgrade(port, credentials, 'https://example.test'), 403);
  assert.equal(await upgrade(port, credentials, 'https://['), 403);
  assert.equal(await upgrade(port, credentials, 'https://127.0.0.1:' + port, '/unknown'), 404);
  await assert.rejects(startEngine({ ...defaultEngineConfig(), host: 'tcp://127.0.0.1:' + port,
    dataRoot: join(root, 'collision'), tls: { caCertPath, certPath, keyPath } }), { code: 'EADDRINUSE' });
  await assert.rejects(request(port, { ca: credentials.ca }));
});

test('Containerd snapshotter startup prunes persisted state and shuts down after prune failures', { timeout: 30000 }, async (t) => {
  const root = await temporaryRoot();
  let engine;
  const calls = [];
  let failPrune = false;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  t.mock.method(ContainerdSnapshotter.prototype, 'initialize', async () => {calls.push('initialize');});
  t.mock.method(ContainerdSnapshotter.prototype, 'pruneContainers', async (ids) => {
    calls.push(['pruneContainers', [...ids]]);
  });
  t.mock.method(ContainerdSnapshotter.prototype, 'prune', async () => {
    calls.push('prune');
    if (failPrune) {throw new Error('snapshot cleanup failed');}
  });

  const config = { ...defaultEngineConfig(), host: 'unix://' + join(root, 'engine.sock'),
    dataRoot: join(root, 'data'), containerd: { address: join(root, 'containerd.sock') } };
  engine = await startEngine(config);
  assert.deepEqual(calls, ['initialize', ['pruneContainers', []], 'prune']);
  await engine.close();
  engine = undefined;

  failPrune = true;
  await assert.rejects(startEngine({ ...config, host: 'unix://' + join(root, 'failed.sock'),
    dataRoot: join(root, 'failed-data') }), /snapshot cleanup failed/);
  assert.deepEqual(calls, ['initialize', ['pruneContainers', []], 'prune',
    'initialize', ['pruneContainers', []], 'prune']);
});
