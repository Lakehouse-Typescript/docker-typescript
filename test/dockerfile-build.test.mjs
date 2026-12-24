import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/index.js';
import { buildImage } from '../dist/images/build.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';

async function fixture(t, dockerfile) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-dockerfile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), dockerfile);
  const archive = join(root, 'context.tar');
  const pack = () => execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const options = { dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    noCache: true, onProgress() {} };
  const build = (extra = {}, containers = {}) => buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), { ...options, ...extra });
  return { root, context, images, pack, build };
}

test('Dockerfile metadata instructions preserve arguments, defaults and image settings', async (t) => {
  const { pack, build } = await fixture(t, `ARG BASE=scratch
FROM $BASE
ARG VERSION=default
ENV NAME=example VERSION=$VERSION
LABEL owner=$NAME version=$VERSION
WORKDIR /app
USER 123:456
EXPOSE 80 53/udp
VOLUME ["/data", "/cache"]
SHELL ["/bin/bash", "-c"]
CMD echo ready
ENTRYPOINT ["/app/start"]
STOPSIGNAL SIGQUIT
HEALTHCHECK --interval=2s --timeout=1s --retries=4 CMD ["/app/check"]
ONBUILD COPY value /value
`);
  pack();
  const image = await build({ buildArgs: { VERSION: 'v2' }, labels: { release: 'stable' } });
  const config = image.config.config;
  assert.deepEqual(config.Env, ['NAME=example', 'VERSION=v2']);
  assert.deepEqual(config.Labels, { owner: 'example', version: 'v2', release: 'stable' });
  assert.equal(config.WorkingDir, '/app');
  assert.equal(config.User, '123:456');
  assert.deepEqual(config.ExposedPorts, { '80/tcp': {}, '53/udp': {} });
  assert.deepEqual(config.Volumes, { '/data': {}, '/cache': {} });
  assert.deepEqual(config.Cmd, ['/bin/bash', '-c', 'echo ready']);
  assert.deepEqual(config.Entrypoint, ['/app/start']);
  assert.deepEqual(config.Healthcheck, { Interval: 2000000000, Timeout: 1000000000, Retries: 4, Test: ['CMD', '/app/check'] });
  assert.equal(config.StopSignal, 'SIGQUIT');
  assert.deepEqual(config.OnBuild, ['COPY value /value']);
});

test('Dockerfile copies heredocs, extracts archives and applies context exclusions', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, `FROM scratch
ARG MESSAGE=hello
COPY <<EOF /message
$MESSAGE world
EOF
COPY <<'LITERAL' /literal
$MESSAGE
LITERAL
COPY --exclude=*.tmp tree/ /tree/
COPY --parents tree/./nested/value /parents/
ADD archive.tar /unpacked/
ADD --unpack=false archive.tar /archive.tar
`);
  await mkdir(join(context, 'tree', 'nested'), { recursive: true });
  await writeFile(join(context, 'tree', 'nested', 'value'), 'value');
  await writeFile(join(context, 'tree', 'skip.tmp'), 'excluded');
  const archiveSource = join(root, 'archive-source');
  await mkdir(archiveSource);
  await writeFile(join(archiveSource, 'inside'), 'archive');
  execFileSync('tar', ['-cf', join(context, 'archive.tar'), '-C', archiveSource, '.']);
  pack();
  const image = await build();
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'message'), 'utf8'), 'hello world\n');
  assert.equal(await readFile(join(output, 'literal'), 'utf8'), '$MESSAGE\n');
  assert.equal(await readFile(join(output, 'tree', 'nested', 'value'), 'utf8'), 'value');
  await assert.rejects(stat(join(output, 'tree', 'skip.tmp')), { code: 'ENOENT' });
  assert.equal(await readFile(join(output, 'parents', 'nested', 'value'), 'utf8'), 'value');
  assert.equal(await readFile(join(output, 'unpacked', 'inside'), 'utf8'), 'archive');
  assert.ok((await stat(join(output, 'archive.tar'))).size > 0);
});

test('Dockerfile COPY parents respects pivots and recursive patterns', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, `FROM scratch
COPY --parents tree/**/./nested/*.txt /pivot/
COPY --parents tree/./**/*.txt /relative/
COPY --parents tree/**/*.txt /full/
`);
  for (const name of ['one/nested/a.txt', 'two/deep/nested/b.txt', 'one/nested/deep/c.txt']) {
    const path = join(context, 'tree', name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, name);
  }
  pack();
  const image = await build();
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'pivot/nested/a.txt'), 'utf8'), 'one/nested/a.txt');
  assert.equal(await readFile(join(output, 'pivot/nested/b.txt'), 'utf8'), 'two/deep/nested/b.txt');
  for (const name of ['one/nested/a.txt', 'two/deep/nested/b.txt', 'one/nested/deep/c.txt']) {
    assert.equal(await readFile(join(output, 'relative', name), 'utf8'), name);
    assert.equal(await readFile(join(output, 'full/tree', name), 'utf8'), name);
  }
  await assert.rejects(stat(join(output, 'pivot/nested/deep/c.txt')), { code: 'ENOENT' });
});

test('RUN mounts use temporary secrets, reusable caches and isolated context copies', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, `FROM scratch
RUN --network=none --mount=type=bind,source=value,target=/source --mount=type=cache,id=cache,target=/cache,sharing=locked --mount=type=tmpfs,target=/tmp,size=2m --mount=type=secret,id=token,target=/run/token,env=TOKEN,required=true echo ok
`);
  await writeFile(join(context, 'value'), 'context');
  pack();
  const records = new Map();
  const bodies = [];
  const removed = [];
  const containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(body) {
      bodies.push(body);
      const rootfsPath = await mkdtemp(join(root, 'runner-'));
      await prepareContainerRootfs(images, await images.find(body.Image), rootfsPath);
      const id = String(records.size + 1);
      records.set(id, { rootfsPath });
      return { Id: id };
    },
    async start(id) {
      const body = bodies[Number(id) - 1];
      const mounts = body.HostConfig.Mounts;
      assert.equal(body.HostConfig.NetworkMode, 'none');
      assert.ok(body.Env.includes('TOKEN=secret-value'));
      assert.equal(await readFile(mounts.find((mount) => mount.Target === '/source').Source, 'utf8'), 'context');
      assert.equal(await readFile(mounts.find((mount) => mount.Target === '/run/token').Source, 'utf8'), 'secret-value');
      assert.deepEqual(mounts.find((mount) => mount.Target === '/tmp').TmpfsOptions, { SizeBytes: 2097152, Options: [['exec']] });
      await writeFile(join(mounts.find((mount) => mount.Target === '/cache').Source, 'cached'), 'cache');
      await writeFile(join(records.get(id).rootfsPath, 'result'), 'done');
    },
    async wait() {return { StatusCode: 0 };}, async logs() {return Buffer.alloc(0);}, async kill() {},
    async remove(id) {removed.push(id); await rm(records.get(id).rootfsPath, { recursive: true, force: true });},
  };
  const session = { async getSecret(id) {assert.equal(id, 'token'); return Buffer.from('secret-value');}, async listenSshAgent() {} };
  const image = await build({ buildSession: session }, containers);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'done');
  assert.deepEqual(removed, ['1']);
  for (const mount of bodies[0].HostConfig.Mounts.filter((entry) => ['/source', '/run/token'].includes(entry.Target))) {
    await assert.rejects(stat(mount.Source), { code: 'ENOENT' });
  }
  assert.equal(await readFile(join(bodies[0].HostConfig.Mounts.find((mount) => mount.Target === '/cache').Source, 'cached'), 'utf8'), 'cache');
  assert.ok(!(await readdir(images.dataRoot)).some((name) => name.startsWith('.build-run-secret-')));
});

test('Invalid RUN mounts and missing required secrets fail before starting containers', async (t) => {
  const { pack, build } = await fixture(t, 'FROM scratch\n');
  pack();
  for (const mount of ['type=unknown,target=/a', 'type=bind,target=relative', 'type=cache,target=/a,sharing=bad',
    'type=tmpfs,target=/a,size=bad', 'type=secret,id=token,required=true', 'type=ssh,id=default,required=true',
    'type=secret,id=token,mode=bad', 'type=bind,target=/a,ro,rw']) {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch\nRUN --mount=' + mount + ' echo ok\n' }), undefined, mount);
  }
});

test('RUN bind mounts read stages and images while isolating writable sources', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, `FROM scratch AS base
COPY value /value
FROM scratch
RUN --network=none --mount=type=bind,from=base,source=/value,target=/stage,rw --mount=type=bind,from=mount-base,source=/value,target=/image --mount=type=bind,from=scratch,target=/empty echo ready
COPY --from=base /value /original
`);
  await writeFile(join(context, 'value'), 'stage');
  pack();
  const imageRoot = join(root, 'mount-image');
  await mkdir(imageRoot);
  await writeFile(join(imageRoot, 'value'), 'image');
  await saveFilesystemImage(images, { rootfsPath: imageRoot, platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch },
    config: {}, tags: ['mount-base:latest'], history: [], createdBy: 'base' });
  let body, runner;
  const sources = [];
  const containers = {
    containers: { async get() {return { rootfsPath: runner };} },
    async create(value) {
      body = value;
      runner = await mkdtemp(join(root, 'runner-'));
      await prepareContainerRootfs(images, await images.find(value.Image), runner);
      return { Id: 'runner' };
    },
    async start() {
      const mounts = body.HostConfig.Mounts;
      const stage = mounts.find(({ Target }) => Target === '/stage');
      const image = mounts.find(({ Target }) => Target === '/image');
      const empty = mounts.find(({ Target }) => Target === '/empty');
      assert.equal(stage.ReadOnly, false);
      assert.equal(image.ReadOnly, true);
      assert.equal(await readFile(stage.Source, 'utf8'), 'stage');
      assert.equal(await readFile(image.Source, 'utf8'), 'image');
      assert.deepEqual(await readdir(empty.Source), []);
      sources.push(stage.Source, image.Source, empty.Source);
      await writeFile(stage.Source, 'changed');
      await writeFile(join(runner, 'result'), 'ready');
    },
    async wait() {return { StatusCode: 0 };}, async logs() {return Buffer.alloc(0);}, async kill() {},
    async remove() {await rm(runner, { recursive: true, force: true });},
  };
  const image = await build({}, containers);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'original'), 'utf8'), 'stage');
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'ready');
  for (const source of sources) {await assert.rejects(stat(source), { code: 'ENOENT' });}
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nRUN --mount=type=bind,from=missing-image,source=/value,target=/x echo ok\n' }, containers));
  assert.ok(!(await readdir(images.dataRoot)).some((name) => name.startsWith('.build-run-source-')));
});

test('Named contexts are reused across FROM, COPY and RUN aliases', async (t) => {
  const { root, images, pack, build } = await fixture(t, `FROM context AS base
COPY --from=context:latest /value /copy
FROM scratch
COPY --from=base /copy /result
RUN --mount=type=bind,from=context:latest,source=/value,target=/input echo ready
`);
  pack();
  const namedRoot = join(root, 'named');
  await mkdir(namedRoot);
  await writeFile(join(namedRoot, 'value'), 'named content');
  let loads = 0, body, runner;
  const containers = {
    containers: { async get() {return { rootfsPath: runner };} },
    async create(value) {
      body = value;
      runner = await mkdtemp(join(root, 'runner-'));
      await prepareContainerRootfs(images, await images.find(value.Image), runner);
      return { Id: 'runner' };
    },
    async start() {
      const mount = body.HostConfig.Mounts.find(({ Target }) => Target === '/input');
      assert.equal(await readFile(mount.Source, 'utf8'), 'named content');
      assert.equal(mount.ReadOnly, true);
    },
    async wait() {return { StatusCode: 0 };}, async logs() {return Buffer.alloc(0);}, async kill() {},
    async remove() {await rm(runner, { recursive: true, force: true });},
  };
  const image = await build({ namedContexts: { context: async () => {loads++; return { root: namedRoot };} }, pruneStages: true }, containers);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'named content');
  assert.equal(loads, 1);
});

test('A failed RUN cache seed is retried and successful caches are reused', async (t) => {
  const definition = 'FROM scratch\nRUN --mount=type=cache,id=seeded,from=context,source=/seed,target=/cache,sharing=locked echo ready\n';
  const { root, context, images, pack, build } = await fixture(t, definition);
  pack();
  let body, runner, cachePath;
  const seen = [];
  const containers = {
    containers: { async get() {return { rootfsPath: runner };} },
    async create(value) {
      body = value;
      runner = await mkdtemp(join(root, 'runner-'));
      await prepareContainerRootfs(images, await images.find(value.Image), runner);
      return { Id: 'runner' };
    },
    async start() {
      cachePath = body.HostConfig.Mounts.find(({ Target }) => Target === '/cache').Source;
      seen.push(await readFile(join(cachePath, 'value'), 'utf8'));
      await writeFile(join(cachePath, 'value'), 'cached');
    },
    async wait() {return { StatusCode: 0 };}, async logs() {return Buffer.alloc(0);}, async kill() {},
    async remove() {await rm(runner, { recursive: true, force: true });},
  };
  await assert.rejects(build({}, containers), /cache mount source does not exist/);
  await mkdir(join(context, 'seed'));
  await writeFile(join(context, 'seed', 'value'), 'seed');
  pack();
  await build({}, containers);
  const shared = cachePath;
  await build({}, containers);
  assert.equal(cachePath, shared);
  assert.deepEqual(seen, ['seed', 'cached']);
  await build({ dockerfileContent: definition.replace('sharing=locked', 'sharing=private') }, containers);
  assert.notEqual(cachePath, shared);
  await assert.rejects(stat(cachePath), { code: 'ENOENT' });
});

test('Dockerfile copies multiple heredocs and follows image destination links', async (t) => {
  const definition = [
    'FROM scratch',
    'ARG WORD=hello',
    "COPY <<FIRST <<'SECOND' /texts/",
    '$WORD one',
    'FIRST',
    '$WORD two',
    'SECOND',
    'COPY <<-TABS /tabs',
    '\tindented',
    '\tTABS',
    'COPY tree/[a-c]?.txt /selected/',
    'COPY links/ /',
    'COPY value /relative/one',
    'COPY value /absolute/two',
    '',
  ].join('\n');
  const { root, context, images, pack, build } = await fixture(t, definition);
  await mkdir(join(context, 'tree'));
  await mkdir(join(context, 'links'));
  for (const name of ['a1.txt', 'b2.txt', 'c3.txt', 'd4.txt']) {
    await writeFile(join(context, 'tree', name), name);
  }
  await writeFile(join(context, 'value'), 'value');
  await writeFile(join(context, '.dockerignore'), 'tree/[ab]?.txt\n!tree/b2.txt\n');
  await symlink('target', join(context, 'links', 'relative'));
  await symlink('/target', join(context, 'links', 'absolute'));
  await symlink('loop-b', join(context, 'links', 'loop-a'));
  await symlink('loop-a', join(context, 'links', 'loop-b'));
  pack();
  const image = await build();
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'texts', 'FIRST'), 'utf8'), 'hello one\n');
  assert.equal(await readFile(join(output, 'texts', 'SECOND'), 'utf8'), '$WORD two\n');
  assert.equal(await readFile(join(output, 'tabs'), 'utf8'), 'indented\n');
  assert.deepEqual((await readdir(join(output, 'selected'))).sort(), ['b2.txt', 'c3.txt']);
  assert.ok((await lstat(join(output, 'relative'))).isSymbolicLink());
  assert.equal(await readFile(join(output, 'target', 'one'), 'utf8'), 'value');
  assert.equal(await readFile(join(output, 'target', 'two'), 'utf8'), 'value');
  await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY links/ /\nCOPY value /loop-a/file\n' }),
    /too many symbolic links/);
});

test('WORKDIR and COPY follow linked directories in the image without replacing them', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, [
    'FROM scratch AS base',
    'COPY base/ /',
    'WORKDIR /lib/work',
    'COPY value relative',
    'COPY value /lib/direct/',
    'FROM scratch',
    'COPY --from=base /lib/one.jar /lib/latest.jar /exact/',
    'COPY --from=base /lib/*.jar /pattern/',
    'COPY --from=base /lib /tree',
    'COPY --from=base --parents /lib/on?.jar /parents/',
    '',
  ].join('\n'));
  await mkdir(join(context, 'base', 'usr', 'lib', 'nested'), { recursive: true });
  await writeFile(join(context, 'base', 'usr', 'lib', 'one.jar'), 'one');
  await writeFile(join(context, 'base', 'usr', 'lib', 'two.jar'), 'two');
  await writeFile(join(context, 'base', 'usr', 'lib', 'nested', 'three.jar'), 'three');
  await symlink('one.jar', join(context, 'base', 'usr', 'lib', 'latest.jar'));
  await symlink('usr/lib', join(context, 'base', 'lib'));
  await writeFile(join(context, 'value'), 'value');
  pack();
  const output = join(root, 'output');
  await prepareContainerRootfs(images, await build({ target: 'base' }), output);
  assert.ok((await lstat(join(output, 'lib'))).isSymbolicLink());
  assert.equal(await readFile(join(output, 'usr', 'lib', 'work', 'relative'), 'utf8'), 'value');
  assert.equal(await readFile(join(output, 'usr', 'lib', 'direct', 'value'), 'utf8'), 'value');

  await prepareContainerRootfs(images, await build(), output);
  assert.deepEqual((await readdir(join(output, 'exact'))).sort(), ['latest.jar', 'one.jar']);
  assert.ok((await lstat(join(output, 'exact', 'latest.jar'))).isFile());
  assert.equal(await readFile(join(output, 'exact', 'latest.jar'), 'utf8'), 'one');
  assert.deepEqual((await readdir(join(output, 'pattern'))).sort(), ['latest.jar', 'one.jar', 'two.jar']);
  assert.deepEqual((await readdir(join(output, 'tree'))).sort(), ['direct', 'latest.jar', 'nested', 'one.jar', 'two.jar', 'work']);
  assert.ok((await lstat(join(output, 'tree', 'latest.jar'))).isSymbolicLink());
  assert.equal(await readFile(join(output, 'parents', 'lib', 'one.jar'), 'utf8'), 'one');
  await assert.rejects(build({ dockerfileContent: 'FROM scratch AS base\nCOPY value /value\nFROM scratch\nCOPY --from=base /*.jar /\n' }),
    /COPY source does not exist: \/\*\.jar/);
});

test('COPY copies the target of a linked context source and tracks changes to it', async (t) => {
  const { root, context, images, pack, build } = await fixture(t, [
    'FROM scratch',
    'COPY latest /renamed',
    'COPY latest linked/inside /files/',
    'COPY linked /directory/',
    '',
  ].join('\n'));
  await mkdir(join(context, 'real'));
  await writeFile(join(context, 'real', 'inside'), 'first');
  await writeFile(join(context, 'hidden'), 'hidden');
  await writeFile(join(context, '.dockerignore'), 'hidden\n');
  await symlink('real/inside', join(context, 'latest'));
  await symlink('real', join(context, 'linked'));
  await symlink('hidden', join(context, 'to-hidden'));
  await symlink('/etc/hostname', join(context, 'escape'));
  const output = join(root, 'output');
  for (const content of ['first', 'second']) {
    await writeFile(join(context, 'real', 'inside'), content);
    pack();
    await prepareContainerRootfs(images, await build({ noCache: false }), output);
    for (const path of ['renamed', 'files/latest', 'files/inside', 'directory/inside']) {
      assert.ok((await lstat(join(output, path))).isFile(), path);
      assert.equal(await readFile(join(output, path), 'utf8'), content, path);
    }
  }
  for (const source of ['to-hidden', 'escape', 'hidden']) {
    await assert.rejects(build({ dockerfileContent: 'FROM scratch\nCOPY ' + source + ' /\n' }), /did not match any files/, source);
  }
});

test('Build contexts without tar padding or an end marker are accepted', async (t) => {
  const { root, images, pack, build } = await fixture(t, 'FROM scratch\nCOPY Dockerfile /copy\n');
  pack();
  const archive = join(root, 'context.tar');
  const entries = execFileSync('tar', ['-tvf', archive]).toString().trim().split('\n').length;
  const { size } = await stat(archive);
  assert.equal(entries, 2);
  assert.ok(size > 1536);
  const content = await readFile(archive);
  const end = content.lastIndexOf('COPY Dockerfile /copy\n') + 'COPY Dockerfile /copy\n'.length;
  assert.notEqual(end % 512, 0);
  await writeFile(archive, content.subarray(0, end));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, await build(), output);
  assert.match(await readFile(join(output, 'copy'), 'utf8'), /^FROM scratch/);
});
