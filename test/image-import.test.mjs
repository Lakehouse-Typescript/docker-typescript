import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { importImage } from '../dist/images/import.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'filesystem');
  await mkdir(directory);
  await writeFile(join(directory, 'hello'), 'hello world\n');
  const tar = execFileSync('tar', ['-cf', '-', '-C', directory, '.']);
  const store = new ImageStore(join(root, 'store'));
  await store.initialize();
  return { store, tar };
}

test('Image import stores tar and gzip layers with the requested configuration', async (t) => {
  const { store, tar } = await fixture(t);
  for (const [archive, tag] of [[tar, 'plain'], [gzipSync(tar), 'gzip']]) {
    const image = await importImage(store, {
      source: Readable.from([archive]), repository: 'example', tag,
      platform: 'linux/x86_64', message: 'imported',
      changes: ['ENV GREETING=hello', 'CMD ["/hello"]', 'LABEL stage=dev'],
    });
    assert.deepEqual(image.repoTags, ['example:' + tag]);
    assert.deepEqual(image.platform, { os: 'linux', architecture: 'amd64' });
    assert.deepEqual(image.config.config.Env, ['GREETING=hello']);
    assert.deepEqual(image.config.config.Cmd, ['/hello']);
    assert.equal(image.config.history[0].comment, 'imported');
    assert.equal((await store.find('example:' + tag)).id, image.id);
    assert.equal((await store.find('example:' + tag, 'linux/amd64')).id, image.id);
  }
});

test('Image import normalizes platform aliases and variants', async (t) => {
  const { store, tar } = await fixture(t);
  for (const [platform, expected, lookup] of [
    ['linux/x86-64/v1', { os: 'linux', architecture: 'amd64' }, 'linux/amd64/v1'],
    ['linux/aarch64/v8', { os: 'linux', architecture: 'arm64' }, 'linux/aarch64/v8'],
    ['linux/armhf', { os: 'linux', architecture: 'arm', variant: 'v7' }, 'linux/armhf'],
    ['linux/armel', { os: 'linux', architecture: 'arm', variant: 'v6' }, 'linux/arm/6'],
    ['linux/arm/6', { os: 'linux', architecture: 'arm', variant: 'v6' }, 'linux/arm/v6'],
    ['macos/i386', { os: 'darwin', architecture: '386' }, 'macos/i386'],
    ['linux/arm64/9.0', { os: 'linux', architecture: 'arm64', variant: 'v9' }, 'linux/arm64/v9.0'],
  ]) {
    const image = await importImage(store, { source: Readable.from([tar]), repository: 'platforms',
      tag: String(Object.keys(expected).length) + '-' + platform.replaceAll('/', '-'), platform });
    assert.deepEqual(image.platform, expected, platform);
    assert.equal((await store.find(image.id, lookup)).id, image.id, platform);
    assert.equal((await store.find(image.repoTags[0], lookup)).id, image.id, platform);
    await assert.rejects(store.find(image.id, 'linux/arm64/v10'), { statusCode: 404 });
  }
});

test('Image import supports installed compression tools', async (t) => {
  const { store, tar } = await fixture(t);
  for (const command of ['bzip2', 'xz', 'zstd']) {
    if (spawnSync(command, ['--version'], { stdio: 'ignore' }).error) {continue;}
    const bytes = execFileSync(command, ['-c'], { input: tar });
    const image = await importImage(store, { source: Readable.from([bytes]), repository: 'example', tag: command, platform: 'linux/amd64/v3' });
    assert.deepEqual(image.platform, { os: 'linux', architecture: 'amd64', variant: 'v3' });
    assert.equal((await store.find('example:' + command)).id, image.id);
  }
});

test('Image import validates input and handles remote responses', async (t) => {
  const { store, tar } = await fixture(t);
  for (const options of [
    { source: 'not a URL' }, { source: 'file:///tmp/archive' },
    { source: Readable.from([tar]), tag: 'tag' }, { source: Readable.from([tar]), platform: 'linux//amd64' },
    { source: Readable.from([Buffer.from('not a tar')]) },
    { source: Readable.from([Buffer.from([0x1f, 0x8b, 1, 2, 3])]) },
    { source: Readable.from([tar]), changes: ['UNKNOWN instruction'] },
  ]) {await assert.rejects(importImage(store, options), { statusCode: 400 });}
  const responses = [
    () => {throw new Error('offline');},
    () => new Response('missing', { status: 404 }),
    () => new Response('failure', { status: 503 }),
    () => new Response(null),
    () => new Response(tar),
  ];
  for (const [index, response] of responses.entries()) {
    const mocked = t.mock.method(globalThis, 'fetch', async () => response());
    if (index < 4) {
      await assert.rejects(importImage(store, { source: 'https://example.test/archive' }), { statusCode: [500, 404, 500, 400][index] });
    } else {
      const image = await importImage(store, { source: 'https://example.test/archive' });
      assert.deepEqual(image.repoTags, []);
    }
    mocked.mock.restore();
  }
});
