import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/index.js';
import { buildImage } from '../dist/images/build.js';
import { ImageStore } from '../dist/images/store.js';
import { createImageIndex, saveFilesystemImage } from '../dist/images/create.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { buildContainers } from './fixtures/build-containers.mjs';

async function fixture(t, dockerfile) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-stages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), dockerfile);
  await writeFile(join(context, 'value'), 'reachable');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const options = { dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    onProgress() {}, pruneStages: true };
  const build = (extra) => buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), { ...options, ...extra });
  return { root, images, build, archive };
}

test('Dockerfile COPY follows destination links while linked copies create independent directories', async (t) => {
  const { root, images, build } = await fixture(t, 'FROM copy-base\nCOPY value /alias/\nCOPY value /relative-alias/nested/value\n'
    + 'COPY --link value /linked/deep/\n');
  const source = join(root, 'base');
  await mkdir(join(source, 'actual'), { recursive: true});
  await symlink('/actual', join(source, 'alias'));
  await symlink('actual', join(source, 'relative-alias'));
  await symlink('/actual', join(source, 'linked'));
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['copy-base:latest'], history: [], createdBy: 'base' });
  const image = await build({ buildkit: true });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'actual/value'), 'utf8'), 'reachable');
  assert.equal(await readFile(join(output, 'actual/nested/value'), 'utf8'), 'reachable');
  assert.equal((await lstat(join(output, 'alias'))).isSymbolicLink(), true);
  assert.equal((await lstat(join(output, 'linked'))).isDirectory(), true);
  assert.equal(await readFile(join(output, 'linked/deep/value'), 'utf8'), 'reachable');
  await assert.rejects(lstat(join(output, 'actual/deep')), { code: 'ENOENT' });
});

test('WORKDIR gives new directories to the user of the stage in BuildKit builds only', async (t) => {
  const { root, images, build } = await fixture(t, 'FROM user-base\nUSER app\nWORKDIR /srv/app/data\nUSER 1234\nWORKDIR /numeric\n'
    + 'USER app:staff\nWORKDIR /grouped\nUSER unknown\nWORKDIR /fallback\n');
  const source = join(root, 'base');
  await mkdir(join(source, 'etc'), { recursive: true });
  await mkdir(join(source, 'srv'));
  await writeFile(join(source, 'etc/passwd'), 'root:x:0:0::/:\napp:x:100:101::/:\n');
  await writeFile(join(source, 'etc/group'), 'staff:x:50:\n');
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['user-base:latest'], history: [], createdBy: 'base' });
  const owners = async (image) => {
    const entries = {};
    for (const layer of image.manifest.layers) {
      const list = execFileSync('tar', ['-tvf', images.blobPath(layer.digest), '--numeric-owner'], { encoding: 'utf8' });
      for (const line of list.trim().split('\n')) {
        const [, owner, , , , path] = line.split(/\s+/);
        entries[path.replace(/^\.\//, '').replace(/\/$/, '')] = owner;
      }
    }
    return ['srv/app', 'srv/app/data', 'numeric', 'grouped', 'fallback'].map((path) => entries[path]);
  };
  assert.deepEqual(await owners(await build({ buildkit: true })), ['100/101', '100/101', '1234/1234', '100/50', '0/0']);
  // The classic builder must not take the layers of the first build from the cache.
  assert.deepEqual(await owners(await build({})), ['0/0', '0/0', '0/0', '0/0', '0/0']);
});

test('Dockerfile COPY and ADD apply symbolic permissions per source entry', async (t) => {
  const { root, images, build, archive } = await fixture(t, `FROM scratch AS base
COPY --chmod=u=rwX,go=rX tree/ /app/
ADD --chmod=+x value /value
FROM scratch
COPY --from=base --chmod=g=u /app/plain /copied
COPY --from=base /app/ /app/
COPY --from=base /value /value
`);
  const context = join(root, 'context');
  await mkdir(join(context, 'tree', 'sub'), { recursive: true });
  await writeFile(join(context, 'tree', 'plain'), 'plain');
  await writeFile(join(context, 'tree', 'tool'), 'tool');
  await chmod(join(context, 'tree', 'plain'), 0o600);
  await chmod(join(context, 'tree', 'tool'), 0o700);
  await chmod(join(context, 'tree', 'sub'), 0o700);
  await chmod(join(context, 'value'), 0o644);
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await build({});
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  for (const [path, mode] of [['app/plain', 0o644], ['app/tool', 0o755], ['app/sub', 0o755], ['copied', 0o664], ['value', 0o755]]) {
    assert.equal((await lstat(join(output, path))).mode & 0o7777, mode, path);
  }
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY --chmod=u+z value /value\n' }), /invalid chmod parameter: "u\+z". it should be octal string and between 0 and 07777, or a symbolic mode/);
});

test('Dockerfile ADD preserves requested ownership for files, directories and links in compressed archives', async (t) => {
  const { root, images, build, archive } = await fixture(t, 'FROM scratch\nADD --chown=1234:4321 payload.tar.gz /out/\n');
  const payload = join(root, 'payload');
  await mkdir(join(payload, 'nested'), { recursive: true });
  await writeFile(join(payload, 'nested', 'value'), 'payload');
  await symlink('value', join(payload, 'nested', 'link'));
  const context = join(root, 'context');
  execFileSync('tar', ['-czf', join(context, 'payload.tar.gz'), '-C', payload, '.']);
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await build({ buildkit: true });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/nested/link'), 'utf8'), 'payload');
  const paths = ['out/nested', 'out/nested/value', 'out/nested/link'];
  if (process.getuid?.() === 0) {
    for (const path of paths) {
      const info = await lstat(join(output, path));
      assert.deepEqual([info.uid, info.gid], [1234, 4321], path);
    }
  } else {
    const { readOwnership } = await import('../dist/images/root-ownership.js');
    const owners = await readOwnership(output);
    for (const path of paths) {assert.deepEqual(owners.get(path), { uid: 1234, gid: 4321 }, path);}
  }
});

test('BuildKit builds only reachable stages while legacy builds remain sequential', async (t) => {
  const { root, images, build } = await fixture(t, `ARG BASE=scratch
FROM $BASE AS base
COPY value /value
FROM scratch AS unused
COPY missing /missing
FROM base AS middle
COPY --from=0 /value /copied
FROM scratch AS final
COPY --from=2 /copied /result
`);
  const final = await build({});
  const output = join(root, 'output');
  await prepareContainerRootfs(images, final, output);
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'reachable');
  const middle = await build({ target: 'middle' });
  const middleOutput = join(root, 'middle');
  await prepareContainerRootfs(images, middle, middleOutput);
  assert.equal(await readFile(join(middleOutput, 'copied'), 'utf8'), 'reachable');
  await assert.rejects(build({ pruneStages: false }), /missing/);
});

test('BuildKit orders forward references and discovers inherited ONBUILD dependencies', async (t) => {
  const { root, images, build } = await fixture(t, `FROM scratch AS unused
COPY missing /missing
FROM scratch AS base
ONBUILD COPY --from=payload /value /triggered
FROM BASE AS child
FROM scratch AS payload
COPY value /value
FROM child AS final
COPY --from=FORWARD /value /forward
FROM scratch AS forward
COPY value /value
`);
  const image = await build({ target: 'FINAL' });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'triggered'), 'utf8'), 'reachable');
  assert.equal(await readFile(join(output, 'forward'), 'utf8'), 'reachable');
});

test('COPY --from takes no variables', async (t) => {
  const { build } = await fixture(t, `FROM scratch AS final
ARG SOURCE=payload
COPY --from=$SOURCE /value /result
`);
  await assert.rejects(build({ buildkit: true }), { message: 'variable expansion is not supported for --from, '
    + 'define a new stage with FROM using ARG from global scope as a workaround' });
  await assert.rejects(build({ buildkit: false }), /^ImageEngineError: invalid from flag value \$SOURCE: invalid reference format/);
});

test('BuildKit discovers dependencies from an image ONBUILD trigger', async (t) => {
  const { root, images, build } = await fixture(t, `FROM scratch AS unused
COPY missing /missing
FROM trigger-base AS final
FROM scratch AS payload
COPY value /value
`);
  const base = join(root, 'base');
  await mkdir(base);
  await saveFilesystemImage(images, { rootfsPath: base, platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: { OnBuild: ['COPY --from=payload /value /triggered'] }, tags: ['trigger-base:latest'], history: [], createdBy: 'base' });
  const image = await build({ target: 'final' });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'triggered'), 'utf8'), 'reachable');
});

test('BuildKit reports circular stage dependencies', async (t) => {
  const { build } = await fixture(t, `FROM scratch AS first
COPY --from=second /value /value
FROM scratch AS second
COPY --from=first /value /value
`);
  await assert.rejects(build({}), /Circular dependency detected in build stages/);
});

test('Dockerfile images retain base layers and record each stage instruction', async (t) => {
  const { root, images, build } = await fixture(t, `FROM layer-base AS first
COPY value /a
ENV EXAMPLE=one
FROM first AS final
COPY value /b
WORKDIR /work
CMD ["/bin/sh"]
`);
  const source = join(root, 'base');
  await mkdir(source);
  await writeFile(join(source, 'base-file'), 'base');
  execFileSync('python3', ['-c', "import os,sys; os.setxattr(sys.argv[1], 'user.example', b'value')", join(source, 'base-file')]);
  const base = await saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: {}, tags: ['layer-base:latest'], history: [], createdBy: 'base' });
  for (const noCache of [true, false, false]) {
    const image = await build({ noCache });
    assert.deepEqual(image.manifest.layers[0], base.manifest.layers[0]);
    assert.equal(image.manifest.layers.length, 4);
    assert.equal(image.config.rootfs.diff_ids.length, 4);
    assert.deepEqual(image.config.history.slice(1).map(({ created_by, empty_layer }) => [created_by, !!empty_layer]), [
      ['/bin/sh -c #(nop) COPY value in /a ', false], ['/bin/sh -c #(nop)  ENV EXAMPLE=one', true],
      ['/bin/sh -c #(nop) COPY value in /b ', false], ['/bin/sh -c #(nop) WORKDIR /work', false], ['/bin/sh -c #(nop)  CMD ["/bin/sh"]', true],
    ]);
    const output = await mkdtemp(join(root, 'layer-output-'));
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'base-file'), 'utf8'), 'base');
    assert.equal(execFileSync('python3', ['-c', "import os,sys; print(os.getxattr(sys.argv[1], 'user.example').decode())", join(output, 'base-file')], { encoding: 'utf8' }).trim(), 'value');
    assert.equal(await readFile(join(output, 'a'), 'utf8'), 'reachable');
    assert.equal(await readFile(join(output, 'b'), 'utf8'), 'reachable');
  }
});

test('Dockerfile builds select the requested base platform for fresh and cached builds', async (t) => {
  const { root, images, build } = await fixture(t, 'FROM platform-base\nCOPY value /result\n');
  const variants = [];
  for (const architecture of ['amd64', 'arm64']) {
    const source = join(root, architecture);
    await mkdir(source);
    await writeFile(join(source, 'architecture'), architecture);
    variants.push(await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture },
      config: { Labels: { architecture } }, tags: [], history: [], createdBy: 'base' }));
  }
  await createImageIndex(images, variants);
  await images.tag(variants[0].id, 'platform-base', undefined, true);
  for (const platform of ['linux/arm64', 'linux/amd64', 'linux/arm64']) {
    const image = await build({ platform });
    const architecture = platform.split('/')[1];
    assert.equal(image.platform.architecture, architecture);
    assert.equal(image.config.config.Labels.architecture, architecture);
    const output = await mkdtemp(join(root, 'platform-output-'));
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'architecture'), 'utf8'), architecture);
  }
  const cross = await build({ platform: 'linux/arm64', dockerfileContent: 'FROM --platform=linux/amd64 platform-base\n' });
  assert.equal(cross.platform.architecture, 'arm64');
  assert.equal(cross.config.architecture, 'arm64');
  assert.equal(cross.config.config.Labels.architecture, 'amd64');
  const copied = await build({ platform: 'linux/arm64', dockerfileContent: 'FROM scratch\nCOPY --from=platform-base /architecture /copied\n' });
  const output = await mkdtemp(join(root, 'copy-platform-'));
  await prepareContainerRootfs(images, copied, output);
  assert.equal(await readFile(join(output, 'copied'), 'utf8'), 'arm64');
});

test('Dockerfile builds use canonical platform names and variants', async (t) => {
  const { build } = await fixture(t, 'FROM scratch\nARG TARGETPLATFORM\nLABEL platform=$TARGETPLATFORM\n');
  for (const [requested, platform, label] of [
    ['linux/aarch64/v8', { os: 'linux', architecture: 'arm64' }, 'linux/arm64'],
    ['linux/armhf', { os: 'linux', architecture: 'arm', variant: 'v7' }, 'linux/arm/v7'],
    ['linux/arm64/9.0', { os: 'linux', architecture: 'arm64', variant: 'v9' }, 'linux/arm64/v9'],
  ]) {
    const image = await build({ platform: requested });
    assert.deepEqual(image.platform, platform);
    assert.equal(image.config.config.Labels.platform, label);
  }
});

test('Dockerfile RUN excludes runtime files and mounted paths from image layers', async (t) => {
  const { root, images, archive } = await fixture(t, 'FROM scratch\nCOPY value /a\nCOPY value /mounted/original\n'
    + 'COPY value /bound/original\nRUN --mount=type=tmpfs,target=/cache echo ok\nCOPY value /b\n');
  const containers = buildContainers(async ({ rootfs }) => {
    await images.garbageCollectBlobs();
    for (const [path, content] of [['etc/hosts', 'runtime'], ['cache/data', 'temporary'], ['mounted/runtime', 'temporary'],
      ['bound/runtime', 'temporary'], ['result', 'persisted']]) {
      await mkdir(dirname(join(rootfs, path)), { recursive: true });
      await writeFile(join(rootfs, path), content);
    }
  });
  const image = await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
    runHostConfig: { Mounts: [{ Type: 'bind', Source: '/host', Target: '/mounted' }], Binds: ['/host:/bound:ro'] },
  });
  assert.equal(image.manifest.layers.length, 5);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'persisted');
  await assert.rejects(lstat(join(output, 'etc')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(output, 'cache')), { code: 'ENOENT' });
  for (const directory of ['mounted', 'bound']) {
    assert.equal(await readFile(join(output, directory, 'original'), 'utf8'), 'reachable');
    await assert.rejects(lstat(join(output, directory, 'runtime')), { code: 'ENOENT' });
  }
});

test('Concurrent Dockerfile builds keep their temporary images independent', { timeout: 10000 }, async (t) => {
  const { root, images, archive } = await fixture(t, 'FROM scratch\nRUN echo hello\n');
  const roots = new Set();
  let release;
  const bothStarted = new Promise((resolve) => {release = resolve;});
  const containers = buildContainers(async ({ rootfs, id }) => {
    roots.add(rootfs);
    if (roots.size === 2) {release();}
    await bothStarted;
    await writeFile(join(rootfs, 'who'), id);
  });
  const options = { dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    noCache: true, onProgress() {} };
  const build = () => buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), options);
  const built = await Promise.all([build(), build()]);
  assert.equal(roots.size, 2);
  assert.notEqual(built[0].id, built[1].id);
  assert.deepEqual((await images.list()).map(({ id }) => id).sort(), built.map(({ id }) => id).sort());
});

test('Build cache imports match the requested build and recover from invalid local records', async (t) => {
  const { root, images, build } = await fixture(t, 'FROM scratch\nCOPY value /value\n');
  const original = await build({ noCache: true, pruneStages: false, tags: ['cache-base:latest'] });
  const other = await build({ noCache: true, pruneStages: false, tags: ['cache-other:latest'],
    dockerfileContent: 'FROM scratch\nLABEL other=yes\n' });
  const key = original.manifest.annotations['io.docker-typescript.build-cache.v1'];
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.notEqual(other.id, original.id);
  const cacheRoot = join(root, 'data', 'build-cache-v1');
  await rm(cacheRoot, { recursive: true, force: true });
  await mkdir(cacheRoot);
  await writeFile(join(cacheRoot, key + '.json'), JSON.stringify({ version: 1, key, imageId: 'deleted-image' }));
  const find = images.find.bind(images);
  const requested = [];
  images.find = async (...args) => {requested.push(args[0]); return find(...args);};
  try {await build({ pruneStages: false, cacheFrom: [] });}
  finally {images.find = find;}
  assert.ok(requested.includes('deleted-image'));

  await rm(cacheRoot, { recursive: true, force: true });
  await mkdir(cacheRoot);
  await writeFile(join(cacheRoot, key + '.json'), '{invalid');
  const progress = [];
  const imported = await build({ pruneStages: false, cacheFrom: ['cache-other:latest', 'cache-base:latest'],
    tags: ['cache-imported:latest'], quiet: false, onProgress(event) {progress.push(event);} });
  assert.equal(imported.id, original.id);
  assert.equal((await images.find('cache-imported:latest')).id, original.id);
  assert.ok(progress.some((event) => event.stream?.endsWith(' ---> Using cache\n')));
  await rm(cacheRoot, { recursive: true, force: true });
  let requestedKey;
  const remote = await build({ pruneStages: false, tags: ['cache-remote:latest'], async remoteCache(candidate) {
    requestedKey = candidate;
    return original;
  } });
  assert.equal(requestedKey, key);
  assert.equal(remote.id, original.id);
  assert.equal((await images.find('cache-remote:latest')).id, original.id);
});

test('COPY cache distinguishes directory sticky bits', async (t) => {
  const { root, archive, build } = await fixture(t, 'FROM scratch\nCOPY folder /folder\n');
  const context = join(root, 'context');
  await mkdir(join(context, 'folder'));
  await writeFile(join(context, 'folder', 'value'), 'same');
  const instructionKey = async (mode) => {
    await chmod(join(context, 'folder'), mode);
    execFileSync('tar', ['-cf', archive, '-C', context, '.']);
    const keys = [];
    await build({ onInstructionCache: (key) => keys.push(key) });
    assert.equal(keys.length, 1);
    return keys[0];
  };
  const key = await instructionKey(0o755);
  assert.equal(await instructionKey(0o755), key);
  assert.notEqual(await instructionKey(0o1755), key);
});

test('ENV and ARG expand once and preserve quoted and escaped dollars', async (t) => {
  const { build } = await fixture(t, [
    'FROM scratch',
    'ENV HOME=/foo',
    "ARG RAW='$HOME'",
    'ARG TEXT="two words"',
    "ENV C='$HOME' D=\\$HOME E=$HOME F=$RAW G=$TEXT HOME=/bar H=$HOME",
    '',
  ].join('\n'));
  const image = await build({});
  assert.deepEqual(image.config.config.Env, [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/bar', 'C=$HOME', 'D=$HOME', 'E=/foo', 'F=$HOME', 'G=two words', 'H=/foo',
  ]);
});
