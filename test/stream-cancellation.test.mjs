import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

function descriptor(bytes, mediaType) {
  return { mediaType, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

async function waitFor(check, description) {
  const deadline = Date.now() + 15000;
  while (!(await check())) {
    if (Date.now() >= deadline) {throw new Error('Timed out waiting for ' + description);}
    await delay(20);
  }
}

function openRequest(socketPath, path) {
  const req = request({ socketPath, method: 'POST', path }, (res) => {
    res.on('error', () => undefined);
    res.resume();
  });
  req.on('error', () => undefined);
  req.end();
  return req;
}

test('Disconnected clients cancel remote builds and incomplete image pulls', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cancel-'));
  const dataRoot = join(root, 'data');
  const layer = Buffer.alloc(65536, 42);
  const layerDescriptor = descriptor(layer, 'application/vnd.oci.image.layer.v1.tar');
  const config = Buffer.from(JSON.stringify({
    os: 'linux', architecture: nativeBuildArchitecture(),
    rootfs: { type: 'layers', diff_ids: [layerDescriptor.digest] },
  }));
  const configDescriptor = descriptor(config, 'application/vnd.oci.image.config.v1+json');
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: configDescriptor, layers: [layerDescriptor],
  }));
  const opened = new Set();
  const closed = new Set();
  const remote = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/context.tar' || path === '/v2/demo/blobs/' + layerDescriptor.digest) {
      const kind = path === '/context.tar' ? 'build' : 'pull';
      opened.add(kind);
      res.once('close', () => closed.add(kind));
      res.writeHead(200, { 'content-type': kind === 'build' ? 'application/x-tar' : 'application/octet-stream' });
      res.write(Buffer.alloc(1024, 42));
    } else if (path === '/v2/demo/manifests/latest') {
      res.writeHead(200, { 'content-type': 'application/vnd.oci.image.manifest.v1+json' }).end(manifest);
    } else if (path === '/v2/demo/blobs/' + configDescriptor.digest) {
      res.writeHead(200).end(config);
    } else {
      res.writeHead(404).end();
    }
  });
  let engine;
  t.after(async () => {
    remote.closeAllConnections();
    await engine?.close();
    await new Promise((resolve) => remote.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const host = '127.0.0.1:' + remote.address().port;
  const socketPath = join(root, 'engine.sock');
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot, insecureRegistries: [host] });

  const build = openRequest(socketPath, '/v1.57/build?remote=' + encodeURIComponent('http://' + host + '/context.tar'));
  await waitFor(() => opened.has('build'), 'the remote build download');
  build.destroy();
  await waitFor(() => closed.has('build'), 'the remote build connection to close');
  await waitFor(async () => !(await readdir(dataRoot)).some((name) => name.startsWith('.remote-build-')), 'the remote build directory to be removed');

  const pull = openRequest(socketPath, '/v1.57/images/create?fromImage=' + encodeURIComponent(host + '/demo:latest'));
  await waitFor(() => opened.has('pull'), 'the image layer download');
  await waitFor(async () => (await readdir(dataRoot, { recursive: true })).some((name) => name.includes('.tmp-')), 'the partial layer file');
  pull.destroy();
  await waitFor(() => closed.has('pull'), 'the image layer connection to close');
  await waitFor(async () => !(await readdir(dataRoot, { recursive: true })).some((name) => name.includes('.tmp-')), 'the partial layer file to be removed');
  const images = new ImageStore(dataRoot);
  assert.deepEqual(await images.list(), []);
  assert.equal(await images.hasBlob(layerDescriptor.digest), false);
});

test('A disconnected image push cancels its upload and a later push can finish', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-push-cancel-'));
  const dataRoot = join(root, 'data');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'value'), 'image data');
  let stall = true;
  let opened = false;
  let closed = false;
  const remote = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'HEAD') {res.writeHead(404).end(); return;}
    if (req.method === 'POST') {res.writeHead(202, { location: '/upload' }).end(); return;}
    if (req.method !== 'PUT') {res.writeHead(404).end(); return;}
    const hash = createHash('sha256');
    req.on('data', (chunk) => hash.update(chunk));
    req.on('end', () => {
      const digest = 'sha256:' + hash.digest('hex');
      if (stall && url.pathname === '/upload') {
        opened = true;
        res.once('close', () => {closed = true;});
        return;
      }
      if (url.pathname === '/upload') {assert.equal(url.searchParams.get('digest'), digest);}
      res.writeHead(201, { 'docker-content-digest': digest }).end();
    });
  });
  let engine;
  t.after(async () => {
    remote.closeAllConnections();
    await engine?.close();
    await new Promise((resolve) => remote.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const host = '127.0.0.1:' + remote.address().port;
  const image = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: nativeBuildArchitecture() }, config: {},
    tags: [host + '/demo:latest'], history: [], createdBy: 'fixture' });
  const socketPath = join(root, 'engine.sock');
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot, insecureRegistries: [host] });
  const path = '/v1.57/images/' + encodeURIComponent(host + '/demo') + '/push?tag=latest';
  const push = openRequest(socketPath, path);
  await waitFor(() => opened, 'the image upload');
  push.destroy();
  await waitFor(() => closed, 'the image upload connection to close');
  stall = false;
  const events = await new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString().trim().split('\n').map(JSON.parse)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(events.at(-1).status, 'Pushed');
  assert.ok(events.every((event) => !event.error));
  assert.equal((await images.find(host + '/demo:latest')).id, image.id);
});
