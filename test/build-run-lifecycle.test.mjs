import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { buildImage } from '../dist/images/build.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';
import { buildContainers } from './fixtures/build-containers.mjs';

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
    const progress = [];
    const controller = new AbortController();
    const containers = buildContainers(() => {
      if (failure === 'start') {throw new Error('start failed');}
      return { code: 42, stdout: 'command output\n', stderr: 'command failed\n' };
    });
    const create = containers.create;
    containers.create = async (...request) => {
      const created = await create(...request);
      if (failure === 'cancel') {controller.abort();}
      return created;
    };
    const { calls } = containers;
    const expected = failure === 'exit' ? /returned a non-zero code: 42/ : failure === 'start' ? /start failed/ : /aborted/;
    await assert.rejects(buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
      ...options, signal: controller.signal, onProgress(event) {progress.push(event);},
    }), (error) => {
      assert.match(String(error), expected);
      assert.equal(error.exitCode, failure === 'exit' ? 42 : undefined);
      return true;
    });
    assert.equal(calls.at(-1), 'remove');
    assert.deepEqual(containers.removals, [{ force: true, volumes: true }]);
    assert.equal((await images.list()).length, 0);
    if (failure === 'exit') {
      assert.deepEqual(calls, ['create', 'start', 'logs', 'wait', 'kill', 'wait', 'remove']);
      assert.deepEqual(progress.map((event) => event.stream.replace(/ in [0-9a-f]{12}\n/, ' in ID\n')), ['Step 1/2 : FROM scratch\n', ' ---> \n',
        'Step 2/2 : RUN echo failed\n', ' ---> Running in ID\n', 'command output\n', '\u001B[91mcommand failed\n\u001B[0m']);
      // Even a quiet build has to show why it failed.
      const quiet = [];
      await assert.rejects(buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
        ...options, quiet: true, onProgress(event) {quiet.push(event.stream);},
      }), expected);
      assert.deepEqual(quiet, ['command output\n', '\u001B[91mcommand failed\n\u001B[0m']);
    }
    if (failure === 'start') {assert.deepEqual(calls, ['create', 'start', 'kill', 'remove']);}
    if (failure === 'cancel') {assert.deepEqual(calls, ['create', 'remove']);}
  }
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-context-')), []);
});

test('RUN restores files supplied by the original image after container execution', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-run-restore-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const baseRoot = join(root, 'base');
  await mkdir(join(baseRoot, 'etc'), { recursive: true });
  await writeFile(join(baseRoot, 'etc', 'hosts'), 'original host mapping\n');
  await saveFilesystemImage(images, { rootfsPath: baseRoot, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['runtime-path-base:latest'], history: [], createdBy: 'runtime path base' });
  // The runtime puts its own file there while a container runs.
  const containers = buildContainers(async ({ rootfs }) => {
    await writeFile(join(rootfs, 'etc', 'hosts'), 'runner host mapping\n');
  });
  const image = await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM runtime-path-base\nRUN true\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, noCache: true, forceRemoveIntermediateContainers: true,
    onProgress() {},
  });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'etc', 'hosts'), 'utf8'), 'original host mapping\n');
});

test('Build resource limits apply to every RUN container', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-ulimits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const limits = [{ Name: 'nofile', Soft: 1024, Hard: 2048 }];
  const containers = buildContainers();
  const image = await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nRUN true\nRUN echo done\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, noCache: true,
    runHostConfig: { Ulimits: limits }, onProgress() {},
  });
  assert.ok(image.id);
  assert.equal(containers.requests.length, 2);
  for (const config of containers.requests) assert.deepEqual(config.HostConfig.Ulimits, limits);
  assert.equal(image.config?.Ulimits, undefined);
});

test('RUN completes when an optional SSH cleanup reports an error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-ssh-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const containers = buildContainers();
  const buildSession = { async listenSshAgent() {return async () => {throw new Error('SSH cleanup failed');};} };

  const image = await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nRUN --mount=type=ssh,id=agent true\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, noCache: true,
    forceRemoveIntermediateContainers: true, buildSession, onProgress() {},
  });
  assert.ok(image.id);
  assert.deepEqual((await images.list()).map(({ id }) => id), [image.id]);
});
