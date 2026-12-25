import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRuntimeState } from '../dist/containers/runtime-state.js';

test('The state files of runc tell running, created and stopped containers apart', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-runtime-state-'));
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(async () => {child.kill('SIGKILL'); await rm(root, { recursive: true, force: true });});
  await once(child, 'spawn');
  const start = Number((await readFile(`/proc/${child.pid}/stat`, 'utf8')).split(') ')[1].split(' ')[19]);
  const save = (state) => writeFile(join(root, 'id', 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));

  // Without readable files, the caller has to ask the runtime.
  assert.equal(await readRuntimeState(root, 'id'), undefined);
  await mkdir(join(root, 'id'));
  for (const state of ['{', 'null', {}, { init_process_pid: 0, init_process_start: 0 }, { init_process_pid: child.pid }]) {
    await save(state);
    assert.equal(await readRuntimeState(root, 'id'), undefined, JSON.stringify(state));
  }
  await save({ init_process_pid: child.pid, init_process_start: start });
  assert.deepEqual(await readRuntimeState(root, 'id'), { status: 'running', pid: child.pid });
  await writeFile(join(root, 'id', 'exec.fifo'), '');
  assert.deepEqual(await readRuntimeState(root, 'id'), { status: 'created', pid: child.pid });
  await rm(join(root, 'id', 'exec.fifo'));
  // The PID belongs to a later process now.
  await save({ init_process_pid: child.pid, init_process_start: start - 1 });
  assert.deepEqual(await readRuntimeState(root, 'id'), { status: 'stopped', pid: 0 });
  await save({ init_process_pid: child.pid, init_process_start: start });
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.deepEqual(await readRuntimeState(root, 'id'), { status: 'stopped', pid: 0 });
});
