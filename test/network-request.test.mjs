import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerNetworkRequest, clearNetworkRequest, networkRequestHook } from '../dist/containers/network-request.js';

/** Runs the hook as the OCI runtime does and returns its exit code and error output. */
function runHook(requestPath) {
  const hook = networkRequestHook(requestPath, process.env.PATH);
  let child;
  const ended = new Promise((resolve) => {
    child = execFile(hook.path, hook.args.slice(1), { env: { PATH: process.env.PATH } }, (error, _stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }));
  });
  return { pid: child.pid, ended };
}

test('A starting container waits until the daemon has set up its network', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-request-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const requestPath = join(root, "it's a $request");

  const hook = runHook(requestPath);
  const order = [];
  void hook.ended.then(() => order.push('started'));
  await answerNetworkRequest(requestPath, async (pid) => {
    assert.equal(pid, hook.pid);
    await new Promise((resolve) => setTimeout(resolve, 60));
    order.push('configured');
  }, new AbortController().signal);
  assert.deepEqual(await hook.ended, { code: 0, stderr: '' });
  assert.deepEqual(order, ['configured', 'started']);

  await writeFile(requestPath + '.tmp', '');
  await clearNetworkRequest(requestPath);
  assert.deepEqual(await readdir(root), [], 'the next start finds no old request');

  const refused = runHook(requestPath);
  await answerNetworkRequest(requestPath, async () => {throw new Error('no such bridge');}, new AbortController().signal);
  assert.deepEqual(await refused.ended, { code: 1, stderr: 'network hook: no such bridge\n' });
});

test('The daemon stops waiting for a container that has ended', async () => {
  const controller = new AbortController();
  const waiting = answerNetworkRequest('/nonexistent/request', async () => assert.fail('nothing asked for a network'), controller.signal);
  controller.abort();
  await waiting;
});
