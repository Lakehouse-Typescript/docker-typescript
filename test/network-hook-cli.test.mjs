import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const hook = fileURLToPath(new URL('../dist/containers/network-hook.js', import.meta.url));

test('The network hook reads its state and reports startup errors to the runtime', async (t) => {
  const bundle = await mkdtemp(join(tmpdir(), 'docker-ts-hook-cli-'));
  t.after(() => rm(bundle, { recursive: true, force: true }));
  const run = (input) => spawnSync(process.execPath, [hook], { input, encoding: 'utf8', timeout: 5000 });
  const state = JSON.stringify({ id: 'container', pid: process.pid, bundle });
  await writeFile(join(bundle, 'network-plan.json'), JSON.stringify({ mode: 'host' }));
  const configured = run(state);
  assert.equal(configured.status, 0);
  assert.equal(configured.stderr, '');
  const invalid = run('{');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /network hook:/);
  await rm(join(bundle, 'network-plan.json'));
  const missing = run(state);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /network hook:.*network-plan\.json/);
});
