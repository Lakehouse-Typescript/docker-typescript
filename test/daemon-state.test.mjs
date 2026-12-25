import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { openEngineState } from '../dist/daemon/state.js';

const execute = promisify(execFile);
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const stateModule = new URL('../dist/daemon/state.js', import.meta.url).href;

async function concurrentStarts(root) {
  const script = 'import {openEngineState} from ' + JSON.stringify(stateModule)
    + '; console.log((await openEngineState(process.argv[1])).id)';
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    execute(process.execPath, ['--input-type=module', '-e', script, root])));
  return results.map(({ stdout }) => stdout.trim());
}

test('Concurrent daemon starts share one persisted identity, including after recovery', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'engine-id');
  const ids = await concurrentStarts(root);
  const saved = (await readFile(path, 'utf8')).trim();
  assert.match(saved, UUID);
  assert.deepEqual([...new Set(ids)], [saved]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writeFile(path, 'incomplete identity');
  const repaired = await concurrentStarts(root);
  const recovered = (await readFile(path, 'utf8')).trim();
  assert.notEqual(recovered, saved);
  assert.deepEqual([...new Set(repaired)], [recovered]);
  assert.deepEqual(await readdir(root), ['engine-id']);
  assert.deepEqual(await openEngineState(root), { id: recovered, dataRoot: root });
});

test('Interrupted identity repair resumes from its staged replacement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-state-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'engine-id'), 'invalid');
  await writeFile(join(root, '.engine-id-repair'), 'a'.repeat(64) + '\n', { mode: 0o600 });
  assert.equal((await openEngineState(root)).id, 'a'.repeat(64));
  assert.deepEqual(await readdir(root), ['engine-id']);
  await rm(join(root, 'engine-id'));
  await writeFile(join(root, '.engine-id-repair'), 'invalid');
  await writeFile(join(root, 'engine-id'), 'invalid');
  assert.match((await openEngineState(root)).id, UUID);
  assert.deepEqual(await readdir(root), ['engine-id']);
});
