import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { llbDefinitionCodec, llbOpCodec } from '../dist/daemon/buildkit-codec.js';
import { httpSource, LlbError, solveLlbDefinition } from '../dist/daemon/buildkit-llb.js';
import { imageWithInlineCache } from '../dist/daemon/buildkit-cache.js';
import { gitSource } from '../dist/daemon/buildkit-git.js';
import { applySnapshotLayer } from '../dist/daemon/buildkit-snapshot.js';
import { acquireRunCacheMountLock } from '../dist/images/build.js';
import { defaultEngineConfig } from '../dist/index.js';
import { prepareContainerRootfs, resolveImageRootfsSubpath } from '../dist/containers/rootfs.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { ImageStore } from '../dist/images/store.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { importImage } from '../dist/images/import.js';
import { readOwnership } from '../dist/images/root-ownership.js';

// Generated with the BuildKit Go library, including its normal graph metadata.
const fixture = JSON.parse(await readFile(new URL('./fixtures/buildkit-llb.json', import.meta.url), 'utf8'));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'buildkit-llb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const context = { images, config: defaultEngineConfig(), session: 'fixture', signal: new AbortController().signal,
    sessions: { async receiveFiles(session, name, destination) {
      assert.equal(session, 'fixture');
      assert.equal(name, 'context');
      await mkdir(destination);
      await writeFile(join(destination, 'hello.txt'), 'from context');
      await writeFile(join(destination, 'help.txt'), 'second file');
    } } };
  return { root, images, context };
}

function definition(operations, terminalIndex = 0) {
  const entries = [];
  const digest = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');
  for (const operation of operations) {
    const inputs = operation.inputs?.map((input) => typeof input === 'number'
      ? { digest: digest(entries[input]) }
      : { digest: digest(entries[input.op]), index: input.index });
    entries.push(llbOpCodec.requestSerialize({ ...operation, inputs }));
  }
  entries.push(llbOpCodec.requestSerialize({ inputs: [{ digest: digest(entries.at(-1)), index: terminalIndex }] }));
  return llbDefinitionCodec.requestSerialize({ def: entries });
}

test('BuildKit definitions export inline cache for their output layers', async (t) => {
  const { images, context } = await setup(t);
  let nodes;
  context.nativeCache = { exportMode: 'min', onExport(value) {nodes = value;} };
  const image = await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file', data: Buffer.from('data'), mode: 0o644 } }] } },
  ]));
  assert.ok(nodes?.length);
  const inline = await imageWithInlineCache(images, image, nodes);
  const records = JSON.parse(Buffer.from(inline.config['moby.buildkit.cache.v0'], 'base64').toString());
  assert.ok(records.some((record) => record.layers?.length));
  assert.deepEqual(inline.manifest.layers, image.manifest.layers);
});

test('BuildKit native cache exports attach the image source result to its layer nodes', async (t) => {
  const { root, images, context } = await setup(t);
  const rootfs = join(root, 'native-source');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'value'), 'layer');
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['native-source:latest'], history: [], createdBy: 'native source fixture' });
  let exported;
  context.nativeCache = { exportMode: 'max', onExport(nodes) {exported = nodes;} };

  await solveLlbDefinition(context, definition([{ source: { identifier: 'docker-image://native-source:latest' } }]));

  assert.equal(exported.length, 2);
  assert.ok(exported[0].result);
  assert.deepEqual(exported[1].result, exported[0].result);
});

test('BuildKit definitions restore cached outputs and validate operation inputs', async (t) => {
  const { root, images, context } = await setup(t);
  const imported = [];
  context.nativeCache = { async import(node) {imported.push(node.digest); return [];} };
  const image = await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/cached', data: Buffer.from('ignored'), mode: 0o644 } }] } },
  ]));
  assert.equal(imported.length, 1);
  const output = join(root, 'cached-output');
  await prepareContainerRootfs(images, image, output);
  await assert.rejects(lstat(join(output, 'cached')), { code: 'ENOENT' });

  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', mode: 0o644 } }] } },
    { inputs: [0], source: { identifier: 'local://context' } },
  ])), (error) => error instanceof LlbError && /source cannot have inputs/.test(error.message));

  context.nativeCache = undefined;
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: 2, output: 0, mkfile: { path: '/missing', mode: 0o644 } }] } },
  ])), (error) => error instanceof LlbError && /file input was not found/.test(error.message));
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: -1, mkfile: { path: '/hidden', mode: 0o644 } }] } },
  ])), (error) => error instanceof LlbError && /has no output/.test(error.message));
});

test('BuildKit local sources validate their session and path patterns', async (t) => {
  const { context } = await setup(t);
  for (const [attrs, error] of [
    [{ 'local.session': 'context:another-session' }, /different session/],
    [{ 'local.followpaths': '{' }, /Invalid BuildKit local source patterns/],
    [{ 'local.includepattern': '{}' }, /Invalid BuildKit local source patterns/],
    [{ 'local.unexpected': 'value' }, /local source attributes are not supported/],
  ]) {
    await assert.rejects(solveLlbDefinition(context, definition([
      { source: { identifier: 'local://context', attrs } },
    ])), error);
  }
});

test('BuildKit copies preserve selected descendants and skip unmatched empty directories', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(join(destination, 'empty'), { recursive: true });
    await mkdir(join(destination, 'selected'), { recursive: true });
    await writeFile(join(destination, 'selected', 'keep'), 'updated');
  };
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [
      { input: 0, output: -1, mkdir: { path: '/out/empty', mode: 0o755, makeParents: true } },
      { input: 1, output: -1, mkdir: { path: '/out/selected', mode: 0o755, makeParents: true } },
      { input: 2, output: 0, mkfile: { path: '/out/selected/keep', data: Buffer.from('old'), mode: 0o644 } },
    ] } },
    { inputs: [1], file: { actions: [{ input: 0, secondaryInput: 0, output: 0,
      copy: { src: '/', dest: '/out', dirCopyContents: true, createDestPath: true, mode: -1,
        includePatterns: ['selected/keep'] } }] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/selected/keep'), 'utf8'), 'updated');
  assert.ok((await lstat(join(output, 'out/empty'))).isDirectory());
});

test('BuildKit rejects special-file copies and preserves explicit file ownership', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(destination);
    await execFileSync('mkfifo', [join(destination, 'pipe')]);
  };
  await assert.rejects(solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0,
      copy: { src: '/pipe', dest: '/pipe', mode: -1 } }] } },
  ])), (error) => error instanceof LlbError && /special files/.test(error.message));

  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? uid;
  const ownerUid = uid === 0 ? 1000 : uid;
  const ownerGid = uid === 0 ? 1000 : gid;
  const image = await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/owned', mode: 0o600,
      owner: { user: { byID: ownerUid }, group: { byID: ownerGid } } } }] } },
  ]));
  const output = join(root, 'owned-output');
  await prepareContainerRootfs(images, image, output);
  const info = await lstat(join(output, 'owned'));
  assert.equal(info.uid, ownerUid);
  assert.equal(info.gid, ownerGid);
});

test('BuildKit maps network modes to the execution container', async (t) => {
  const { context } = await setup(t);
  for (const [network, mode] of [[0, 'bridge'], [1, 'host'], [2, 'none']]) {
    context.containers = { async create(config) {
      assert.equal(config.HostConfig.NetworkMode, mode);
      throw new Error('captured execution');
    } };
    const bytes = definition([
      { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file', data: Buffer.from('data'), mode: 0o644 } }] } },
      { inputs: [0], exec: { network, meta: { args: ['/bin/true'] }, mounts: [{ input: 0, dest: '/', output: 0 }] } },
    ]);
    await assert.rejects(solveLlbDefinition(context, bytes), /captured execution/);
  }
});

test('BuildKit file operations expose independent output snapshots', async (t) => {
  const { root, images, context } = await setup(t);
  const branch = { file: { actions: [
    { input: -1, output: 0, mkfile: { path: '/first', data: Buffer.from('first'), mode: 0o644 } },
    { input: -1, output: 1, mkfile: { path: '/second', data: Buffer.from('second'), mode: 0o644 } },
  ] } };
  const second = await solveLlbDefinition(context, definition([branch], 1));
  const output = join(root, 'second');
  await prepareContainerRootfs(images, second, output);
  assert.equal(await readFile(join(output, 'second'), 'utf8'), 'second');
  await assert.rejects(lstat(join(output, 'first')), { code: 'ENOENT' });
  const combined = await solveLlbDefinition(context, definition([branch, {
    inputs: [{ op: 0, index: 0 }, { op: 0, index: 1 }],
    file: { actions: [{ input: 0, secondaryInput: 1, output: 0,
      copy: { src: '/second', dest: '/copied', mode: -1, createDestPath: true } }] },
  }]));
  const combinedPath = join(root, 'combined');
  await prepareContainerRootfs(images, combined, combinedPath);
  assert.equal(await readFile(join(combinedPath, 'first'), 'utf8'), 'first');
  assert.equal(await readFile(join(combinedPath, 'copied'), 'utf8'), 'second');
  await assert.rejects(solveLlbDefinition(context, definition([branch], 2)),
    (error) => error instanceof LlbError && error.status === 3);
  await assert.rejects(solveLlbDefinition(context, definition([{ file: { actions: [
    { input: -1, output: 1, mkfile: { path: '/gap', mode: 0o644 } },
  ] } }])), /Missing BuildKit file output/);
});

test('BuildKit file ownership survives copies and layer exports in rootless mode', { skip: process.getuid?.() === 0 }, async (t) => {
  const { root, images, context } = await setup(t);
  const image = await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file', data: Buffer.from('data'), mode: 0o600,
      owner: { user: { byID: 1234 }, group: { byID: 4321 } } } }] } },
    { inputs: [0], file: { actions: [{ input: 0, secondaryInput: 0, output: 0,
      copy: { src: '/file', dest: '/copy', mode: -1, createDestPath: true } }] } },
    { inputs: [1], file: { actions: [{ input: 0, output: 0, rm: { path: '/file' } }] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const owners = await readOwnership(output);
  assert.deepEqual(owners.get('copy'), { uid: 1234, gid: 4321 });
  assert.equal(owners.has('file'), false);
  assert.equal(await readFile(join(output, 'copy'), 'utf8'), 'data');
});

test('BuildKit exports retain image layers and record file changes separately', async (t) => {
  const { root, images, context } = await setup(t);
  const baseRoot = join(root, 'base');
  await mkdir(baseRoot);
  await writeFile(join(baseRoot, 'old'), 'old');
  const base = await saveFilesystemImage(images, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['layer-base:latest'], history: [], createdBy: 'base' });
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'docker-image://layer-base:latest' } },
    { inputs: [0], file: { actions: [{ input: 0, output: 0, mkfile: { path: '/new', data: Buffer.from('new'), mode: 0o644 } }] } },
    { inputs: [1], file: { actions: [{ input: 0, output: 0, rm: { path: '/old' } }] } },
  ]));
  assert.equal(image.manifest.layers.length, 3);
  assert.deepEqual(image.manifest.layers[0], base.manifest.layers[0]);
  assert.equal(image.config.rootfs.diff_ids.length, 3);
  assert.equal(image.config.history.filter((entry) => !entry.empty_layer).length, 3);
  const last = image.manifest.layers.at(-1);
  assert.match(execFileSync('tar', ['-tf', images.blobPath(last.digest)], { encoding: 'utf8' }), /\.wh\.old/);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'new'), 'utf8'), 'new');
  await assert.rejects(lstat(join(output, 'old')), { code: 'ENOENT' });
});

test('BuildKit retains source layers while another operation removes the source image', async (t) => {
  const { root, images, context } = await setup(t);
  const baseRoot = join(root, 'base');
  await mkdir(baseRoot);
  await writeFile(join(baseRoot, 'base-file'), 'base');
  const base = await saveFilesystemImage(images, { rootfsPath: baseRoot,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: ['lease-base:latest'], history: [], createdBy: 'base' });
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await images.remove(base.id, true);
    await images.garbageCollectBlobs();
    await mkdir(destination);
    await writeFile(join(destination, 'local-file'), 'local');
  };
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'docker-image://lease-base:latest' } },
    { source: { identifier: 'local://context' } },
    { inputs: [0, 1], merge: { inputs: [{ input: 0 }, { input: 1 }] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'base-file'), 'utf8'), 'base');
  assert.equal(await readFile(join(output, 'local-file'), 'utf8'), 'local');
});

test('BuildKit execution preserves writable mount outputs and shares readonly inputs', async (t) => {
  const { root, images, context } = await setup(t);
  const emulatorArchitecture = process.arch === 'x64' ? 'arm64' : 'amd64';
  const emulatorName = process.arch === 'x64' ? 'aarch64' : 'x86_64';
  const bin = join(root, 'emulator-bin');
  await mkdir(bin);
  const emulator = join(bin, 'buildkit-qemu-' + emulatorName);
  await writeFile(emulator, '#!/bin/sh\nexit 0\n');
  await chmod(emulator, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  t.after(() => {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  });
  const records = new Map();
  let executions = 0;
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      assert.ok(config.HostConfig.Mounts.some((mount) => mount.Target === '/dev/.buildkit_qemu_emulator'));
      const rootfsPath = await mkdtemp(join(root, 'container-'));
      await prepareContainerRootfs(images, await images.find(config.Image), rootfsPath);
      const id = String(++executions);
      records.set(id, { rootfsPath, mounts: config.HostConfig.Mounts });
      return { Id: id };
    },
    async start(id) {
      const { rootfsPath, mounts } = records.get(id);
      const writable = mounts.find((mount) => mount.Target === '/mnt');
      const readonly = mounts.find((mount) => mount.Target === '/readonly');
      assert.equal(writable.ReadOnly, false);
      assert.equal(readonly.ReadOnly, true);
      assert.equal(await readFile(join(readonly.Source, 'value'), 'utf8'), 'original');
      await writeFile(join(rootfsPath, 'root'), 'root changed');
      await mkdir(join(rootfsPath, 'new', 'nested'), { recursive: true });
      await writeFile(join(writable.Source, 'value'), 'mount changed');
      assert.equal(await readFile(join(readonly.Source, 'value'), 'utf8'), 'original');
    },
    async wait() {return { StatusCode: 0 };},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true }); records.delete(id);},
  };
  const bytes = definition([
    { file: { actions: [
      { input: -1, output: -1, mkdir: { path: '/new', mode: 0o755 } },
      { input: 0, output: 0, mkfile: { path: '/root', data: Buffer.from('root'), mode: 0o644 } },
    ] } },
    { file: { actions: [
      { input: -1, output: -1, mkdir: { path: '/dir', mode: 0o755 } },
      { input: 0, output: 0, mkfile: { path: '/dir/value', data: Buffer.from('original'), mode: 0o644 } },
    ] } },
    { inputs: [0, 1], platform: { os: 'linux', architecture: emulatorArchitecture },
      exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: 0 }, { input: 1, dest: '/mnt', selector: '/dir', output: 1 },
      { input: 1, dest: '/readonly', selector: '/dir', readonly: true, output: 2 },
      { input: -1, dest: '/new/nested', output: 3 },
      { input: 0, dest: '/new', selector: '/new', output: 4 },
    ] } },
    { inputs: [{ op: 2, index: 0 }, { op: 2, index: 1 }, { op: 2, index: 2 }], file: { actions: [
      { input: 0, secondaryInput: 1, output: -1, copy: { src: '/dir/value', dest: '/changed', mode: -1, createDestPath: true } },
      { input: 3, secondaryInput: 2, output: 0, copy: { src: '/dir/value', dest: '/original', mode: -1, createDestPath: true } },
    ] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(executions, 1);
  assert.equal(await readFile(join(output, 'root'), 'utf8'), 'root changed');
  assert.equal(await readFile(join(output, 'changed'), 'utf8'), 'mount changed');
  assert.equal(await readFile(join(output, 'original'), 'utf8'), 'original');
  assert.equal((await lstat(join(output, 'new'))).isDirectory(), true);
  await assert.rejects(lstat(join(output, 'new', 'nested')), { code: 'ENOENT' });
});

test('Concurrent BuildKit executions keep their temporary images independent', { timeout: 10000 }, async (t) => {
  const { root, images, context } = await setup(t);
  const records = new Map();
  const imageIds = new Set();
  let release;
  const bothCreated = new Promise((resolve) => {release = resolve;});
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      imageIds.add(config.Image);
      const image = await images.find(config.Image);
      const rootfsPath = await mkdtemp(join(root, 'container-'));
      await prepareContainerRootfs(images, image, rootfsPath);
      const id = String(records.size + 1);
      records.set(id, { rootfsPath, mounts: config.HostConfig.Mounts });
      if (records.size === 2) {release();}
      await bothCreated;
      await images.find(config.Image);
      return { Id: id };
    },
    async start(id) {await writeFile(join(records.get(id).mounts[0].Source, 'value'), 'changed');},
    async wait() {return { StatusCode: 0 };},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true });},
  };
  const bytes = definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/value', data: Buffer.from('original'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: -1 }, { input: 0, dest: '/mnt', output: 0 },
    ] } },
  ]);
  const results = await Promise.all([solveLlbDefinition(context, bytes), solveLlbDefinition(context, bytes)]);
  assert.equal(imageIds.size, 2);
  for (const [index, image] of results.entries()) {
    const output = join(root, 'output-' + index);
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'value'), 'utf8'), 'changed');
  }
  for (const id of imageIds) {await assert.rejects(images.find(id), { statusCode: 404 });}
});

test('BuildKit writable mount outputs survive a real runtime execution', {
  skip: process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST !== '1', timeout: 60000,
}, async (t) => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  const { root, images, context } = await setup(t);
  const containers = new ContainerEngine(images, new ContainerStore(images.dataRoot));
  await containers.initialize();
  try {
    context.containers = containers;
    context.sessions.receiveFiles = async (_session, _name, destination) => {
      await mkdir(join(destination, 'dir'), { recursive: true });
      await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(destination, 'busybox'));
      await writeFile(join(destination, 'dir/value'), 'original');
    };
    const bytes = definition([
      { source: { identifier: 'local://context' } },
      { inputs: [0], exec: { network: 2, meta: { args: ['/busybox', 'sh', '-c',
        'echo root > /result; echo changed > /mnt/value; test "$(/busybox cat /readonly/value)" = original'] }, mounts: [
        { input: 0, dest: '/', output: 0 }, { input: 0, dest: '/mnt', selector: '/dir', output: 1 },
        { input: 0, dest: '/readonly', selector: '/dir', readonly: true, output: -1 },
      ] } },
      { inputs: [{ op: 1, index: 0 }, { op: 1, index: 1 }], file: { actions: [
        { input: 0, secondaryInput: 1, output: 0, copy: { src: '/dir/value', dest: '/copied', mode: -1, createDestPath: true } },
      ] } },
    ]);
    const image = await solveLlbDefinition(context, bytes);
    const output = join(root, 'output');
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'result'), 'utf8'), 'root\n');
    assert.equal(await readFile(join(output, 'copied'), 'utf8'), 'changed\n');
    assert.equal(await readFile(join(output, 'dir/value'), 'utf8'), 'original');
    await assert.rejects(lstat(join(output, 'mnt')), { code: 'ENOENT' });
  } finally {await containers.shutdown();}
});

test('BuildKit host networking reaches the host loopback', {
  skip: process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST !== '1', timeout: 60000,
}, async (t) => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  const { root, images, context } = await setup(t);
  const server = createServer((_request, response) => response.end('host network'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const containers = new ContainerEngine(images, new ContainerStore(images.dataRoot));
  await containers.initialize();
  try {
    context.containers = containers;
    context.sessions.receiveFiles = async (_session, _name, destination) => {
      await mkdir(destination);
      await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(destination, 'busybox'));
    };
    const bytes = definition([
      { source: { identifier: 'local://context' } },
      { inputs: [0], exec: { network: 1, meta: { args: ['/busybox', 'sh', '-c',
        '/busybox wget -qO /result http://127.0.0.1:' + port + '/'] }, mounts: [{ input: 0, dest: '/', output: 0 }] } },
    ]);
    const image = await solveLlbDefinition(context, bytes);
    const output = join(root, 'output');
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'result'), 'utf8'), 'host network');
  } finally {await containers.shutdown();}
});

test('BuildKit file actions preserve files, modes and symbolic links', async (t) => {
  const { root, images, context } = await setup(t);
  const image = await solveLlbDefinition(context, Buffer.from(fixture.files, 'base64'));
  const destination = join(root, 'output');
  await prepareContainerRootfs(images, image, destination);
  assert.equal(await readFile(join(destination, 'app/hello'), 'utf8'), 'hello world');
  assert.equal((await lstat(join(destination, 'app/hello'))).mode & 0o777, 0o640);
  assert.equal(await readlink(join(destination, 'app/link')), 'hello');
  await assert.rejects(lstat(join(destination, 'app/remove')), { code: 'ENOENT' });
});

test('BuildKit directory creation preserves existing metadata and sets new parent modes', async (t) => {
  const { root, images, context } = await setup(t);
  const timestamp = 1704067200 * 1e9;
  const image = await solveLlbDefinition(context, definition([{ file: { actions: [
    { input: -1, output: -1, mkdir: { path: '/existing', mode: 0o700, timestamp } },
    { input: 0, output: -1, mkdir: { path: '/existing', mode: 0o755, timestamp: 0 } },
    { input: 1, output: -1, mkdir: { path: '/nested/child', mode: 0o777, makeParents: true, timestamp } },
    { input: 2, output: 0, mkdir: { path: '/existing', mode: 0o755, makeParents: true, timestamp: 0 } },
  ] } }]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const existing = await lstat(join(output, 'existing'));
  assert.equal(existing.mode & 0o777, 0o700);
  assert.equal(existing.mtime.toISOString(), '2024-01-01T00:00:00.000Z');
  for (const path of ['nested', 'nested/child']) {assert.equal((await lstat(join(output, path))).mode & 0o777, 0o777);}
  assert.equal((await lstat(join(output, 'nested/child'))).mtime.toISOString(), '2024-01-01T00:00:00.000Z');
});

test('BuildKit applies protobuf timestamp defaults and preserves source times on request', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(destination);
    await writeFile(join(destination, 'source'), 'source');
    await utimes(join(destination, 'source'), 1704067200, 1704067200);
  };
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [
      { input: 0, secondaryInput: 0, output: -1, copy: { src: '/source', dest: '/default', mode: -1 } },
      { input: 1, secondaryInput: 0, output: -1, copy: { src: '/source', dest: '/preserved', mode: -1, timestamp: -1 } },
      { input: 2, output: -1, mkfile: { path: '/file', mode: 0o644 } },
      { input: 3, output: 0, symlink: { oldpath: 'file', newpath: '/link' } },
    ] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  for (const path of ['default', 'file', 'link']) {assert.equal((await lstat(join(output, path))).mtimeMs, 0);}
  assert.equal((await lstat(join(output, 'preserved'))).mtime.toISOString(), '2024-01-01T00:00:00.000Z');
});

test('BuildKit local sources feed file copies', async (t) => {
  const { root, images, context } = await setup(t);
  const image = await solveLlbDefinition(context, Buffer.from(fixture.copy, 'base64'));
  const destination = join(root, 'output');
  await prepareContainerRootfs(images, image, destination);
  assert.equal(await readFile(join(destination, 'app/hello.txt'), 'utf8'), 'from context');
});

test('BuildKit HTTP sources honor checksums, filenames and session authentication', async (t) => {
  const { root, images, context } = await setup(t);
  const contents = Buffer.from('downloaded contents');
  const checksum = 'sha256:' + createHash('sha256').update(contents).digest('hex');
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer test-token');
    assert.equal(request.headers.accept, 'application/octet-stream');
    response.setHeader('Content-Disposition', 'attachment; filename="result.bin"');
    response.setHeader('Last-Modified', 'Mon, 01 Jan 2024 00:00:00 GMT');
    response.end(contents);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  context.sessions.getSecret = async (_session, id) => id === 'auth' ? Buffer.from('Bearer test-token') : undefined;
  const url = 'http://127.0.0.1:' + server.address().port + '/source';
  const attrs = { 'http.checksum': checksum, 'http.authheadersecret': 'auth',
    'http.header.Accept': 'application/octet-stream', 'http.perm': '0644' };
  const image = await solveLlbDefinition(context, definition([{ source: { identifier: url, attrs } }]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.deepEqual(await readFile(join(output, 'result.bin')), contents);
  const info = await lstat(join(output, 'result.bin'));
  assert.equal(info.mode & 0o777, 0o644);
  assert.equal(info.mtime.toISOString(), '2024-01-01T00:00:00.000Z');
  for (const algorithm of ['sha384', 'sha512']) {
    const alternate = algorithm + ':' + createHash(algorithm).update(contents).digest('hex');
    await solveLlbDefinition(context, definition([{ source: { identifier: url,
      attrs: { ...attrs, 'http.checksum': alternate } } }]));
  }
  await assert.rejects(solveLlbDefinition(context, definition([{ source: { identifier: url,
    attrs: { ...attrs, 'http.checksum': 'sha256:' + '0'.repeat(64) } } }])),
  (error) => error instanceof LlbError && error.status === 3);
});

test('BuildKit HTTP source validates attributes, resolves fallback secrets and accepts session uploads', async (t) => {
  const { root, context } = await setup(t);
  const server = createServer((request, response) => {
    if (request.url === '/empty') {response.writeHead(204).end(); return;}
    assert.equal(request.headers.authorization, 'Bearer automatic-token');
    response.setHeader('Content-Disposition', 'attachment; filename=plain.txt');
    response.end('automatic auth');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  context.sessions.getSecret = async (_session, id) => id === 'HTTP_AUTH_TOKEN_127.0.0.1'
    ? Buffer.from('automatic-token') : undefined;
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const destination = join(root, 'automatic');
  const written = await httpSource(context, baseUrl + '/source', {}, destination);
  assert.equal(written, join(destination, 'plain.txt'));
  assert.equal(await readFile(written, 'utf8'), 'automatic auth');

  let invalidIndex = 0;
  for (const [url, attrs, status] of [
    [baseUrl + '/source', { unsupported: 'value' }, 12],
    [baseUrl + '/source', { 'http.checksum': 'sha256:short' }, 3],
    [baseUrl + '/source', { 'http.perm': '1.5' }, 3],
    [baseUrl + '/source', { 'http.perm': '040000' }, 3],
    [baseUrl + '/source', { 'http.uid': '4294967296' }, 3],
    ['http://buildkit-session:8080/upload', {}, 3],
  ]) {
    await assert.rejects(httpSource(context, url, attrs, join(root, 'invalid-' + invalidIndex++)),
      (error) => error instanceof LlbError && error.status === status);
  }
  await assert.rejects(httpSource({ ...context,
    sessions: { ...context.sessions, getSecret: async () => undefined },
  }, baseUrl + '/source', { 'http.authheadersecret': 'required' }, join(root, 'missing-secret')),
  (error) => error instanceof LlbError && error.status === 3 && /secret is unavailable/.test(error.message));
  await assert.rejects(httpSource(context, baseUrl + '/empty', {}, join(root, 'empty')),
    /HTTP source returned status 204/);

  const uploads = [];
  context.sessions.receiveUpload = async function* (session, url) {
    uploads.push([session, url.host, url.pathname]);
    yield Buffer.from('session upload');
  };
  const sessionPath = await httpSource(context, 'http://buildkit-session/upload', {
    'http.filename': '..', 'http.perm': '0640', 'http.uid': String(process.getuid?.() ?? 0),
    'http.gid': String(process.getgid?.() ?? 0),
  }, join(root, 'session-upload'));
  assert.equal(sessionPath, join(root, 'session-upload', 'download'));
  assert.equal(await readFile(sessionPath, 'utf8'), 'session upload');
  assert.deepEqual(uploads, [['fixture', 'buildkit-session', '/upload']]);
  assert.equal((await lstat(sessionPath)).mode & 0o777, 0o640);
  assert.equal((await lstat(sessionPath)).mtimeMs, 0);
});

test('BuildKit Git sources select commits and subdirectories', { timeout: 30000 }, async (t) => {
  const { root, images, context } = await setup(t);
  const repository = join(root, 'repository');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repository]);
  await mkdir(join(repository, 'subdir'));
  await writeFile(join(repository, 'subdir/file'), 'from git');
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'initial'],
    { env: { ...process.env, GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z' } });
  const commit = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const portServer = createSocketServer();
  portServer.listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  const daemon = spawn('git', ['daemon', '--verbose', '--reuseaddr', '--listen=127.0.0.1', '--port=' + port,
    '--base-path=' + root, '--export-all', root], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {if (daemon.exitCode === null) {daemon.kill(); await once(daemon, 'exit');}});
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.once('exit', (code) => reject(new Error('Git daemon exited: ' + code)));
    daemon.stderr.on('data', (data) => {if (data.toString().includes('Ready to rumble')) {resolve();}});
  });
  context.sessions.getSecret = async () => undefined;
  const remote = 'git://127.0.0.1:' + port + '/repository';
  const defaultMetadata = await gitSource(remote, { 'git.fullurl': remote }, join(root, 'metadata-default'),
    context.sessions, context.session, context.signal, { metadataOnly: true, returnObject: true });
  assert.equal(defaultMetadata.ref, 'refs/heads/main');
  assert.equal(defaultMetadata.checksum, commit);
  assert.equal(defaultMetadata.commitChecksum, undefined);
  assert.match(defaultMetadata.commitObject.toString(), /^tree /);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'tag', '-a', 'release', '-m', 'release']);
  const tag = execFileSync('git', ['-C', repository, 'rev-parse', 'refs/tags/release'], { encoding: 'utf8' }).trim();
  const tagMetadata = await gitSource(remote + '#release', { 'git.fullurl': remote }, join(root, 'metadata-tag'),
    context.sessions, context.session, context.signal, { metadataOnly: true, returnObject: true });
  assert.equal(tagMetadata.ref, 'refs/tags/release');
  assert.equal(tagMetadata.checksum, tag);
  assert.equal(tagMetadata.commitChecksum, commit);
  assert.match(tagMetadata.tagObject.toString(), /^object /);
  const source = (checksum) => ({ source: { identifier: remote + '#main:subdir',
    attrs: { 'git.fullurl': remote, 'git.checksum': checksum, 'git.mtime': 'commit', 'git.authtokensecret': 'GIT_AUTH_TOKEN' } } });
  const image = await solveLlbDefinition(context, definition([source(commit)]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'file'), 'utf8'), 'from git');
  assert.equal((await lstat(join(output, 'file'))).mtime.toISOString(), '2024-01-01T00:00:00.000Z');
  await assert.rejects(lstat(join(output, '.git')), { code: 'ENOENT' });
  await assert.rejects(solveLlbDefinition(context, definition([source('0'.repeat(40))])), /checksum mismatch/);
});

test('BuildKit Git bundles import pinned commits and export self-contained bundles', { timeout: 30000 }, async (t) => {
  const { root, context } = await setup(t);
  const repository = join(root, 'bundle-repo');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repository]);
  await writeFile(join(repository, 'file'), 'from bundle');
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '--quiet', '-m', 'initial']);
  const commit = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const bundlePath = join(root, 'input.bundle');
  execFileSync('git', ['-C', repository, 'bundle', 'create', bundlePath, 'refs/heads/main']);
  const bytes = await readFile(bundlePath);
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  context.sessions.contentStore = (_session, store) => {
    assert.equal(store, 'oci:fixture-store');
    return { async info(value) {return value === digest ? { digest, size: bytes.length } : undefined;},
      async *read() {yield bytes;} };
  };
  const attrs = { 'git.fullurl': 'https://example.invalid/repo.git', 'git.checksum': commit, 'git.skipsubmodules': 'true',
    'git.bundle': 'oci-layout+blob://fixture-store@' + digest };
  const source = 'git://example.invalid/repo#main';
  const output = join(root, 'bundle-checkout');
  const metadata = await gitSource(source, attrs, output, context.sessions, context.session, context.signal);
  assert.equal(metadata.checksum, commit);
  assert.equal(await readFile(join(output, 'file'), 'utf8'), 'from bundle');
  const exported = join(root, 'bundle-export');
  await gitSource(source, { ...attrs, 'git.checkoutbundle': 'true' }, exported, context.sessions, context.session, context.signal);
  execFileSync('git', ['-C', repository, 'bundle', 'verify', join(exported, 'bundle')]);
  assert.match(execFileSync('git', ['bundle', 'list-heads', join(exported, 'bundle')], { encoding: 'utf8' }), new RegExp(commit + ' refs/heads/main'));
  await assert.rejects(gitSource(source, { ...attrs, 'git.checkoutbundle': 'true', 'git.keepgitdir': 'true' },
    join(root, 'invalid-bundle'), context.sessions, context.session, context.signal), /cannot include/);
  await assert.rejects(gitSource(source.replace('#main', '#missing'), attrs,
    join(root, 'missing-bundle-ref'), context.sessions, context.session, context.signal), /does not match/);
  context.sessions.contentStore = () => ({ async info() {return { digest, size: bytes.length };},
    async *read() {yield Buffer.alloc(bytes.length);} });
  await assert.rejects(gitSource(source, attrs, join(root, 'corrupt-bundle'),
    context.sessions, context.session, context.signal), /digest or size mismatch/);
});

test('BuildKit Git SSH sources use the session agent and supplied host keys', { timeout: 30000 }, async (t) => {
  const { root, images, context } = await setup(t);
  const repository = join(root, 'repository');
  execFileSync('git', ['init', '--quiet', repository]);
  await writeFile(join(repository, 'file'), 'from SSH');
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'initial']);
  const ssh = join(root, 'ssh');
  await writeFile(ssh, '#!/bin/sh\n' +
    'test -S "$SSH_AUTH_SOCK" || exit 1\n' +
    'printf "%s\\n" "$@" > "$DTS_TEST_TRACE"\n' +
    'cat "$BUILD_KNOWN_HOSTS" > "$DTS_TEST_HOSTS" || exit 1\n' +
    'exec git-upload-pack "$DTS_TEST_REPOSITORY"\n', { mode: 0o755 });
  let socketPath;
  let closed = 0;
  context.sessions.listenSshAgent = async (session, id, path, options) => {
    assert.equal(session, 'fixture');
    assert.equal(id, 'custom');
    assert.equal(options.mode, 0o700);
    socketPath = path;
    const server = createSocketServer();
    server.listen(path);
    await once(server, 'listening');
    return async () => {await new Promise((resolve) => server.close(resolve)); closed++;};
  };
  const previous = { PATH: process.env.PATH, DTS_TEST_TRACE: process.env.DTS_TEST_TRACE,
    DTS_TEST_HOSTS: process.env.DTS_TEST_HOSTS, DTS_TEST_REPOSITORY: process.env.DTS_TEST_REPOSITORY };
  Object.assign(process.env, { PATH: root + ':' + process.env.PATH, DTS_TEST_TRACE: join(root, 'trace'),
    DTS_TEST_HOSTS: join(root, 'hosts'), DTS_TEST_REPOSITORY: repository });
  try {
    const source = { identifier: 'git://example.com/repository', attrs: {
      'git.fullurl': 'git@example.com:repository', 'git.mountsshsock': 'custom',
      'git.knownsshhosts': 'example.com ssh-ed25519 test-key\n',
    } };
    const image = await solveLlbDefinition(context, definition([{ source }]));
    const output = join(root, 'output');
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'file'), 'utf8'), 'from SSH');
    assert.match(await readFile(join(root, 'trace'), 'utf8'), /StrictHostKeyChecking=yes/);
    assert.equal(await readFile(join(root, 'hosts'), 'utf8'), source.attrs['git.knownsshhosts']);
    assert.equal(closed, 1);
    await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
    context.sessions.listenSshAgent = async () => undefined;
    await assert.rejects(solveLlbDefinition(context, definition([{ source }])), /SSH agent is unavailable/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
    }
  }
});

test('BuildKit wildcard copies retain matching filenames', async (t) => {
  const { root, images, context } = await setup(t);
  const bytes = definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0,
      copy: { src: '/he*.txt', dest: '/out/', mode: -1, allowWildcard: true, createDestPath: true } }] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/hello.txt'), 'utf8'), 'from context');
  assert.equal(await readFile(join(output, 'out/help.txt'), 'utf8'), 'second file');
});

test('BuildKit copies and image preparation preserve hardlinks', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(destination);
    await writeFile(join(destination, 'first'), 'shared');
    await link(join(destination, 'first'), join(destination, 'second'));
  };
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0,
      copy: { src: '/', dest: '/out', dirCopyContents: true, createDestPath: true, mode: -1 } }] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const [first, second] = await Promise.all(['first', 'second'].map((name) => lstat(join(output, 'out', name))));
  assert.equal(first.ino, second.ino);
  assert.equal(first.nlink, 2);
});

test('Image subpaths resolve absolute links inside the image', async (t) => {
  const { root, images } = await setup(t);
  const source = join(root, 'source');
  await mkdir(join(source, 'usr/bin'), { recursive: true });
  await writeFile(join(source, 'usr/bin/tool'), 'tool');
  await symlink('/usr/bin', join(source, 'bin'));
  await symlink('../../usr/bin', join(source, 'usr/bin/relative'));
  const image = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'test' });
  const path = await resolveImageRootfsSubpath(images, image, 'bin/tool');
  assert.equal(await readFile(path, 'utf8'), 'tool');
  assert.equal(await readFile(await resolveImageRootfsSubpath(images, image, 'usr/bin/relative/tool'), 'utf8'), 'tool');
  await assert.rejects(resolveImageRootfsSubpath(images, image, '../outside'), { statusCode: 400 });
});

test('BuildKit file copies resolve absolute and relative source symlinks inside snapshots', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(join(destination, 'tree'), { recursive: true });
    await mkdir(join(destination, 'nested'));
    await writeFile(join(destination, 'tree', 'value'), 'contents');
    await symlink('/tree/value', join(destination, 'absolute-link'));
    await symlink('../tree/value', join(destination, 'nested', 'relative-link'));
  };
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [
      { input: -1, secondaryInput: 0, output: 0, copy: { src: '/absolute-link', dest: '/absolute', mode: -1, followSymlink: true } },
      { input: 1, secondaryInput: 0, output: 1, copy: { src: '/nested/relative-link', dest: '/relative', mode: -1, followSymlink: true } },
    ] } },
  ], 1));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'absolute'), 'utf8'), 'contents');
  assert.equal(await readFile(join(output, 'relative'), 'utf8'), 'contents');
});

test('BuildKit copies filtered paths with symbolic modes and removes wildcard matches', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(join(destination, 'nested'), { recursive: true });
    for (const path of ['top.txt', 'top.log', 'nested/keep.txt', 'nested/drop.txt']) {
      await writeFile(join(destination, path), path, { mode: 0o644 });
    }
  };
  const bytes = definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: -1,
      copy: { src: '/', dest: '/out', dirCopyContents: true, createDestPath: true, mode: -1,
        modeStr: 'u+x', includePatterns: ['**/*.txt'], excludePatterns: ['nested/*', '!nested/keep.txt'],
        requiredPaths: ['/top.txt'] } }, { input: 1, output: 0, rm: { path: '/out/top.*', allowWildcard: true } }] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/nested/keep.txt'), 'utf8'), 'nested/keep.txt');
  assert.equal((await lstat(join(output, 'out/nested/keep.txt'))).mode & 0o777, 0o744);
  for (const path of ['out/top.txt', 'out/top.log', 'out/nested/drop.txt']) {
    await assert.rejects(lstat(join(output, path)), { code: 'ENOENT' });
  }
  await assert.rejects(solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0,
      copy: { src: '/', dest: '/out', requiredPaths: ['/missing'] } }] } },
  ])), (error) => error instanceof LlbError && error.status === 3);
});

test('BuildKit copies directory contents and replaces conflicting entries when requested', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(join(destination, 'tree', 'entry'), { recursive: true });
    await writeFile(join(destination, 'tree', 'entry', 'child'), 'new child');
    await writeFile(join(destination, 'tree', 'dir'), 'new file');
    await symlink('dir', join(destination, 'tree', 'link'));
  };
  const base = { file: { actions: [
    { input: -1, output: -1, mkdir: { path: '/out/dir', mode: 0o755, makeParents: true } },
    { input: 0, output: -1, mkfile: { path: '/out/dir/old', data: Buffer.from('old'), mode: 0o644 } },
    { input: 1, output: 0, mkfile: { path: '/out/entry', data: Buffer.from('old file'), mode: 0o644 } },
  ] } };
  const build = (replace) => solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } }, base,
    { inputs: [0, 1], file: { actions: [{ input: 1, secondaryInput: 0, output: 0,
      copy: { src: '/tree', dest: '/out', dirCopyContents: true, createDestPath: true,
        alwaysReplaceExistingDestPaths: replace, mode: -1, timestamp: -1 } }] } },
  ]));
  await assert.rejects(build(false), (error) => error instanceof LlbError && /different type/.test(error.message));
  const image = await build(true);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/entry/child'), 'utf8'), 'new child');
  assert.equal(await readFile(join(output, 'out/dir'), 'utf8'), 'new file');
  assert.equal(await readlink(join(output, 'out/link')), 'dir');
});

test('BuildKit handles empty wildcard copies and preserves directory names', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(join(destination, 'folder'), { recursive: true });
    await writeFile(join(destination, 'folder', 'file'), 'contents');
  };
  const source = { source: { identifier: 'local://context' } };
  const copy = (spec) => solveLlbDefinition(context, definition([source,
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0, copy: spec }] } },
  ]));
  const image = await solveLlbDefinition(context, definition([source,
    { file: { actions: [{ input: -1, output: 0, mkdir: { path: '/out', mode: 0o755 } }] } },
    { inputs: [0, 1], file: { actions: [{ input: 1, secondaryInput: 0, output: 0,
      copy: { src: '/folder', dest: '/out', dirCopyContents: false, createDestPath: true, mode: -1 } }] } },
  ]));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/folder/file'), 'utf8'), 'contents');
  const empty = { src: '/missing*', dest: '/out', allowWildcard: true, mode: -1 };
  await assert.rejects(copy(empty), (error) => error instanceof LlbError && /source was not found/.test(error.message));
  const skipped = await copy({ ...empty, allowEmptyWildcard: true });
  const emptyOutput = join(root, 'empty');
  await prepareContainerRootfs(images, skipped, emptyOutput);
  await assert.rejects(lstat(join(emptyOutput, 'out')), { code: 'ENOENT' });
});

test('BuildKit ADD unpacks archives and copies ordinary files', async (t) => {
  const { root, images, context } = await setup(t);
  const payload = join(root, 'payload');
  await mkdir(payload);
  await writeFile(join(payload, 'file'), 'archive contents');
  await writeFile(join(payload, '.wh.example'), 'ordinary file');
  const archive = join(root, 'archive');
  execFileSync('tar', ['-czf', archive, '-C', payload, '.']);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(destination);
    await copyFile(archive, join(destination, 'archive'));
    await writeFile(join(destination, 'plain'), 'plain contents');
  };
  const bytes = definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [
      { input: -1, secondaryInput: 0, output: -1, copy: { src: '/archive', dest: '/out',
        attemptUnpackDockerCompatibility: true, createDestPath: true, mode: -1 } },
      { input: 1, secondaryInput: 0, output: -1, copy: { src: '/plain', dest: '/plain',
        attemptUnpackDockerCompatibility: true, createDestPath: true, mode: -1 } },
      { input: 2, secondaryInput: 1, output: -1, copy: { src: '/out/.wh.example', dest: '/renamed',
        createDestPath: true, mode: -1 } },
      { input: 3, output: 0, rm: { path: '/out/.wh.example' } },
    ] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'out/file'), 'utf8'), 'archive contents');
  assert.equal(await readFile(join(output, 'renamed'), 'utf8'), 'ordinary file');
  assert.equal(await readFile(join(output, 'plain'), 'utf8'), 'plain contents');
});

test('BuildKit rejects archives with paths outside the destination', async (t) => {
  const { root, context } = await setup(t);
  const payload = join(root, 'payload');
  await mkdir(payload);
  await writeFile(join(payload, 'file'), 'bad');
  const archive = join(root, 'archive');
  execFileSync('tar', ['-cf', archive, '--transform=s|^file$|../outside|', '-C', payload, 'file']);
  context.sessions.receiveFiles = async (_session, _name, destination) => {
    await mkdir(destination);
    await copyFile(archive, join(destination, 'archive'));
  };
  await assert.rejects(solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' } },
    { inputs: [0], file: { actions: [{ input: -1, secondaryInput: 0, output: 0,
      copy: { src: '/archive', dest: '/out', attemptUnpackDockerCompatibility: true, mode: -1 } }] } },
  ])), (error) => error instanceof LlbError && error.status === 3);
});

test('BuildKit file results retain the requested platform', async (t) => {
  const { context } = await setup(t);
  const image = await solveLlbDefinition(context, definition([{ platform: { os: 'linux', architecture: 'arm64', variant: 'v8' },
    file: { actions: [{ input: -1, output: 0, mkfile: { path: '/hello', data: Buffer.from('hello'), mode: 0o644 } }] } }]));
  assert.deepEqual(image.platform, { os: 'linux', architecture: 'arm64', variant: 'v8' });
});

test('BuildKit inherits platform metadata from upstream source operations', async (t) => {
  const { context } = await setup(t);
  const image = await solveLlbDefinition(context, definition([
    { source: { identifier: 'local://context' }, platform: { os: 'linux', architecture: 'arm64' } },
    { inputs: [0], file: { actions: [{ input: -1, output: 0,
      mkfile: { path: '/platform', data: Buffer.from('arm64'), mode: 0o644 } }] } },
  ]));
  assert.deepEqual(image.platform, { os: 'linux', architecture: 'arm64' });
});

test('BuildKit resolves named owners from the requested input', async (t) => {
  const { root, images, context } = await setup(t);
  const bytes = definition([
    { file: { actions: [
      { input: -1, output: -1, mkdir: { path: '/etc', mode: 0o755 } },
      { input: 0, output: -1, mkfile: { path: '/etc/passwd', mode: 0o644,
        data: Buffer.from('example:x:' + process.getuid() + ':' + process.getgid() + '::/:/bin/sh\n') } },
      { input: 1, output: 0, mkfile: { path: '/etc/group', mode: 0o644,
        data: Buffer.from('team:x:' + process.getgid() + ':\n') } },
    ] } },
    { inputs: [0], file: { actions: [{ input: 0, output: 0, mkfile: { path: '/owned', mode: 0o644,
      data: Buffer.from('owned'), owner: { user: { byName: { name: 'example', input: 0 } },
        group: { byName: { name: 'team', input: 0 } } } } }] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const info = await lstat(join(output, 'owned'));
  assert.equal(info.uid, process.getuid());
  assert.equal(info.gid, process.getgid());
});

test('Applying a diff leaves unchanged directories out of unrelated destinations', async (t) => {
  const { root } = await setup(t);
  const lower = join(root, 'lower');
  const upper = join(root, 'upper');
  const output = join(root, 'output');
  await mkdir(join(lower, 'unchanged'), { recursive: true });
  await writeFile(join(lower, 'unchanged/file'), 'unchanged');
  await writeFile(join(lower, 'old'), 'old');
  execFileSync('cp', ['-a', lower, upper]);
  await rm(join(upper, 'old'));
  await writeFile(join(upper, 'new'), 'new');
  await applySnapshotLayer({ lower, upper }, output, new AbortController().signal);
  assert.equal(await readFile(join(output, 'new'), 'utf8'), 'new');
  await assert.rejects(lstat(join(output, 'unchanged')), { code: 'ENOENT' });
});

test('BuildKit solves a merge graph generated by the Go SDK', async (t) => {
  const { root, images, context } = await setup(t);
  const image = await solveLlbDefinition(context, Buffer.from(fixture.merge, 'base64'));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'app/first'), 'utf8'), 'first');
  assert.equal(await readFile(join(output, 'app/second'), 'utf8'), 'second');
  await assert.rejects(lstat(join(output, 'app/old')), { code: 'ENOENT' });
});

test('BuildKit execution retains cache mounts and releases SSH and secrets', async (t) => {
  const { root, images, context } = await setup(t);
  const ownerUid = process.getuid?.() ?? 0;
  const ownerGid = process.getgid?.() ?? 0;
  t.mock.method(process, 'getuid', () => 0);
  let closed = 0;
  let cachePath;
  let secretPath;
  let sshPath;
  let count = 0;
  context.sessions.getSecret = async () => Buffer.from('secret');
  context.sessions.listenSshAgent = async (_session, id, path) => {
    assert.equal(id, 'default');
    await writeFile(path, 'agent');
    return async () => {closed++;};
  };
  const records = new Map();
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      assert.ok(config.Env.includes('HTTP_PROXY=http://proxy'));
      assert.ok(config.Env.includes('TOKEN=secret'));
      assert.deepEqual(config.HostConfig.ExtraHosts, ['example:127.0.0.1']);
      assert.deepEqual(config.HostConfig.Ulimits, [{ Name: 'nofile', Soft: 1024, Hard: 2048 }]);
      const mounts = config.HostConfig.Mounts;
      cachePath = mounts.find((mount) => mount.Target === '/cache').Source;
      assert.equal(await readFile(join(cachePath, 'base'), 'utf8'), 'base');
      secretPath = mounts.find((mount) => mount.Target === '/secret').Source;
      sshPath = mounts.find((mount) => mount.Target === '/ssh').Source;
      assert.equal(await readFile(secretPath, 'utf8'), 'secret');
      assert.equal(await readFile(sshPath, 'utf8'), 'agent');
      const rootfsPath = await mkdtemp(join(root, 'container-'));
      await prepareContainerRootfs(images, await images.find(config.Image), rootfsPath);
      const id = String(++count);
      records.set(id, { rootfsPath });
      return { Id: id };
    },
    async start() {
      const previous = await readFile(join(cachePath, 'count'), 'utf8').catch(() => '0');
      await writeFile(join(cachePath, 'count'), String(Number(previous) + 1));
    },
    async wait() {return { StatusCode: 0 };},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true }); records.delete(id);},
  };
  const bytes = definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'], proxyEnv: { httpProxy: 'http://proxy' },
      extraHosts: [{ host: 'example', ip: '127.0.0.1' }], ulimit: [{ name: 'nofile', soft: 1024, hard: 2048 }] },
      secretEnv: [{ id: 'token', name: 'TOKEN' }], mounts: [
        { input: 0, dest: '/', output: 0 }, { input: 0, dest: '/cache', output: -1, mountType: 3,
          cacheOpt: { id: 'test-cache', sharing: 2 } },
        { input: -1, dest: '/secret', mountType: 1, secretOpt: { id: 'token', mode: 0o400, uid: ownerUid, gid: ownerGid } },
        { input: -1, dest: '/ssh', mountType: 2, sshOpt: { id: 'default', mode: 0o600 } },
      ] } },
  ]);
  await solveLlbDefinition(context, bytes);
  await solveLlbDefinition(context, bytes);
  assert.equal(await readFile(join(cachePath, 'count'), 'utf8'), '2');
  assert.equal(closed, 2);
  await assert.rejects(lstat(secretPath), { code: 'ENOENT' });
  await assert.rejects(lstat(sshPath), { code: 'ENOENT' });
});

test('Cancelled cache lock waiters leave later waiters able to proceed', async () => {
  const key = 'test-cache-lock';
  const release = await acquireRunCacheMountLock(key);
  const controller = new AbortController();
  const cancelled = acquireRunCacheMountLock(key, controller.signal);
  const next = acquireRunCacheMountLock(key);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  release();
  (await next)();
});

test('BuildKit merges independent diffs without restoring removed files', async (t) => {
  const { root, images, context } = await setup(t);
  const mkfile = (input, path, data) => ({ input, output: 0, mkfile: { path, data: Buffer.from(data), mode: 0o644, timestamp: -1 } });
  const bytes = definition([
    { file: { actions: [
      { input: -1, output: -1, mkdir: { path: '/app', mode: 0o755, timestamp: -1 } },
      { ...mkfile(0, '/app/old', 'old'), output: 0 },
    ] } },
    { inputs: [0], file: { actions: [
      { input: 0, output: -1, rm: { path: '/app/old' } },
      mkfile(1, '/app/first', 'first'),
    ] } },
    { inputs: [0], file: { actions: [mkfile(0, '/app/second', 'second')] } },
    { inputs: [0, 1], diff: { lower: { input: 0 }, upper: { input: 1 } } },
    { inputs: [0, 2], diff: { lower: { input: 0 }, upper: { input: 1 } } },
    { inputs: [0, 3, 4], merge: { inputs: [{ input: 0 }, { input: 1 }, { input: 2 }] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'app/first'), 'utf8'), 'first');
  assert.equal(await readFile(join(output, 'app/second'), 'utf8'), 'second');
  await assert.rejects(lstat(join(output, 'app/old')), { code: 'ENOENT' });
});

test('BuildKit diffs between unrelated snapshots retain deletions', async (t) => {
  const { root, images, context } = await setup(t);
  const file = (path, value) => ({ file: { actions: [{ input: -1, output: 0,
    mkfile: { path, data: Buffer.from(value), mode: 0o644, timestamp: -1 } }] } });
  const bytes = definition([
    file('/old', 'old'), file('/new', 'new'),
    { inputs: [0, 1], diff: { lower: { input: 0 }, upper: { input: 1 } } },
    { inputs: [0, 2], merge: { inputs: [{ input: 0 }, { input: 1 }] } },
  ]);
  const image = await solveLlbDefinition(context, bytes);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'new'), 'utf8'), 'new');
  await assert.rejects(lstat(join(output, 'old')), { code: 'ENOENT' });
});

test('BuildKit merges image layers with whiteouts and opaque directories', async (t) => {
  const { root, images, context } = await setup(t);
  const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const baseRoot = join(root, 'base');
  await mkdir(baseRoot);
  await writeFile(join(baseRoot, 'base'), 'base');
  const base = await saveFilesystemImage(images, { rootfsPath: baseRoot, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'base' });
  const layerRoot = join(root, 'layer');
  await mkdir(join(layerRoot, 'd'), { recursive: true });
  await writeFile(join(layerRoot, '.wh.hidden'), '');
  await writeFile(join(layerRoot, 'd/.wh..wh..opq'), '');
  await writeFile(join(layerRoot, 'd/new'), 'new');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', layerRoot, '.']);
  const layer = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: hash(bytes), size: bytes.length };
  await images.putBlobBuffer(layer.digest, bytes);
  const config = { ...base.config, rootfs: { type: 'layers', diff_ids: [...base.config.rootfs.diff_ids, layer.digest] } };
  const configBytes = Buffer.from(JSON.stringify(config));
  const configDigest = hash(configBytes);
  await images.putBlobBuffer(configDigest, configBytes);
  const manifest = { ...base.manifest, config: { ...base.manifest.config, digest: configDigest, size: configBytes.length },
    layers: [...base.manifest.layers, layer] };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const manifestDigest = hash(manifestBytes);
  await images.putBlobBuffer(manifestDigest, manifestBytes);
  await images.commit({ ...base, id: configDigest, configDigest, manifestDigest, config, manifest, repoTags: ['example:layered'] });
  const graph = definition([
    { file: { actions: [
      { input: -1, output: -1, mkfile: { path: '/hidden', data: Buffer.from('hidden'), mode: 0o644, timestamp: -1 } },
      { input: 0, output: -1, mkdir: { path: '/d', mode: 0o755, timestamp: -1 } },
      { input: 1, output: 0, mkfile: { path: '/d/old', data: Buffer.from('old'), mode: 0o644, timestamp: -1 } },
    ] } },
    { source: { identifier: 'docker-image://example:layered' } },
    { inputs: [0, 1], merge: { inputs: [{ input: 0 }, { input: 1 }] } },
  ]);
  const image = await solveLlbDefinition(context, graph);
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'base'), 'utf8'), 'base');
  assert.equal(await readFile(join(output, 'd/new'), 'utf8'), 'new');
  for (const path of ['hidden', 'd/old', 'd/.wh..wh..opq']) {await assert.rejects(lstat(join(output, path)), { code: 'ENOENT' });}
});

test('BuildKit paths stay inside the snapshot and unsupported operations fail', async (t) => {
  const { root, context } = await setup(t);
  const outside = join(root, 'outside');
  await writeFile(outside, 'unchanged');
  const bytes = definition([{ file: { actions: [
    { input: -1, secondaryInput: -1, output: -1, symlink: { oldpath: outside, newpath: '/link' } },
    { input: 0, secondaryInput: -1, output: 0, mkfile: { path: '/link', data: Buffer.from('changed') } },
  ] } }]);
  await assert.rejects(solveLlbDefinition(context, bytes), { code: 'ENOENT' });
  assert.equal(await readFile(outside, 'utf8'), 'unchanged');
  await assert.rejects(solveLlbDefinition(context, definition([{ merge: {} }])),
    (error) => error instanceof LlbError && error.status === 3);
  await assert.rejects(solveLlbDefinition(context, definition([{ file: { actions: [
    { input: -1, output: 0, mkfile: { path: '/../outside', data: Buffer.from('changed') } },
  ] } }])), (error) => error instanceof LlbError && error.status === 3);
  for (const path of ['', 'bad\0path']) {
    await assert.rejects(solveLlbDefinition(context, definition([{ file: { actions: [
      { input: -1, output: 0, mkfile: { path, data: Buffer.from('changed') } },
    ] } }])), (error) => error instanceof LlbError && error.status === 3);
  }
  await solveLlbDefinition(context, definition([{ file: { actions: [
    { input: -1, output: 0, mkdir: { path: '.', mode: 0o755 } },
  ] } }]));
});

test('BuildKit directory actions report permission errors from inaccessible parents', async (t) => {
  const { context } = await setup(t);
  const archive = execFileSync('python3', ['-c', `import io,sys,tarfile
buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode='w') as value:
 entry = tarfile.TarInfo('restricted/')
 entry.type = tarfile.DIRTYPE
 entry.mode = 0
 value.addfile(entry)
sys.stdout.buffer.write(buffer.getvalue())
`]);
  await importImage(context.images, { source: Readable.from([archive]), repository: 'restricted', tag: 'latest' });
  const source = { source: { identifier: 'docker-image://restricted:latest' } };
  for (const makeParents of [false, true]) {
    const file = { inputs: [0], file: { actions: [{ input: 0, output: 0,
      mkdir: { path: '/restricted/child', mode: 0o755, makeParents } }] } };
    await assert.rejects(solveLlbDefinition(context, definition([source, file])), { code: 'EACCES' });
  }
});

test('BuildKit copy validation rejects invalid modes', async (t) => {
  const { context } = await setup(t);
  const source = { source: { identifier: 'local://context' } };
  await assert.rejects(solveLlbDefinition(context, definition([
    source,
    { inputs: [0], file: { actions: [{ input: 0, secondaryInput: 0, output: 0,
      copy: { src: '/hello.txt', dest: '/target', modeStr: 'invalid' } }] } },
  ])), /Invalid BuildKit copy mode/);
});

test('BuildKit execution validates mounts and releases failed execution resources', async (t) => {
  const { root, images, context } = await setup(t);
  const base = { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } };
  const rootMount = { input: 0, dest: '/', output: 0 };
  const execute = (exec, platform) => solveLlbDefinition(context, definition([base, { inputs: [0], exec, ...(platform ? { platform } : {}) }]));
  const meta = { args: ['/bin/true'] };
  const cases = [
    [{ mounts: [rootMount] }, /requires arguments/],
    [{ meta, security: 1, mounts: [rootMount] }, /execution options/],
    [{ meta, network: 9, mounts: [rootMount] }, /network mode/],
    [{ meta, mounts: [] }, /bind root/],
    [{ meta, mounts: [{ ...rootMount, selector: '/base' }] }, /bind root/],
    [{ meta, mounts: [{ ...rootMount, input: 9 }] }, /mount input/],
    [{ meta, mounts: [rootMount, { input: 0, dest: '/duplicate', output: 0 }] }, /duplicate BuildKit mount output/],
    [{ meta, mounts: [rootMount, { input: -1, dest: 'relative', mountType: 4 }] }, /mount destination/],
    [{ meta, mounts: [rootMount, { input: -1, dest: '/cache', mountType: 3 }] }, /cache mount/],
    [{ meta, mounts: [rootMount, { input: -1, dest: '/secret', mountType: 1 }] }, /secret mount has no options/],
    [{ meta, mounts: [rootMount, { input: 0, dest: '/missing', selector: '/absent', readonly: true, output: -1 }] }, /selector was not found/],
    [{ meta, mounts: [rootMount, { input: -1, dest: '/unsupported', mountType: 5 }] }, /mount type is not supported/],
  ];
  for (const [exec, error] of cases) {await assert.rejects(execute(exec), error);}
  await assert.rejects(execute({ meta, mounts: [rootMount] }, { os: 'windows', architecture: 'amd64' }), /Linux platform/);

  const calls = [];
  const records = new Map();
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      assert.deepEqual(config.HostConfig.Tmpfs, { '/tmp': 'exec,size=4096' });
      assert.equal(config.Hostname, 'build');
      assert.equal(config.HostConfig.CgroupParent, 'builds');
      const rootfsPath = await mkdtemp(join(root, 'execution-'));
      await prepareContainerRootfs(images, await images.find(config.Image), rootfsPath);
      records.set('container', { rootfsPath });
      calls.push('create');
      return { Id: 'container' };
    },
    async start() {calls.push('start');},
    async wait() {return { StatusCode: 7 };},
    async remove(id) {calls.push('remove'); await rm(records.get(id).rootfsPath, { recursive: true, force: true });},
  };
  const exec = { meta: { ...meta, hostname: 'build', cgroupParent: 'builds' }, mounts: [
    rootMount, { input: -1, dest: '/tmp', mountType: 4, tmpfsOpt: { size: 4096 }, output: -1 },
  ] };
  await assert.rejects(execute(exec), /execution failed with exit code 7/);
  assert.deepEqual(calls, ['create', 'start', 'remove']);
  exec.meta.validExitCodes = [0, 7];
  const result = await execute(exec);
  const output = join(root, 'accepted');
  await prepareContainerRootfs(images, result, output);
  assert.equal(await readFile(join(output, 'base'), 'utf8'), 'base');
  assert.deepEqual(calls.slice(-3), ['create', 'start', 'remove']);
});

test('BuildKit execution kills a container when its active build is cancelled', async (t) => {
  const { context } = await setup(t);
  const controller = new AbortController();
  context.signal = controller.signal;
  const calls = [];
  context.containers = {
    containers: { async get() {throw new Error('container state was not requested');} },
    async create() {calls.push('create'); return { Id: 'cancelled' };},
    async start() {calls.push('start'); controller.abort();},
    async wait(_id, _condition, signal) {assert.equal(signal, controller.signal); throw signal.reason;},
    async kill(id) {calls.push('kill:' + id);},
    async remove(id) {calls.push('remove:' + id);},
  };
  const base = { file: { actions: [{ input: -1, output: 0,
    mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } };
  const exec = { meta: { args: ['/bin/true'] }, mounts: [{ input: 0, dest: '/', output: 0 }] };
  await assert.rejects(solveLlbDefinition(context, definition([base, { inputs: [0], exec }])), { name: 'AbortError' });
  assert.deepEqual(calls, ['create', 'start', 'kill:cancelled', 'remove:cancelled']);
});

test('BuildKit local sources reject invalid names and output indices', async (t) => {
  const { context } = await setup(t);
  for (const name of ['', 'nested/context', 'bad\0context']) {
    await assert.rejects(solveLlbDefinition(context, definition([
      { source: { identifier: 'local://' + name } },
    ])), /Invalid BuildKit local source/);
  }
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file', mode: 0o644 } }] } },
  ], -1)), /Invalid BuildKit operation output index/);
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file', mode: 0o644 } }] } },
  ], 1)), /BuildKit operation output was not found/);
});

test('BuildKit optional secret and SSH mounts skip unavailable providers', async (t) => {
  const { root, images, context } = await setup(t);
  context.sessions.getSecret = async () => undefined;
  context.sessions.listenSshAgent = async () => undefined;
  const records = new Map();
  const hostMounts = [];
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      hostMounts.push(config.HostConfig.Mounts);
      const rootfsPath = await mkdtemp(join(root, 'optional-mount-'));
      await prepareContainerRootfs(images, await images.find(config.Image), rootfsPath);
      records.set('optional', { rootfsPath });
      return { Id: 'optional' };
    },
    async start() {},
    async wait() {return { StatusCode: 0 };},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true }); records.delete(id);},
  };
  const image = await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: 0 },
      { input: -1, dest: '/secret', mountType: 1, secretOpt: { id: 'optional', optional: true } },
      { input: -1, dest: '/ssh', mountType: 2, sshOpt: { id: 'optional', optional: true } },
    ] } },
  ]));
  assert.equal(hostMounts.length, 1);
  assert.deepEqual(hostMounts[0], []);
  const output = join(root, 'optional-output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'base'), 'utf8'), 'base');
});

test('BuildKit rejects cache storage that is not a directory', async (t) => {
  const { root, context, images } = await setup(t);
  const cacheRoot = join(images.dataRoot, 'build-cache-v2', 'run-mounts');
  await mkdir(cacheRoot, { recursive: true });
  const cachePath = join(cacheRoot, createHash('sha256').update('invalid-cache').digest('hex'));
  await writeFile(cachePath, 'not a directory');
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: 0 },
      { input: -1, dest: '/cache', mountType: 3, cacheOpt: { id: 'invalid-cache' } },
    ] } },
  ])), /Invalid BuildKit cache storage/);
  assert.ok(await readFile(cachePath));

  const missingSeedId = 'missing-cache-seed';
  await assert.rejects(solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: 0 },
      { input: 0, dest: '/cache', output: -1, mountType: 3, selector: '/missing', cacheOpt: { id: missingSeedId } },
    ] } },
  ])), /filesystem copy failed/);
  await assert.rejects(lstat(join(cacheRoot, createHash('sha256').update(missingSeedId).digest('hex'))), { code: 'ENOENT' });
});

test('BuildKit validates required secret and SSH declarations before starting containers', async (t) => {
  const { context } = await setup(t);
  context.sessions.getSecret = async () => undefined;
  context.sessions.listenSshAgent = async () => undefined;
  t.mock.method(process, 'getuid', () => 1000);
  const base = { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', mode: 0o644 } }] } };
  const rootMount = { input: 0, dest: '/', output: 0 };
  const run = (exec) => solveLlbDefinition(context, definition([base, { inputs: [0], exec }]));
  const meta = { args: ['/bin/true'] };
  await assert.rejects(run({ meta, secretEnv: [{ id: 'missing' }], mounts: [rootMount] }), /secret environment requires a name/);
  await assert.rejects(run({ meta, secretEnv: [{ id: 'missing', name: 'TOKEN' }], mounts: [rootMount] }),
    /Required BuildKit secret is unavailable: missing/);
  await assert.rejects(run({ meta, mounts: [rootMount,
    { input: -1, dest: '/secret', mountType: 1, secretOpt: { optional: true } }] }), /secret requires an ID/);
  await assert.rejects(run({ meta, mounts: [rootMount,
    { input: -1, dest: '/secret', mountType: 1, secretOpt: { id: 'missing' } }] }),
  /Required BuildKit secret is unavailable: missing/);
  context.sessions.getSecret = async () => Buffer.from('available');
  await assert.rejects(run({ meta, mounts: [rootMount,
    { input: -1, dest: '/secret', mountType: 1, secretOpt: { id: 'available', uid: 1000 } }] }),
  /secret ownership requires a rootful daemon/);
  await assert.rejects(run({ meta, mounts: [rootMount,
    { input: -1, dest: '/ssh', mountType: 2, sshOpt: {} }] }), /SSH mount requires an ID/);
  await assert.rejects(run({ meta, mounts: [rootMount,
    { input: -1, dest: '/ssh', mountType: 2, sshOpt: { id: 'missing' } }] }),
  /Required BuildKit SSH agent is unavailable: missing/);
});

test('BuildKit private cache mounts allocate separate active slots', async (t) => {
  const { root, images, context } = await setup(t);
  const records = new Map();
  let cacheSources = [];
  context.containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(config) {
      cacheSources = config.HostConfig.Mounts.map(({ Source }) => Source);
      const rootfsPath = await mkdtemp(join(root, 'private-cache-'));
      await prepareContainerRootfs(images, await images.find(config.Image), rootfsPath);
      records.set('private', { rootfsPath });
      return { Id: 'private' };
    },
    async start() {},
    async wait() {return { StatusCode: 0 };},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true }); records.delete(id);},
  };
  await solveLlbDefinition(context, definition([
    { file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } },
    { inputs: [0], exec: { meta: { args: ['/bin/true'] }, mounts: [
      { input: 0, dest: '/', output: 0 },
      { input: -1, dest: '/first-cache', mountType: 3, cacheOpt: { id: 'private-slots', sharing: 1 } },
      { input: -1, dest: '/second-cache', mountType: 3, cacheOpt: { id: 'private-slots', sharing: 1 } },
    ] } },
  ]));
  assert.equal(cacheSources.length, 2);
  assert.notEqual(cacheSources[0], cacheSources[1]);
});
