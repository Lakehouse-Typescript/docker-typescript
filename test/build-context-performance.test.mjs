import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { BUILD_CACHE_ANNOTATION, buildImage } from '../dist/images/build.js';
import { fingerprintBuildContext } from '../dist/images/content-fingerprint.js';
import { buildProject } from './fixtures/build-project.mjs';

test('Context batches preserve the whole-image fingerprint across file sizes and directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-fingerprint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expected = createHash('sha256');
  const files = new Map();
  for (let i = 0; i < 35; i++) {
    const name = 'a/file' + String(i).padStart(2, '0');
    const bytes = Buffer.alloc(i === 15 ? 65537 : i === 16 ? 65536 : i, i);
    files.set(name, bytes);
  }
  await mkdir(join(root, 'a'));
  for (const [name, bytes] of files) await writeFile(join(root, name), bytes);
  await symlink('a/file00', join(root, 'b'));
  await writeFile(join(root, 'c'), 'last');
  const add = async (name, kind, content) => {
    const info = await lstat(join(root, name));
    expected.update(JSON.stringify([name, kind, info.mode & 0o7777, info.size, info.mtimeMs]));
    if (content !== undefined) expected.update(content);
  };
  await add('a', 'directory');
  for (const [name, bytes] of files) await add(name, 'file', bytes);
  await add('b', 'symlink', 'a/file00');
  await add('c', 'file', 'last');
  assert.equal(await fingerprintBuildContext(root), expected.digest('hex'));
});

test('Pruned builds only visit the directories needed for literal and wildcard sources', async (t) => {
  const { root, images, unpack } = await buildProject(t);
  const directory = join(root, 'context');
  await mkdir(join(directory, 'src', 'nested'), { recursive: true });
  await mkdir(join(directory, 'unused'));
  await writeFile(join(directory, 'unused', 'other'), 'old');
  await writeFile(join(directory, 'src', 'file.txt'), 'value');
  await writeFile(join(directory, 'src', 'nested', 'other.txt'), 'other');
  const build = (source, options = {}) => buildImage(images, {}, defaultEngineConfig(), { directory }, {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    buildkit: true, pruneStages: true, noCache: true, onProgress() {},
    dockerfileContent: 'FROM scratch AS unused\nCOPY unused /unused/\nFROM scratch\nCOPY ' + source + ' /\n',
    ...options,
  });
  const listing = t.mock.method(fs, 'readdir');
  syncBuiltinESMExports();
  try {
    for (const source of ['src/file.txt', 'src/*.txt']) {
      listing.mock.resetCalls();
      const image = await build(source);
      const visited = listing.mock.calls.map(({ arguments: [path] }) => path)
        .filter((path) => path === directory || path.startsWith(directory + '/'));
      assert.deepEqual([...new Set(visited)], source.includes('*') ? [join(directory, 'src')] : []);
      assert.equal(image.manifest.annotations?.[BUILD_CACHE_ANNOTATION], undefined);
      assert.equal(await readFile(join(await unpack(image), 'file.txt'), 'utf8'), 'value');
    }
  } finally {
    listing.mock.restore();
    syncBuiltinESMExports();
  }

  // Cache exports still use the entire context, including files outside the selected stage.
  const key = async (dockerignoreContent) => (await build('src/file.txt', { exportBuildCache: true, dockerignoreContent }))
    .manifest.annotations[BUILD_CACHE_ANNOTATION];
  const other = join(directory, 'unused', 'other');
  await utimes(other, 1, 1);
  const first = await key('');
  assert.equal(await key(''), first);
  assert.notEqual(await key('*.log'), first);
  await writeFile(other, 'new');
  await utimes(other, 1, 1);
  assert.notEqual(await key(''), first);
});

test('COPY retains ignored directories only for re-included descendants and selects each tree once', async (t) => {
  const { build, files } = await buildProject(t);
  const options = { files: {
    '.dockerignore': 'src/**\n!src/a/deep/**\nsrc/a/deep/drop\n',
    'src/a/deep/keep': 'one', 'src/a/deep/drop': 'two', 'src/b/deep/other': 'three',
  } };
  for (const source of ['src/a', 'src/*', 'src/**']) {
    const image = await build('FROM scratch\nCOPY ' + source + ' /out/\n', options);
    assert.deepEqual(await files(image), ['out', 'out/deep', 'out/deep/keep'], source);
  }
  await assert.rejects(build('FROM scratch\nCOPY src/b /out/\n', options), /not found/);
});
