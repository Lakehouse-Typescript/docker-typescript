import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultEngineConfig, startEngine } from '../dist/index.js';

const run = promisify(execFile);
test('Docker CLI runs a container with Splunk logging and reads its cached logs', {
  skip: process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST !== '1', timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-integration-'));
  const requests = [];
  const server = createServer((req, res) => {void (async () => {
    const chunks = [];
    for await (const chunk of req) {chunks.push(chunk);}
    requests.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200).end('{}');
  })().catch(() => res.destroy());});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let engine;
  try {
    const host = 'unix://' + join(root, 'engine.sock');
    engine = await startEngine({ ...defaultEngineConfig(), host, dataRoot: join(root, 'data') });
    const docker = (...args) => run('docker', ['--host', host, ...args], { timeout: 45000 });
    const image = join(root, 'image');
    await mkdir(image);
    await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(image, 'busybox'));
    await run('tar', ['-cf', join(root, 'image.tar'), '-C', image, '.']);
    await docker('import', join(root, 'image.tar'), 'log-test:latest');
    const result = await docker('run', '--name', 'logged', '--network', 'none', '--log-driver', 'splunk',
      '--log-opt', 'splunk-url=http://127.0.0.1:' + server.address().port, '--log-opt', 'splunk-token=test-token',
      'log-test', '/busybox', 'sh', '-c', 'echo hello; echo problem >&2');
    assert.equal(result.stdout, 'hello\n');
    assert.equal(result.stderr, 'problem\n');
    const logs = await docker('logs', 'logged');
    assert.equal(logs.stdout, 'hello\n');
    assert.equal(logs.stderr, 'problem\n');
    assert.deepEqual(requests.map((request) => request.method), ['OPTIONS', 'POST']);
    assert.equal(requests[1].headers.authorization, 'Splunk test-token');
    assert.match(requests[1].body, /"line":"hello"/);
    assert.match(requests[1].body, /"line":"problem"/);
  } finally {
    if (engine) {await engine.close();}
    server.closeAllConnections(); server.close();
    await rm(root, { recursive: true, force: true });
  }
});
