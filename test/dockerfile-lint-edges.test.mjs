import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkDockerfile, dockerfileLint } from '../dist/images/build.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { validateCheckOption } from '../dist/images/dockerfile-lint.js';

const images = {
  'alpine:3.22': { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
  'node:22-alpine': { PATH: '/usr/local/bin', NODE_VERSION: '22', YARN_VERSION: '1' },
};

/** Knows the images above for every platform, like a registry with images for several platforms. */
async function baseImage(reference, platform) {
  if (!Object.hasOwn(images, reference)) {throw new ImageEngineError(404, reference + ': not found');}
  const [os, architecture, variant] = platform.split('/');
  return { environment: new Map(Object.entries(images[reference])), triggers: [], platform: { os, architecture, ...(variant ? { variant } : {}) } };
}

function options(extra = {}) {
  return { buildArgs: {}, dockerignore: async () => '', baseImage, ...extra };
}

const summary = ({ ruleName, detail, location }) => ruleName + ' ' + location.ranges.map(({ start }) => start.line).join(',') + ': ' + detail;

test('Dockerfile checks give the answers of Docker', async () => {
  // Recorded with Docker 29.10.0: `docker build --call=check,format=json`.
  const cases = JSON.parse(await readFile(new URL('./fixtures/dockerfile-checks.json', import.meta.url), 'utf8'));
  assert.ok(cases.length > 100);
  const rules = new Set();
  for (const { dockerfile, dockerignore = '', buildArgs = {}, target, platform, warnings, error, errorLines, refused } of cases) {
    const check = buildArgs.BUILDKIT_DOCKERFILE_CHECK;
    if (refused) {
      assert.throws(() => validateCheckOption(check), { message: refused });
      continue;
    }
    const metadata = await dockerfileLint(dockerfile, 'Dockerfile', options({ buildArgs, dockerignore: async () => dockerignore,
      ...(check === undefined ? {} : { check }), ...(target ? { target } : {}), ...(platform ? { platform } : {}) }));
    const result = JSON.parse(metadata['result.json']);
    assert.deepEqual((result.warnings ?? []).map(summary).sort(), [...warnings].sort(), dockerfile);
    assert.equal(result.buildError?.message, error, dockerfile);
    assert.deepEqual(result.buildError?.location?.ranges.map(({ start }) => start.line) ?? [], errorLines ?? [], dockerfile);
    assert.equal(metadata['result.statuscode'].toString(), error || warnings.length ? '1' : '0', dockerfile);
    for (const { ruleName, url, description } of result.warnings ?? []) {
      rules.add(ruleName);
      assert.ok(description);
      assert.match(url, /^https:\/\/docs\.docker\.com\/go\/dockerfile\/rule\/[a-z-]+\/$/);
    }
  }
  assert.equal(rules.size, 21);
});

test('Dockerfile checks report images that cannot be loaded', async () => {
  const problem = async (source, extra) => (await checkDockerfile(source, options(extra))).error?.message;
  assert.match(await problem('FROM missing:1 AS first\nFROM other:1\nCOPY --from=first /a /b\n'), /^missing:1: not found$/);
  assert.match(await problem('FROM scratch AS base\nFROM bas\n'), /^bas(?::latest)?: not found \(did you mean base\?\)$/);
  assert.match(await problem('FROM alpine:3.22\nCOPY --from=missing:1 /a /b\n'), /^missing:1: not found$/);
  // Docker loads only the images that the target needs.
  assert.equal(await problem('FROM missing:1 AS unused\nFROM scratch\n'), undefined);
  assert.match(await problem('FROM missing:1 AS unused\nFROM scratch\n', { target: 'unused' }), /not found/);
  // The client can put a build context in the place of an image.
  assert.equal(await problem('FROM missing:1\n', { replaced: (name) => name === 'missing:1' }), undefined);
});

test('Dockerfile checks report a base image for another platform', async () => {
  const { warnings, error } = await checkDockerfile('FROM alpine:3.22\n', options({ platform: 'linux/arm64',
    baseImage: async () => ({ environment: new Map(), triggers: [], platform: { os: 'linux', architecture: 'amd64' } }) }));
  assert.equal(error, undefined);
  assert.deepEqual(warnings.map(summary), ['InvalidBaseImagePlatform 1: Base image alpine:3.22 was pulled with platform "linux/amd64", '
    + 'expected "linux/arm64" for current build']);
});

test('Dockerfile checks follow the triggers of a base image', async () => {
  const { warnings } = await checkDockerfile('FROM alpine:3.22\nENV y=$later z=$nope\n', options({
    baseImage: async (reference, platform) => ({ ...await baseImage(reference, platform), triggers: ['ARG later=1', 'ENV x=$foo'] }) }));
  assert.deepEqual(warnings.map(summary).sort(), ['UndefinedVar 1: Usage of undefined variable \'$foo\'', 'UndefinedVar 2: Usage of undefined variable \'$nope\'']);
});

test('Dockerfile checks ask for the images at the same time and read .dockerignore after them', async () => {
  const events = [];
  let release;
  const both = new Promise((resolve) => {release = resolve;});
  await checkDockerfile('FROM alpine:3.22\nFROM node:22-alpine\nCOPY --from=0 /a /b\nCOPY kept /\n', options({
    async baseImage(reference, platform) {
      events.push(reference);
      if (events.length === 2) {release();}
      await both;
      return baseImage(reference, platform);
    },
    async dockerignore() {events.push('.dockerignore'); return '';},
  }));
  assert.deepEqual(events, ['alpine:3.22', 'node:22-alpine', '.dockerignore']);
});
