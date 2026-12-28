import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  baseline: { type: 'string' },
  files: { type: 'string', default: '2000' },
} });
const count = Number(values.files);
if (!Number.isSafeInteger(count) || count < 1) throw new Error('Use a positive file count');
const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-context-'));
const directory = join(root, 'context');
const builds = [];
const results = [];

async function load(name, dist) {
  const module = (path) => import(pathToFileURL(join(dist, path)).href);
  const { buildImage, BUILD_CACHE_ANNOTATION } = await module('images/build.js');
  const { ImageStore } = await module('images/store.js');
  const { defaultEngineConfig } = await module('daemon/config.js');
  const { prepareContainerRootfs } = await module('containers/rootfs.js');
  const images = new ImageStore(join(root, name));
  await images.initialize();
  const config = defaultEngineConfig();
  const output = join(root, name + '-output');
  builds.push({
    name,
    run: (dockerfileContent, noCache) => buildImage(images, {}, config, { directory }, {
      dockerfile: 'Dockerfile', dockerfileContent, noCache, tags: [], quiet: true, buildArgs: {}, labels: {},
      pull: false, buildkit: true, pruneStages: true, onProgress() {},
    }),
    async verify(image) {
      await prepareContainerRootfs(images, image, output);
      assert.deepEqual((await readdir(output)).sort(), ['a.txt', 'b.txt']);
      for (const file of ['a.txt', 'b.txt']) assert.equal(await readFile(join(output, file), 'utf8'), file);
      return image.manifest.annotations?.[BUILD_CACHE_ANNOTATION];
    },
  });
}

async function measure(operation, dockerfile, noCache, wholeImageKey) {
  const runs = builds.map((build) => ({ ...build, times: [] }));
  let expected;
  for (let i = -2; i < 11; i++) {
    for (const build of i % 2 ? [...runs].reverse() : runs) {
      const start = performance.now();
      const image = await build.run(dockerfile, noCache);
      const elapsed = performance.now() - start;
      const key = await build.verify(image);
      if (!noCache) {
        build.cachedId ??= image.id;
        assert.equal(image.id, build.cachedId, 'whole-image cache miss');
      }
      assert.equal(!!key, wholeImageKey);
      expected ??= key;
      assert.equal(key, expected);
      if (i >= 0) build.times.push(elapsed);
    }
  }
  for (const { name, times } of runs) {
    results.push({ operation, build: name, medianMs: Number(times.sort((a, b) => a - b)[5].toFixed(2)) });
  }
}

try {
  await mkdir(join(directory, 'src'), { recursive: true });
  for (const file of ['a.txt', 'b.txt']) await writeFile(join(directory, 'src', file), file);
  await writeFile(join(directory, '.dockerignore'), '**/*.log\n**/tmp\n**/node_modules\n*.bak\nsrc/skip*\n');
  await writeFile(join(directory, 'src', 'skip.txt'), 'ignored');
  for (let i = 0; i < count; i += 32) {
    const dir = join(directory, 'packages', String(i), 'lib');
    await mkdir(dir, { recursive: true });
    await Promise.all(Array.from({ length: Math.min(32, count - i) }, (_, j) => writeFile(join(dir, j + '.js'), 'x'.repeat(1024))));
  }
  if (values.baseline) await load('baseline', resolve(values.baseline));
  await load('current', fileURLToPath(new URL('../dist/', import.meta.url)));
  const copy = 'FROM scratch\nCOPY src/a.txt src/b.txt /\n';
  const unused = 'FROM scratch AS unused\nCOPY packages /packages/\n';
  await measure('Whole-image cache hit', copy, false, true);
  await measure('Uncached COPY', copy, true, true);
  await measure('Uncached COPY, unused stage', unused + copy, true, false);
  await measure('Uncached glob, unused stage', unused + 'FROM scratch\nCOPY src/*.txt /\n', true, false);
  console.log(process.version, count + ' unrelated files, medians over 11 runs after two warmups');
  console.table(results);
} finally {
  await rm(root, { recursive: true, force: true });
}
