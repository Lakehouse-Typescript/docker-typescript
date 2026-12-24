import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

function call(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/v1.57' + path,
      headers: body ? { 'content-type': 'application/x-tar', 'content-length': body.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, events: Buffer.concat(chunks).toString().trim().split('\n').map(JSON.parse) }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('Image pull, push and build report failures after streaming progress', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-progress-'));
  const registry = createServer((req, res) => {
    res.writeHead(req.method === 'GET' ? 404 : 503).end();
  });
  let engine;
  t.after(async () => {
    await engine?.close();
    registry.closeAllConnections();
    await new Promise((resolve) => registry.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const host = '127.0.0.1:' + registry.address().port;
  const dataRoot = join(root, 'data');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'message'), 'hello');
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: nativeBuildArchitecture() },
    config: {}, tags: [host + '/example:latest'], history: [], createdBy: 'fixture' });
  const socketPath = join(root, 'engine.sock');
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot, insecureRegistries: [host] });
  const pull = await call(socketPath, '/images/create?fromImage=' + encodeURIComponent(host + '/missing:latest'));
  assert.equal(pull.status, 200);
  assert.match(pull.events[0].status, /Pulling from/);
  assert.ok(pull.events.at(-1).errorDetail.code >= 400);
  assert.equal(pull.events.at(-1).error, pull.events.at(-1).errorDetail.message);

  const push = await call(socketPath, '/images/' + encodeURIComponent(host + '/example') + '/push?tag=latest');
  assert.equal(push.status, 200);
  assert.match(push.events[0].status, /push refers/);
  assert.ok(push.events.at(-1).errorDetail.code >= 400);

  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY missing /value\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', context, '.']);
  const build = await call(socketPath, '/build', archive);
  assert.equal(build.status, 200);
  assert.ok(build.events.some(({ stream }) => stream?.includes('Step ')));
  assert.deepEqual(build.events.at(-1).errorDetail, { message: build.events.at(-1).error });
});
