import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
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
  return { root, store, tar };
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

test('Image import rejects unsafe paths, malformed references and broken streams', async (t) => {
  const { root, store, tar } = await fixture(t);
  for (const options of [
    { source: Readable.from([tar]), tag: 'latest' },
    { source: Readable.from([tar]), repository: 'example@sha256:' + 'a'.repeat(64) },
    { source: Readable.from([tar]), platform: 'linux/amd64/v1/extra' },
    { source: Readable.from([tar]), platform: 'linux/' },
  ]) {await assert.rejects(importImage(store, options), { statusCode: 400 });}

  const bzip = spawnSync('bzip2', ['-c'], { input: tar });
  if (!bzip.error) {
    await assert.rejects(importImage(store, { source: Readable.from([bzip.stdout.subarray(0, 20)]) }), { statusCode: 400 });
    const invalidTar = spawnSync('bzip2', ['-c'], { input: Buffer.from('not a tar') });
    await assert.rejects(importImage(store, { source: Readable.from([invalidTar.stdout]) }), { statusCode: 400 });
  }

  const broken = Readable.from((async function* () {throw new Error('stream failed');})());
  await assert.rejects(importImage(store, { source: broken }), { statusCode: 400 });

  const escapedName = basename(root) + '-outside';
  const escapedPath = join(tmpdir(), escapedName);
  await writeFile(escapedPath, 'outside the archive root');
  t.after(() => rm(escapedPath, { force: true }));
  const unsafeTar = execFileSync('tar', ['--absolute-names', '-cf', '-', '-C', root, '../' + escapedName]);
  await assert.rejects(importImage(store, { source: Readable.from([unsafeTar]) }), { statusCode: 400 });
});

test('Image import reports failures while opening an uncompressed layer archive', async (t) => {
  const { root, store, tar } = await fixture(t);
  const originalCreateWriteStream = fs.createWriteStream;
  fs.createWriteStream = (path, ...args) => path.endsWith('/layer.tar')
    ? originalCreateWriteStream(join(root, 'missing-parent', 'layer.tar'), ...args)
    : originalCreateWriteStream(path, ...args);
  syncBuiltinESMExports();
  try {
    await assert.rejects(importImage(store, { source: Readable.from([tar]) }), /Could not read the image import archive/);
  } finally {
    fs.createWriteStream = originalCreateWriteStream;
    syncBuiltinESMExports();
  }
});

test('Image import preserves the caller’s reason while receiving a stream', async (t) => {
  const { store } = await fixture(t);
  const controller = new AbortController();
  const reason = new Error('cancel during transfer');
  const source = new Readable({ read() { controller.abort(reason); } });
  await assert.rejects(importImage(store, { source, signal: controller.signal }), (error) => error === reason);
  assert.equal(source.destroyed, true);
  assert.deepEqual((await readdir(store.dataRoot)).filter((name) => name.startsWith('.image-import-')), []);
});

test('Image import honors cancellation while it checks the archive', async (t) => {
  const { store, tar } = await fixture(t);
  const controller = new AbortController();
  const originalCreateReadStream = fs.createReadStream;
  fs.createReadStream = (path, ...args) => {
    const stream = originalCreateReadStream(path, ...args);
    if (String(path).endsWith('/layer.tar')) {stream.once('end', () => controller.abort(new Error('cancel archive validation')));}
    return stream;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(importImage(store, { source: Readable.from([tar]), signal: controller.signal }), /cancel archive validation/);
  } finally {
    fs.createReadStream = originalCreateReadStream;
    syncBuiltinESMExports();
  }
});

test('Image import handles legacy compress archives, cancellation and remote body errors', async (t) => {
  const { root, store, tar } = await fixture(t);
  const archivePath = join(root, 'fixture.tar');
  const bin = join(root, 'bin');
  await Promise.all([writeFile(archivePath, tar), mkdir(bin)]);
  const decompressor = join(bin, 'uncompress');
  await writeFile(decompressor, '#!/bin/sh\nif [ "$IMAGE_IMPORT_ABORT" = fail ]; then printf "invalid compressed input\\n" >&2; exit 9; fi\nif [ "$IMAGE_IMPORT_ABORT" = true ]; then sleep 1; fi\ncat "$IMAGE_IMPORT_FIXTURE_TAR"\n');
  await chmod(decompressor, 0o755);
  const previous = {
    path: process.env.PATH,
    archive: process.env.IMAGE_IMPORT_FIXTURE_TAR,
    abort: process.env.IMAGE_IMPORT_ABORT,
  };
  process.env.PATH = bin + ':' + (previous.path ?? '');
  process.env.IMAGE_IMPORT_FIXTURE_TAR = archivePath;
  const legacyArchive = Buffer.from([0x1f, 0x9d, 0, 0]);
  try {
    const imported = await importImage(store, { source: Readable.from([legacyArchive]), repository: 'legacy', tag: 'compress' });
    assert.deepEqual(imported.repoTags, ['legacy:compress']);

    const originalCreateWriteStream = fs.createWriteStream;
    fs.createWriteStream = (path, ...args) => path.endsWith('/layer.tar')
      ? originalCreateWriteStream(join(root, 'missing-parent', 'layer.tar'), ...args)
      : originalCreateWriteStream(path, ...args);
    syncBuiltinESMExports();
    try {
      await assert.rejects(importImage(store, { source: Readable.from([legacyArchive]) }), /Could not decompress the image import archive/);
    } finally {
      fs.createWriteStream = originalCreateWriteStream;
      syncBuiltinESMExports();
    }

    process.env.IMAGE_IMPORT_ABORT = 'true';
    const controller = new AbortController();
    const source = Readable.from([legacyArchive]);
    source.once('close', () => setTimeout(() => controller.abort(new Error('cancel decompression')), 25));
    await assert.rejects(importImage(store, { source, signal: controller.signal }), /cancel decompression/);

    process.env.IMAGE_IMPORT_ABORT = 'fail';
    await assert.rejects(importImage(store, { source: Readable.from([legacyArchive]) }), /invalid compressed input/);

    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
      start(stream) {stream.error(new Error('response body failed'));},
    })));
    await assert.rejects(importImage(store, { source: 'https://example.test/archive' }), { statusCode: 500 });
  } finally {
    if (previous.path === undefined) {delete process.env.PATH;} else {process.env.PATH = previous.path;}
    if (previous.archive === undefined) {delete process.env.IMAGE_IMPORT_FIXTURE_TAR;}
    else {process.env.IMAGE_IMPORT_FIXTURE_TAR = previous.archive;}
    if (previous.abort === undefined) {delete process.env.IMAGE_IMPORT_ABORT;}
    else {process.env.IMAGE_IMPORT_ABORT = previous.abort;}
  }
});

test('Image import limits the total length of the file names', async (t) => {
  const { store } = await fixture(t);
  const header = (name, type, size) => {
    const block = Buffer.alloc(512);
    block.write(name);
    block.write('0000644\0' + '0000000\0'.repeat(2) + size.toString(8).padStart(11, '0') + '\0' + '00000000000\0' + ' '.repeat(8) + type, 100);
    block.write('ustar\0' + '00', 257);
    block.write(block.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return block;
  };
  const length = 15 * 1024 * 1024;
  const entry = Buffer.concat([header('././@LongLink', 'L', length), Buffer.alloc(length, 'n'), header('n', '0', 0)]);
  const source = Readable.from([gzipSync(Buffer.concat([...Array(9).fill(entry), Buffer.alloc(1024)]), { level: 1 })]);
  await assert.rejects(importImage(store, { source }), { statusCode: 413, message: 'Image import archive contains too many entries' });
});

test('Image import accepts every file name and an empty source, and explains what failed', async (t) => {
  const { root, store } = await fixture(t);
  const source = join(root, 'names');
  await mkdir(source);
  const names = ['system-systemd\\x2dcryptsetup.slice', 'new\nline', 'é'];
  for (const name of names) {await writeFile(join(source, name), name);}
  const absolute = execFileSync('tar', ['--absolute-names', '--transform', 's,^names,/top,', '-cf', '-', '-C', root, 'names'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const image = await importImage(store, { source: Readable.from([absolute]) });
  const target = join(root, 'unpacked');
  await prepareContainerRootfs(store, image, target);
  assert.deepEqual((await readdir(join(target, 'top'))).sort(), [...names].sort());
  const empty = await importImage(store, { source: Readable.from([]) });
  assert.deepEqual([empty.manifest.layers.length, empty.manifest.layers[0].size], [1, 1024]);
  await assert.rejects(importImage(store, { source: Readable.from([Buffer.alloc(4096, 'x')]) }), { statusCode: 400, message: /not a valid tar archive/ });
  t.mock.method(globalThis, 'fetch', async () => {throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 192.0.2.1:80') });});
  await assert.rejects(importImage(store, { source: 'http://192.0.2.1/image.tar' }), { statusCode: 500, message: /request failed: connect ECONNREFUSED/ });
});
