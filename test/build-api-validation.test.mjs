import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';

function call(socketPath, query, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/v1.57/build?' + new URLSearchParams(query),
      headers: { ...headers, ...(body ? { 'content-length': body.length, 'content-type': 'application/x-tar' } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('Build API validates image output and resource options before reading context', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-api-'));
  const socketPath = join(root, 'engine.sock');
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot: join(root, 'data') });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});
  const output = (attrs) => JSON.stringify([{ Type: 'moby', Attrs: attrs }]);
  for (const [query, status] of [
    [{ version: '3' }, 400],
    [{ version: '2', outputs: '{' }, 400],
    [{ version: '2', outputs: '{}' }, 400],
    [{ version: '2', outputs: '[]' }, 400],
    [{ version: '2', outputs: '[null]' }, 501],
    [{ version: '2', outputs: output({ type: 'tar' }) }, 501],
    [{ version: '2', outputs: output({ unexpected: 'value' }) }, 501],
    [{ version: '2', outputs: output({ name: 1 }) }, 400],
    [{ version: '2', outputs: output({ name: ' , ' }) }, 400],
    [{ version: '2', outputs: output({ push: 'true' }) }, 400],
    ...['unpack', 'push', 'push-by-digest', 'name-canonical', 'registry.insecure'].map((key) =>
      [{ version: '2', outputs: output({ [key]: 'invalid' }) }, 400]),
    [{ session: '' }, 400],
    [{ buildargs: '[]' }, 400],
    [{ buildargs: 'null' }, 400],
    [{ labels: '{"key":null}' }, 400],
    [{ cachefrom: '[""]' }, 400],
    [{ cachefrom: '[1]' }, 400],
    [{ memory: '-1' }, 400],
    [{ cpuquota: '-2' }, 400],
    [{ shmsize: '9007199254740992' }, 400],
    [{ cpushares: 'bad' }, 400],
    [{ ulimits: '{' }, 400],
    [{ ulimits: '{}' }, 400],
    [{ ulimits: '[null]' }, 400],
    [{ ulimits: '[{"Name":"unknown","Soft":1,"Hard":2}]' }, 400],
    [{ ulimits: '[{"Name":"nofile","Soft":3,"Hard":2}]' }, 400],
    [{ ulimits: '[{"Name":"nofile","Soft":-2,"Hard":2}]' }, 400],
  ]) {
    const response = await call(socketPath, query);
    assert.equal(response.status, status, JSON.stringify(query) + ' ' + response.body);
  }
  assert.equal((await call(socketPath, {}, undefined, { 'x-registry-config': 'invalid' })).status, 400);
  assert.equal((await call(socketPath, {}, undefined, { 'x-registry-config': Buffer.from('[]').toString('base64') })).status, 400);
  assert.equal((await call(socketPath, {}, undefined, { 'x-registry-config': Buffer.from('null').toString('base64') })).status, 400);
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nLABEL example=ready\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', context, '.']);
  const built = await call(socketPath, { version: '2', outputs: output({ type: 'image', name: 'example:local',
    unpack: 'true', push: 'false', 'name-canonical': 'true', 'registry.insecure': 'false' }),
    buildargs: '{"unused":null}', labels: '{"release":"stable"}', cachefrom: 'null', memory: '0', shmsize: '0', q: '1',
    ulimits: '[{"Name":"nofile","Soft":1024,"Hard":2048}]' }, archive);
  assert.equal(built.status, 200, built.body);
  // The CLI prints the output of a quiet build as the result of the command.
  const quiet = built.body.trim().split('\n').map(JSON.parse);
  assert.match(quiet[0].stream, /^sha256:[a-f0-9]{64}\n$/);
  assert.deepEqual(quiet, [{ stream: quiet[0].stream }, { aux: { ID: quiet[0].stream.trim() } }]);

  const tagged = await call(socketPath, { t: 'example', nocache: '1' }, archive);
  assert.deepEqual(tagged.body.trim().split('\n').map((line) => JSON.parse(line).stream).filter(Boolean).map((line) => line.replace(/[a-f0-9]{12}/, 'ID')),
    ['Step 1/2 : FROM scratch\n', ' ---> \n', 'Step 2/2 : LABEL example=ready\n', 'Successfully built ID\n', 'Successfully tagged example:latest\n']);

  const configured = await call(socketPath, { version: '2' }, archive, {
    'x-registry-config': Buffer.from(JSON.stringify({ 'registry.example.test': { auth: 'fixture' } })).toString('base64'),
  });
  assert.equal(configured.status, 200, configured.body);
  assert.match(configured.body, /Successfully built/);
});
