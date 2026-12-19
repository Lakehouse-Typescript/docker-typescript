import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { buildImage } from '../dist/images/build.js';
import { ImageStore } from '../dist/images/store.js';

test('Failed build commands report output and release intermediate resources', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nRUN echo failed\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const options = { dockerfile: 'Dockerfile', tags: [], quiet: false, buildArgs: {}, labels: {}, pull: false,
    noCache: true, forceRemoveIntermediateContainers: true };
  for (const failure of ['exit', 'start', 'cancel']) {
    const calls = [];
    const progress = [];
    const controller = new AbortController();
    const containers = {
      async create(config) {
        calls.push('create');
        assert.ok(await images.find(config.Image));
        if (failure === 'cancel') {controller.abort();}
        return { Id: 'runner' };
      },
      async start() {calls.push('start'); if (failure === 'start') {throw new Error('start failed');}},
      async wait() {calls.push('wait'); return { StatusCode: 42 };},
      async logs() {calls.push('logs'); return Buffer.from('command output\n');},
      async kill() {calls.push('kill');},
      async remove(id, force, volumes) {calls.push('remove'); assert.deepEqual([id, force, volumes], ['runner', true, true]);},
    };
    const expected = failure === 'exit' ? /exit code 42/ : failure === 'start' ? /start failed/ : /aborted/;
    await assert.rejects(buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
      ...options, signal: controller.signal, onProgress(event) {progress.push(event);},
    }), expected);
    assert.equal(calls.at(-1), 'remove');
    assert.equal((await images.list()).length, 0);
    if (failure === 'exit') {
      assert.deepEqual(calls, ['create', 'start', 'wait', 'logs', 'kill', 'wait', 'remove']);
      assert.ok(progress.some((event) => event.stream === 'command output\n'));
    }
    if (failure === 'start') {assert.deepEqual(calls, ['create', 'start', 'kill', 'remove']);}
    if (failure === 'cancel') {assert.deepEqual(calls, ['create', 'remove']);}
  }
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-context-')), []);
});
