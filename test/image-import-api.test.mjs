import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';

function call(socketPath, query, body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/v1.57/images/create?' + query }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('Image create imports streamed and remote archives through the API', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-import-api-'));
  const filesystem = join(root, 'filesystem');
  await mkdir(filesystem);
  await writeFile(join(filesystem, 'hello'), 'hello\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', filesystem, '.']);
  const server = createServer((req, res) => req.url === '/archive' ? res.end(archive) : res.writeHead(404).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socketPath = join(root, 'engine.sock');
  let engine;
  t.after(async () => {
    await engine?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  const query = new URLSearchParams({ fromSrc: '-', repo: 'example', tag: 'stream', message: 'from stream', platform: 'linux/amd64' });
  query.append('changes', 'ENV APP=hello');
  const streamed = await call(socketPath, query, archive);
  assert.equal(streamed.status, 200);
  assert.equal(streamed.body.status, 'Import complete');
  assert.match(streamed.body.id, /^sha256:[a-f0-9]{64}$/);
  const remote = new URLSearchParams({ fromSrc: 'http://127.0.0.1:' + server.address().port + '/archive', repo: 'example', tag: 'remote' });
  assert.equal((await call(socketPath, remote)).status, 200);
  remote.set('fromSrc', 'http://127.0.0.1:' + server.address().port + '/missing');
  assert.equal((await call(socketPath, remote)).status, 404);
  for (const query of ['', 'fromSrc=', 'fromImage=example&fromSrc=-', 'fromImage=example&repo=other']) {
    assert.equal((await call(socketPath, query)).status, 400);
  }
});
