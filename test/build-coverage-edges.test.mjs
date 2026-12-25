import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { buildImage, dockerfileOutline, dockerfileTargets, extractBuildContext, getBuildInstructionCache } from '../dist/images/build.js';
import { globRegex } from '../dist/images/path-patterns.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { buildContainers } from './fixtures/build-containers.mjs';

const DEFAULT_PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const options = { dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    noCache: true, onProgress() {} };
  const build = (extra = {}) => buildImage(images, buildContainers(), defaultEngineConfig(), createReadStream(archive), { ...options, ...extra });
  return { root, context, images, archive, build };
}

test('Dockerfile builds reject invalid stage plans and escaped context paths', async (t) => {
  const { build } = await fixture(t);
  for (const [extra, expected] of [
    [{ dockerfileContent: 'RUN echo before\nFROM scratch\n' }, /^DockerfileError: no build stage in current context$/],
    [{ dockerfileContent: 'FROM scratch AS repeated\nFROM scratch AS repeated\n', pruneStages: true }, /repeated stage name already used/],
    [{ dockerfileContent: 'FROM scratch\n', target: 'missing', pruneStages: true }, /target stage "missing" could not be found/],
    [{ dockerfileContent: 'FROM scratch\n', platform: 'nonsense' }, /unknown operating system or architecture/],
    [{ dockerfile: '../Dockerfile' }, /unsafe path/],
  ]) {
    await assert.rejects(build(extra), expected);
  }

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\n', signal: controller.signal }), { name: 'AbortError' });

  const duringBuild = new AbortController();
  let abortedAfterFrom = false;
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nENV BUILD_STATE=started\n', signal: duringBuild.signal,
    quiet: false, onProgress(event) {
      if (!abortedAfterFrom && event.stream?.startsWith('Step 1/')) {
        abortedAfterFrom = true;
        duringBuild.abort();
      }
    } }), { name: 'AbortError' });
  assert.equal(abortedAfterFrom, true);
});

test('Legacy targeted builds stop after the selected stage', async (t) => {
  const { build } = await fixture(t);
  const image = await build({ target: 'base', dockerfileContent: 'FROM scratch AS base\nENV STAGE=selected\n'
    + 'FROM scratch AS skipped\nCOPY missing /missing\n' });
  assert.deepEqual(image.config.config.Env, [DEFAULT_PATH, 'STAGE=selected']);
});

test('Instruction cache fetches remote entries and rebuilds after a damaged snapshot', async (t) => {
  const { root, images, build } = await fixture(t);
  const dockerfileContent = 'FROM scratch\nENV CACHE_TEST=ready\n';
  const remoteKeys = [];
  let localKey;
  const first = await build({ dockerfileContent, noCache: false,
    remoteInstructionCache: async (key) => {remoteKeys.push(key);}, onInstructionCache: (key) => {localKey = key;} });
  assert.equal(first.config.config.Env.includes('CACHE_TEST=ready'), true);
  assert.ok(remoteKeys.length > 0);
  assert.equal(typeof localKey, 'string');

  const metadata = await getBuildInstructionCache(images.dataRoot, localKey);
  assert.ok(metadata);
  const snapshot = join(images.dataRoot, 'build-cache-v2', 'snapshots', metadata.snapshotDigest + '.tar');
  const restored = await build({ dockerfileContent, noCache: false });
  assert.equal(restored.config.config.Env.includes('CACHE_TEST=ready'), true);
  await writeFile(snapshot, Buffer.alloc(metadata.snapshotSize, 0x78));
  let restoredKey;
  const rebuilt = await build({ dockerfileContent, noCache: false,
    onInstructionCache: (key) => {restoredKey = key;} });
  assert.equal(restoredKey, localKey);
  assert.equal(rebuilt.config.config.Env.includes('CACHE_TEST=ready'), true);
});

test('Restored instruction caches discard malformed environment entries', async (t) => {
  const { images, build } = await fixture(t);
  const dockerfileContent = 'FROM scratch\nENV BASE=cache-value\nENV RESULT=$BASE\n';
  const keys = [];
  await build({ dockerfileContent, noCache: false, onInstructionCache: (key) => keys.push(key) });
  assert.equal(keys.length, 2);
  const metadata = await getBuildInstructionCache(images.dataRoot, keys[0]);
  assert.ok(metadata);
  const recordPath = join(images.dataRoot, 'build-cache-v2', 'records', keys[0] + '.json');
  await writeFile(recordPath, JSON.stringify({ ...metadata,
    config: { ...metadata.config, Env: ['BASE=cache-value', 'BROKEN', '=ignored'] } }));

  const restored = await build({ dockerfileContent, noCache: false });
  assert.deepEqual(restored.config.config.Env, [DEFAULT_PATH, 'BASE=cache-value', 'RESULT=cache-value']);
});

test('Native build cache imports a completed remote image and applies requested tags', async (t) => {
  const { images, build } = await fixture(t);
  const rootfs = join(images.dataRoot, 'remote-rootfs');
  await mkdir(rootfs);
  const cached = await saveFilesystemImage(images, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: {}, tags: [], history: [], createdBy: 'remote cache fixture' });
  let requestedKey;
  const result = await build({ dockerfileContent: 'FROM scratch\n', noCache: false, nativeCache: {},
    tags: ['remote-result:latest'], async remoteCache(key) {requestedKey = key; return cached;} });
  assert.ok(requestedKey);
  assert.equal(result.id, cached.id);
  assert.equal((await images.find('remote-result:latest')).id, cached.id);
});

test('Dockerfile builds fingerprint special context entries and reject base-image checksum mismatches', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  execFileSync('mkfifo', [join(context, 'pipe')]);
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const built = await build({ dockerfileContent: 'FROM scratch\nCOPY pipe /pipe\n', noCache: false,
    onInstructionCache() {} });
  assert.ok(built.id);

  const baseRoot = join(root, 'base');
  await mkdir(baseRoot);
  await saveFilesystemImage(images, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: {}, tags: ['checksum-base:latest'], history: [], createdBy: 'checksum fixture' });
  await assert.rejects(build({ dockerfileContent: 'FROM checksum-base:latest\n', resolveSourceImage: async (reference) => ({
    reference, checksum: 'sha256:' + '0'.repeat(64),
  }) }), /BuildKit image source checksum mismatch/);
});

test('Dockerfile base environments ignore malformed entries and discard corrupt legacy build-cache records', async (t) => {
  const { root, images, build } = await fixture(t);
  const baseRoot = join(root, 'base-environment');
  await mkdir(baseRoot);
  await saveFilesystemImage(images, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: { Env: ['GOOD=kept', 'EMPTY=', 'BROKEN', '=ignored'] }, tags: ['environment-base:latest'], history: [],
    createdBy: 'environment fixture' });

  const image = await build({ dockerfileContent: 'FROM environment-base:latest\nENV RESULT=$GOOD EMPTY_VALUE=$EMPTY\n' });
  assert.deepEqual(image.config.config.Env, ['GOOD=kept', 'EMPTY=', 'RESULT=kept', 'EMPTY_VALUE=']);

  const cached = await build({ dockerfileContent: 'FROM scratch\n', noCache: false });
  const legacyCache = join(images.dataRoot, 'build-cache-v1');
  let record;
  for (const name of await readdir(legacyCache)) {
    if (!name.endsWith('.json')) {continue;}
    if (JSON.parse(await readFile(join(legacyCache, name), 'utf8')).imageId === cached.id) {
      record = name;
      break;
    }
  }
  assert.ok(record);
  await writeFile(join(legacyCache, record), JSON.stringify({ invalid: true }));
  const rebuilt = await build({ dockerfileContent: 'FROM scratch\n', noCache: false });
  assert.ok(rebuilt.id);
  const refreshed = await readFile(join(legacyCache, record), 'utf8').catch(() => undefined);
  assert.ok(refreshed === undefined || JSON.parse(refreshed).version === 1);
});

test('Dockerfile rejects WORKDIR paths below image files and unsafe RUN mount sources', async (t) => {
  const { build } = await fixture(t);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY Dockerfile /occupied\nWORKDIR /occupied/child\n' }),
    /lstat \/occupied\/child: not a directory/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch AS source\nCOPY Dockerfile /source\nFROM scratch\nRUN --mount=type=bind,from=source,source=../outside,target=/input true\n' }),
    /failed to compute cache key: "\/outside": not found/);
});

test('Dockerfile builds reject missing files, invalid ignore patterns and corrupt archives', async (t) => {
  const { root, context, archive, build } = await fixture(t);
  await rm(join(context, 'Dockerfile'));
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  await assert.rejects(build(), /Build context is missing Dockerfile/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\n', dockerignoreContent: '!\n' }),
    /Invalid \.dockerignore exclusion pattern/);

  const invalidArchive = join(root, 'invalid.tar');
  await writeFile(invalidArchive, 'not a tar archive');
  await assert.rejects(extractBuildContext(invalidArchive, join(root, 'extracted')), { statusCode: 400 });

  const conflictingSource = join(root, 'conflicting-source');
  await mkdir(conflictingSource);
  await writeFile(join(conflictingSource, 'parent'), 'file');
  await writeFile(join(conflictingSource, 'child'), 'nested');
  const conflictingArchive = join(root, 'conflicting.tar');
  execFileSync('tar', ['-cf', conflictingArchive, '-C', conflictingSource, 'parent']);
  execFileSync('tar', ['-rf', conflictingArchive, '-C', conflictingSource, '--transform=s|^child$|parent/child|', 'child']);
  await assert.rejects(extractBuildContext(conflictingArchive, join(root, 'conflicting-output')), /Cannot open: Not a directory/);
});

test('Dockerfile build contexts report errors while reading an invalid ignore path', async (t) => {
  const { context, archive, images, build } = await fixture(t);
  await mkdir(join(context, '.dockerignore'));
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\n' }), { code: 'EISDIR' });
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-context-')), []);
});

test('Dockerfile pulls resolve registry credentials from Docker config keys', async (t) => {
  const { build } = await fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests.push({ url: new URL(input), authorization: new Headers(init?.headers).get('authorization') });
    return requests.at(-1).authorization
      ? new Response('denied', { status: 403 })
      : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
  });
  for (const [reference, key, credentials, expected] of [
    ['registry.example.test/team/base:latest', 'registry.example.test', { username: 'direct', password: 'key' }, 'direct:key'],
    ['registry.example.test/team/base:latest', 'https://registry.example.test/v1/', { username: 'builder', password: 'secret' }, 'builder:secret'],
    ['docker.io/library/base:latest', 'docker.io', { username: 'docker', password: 'direct' }, 'docker:direct'],
    ['docker.io/library/base:latest', 'https://index.docker.io/v1/', { username: 'hub', password: 'token' }, 'hub:token'],
    ['docker.io/library/base:latest', 'registry-1.docker.io', { username: 'host', password: 'password' }, 'host:password'],
    ['registry.example.test/team/base:latest', 'registry.example.test', null, undefined],
  ]) {
    const start = requests.length;
    await assert.rejects(build({ dockerfileContent: 'FROM ' + reference + '\n', pull: true,
      auth: { [key]: credentials } }));
    const actual = requests.slice(start).map(({ authorization }) => authorization).filter(Boolean);
    assert.deepEqual(actual, expected ? ['Basic ' + Buffer.from(expected).toString('base64')] : []);
  }
});

test('Dockerfile builds reject malformed assignments, paths, ownership and run commands', async (t) => {
  const { build } = await fixture(t);
  for (const [dockerfileContent, expected] of [
    ['FROM scratch\nENV\n', /line 2: ENV requires at least one argument/],
    ['FROM scratch\nENV =broken\n', /line 2: ENV names can not be blank/],
    ['FROM scratch\nLABEL only-key\n', /^DockerfileError: failed to parse Dockerfile: LABEL must have two arguments$/],
    ['FROM scratch\nRUN --mount==value true\n', /unexpected key '' in '=value' \(did you mean id\?\)/],
    ['FROM scratch\nRUN --mount=type=bind,source=one,target=/ true\n', /invalid mount target "\/"/],
    ['FROM scratch\nRUN --mount=type=cache,source=/seed,target=/cache true\n', /failed to compute cache key: "\/seed": not found/],
    ['FROM scratch\nRUN --mount=type=secret,id=token,target=/token,required=true true\n', /secret token: not found/],
    ['FROM scratch\nRUN --mount=type=ssh,id=default,required=true true\n', /unset ssh forward key default/],
    ['FROM scratch\nCOPY ../outside /outside\n', /COPY failed: forbidden path outside the build context: \.\.\/outside \(\)/],
    ['FROM scratch\nCOPY --chown=: value /value\n', /can't find uid for user : no such user/],
    ['FROM scratch\nCOPY --chown=999999999999999 value /value\n', /failed to copy files: lchown: invalid argument/],
    ['FROM scratch\nRUN echo hi\n', /RUN requires a Linux platform/],
  ]) {
    const platform = dockerfileContent.includes('RUN echo hi') ? 'windows/amd64' : undefined;
    await assert.rejects(build({ dockerfileContent, ...(platform ? { platform } : {}) }), expected, dockerfileContent);
  }
  const image = await build({ dockerfileContent: 'FROM scratch\nWORKDIR ../../inside\n' });
  assert.equal(image.config.config.WorkingDir, '/inside');
});

test('The two builders treat owners of COPY differently', async (t) => {
  const { context, archive, build } = await fixture(t);
  await writeFile(join(context, 'value'), 'value');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const copy = (owner, buildkit) => build({ buildkit, dockerfileContent: 'FROM scratch\nCOPY --chown=' + owner + ' value /file\n' });
  for (const [owner, classic] of [
    ['nobody', /unable to convert uid\/gid chown string to host mapping: can't find uid for user nobody: no such user: nobody/],
    ['4294967296', /failed to copy files: lchown: invalid argument/],
  ]) {
    await assert.rejects(copy(owner, false), classic);
    await assert.rejects(copy(owner, true), /failed to load cache key: invalid user index -1/);
  }
  assert.ok((await copy(':', true)).id);
});

test('Dockerfile builds reject stage instructions before FROM and unknown instructions', async (t) => {
  const { build } = await fixture(t);
  await assert.rejects(build({ dockerfileContent: 'ENV BEFORE_STAGE=value\nFROM scratch\n' }),
    /no build stage in current context/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOMMENT build metadata\n' }),
    /dockerfile parse error on line 2: unknown instruction: COMMENT/);
});

test('Native Dockerfile copy falls back for glob, link and missing stage sources', async (t) => {
  const { context, archive, build } = await fixture(t);
  await writeFile(join(context, 'first.txt'), 'first');
  await writeFile(join(context, 'second.txt'), 'second');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await build({ dockerfileContent: [
    'FROM scratch',
    'COPY *.txt /wildcard/',
    'COPY --link first.txt /linked/',
  ].join('\n') + '\n', nativeCache: { exportMode: 'max' } });
  assert.ok(image.id);

  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY --from=missing /value /value\n',
    nativeCache: { exportMode: 'max' } }), /pull access denied for missing, repository does not exist/);
});

test('Build context indexing rejects oversized tar listings before extraction', async (t) => {
  const { root, archive } = await fixture(t);
  const bin = join(root, 'large-list-bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nif [ "$1" = "--list" ]; then head -c 134217729 /dev/zero; exit 0; fi\nexec /usr/bin/tar "$@"\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(extractBuildContext(archive, join(root, 'oversized-context')), { statusCode: 413 });
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('ADD reports archive extraction errors from tar', async (t) => {
  const { root, context, archive, build } = await fixture(t);
  const payload = join(context, 'payload.tar');
  const contents = join(root, 'payload-files');
  await mkdir(contents);
  await writeFile(join(contents, 'value'), 'payload');
  execFileSync('tar', ['-cf', payload, '-C', contents, '.']);
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);

  const bin = join(root, 'broken-extract-bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nif [ "$1" = "--extract" ]; then case "$*" in *payload.tar*) echo "extract rejected by fixture" >&2; exit 19;; esac; fi\nexec /usr/bin/tar "$@"\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch\nADD payload.tar /payload/\n' }),
      /extract rejected by fixture/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Dockerfile COPY replaces existing files and omits fully ignored directories', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  await writeFile(join(context, 'first'), 'first');
  await writeFile(join(context, 'second'), 'second');
  await mkdir(join(context, 'blocked', 'nested'), { recursive: true });
  await writeFile(join(context, 'blocked', 'nested', 'value'), 'ignored');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);

  const replaced = await build({ dockerfileContent: 'FROM scratch\nCOPY first /target\nCOPY second /target\n' });
  const replacedRoot = join(root, 'replaced-root');
  await prepareContainerRootfs(images, replaced, replacedRoot);
  assert.equal(await readFile(join(replacedRoot, 'target'), 'utf8'), 'second');

  const filtered = await build({ dockerfileContent: 'FROM scratch\nCOPY . /app/\n', dockerignoreContent: 'blocked\n' });
  const filteredRoot = join(root, 'filtered-root');
  await prepareContainerRootfs(images, filtered, filteredRoot);
  await assert.rejects(readFile(join(filteredRoot, 'app', 'blocked', 'nested', 'value')), { code: 'ENOENT' });
});

test('Dockerfile COPY records file and symbolic-link ownership', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  await writeFile(join(context, 'file'), 'owned');
  await symlink('file', join(context, 'link'));
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const uid = process.getuid();
  const gid = process.getgid();
  const originalGetuid = process.getuid;
  process.getuid = () => 0;
  let image;
  try {
    image = await build({ dockerfileContent: `FROM scratch\nCOPY --chown=${uid}:${gid} file /owned/file\nCOPY --chown=${uid}:${gid} link /owned/link\n` });
  } finally {
    process.getuid = originalGetuid;
  }

  const output = join(root, 'copy-owned-output');
  await prepareContainerRootfs(images, image, output);
  for (const path of ['owned/file', 'owned/link']) {
    const info = await lstat(join(output, path));
    assert.deepEqual([info.uid, info.gid], [uid, gid], path);
  }
});

test('Dockerfile copies reject missing inputs and invalid destinations', async (t) => {
  const { context, archive, build } = await fixture(t);
  await writeFile(join(context, 'value'), 'value');
  await mkdir(join(context, 'tree'));
  await writeFile(join(context, 'tree', 'child'), 'child');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY missing /dest\n' }), /stat missing: file does not exist/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY value Dockerfile /dest\n' }),
    /When using COPY with more than one source file, the destination must be a directory and end with a \//);
  const overFile = 'FROM scratch\nCOPY value /target\nCOPY tree /target\n';
  await assert.rejects(build({ dockerfileContent: overFile }), /failed to create new directory: mkdir \/target: not a directory/);
  await assert.rejects(build({ dockerfileContent: overFile, buildkit: true }), /cannot copy to non-directory: \/target/);
});

test('Dockerfile COPY resolves destination links and rejects unsafe parent paths', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  const base = join(root, 'copy-path-base');
  await mkdir(base);
  await writeFile(join(base, 'file'), 'regular file');
  for (let index = 0; index < 41; index += 1) {
    await symlink('loop-' + ((index + 1) % 41), join(base, 'loop-' + index));
  }
  await saveFilesystemImage(images, { rootfsPath: base, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['copy-path-base:latest'], history: [], createdBy: 'copy path fixture' });
  await writeFile(join(context, 'value'), 'copied value');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);

  await assert.rejects(build({ dockerfileContent: 'FROM copy-path-base\nCOPY value /file/child\n' }),
    /failed to copy files: lstat \/file\/child: not a directory/);
  await assert.rejects(build({ dockerfileContent: 'FROM copy-path-base\nCOPY value /file/child\n', buildkit: true }),
    /mkdir \/file: not a directory/);
  await assert.rejects(build({ dockerfileContent: 'FROM copy-path-base\nCOPY value /loop-0/child\n' }),
    /path contains too many symbolic links/);
});

test('Dockerfile ADD --chown applies ownership to extracted files and symbolic links', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  const contents = join(root, 'payload');
  await mkdir(contents);
  await writeFile(join(contents, 'file'), 'archive file');
  await symlink('file', join(contents, 'link'));
  execFileSync('tar', ['-cf', join(context, 'payload.tar'), '-C', contents, '.']);
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);

  const uid = process.getuid();
  const gid = process.getgid();
  const originalGetuid = process.getuid;
  let image;
  process.getuid = () => 0;
  try {
    image = await build({ buildkit: true, dockerfileContent: `FROM scratch\nADD --chown=${uid}:${gid} payload.tar /out/\n` });
  } finally {
    process.getuid = originalGetuid;
  }

  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  for (const path of ['out/file', 'out/link']) {
    const info = await lstat(join(output, path));
    assert.deepEqual([info.uid, info.gid], [uid, gid], path);
  }
});

test('RUN rejects unsafe mount destinations', async (t) => {
  const { context, build } = await fixture(t);
  for (const [target, expected] of [
    ['/unsafe/../path', /Invalid build mount destination/],
    ['/', /cannot replace the root filesystem/],
  ]) {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY Dockerfile /file\nRUN true\n',
      runHostConfig: { Mounts: [{ Type: 'bind', Source: context, Target: target }] } }), expected, target);
  }
});

test('Dockerfile shell words, variable defaults and build context names preserve edge cases', async (t) => {
  const { build } = await fixture(t);
  const image = await build({ dockerfileContent: [
    'ARG EMPTY=',
    'FROM scratch',
    'ENV EMPTY=${EMPTY:-fallback} SKIP=${EMPTY:+set} MESSAGE="hello\\ world"',
    'LABEL expanded="$EMPTY" quoted="$MESSAGE"',
  ].join('\n') + '\n',
    namedContexts: { 'invalid context@@': async () => {throw new Error('unmatched context must not load');} },
  });
  assert.deepEqual(image.config.config.Labels, { expanded: 'fallback', quoted: 'hello\\ world' });
});

test('Dockerfile metadata instructions update image configuration', async (t) => {
  const { build } = await fixture(t);
  const image = await build({ dockerfileContent: [
    'FROM scratch',
    'MAINTAINER build-team',
    'STOPSIGNAL SIGTERM',
    'ONBUILD ENV RELEASE=stable',
    'HEALTHCHECK NONE',
    'SHELL ["/bin/custom", "-c"]',
    'CMD ["run"]',
    'ENTRYPOINT ["/entrypoint"]',
    'EXPOSE 8080/tcp',
    'VOLUME /data',
  ].join('\n') + '\n' });
  assert.equal(image.config.author, 'build-team');
  assert.equal(image.config.config.StopSignal, 'SIGTERM');
  assert.deepEqual(image.config.config.OnBuild, ['ENV RELEASE=stable']);
  assert.equal(image.config.config.Healthcheck.Test[0], 'NONE');
  assert.deepEqual(image.config.config.Shell, ['/bin/custom', '-c']);
  assert.deepEqual(image.config.config.Cmd, ['run']);
  assert.deepEqual(image.config.config.Entrypoint, ['/entrypoint']);
  assert.deepEqual(image.config.config.ExposedPorts, { '8080/tcp': {} });
  assert.deepEqual(image.config.config.Volumes, { '/data': {} });

  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nSHELL []\n' }), /line 2: SHELL requires at least one argument/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nUNSUPPORTED value\n' }), /^DockerfileError: dockerfile parse error on line 2: unknown instruction: UNSUPPORTED$/);
});

test('Native build exports retain maximum cache layers and track stage environment', async (t) => {
  const { build } = await fixture(t);
  let nodes;
  const image = await build({ dockerfileContent: [
    'ARG BUILD_LABEL=local',
    'FROM scratch',
    'ARG BUILD_LABEL',
    'ARG STAGE_LABEL=ready',
    'ENV BUILD_LABEL=$BUILD_LABEL STAGE_LABEL=$STAGE_LABEL',
    'COPY Dockerfile /Dockerfile',
  ].join('\n') + '\n',
  nativeCache: { exportMode: 'max', onExport(value) {nodes = value;} } });
  assert.ok(nodes?.length);
  assert.ok(image.config.config.Env.includes('BUILD_LABEL=local'));
  assert.ok(image.config.config.Env.includes('STAGE_LABEL=ready'));
});

test('Native cache imports layers from a local base image', async (t) => {
  const { root, images, build } = await fixture(t);
  const baseRoot = join(root, 'native-base');
  await mkdir(baseRoot);
  await writeFile(join(baseRoot, 'base-file'), 'base');
  const base = await saveFilesystemImage(images, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['native-base:latest'], history: [], createdBy: 'base' });
  let nodes;
  const image = await build({ dockerfileContent: 'FROM native-base\n', nativeCache: {
    exportMode: 'max', onExport(value) {nodes = value;},
  } });
  assert.deepEqual(image.manifest.layers, base.manifest.layers);
  assert.ok(nodes?.length);
});

test('Build cache snapshot failures preserve tar stderr details', async (t) => {
  const { root, build } = await fixture(t);
  const bin = join(root, 'broken-tar-bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nif [ "$1" = "--create" ]; then echo "snapshot rejected by fixture" >&2; exit 19; fi\nexec /usr/bin/tar "$@"\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY Dockerfile /file\n', noCache: false }),
      /snapshot rejected by fixture/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Build tags use canonical defaults and requested platform aliases normalize', async (t) => {
  const { build } = await fixture(t);
  const image = await build({ dockerfileContent: 'FROM scratch\n', tags: ['example.test/team/image'], platform: 'linux/arm/7' });
  assert.deepEqual(image.repoTags, ['example.test/team/image:latest']);
  assert.deepEqual(image.platform, { os: 'linux', architecture: 'arm', variant: 'v7' });
});

test('Native build reports copy subprocess failures with stderr detail', async (t) => {
  const { root, build } = await fixture(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const copy = join(bin, 'cp');
  await writeFile(copy, '#!/bin/sh\nprintf "copy rejected by fixture\\n" >&2\nexit 23\n');
  await chmod(copy, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch AS base\nFROM base\n' }),
      (error) => error.statusCode === 500 && /copy rejected by fixture/.test(error.message));
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Native Dockerfile copies preserve named ownership from earlier stages', async (t) => {
  const { context, archive, build } = await fixture(t);
  await writeFile(join(context, 'passwd'), 'builder:x:1234:2345::/:/bin/sh\n');
  await writeFile(join(context, 'group'), 'builders:x:2345:\n');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  let nodes;
  await build({ dockerfileContent: [
    'FROM scratch',
    'COPY passwd /etc/passwd',
    'COPY group /etc/group',
    'COPY --chown=builder:builders Dockerfile /owned',
    'COPY --chown=builder Dockerfile /owned-user',
  ].join('\n') + '\n', nativeCache: { exportMode: 'max', onExport(value) {nodes = value;} } });
  assert.ok(nodes?.length);
});

test('Dockerfile ONBUILD triggers reject invalid and forbidden instructions', async (t) => {
  const { root, images, build } = await fixture(t);
  for (const [tag, triggers, expected] of [
    ['invalid-trigger', [''], /Invalid ONBUILD instruction/],
    ['forbidden-trigger', ['FROM scratch'], /ONBUILD does not support FROM/],
  ]) {
    const rootfsPath = join(root, tag);
    await mkdir(rootfsPath);
    await saveFilesystemImage(images, { rootfsPath, platform: { os: 'linux', architecture: 'amd64' },
      config: { OnBuild: triggers }, tags: [tag], history: [], createdBy: tag });
    await assert.rejects(build({ dockerfileContent: `FROM ${tag}\n` }), expected, tag);
  }
});

test('Dockerfile inspection includes unnamed stages and multiline stage locations', () => {
  const source = '# overview\nFROM scratch ' + String.fromCharCode(92) + '\n AS final\n';
  const targets = JSON.parse(dockerfileTargets(source)['result.json']);
  assert.deepEqual(targets.targets[0], {
    name: 'final', default: true, base: 'scratch',
    location: { sourceIndex: 0, ranges: [{ start: { line: 2, character: 0 }, end: { line: 3, character: 0 } }] },
  });
  const outline = JSON.parse(dockerfileOutline('FROM scratch\n', undefined, {})['result.json']);
  assert.equal(outline.name, undefined);
  assert.equal(outline.args, undefined);
});

test('Dockerfile parsing tolerates unknown directives and terminal continuations', () => {
  const source = '# vendor=example\nFROM scratch' + String.fromCharCode(92);
  const targets = JSON.parse(dockerfileTargets(source)['result.json']);
  assert.equal(targets.targets[0].base, 'scratch');

  assert.doesNotThrow(() => dockerfileOutline([
    'FROM scratch',
    'RUN echo <<   EOF',
    'body',
    'EOF',
    "RUN echo <<'UNCLOSED",
  ].join('\n'), undefined, {}));
  assert.doesNotThrow(() => dockerfileOutline('FROM scratch\nRUN echo <<\n', undefined, {}));
});

test('Dockerfile inspection follows directives, dependencies, mount metadata and heredocs', () => {
  const source = '\uFEFF# syntax=docker/dockerfile:1\r\n# escape=`\r\nARG BASE=scratch\r\n'
    + '# final public image\r\nFROM ${BASE} AS base\r\nARG RELEASE=stable\r\nENV RELEASE=${RELEASE}\r\n'
    + 'FROM base AS `\r\nfinal\r\n'
    + 'RUN --mount=type=bind,from=0,source=.,target=/source --mount=type=secret,id=token,required=true '
    + '--mount=type=ssh,id=agent echo ready\r\nCOPY --from=base /source /copy\r\n'
    + 'RUN echo <<EOF <<-"TABS"\r\nfirst body\r\nEOF\r\n\tsecond body\r\n\tTABS\r\n';
  const targets = JSON.parse(dockerfileTargets(source)['result.json']);
  assert.deepEqual(targets.targets.map(({ name }) => name), ['base', 'final']);
  const outline = JSON.parse(dockerfileOutline(source, 'final', {})['result.json']);
  assert.equal(outline.name, 'final');
  assert.deepEqual(outline.args.map(({ name }) => name), ['BASE', 'RELEASE']);
  assert.deepEqual(outline.secrets.map(({ name, required }) => [name, required]), [['token', true]]);
  assert.deepEqual(outline.ssh.map(({ name }) => name), ['agent']);
  assert.throws(() => dockerfileTargets('# escape=/\nFROM scratch\n'), /invalid escape token '\/' does not match ` or \\/);
  assert.throws(() => dockerfileTargets('FROM scratch\nRUN <<EOF\nmissing terminator\n'), /unterminated heredoc/);
});

test('Build glob patterns handle recursive paths, classes and escaping', () => {
  assert.equal(globRegex('tree/**/file?.[a-z]').test('tree/nested/file1.c'), true);
  assert.equal(globRegex('tree/**').test('tree/a/b'), true);
  assert.equal(globRegex('tree/**file').test('tree/nested/file'), true);
  assert.equal(globRegex('file\\*.txt').test('file*.txt'), true);
  assert.equal(globRegex('[^0-9].txt').test('a.txt'), true);
  assert.equal(globRegex('[\\-]').test('-'), true);
  for (const pattern of ['[', '[]', '[a', 'dangling\\']) {
    assert.throws(() => globRegex(pattern), /Invalid path pattern/);
  }
  assert.throws(() => globRegex('[z-a]'), /Invalid path pattern/);
});

test('Dockerfile outline parses quoted mount values and secret aliases', () => {
  const source = [
    'FROM scratch AS base',
    'RUN --mount=type=cache,\\"id=cache,one\\",target=/cache,sharing=locked,mode=0755,uid=12,gid=34,rw true',
    'RUN --mount=type=secret,\\"source=secret,one\\",env=TOKEN,required=1,mode=0400,uid=7,gid=8 true',
    'RUN --mount=type=secret,id=default-secret,required=false true',
    'RUN --mount=type=ssh,target=/run/agent,id=agent,required=0 true',
  ].join('\n');
  const result = JSON.parse(dockerfileOutline(source, undefined, {})['result.json']);
  assert.deepEqual(result.secrets.map(({ name, required }) => [name, required]), [
    ['secret,one', true], ['default-secret', undefined],
  ]);
  assert.deepEqual(result.ssh.map(({ name, required }) => [name, required]), [['agent', undefined]]);
});

test('Dockerfile outline rejects malformed RUN mount quoting and option combinations', () => {
  for (const [mount, expected] of [
    ['type=bind,source=/seed', /invalid mount target "\/"/],
    ['type=secret,id=token,required=maybe', /invalid value for required: maybe/],
    ['type=cache,target=/cache,uid=4294967296', /invalid value 4294967296 for uid/],
    ['type=tmpfs,target=/x,other', /invalid field 'other' must be a key=value pair/],
  ]) {
    assert.throws(() => dockerfileOutline('FROM scratch\nRUN --mount=' + mount + ' true\n', undefined, {}), expected, mount);
  }
  // Docker accepts these.
  for (const mount of ['type=secret,id="unterminated', 'type=bind,target=/input,from=', 'type=bind,source=one,src=two,target=/input',
    'type=bind,target=/input,ro,rw']) {
    assert.doesNotThrow(() => dockerfileOutline('FROM scratch\nRUN --mount=' + mount + ' true\n', undefined, {}), mount);
  }
});

test('COPY --parents accepts a pattern that matches nothing and reports a missing file', async (t) => {
  const { context, archive, build } = await fixture(t);
  await mkdir(join(context, 'tree', 'nested'), { recursive: true });
  await writeFile(join(context, 'tree', 'nested', 'value'), 'value');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const parents = (source) => build({ buildkit: true, dockerfileContent: 'FROM scratch\nCOPY --parents ' + source + ' /out/\n' });
  assert.ok((await parents('tree/./missing*/value')).id);
  await assert.rejects(parents('tree/./missing/value'), /failed to compute cache key: "\/tree\/missing\/value": not found/);
});

test('Dockerfile outline separates recognized RUN options from command arguments', () => {
  assert.doesNotThrow(() => dockerfileOutline('FROM scratch\nRUN --network=host echo --custom=value ready\n', undefined, {}));
  assert.throws(() => dockerfileOutline('FROM scratch\nRUN --network=host --custom=value echo\n', undefined, {}), /unknown flag: --custom/);
  assert.throws(() => dockerfileOutline('FROM scratch\nRUN --mount=type=bind,target=/input,source=/bad\u0000path echo\n', undefined, {}),
    /invalid character/);
});

test('Dockerfile build contexts support comments, blanks and re-included ignore patterns', async (t) => {
  const { root, context, archive, build, images } = await fixture(t);
  await writeFile(join(context, 'skip.tmp'), 'ignored');
  await writeFile(join(context, 'keep.tmp'), 'included');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await build({ dockerfileContent: 'FROM scratch\nCOPY . /app\n',
    dockerignoreContent: '# documentation\n\n*.tmp\n!keep.tmp\n' });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'app', 'keep.tmp'), 'utf8'), 'included');
  await assert.rejects(readFile(join(output, 'app', 'skip.tmp')), { code: 'ENOENT' });
});

test('Dockerfile linked copies preserve directories, ownership and exclusions', async (t) => {
  const { root, context, archive, images, build } = await fixture(t);
  await mkdir(join(context, 'tree', 'skip'), { recursive: true });
  await writeFile(join(context, 'tree', 'keep'), 'included');
  await writeFile(join(context, 'tree', 'skip', 'omit'), 'excluded');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await build({ dockerfileContent: [
    'FROM scratch',
    'COPY --link --chown=0:0 --exclude=skip/** tree /output',
  ].join('\n') + '\n' });
  const output = join(root, 'linked-copy-output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'output', 'keep'), 'utf8'), 'included');
  await assert.rejects(readFile(join(output, 'output', 'skip', 'omit')), { code: 'ENOENT' });
});

test('Dockerfile COPY parents preserve paths after the pivot and LABEL accepts legacy values', async (t) => {
  const { root, context, archive, build, images } = await fixture(t);
  await mkdir(join(context, 'tree', 'nested'), { recursive: true });
  await writeFile(join(context, 'tree', 'nested', 'value'), 'preserved');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);

  const image = await build({ dockerfileContent: [
    'FROM scratch',
    'LABEL description human readable label',
    'COPY --parents tree/./nested/value /out/',
    'COPY --parents ./tree/./nested/value /out-prefixed/',
  ].join('\n') + '\n' });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out', 'nested', 'value'), 'utf8'), 'preserved');
  assert.equal(await readFile(join(output, 'out-prefixed', 'nested', 'value'), 'utf8'), 'preserved');
  assert.deepEqual(image.config.config.Labels, { description: 'human readable label' });
});

test('COPY rejects a heredoc as its destination', async (t) => {
  const { build } = await fixture(t);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY Dockerfile Dockerfile Dockerfile <<EOF\nbody\nEOF\n' }),
    /line 2: COPY cannot accept a heredoc as a destination/);
});

test('COPY heredocs create files from spaced delimiters', async (t) => {
  const { root, images, build } = await fixture(t);
  const image = await build({ dockerfileContent: 'FROM scratch\nCOPY << EOF /payload.txt\nheredoc payload\nEOF\n' });
  const output = join(root, 'heredoc-output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'payload.txt'), 'utf8'), 'heredoc payload\n');
});

test('ADD downloads remote files, verifies checksums and cleans custom fetch paths', async (t) => {
  const { root, images, build } = await fixture(t);
  const content = Buffer.from('remote build payload');
  const checksum = 'sha256:' + createHash('sha256').update(content).digest('hex');
  let customFetches = 0;
  const fetched = await build({ dockerfileContent: `FROM scratch\nADD https://downloads.example.test/payload.txt /remote/\n`,
    fetchRemoteSource: async (_url, _expectedChecksum, destination) => {
      customFetches += 1;
      await writeFile(destination, content);
      return destination;
    } });
  const output = join(root, 'remote-output');
  await prepareContainerRootfs(images, fetched, output);
  assert.equal(await readFile(join(output, 'remote', 'source'), 'utf8'), content.toString());
  assert.equal(customFetches, 1);
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-add-')), []);

  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), signal: init?.signal });
    return new Response(content, { status: 200 });
  });
  const downloaded = await build({ dockerfileContent: `FROM scratch\nADD --checksum=${checksum} https://downloads.example.test/checksum.txt /checked/\n` });
  const checked = join(root, 'checked-output');
  await prepareContainerRootfs(images, downloaded, checked);
  assert.equal(await readFile(join(checked, 'checked', 'checksum.txt'), 'utf8'), content.toString());
  await assert.rejects(build({ dockerfileContent: `FROM scratch\nADD --checksum=sha256:${'0'.repeat(64)} https://downloads.example.test/bad.txt /bad/\n` }),
    /ADD checksum mismatch/);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ url }) => url.startsWith('https://downloads.example.test/')));
});

test('Dockerfile build parsing rejects malformed checksums and unsafe source paths', async (t) => {
  const { context, archive, build } = await fixture(t);
  await writeFile(join(context, 'value'), 'value');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY <<EOF value /output\nbody\nEOF\n' }),
    /more than one source file, the destination must be a directory/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nADD --checksum=' + 'a'.repeat(64) + ' value /output\n' }),
    /checksum requires HTTP\(S\) or Git sources/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nRUN --mount=type=bind,source=../escape,target=/input true\n' }),
    /failed to compute cache key: "\/escape": not found/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nADD --checksum=sha256:' + '0'.repeat(64) + ' value /output\n' }),
    /checksum requires HTTP\(S\) or Git sources/);
});

test('Dockerfile command parsing rejects malformed JSON arrays and quoted values', async (t) => {
  const { build } = await fixture(t);
  // Text that is no JSON array is a shell command.
  const image = await build({ dockerfileContent: 'FROM scratch\nCMD [unterminated]\n' });
  assert.deepEqual(image.config.config.Cmd, ['/bin/sh', '-c', '[unterminated]']);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCMD [1]\n' }), /when using JSON array syntax, arrays must be comprised of strings only/);
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nENV VALUE="unfinished\n' }), /unexpected end of statement while looking for matching double-quote/);
});

test('Build contexts keep unusual file names and refuse names that leave the context', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-context-names-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  const names = ['unit\\x2dname.slice', 'new\nline', 'back\\..\\slash', 'é'];
  for (const name of names) {await writeFile(join(source, name), name);}
  await writeFile(join(root, 'outside'), 'outside');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['--create', '--file=' + archive, '--directory=' + source, '.']);
  await extractBuildContext(archive, join(root, 'extracted'));
  assert.deepEqual((await readdir(join(root, 'extracted'))).sort(), [...names].sort());
  execFileSync('tar', ['--create', '--absolute-names', '--file=' + archive, '--directory=' + source, '../outside']);
  await assert.rejects(extractBuildContext(archive, join(root, 'refused')), { statusCode: 400, message: 'Build context contains an unsafe path: ../outside' });
});
