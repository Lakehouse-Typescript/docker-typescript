import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';

test('restarts after a crashed listener and preserves occupied paths', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-stale-'));
  const path = join(root, 'engine.sock');
  const child = spawn(process.execPath, ['-e',
    "require('node:net').createServer().listen(process.argv[1], () => process.stdout.write('ready'))", path],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let engine;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await engine?.close();
    await rm(root, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  const config = { ...defaultEngineConfig(), host: 'unix://' + path, dataRoot: join(root, 'data') };
  engine = await startEngine(config);
  await assert.rejects(startEngine({ ...config, dataRoot: join(root, 'other') }), { code: 'EADDRINUSE' });
  await engine.close();
  engine = undefined;
  await writeFile(path, 'keep this file');
  await assert.rejects(startEngine(config), { code: 'EADDRINUSE' });
  assert.equal(await readFile(path, 'utf8'), 'keep this file');
});
