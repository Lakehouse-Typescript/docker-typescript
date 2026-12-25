import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { applyArchiveOwnership, applyLayerOwnership, applyTarOwnership, copyOwnership, ownedTar,
  hasOwnership, readOwnership, removeOwnershipFile, setOwnership, writeOwnership } from '../dist/images/root-ownership.js';
import { exportContainer, getContainerPathArchive } from '../dist/containers/archive.js';
import { putContainerArchive } from '../dist/containers/archive-upload.js';
import { applySnapshotLayer } from '../dist/daemon/buildkit-snapshot.js';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { commitContainerImage } from '../dist/images/commit.js';
import { buildImage } from '../dist/images/build.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { saveFilesystemDiff } from '../dist/images/layer-diff.js';
import { ImageStore } from '../dist/images/store.js';

async function collect(source) {
  const chunks = [];
  for await (const chunk of source) {chunks.push(chunk);}
  return Buffer.concat(chunks);
}

function tarOwners(bytes) {
  return JSON.parse(execFileSync('python3', ['-c',
    'import json,sys,tarfile,io\nwith tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read())) as t:\n print(json.dumps({m.name.removeprefix("./"): [m.uid,m.gid] for m in t}))'],
  { input: bytes, encoding: 'utf8' }));
}

test('Ownership sidecars handle rootful calls, malformed records and cleanup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ownership-sidecars-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const destination = join(root, 'destination');

  const originalGetuid = process.getuid;
  try {
    process.getuid = () => 0;
    await writeOwnership(source, new Map([['file', { uid: 1, gid: 2 }]]));
    assert.deepEqual(await readOwnership(source), new Map());
    assert.equal(await hasOwnership(source), false);
    await copyOwnership(source, destination);

    process.getuid = () => 1000;
    assert.deepEqual(await readOwnership(source), new Map());
    await writeOwnership(source, new Map([['file', { uid: 123, gid: 456 }]]));
    assert.equal(await hasOwnership(source), true);
    assert.deepEqual((await readOwnership(source)).get('file'), { uid: 123, gid: 456 });
    await copyOwnership(source, destination);
    assert.deepEqual((await readOwnership(destination)).get('file'), { uid: 123, gid: 456 });
    await removeOwnershipFile(destination);
    assert.equal(await hasOwnership(destination), false);

    await writeFile(source + '.ownership.json', '{}');
    await assert.rejects(readOwnership(source), /Invalid root filesystem ownership/);
    await writeFile(source + '.ownership.json', JSON.stringify([['file', { uid: -1, gid: 1 }]]));
    await assert.rejects(readOwnership(source), /Invalid root filesystem ownership/);
    await writeFile(source + '.ownership.json', JSON.stringify([['file', null]]));
    await assert.rejects(readOwnership(source), /Invalid root filesystem ownership/);
  } finally {
    process.getuid = originalGetuid;
  }
});

test('Tar ownership rewriting preserves long names and large numeric IDs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tar-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'x'.repeat(120);
  await writeFile(join(root, name), 'content');
  await symlink(name, join(root, 'link'));
  const archive = execFileSync('tar', ['--format=pax', '-cf', '-', '-C', root, '.']);
  const fragmented = Readable.from((function* () {
    for (let offset = 0; offset < archive.length; offset += 17) {yield archive.subarray(offset, offset + 17);}
  })());
  const owners = new Map([[name, { uid: 3000000, gid: 0xfffffffe }], ['link', { uid: 123, gid: 456 }]]);
  const rewritten = await collect(ownedTar(fragmented, owners));
  assert.deepEqual(tarOwners(rewritten)[name], [3000000, 0xfffffffe]);
  assert.deepEqual(tarOwners(rewritten).link, [123, 456]);
  const restored = new Map();
  await applyTarOwnership(Readable.from([rewritten]), restored);
  assert.deepEqual(restored, owners);
});

test('Layer ownership applies whiteouts before entries and reads compressed archives', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tar-layers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = join(root, 'layer.tar.gz');
  execFileSync('python3', ['-c', `import io,sys,tarfile
with tarfile.open(sys.argv[1], 'w:gz') as t:
 for name,uid,gid in [('dir/new',42,43),('dir/.wh..wh..opq',0,0),('.wh.old',0,0),('dir/after',10,11)]:
  m=tarfile.TarInfo(name); m.uid=uid; m.gid=gid; t.addfile(m,io.BytesIO())`, archive]);
  const owners = new Map([['old', { uid: 1, gid: 2 }], ['dir/old', { uid: 3, gid: 4 }]]);
  await applyLayerOwnership(archive, 'application/vnd.oci.image.layer.v1.tar+gzip', owners);
  assert.deepEqual([...owners], [['dir/new', { uid: 42, gid: 43 }], ['dir/after', { uid: 10, gid: 11 }]]);
  const upload = new Map();
  await applyArchiveOwnership(archive, upload, 'dest', { uid: 9, gid: 8 });
  assert.deepEqual(upload.get('dest/dir/.wh..wh..opq'), { uid: 9, gid: 8 });
});

test('Archive ownership reads supported compression formats and reports damaged input', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tar-compression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'file'), 'content');
  const archive = execFileSync('tar', ['--owner=123', '--group=456', '-cf', '-', '-C', root, 'file']);
  for (const [program, options, magicType] of [
    ['bzip2', ['-c'], 'bzip2'], ['xz', ['-c'], 'xz'], ['zstd', ['-q', '-c'], 'zstd'],
  ]) {
    await t.test(magicType, { skip: !!spawnSync(program, ['--version']).error }, async () => {
      const compressed = execFileSync(program, options, { input: archive });
      const path = join(root, 'archive.' + magicType);
      await writeFile(path, compressed);
      const owners = new Map();
      await applyArchiveOwnership(path, owners, 'destination');
      assert.deepEqual(owners.get('destination/file'), { uid: 123, gid: 456 });
      if (magicType === 'zstd') {
        const layerOwners = new Map();
        await applyLayerOwnership(path, 'application/vnd.oci.image.layer.v1.tar+zstd', layerOwners);
        assert.deepEqual(layerOwners.get('file'), { uid: 123, gid: 456 });
        await assert.rejects(applyLayerOwnership(path, 'application/vnd.oci.image.layer.v1.tar+zstd', new Map(), join(root, 'missing-decoder')));
      }
      await writeFile(path, compressed.subarray(0, Math.min(8, compressed.length)));
      await assert.rejects(applyArchiveOwnership(path, new Map(), 'destination'));
      if (magicType === 'zstd') {await assert.rejects(applyLayerOwnership(path, 'application/vnd.oci.image.layer.v1.tar+zstd', new Map()));}
    });
  }
});

test('Layer ownership follows concatenated tar streams while uploads stop at the first archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tar-concatenated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'first'), 'one');
  await writeFile(join(root, 'second'), 'two');
  const first = execFileSync('tar', ['--owner=11', '--group=12', '-cf', '-', '-C', root, 'first']);
  const second = execFileSync('tar', ['--owner=21', '--group=22', '-cf', '-', '-C', root, 'second']);
  const stream = () => Readable.from([Buffer.concat([first, second])]);
  const layer = new Map();
  await applyTarOwnership(stream(), layer);
  assert.deepEqual(layer.get('first'), { uid: 11, gid: 12 });
  assert.deepEqual(layer.get('second'), { uid: 21, gid: 22 });
  const upload = new Map();
  await applyTarOwnership(stream(), upload, '', { whiteouts: false });
  assert.equal(upload.has('second'), false);
});

test('Rootless ownership survives copies, exports, uploads and commits', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rootless-owners-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'hello');
  await writeOwnership(source, new Map([['file', { uid: 1234, gid: 4321 }]]));
  const image = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'fixture' });
  const writable = join(root, 'writable');
  await prepareContainerRootfs(images, image, writable);
  assert.deepEqual((await readOwnership(writable)).get('file'), { uid: 1234, gid: 4321 });
  const container = { imageId: image.id, imageConfig: image.config, rootfsPath: writable, config: {}, mounts: [], hostConfig: {} };
  const exported = await exportContainer(container);
  assert.deepEqual(tarOwners(await collect(exported.source)).file, [1234, 4321]);
  await exported.finished;
  const fileArchive = await getContainerPathArchive(container, '/file');
  const bytes = await collect(fileArchive.source);
  await fileArchive.finished;
  assert.deepEqual(tarOwners(bytes).file, [1234, 4321]);
  const owner = async () => (await readOwnership(writable)).get('file');
  await putContainerArchive({ ...container, config: { User: '0' } }, '/', Readable.from([bytes]), images.dataRoot, { copyUidGid: true });
  assert.equal(await owner(), undefined);
  await putContainerArchive(container, '/', Readable.from([bytes]), images.dataRoot, { copyUidGid: true });
  assert.deepEqual(await owner(), { uid: 1234, gid: 4321 });
  await putContainerArchive(container, '/', Readable.from([bytes]), images.dataRoot);
  assert.deepEqual(await owner(), { uid: 1234, gid: 4321 });
  const owners = await readOwnership(writable);
  setOwnership(owners, 'file', { uid: 77, gid: 88 });
  await writeOwnership(writable, owners);
  const committed = await commitContainerImage(images, container, {});
  assert.deepEqual(tarOwners(await collect(createReadStream(images.blobPath(committed.manifest.layers.at(-1).digest)))).file, [77, 88]);
  const restored = join(root, 'restored');
  await prepareContainerRootfs(images, committed, restored);
  assert.equal(await readFile(join(restored, 'file'), 'utf8'), 'hello');
  assert.deepEqual((await readOwnership(restored)).get('file'), { uid: 77, gid: 88 });
  const copy = join(root, 'copy');
  await copyOwnership(restored, copy);
  assert.deepEqual(await readOwnership(copy), await readOwnership(restored));
  const empty = join(root, 'empty');
  await mkdir(empty);
  const diff = await saveFilesystemDiff(images, empty, restored, []);
  assert.deepEqual(tarOwners(await collect(createReadStream(images.blobPath(diff.digest)))).file, [77, 88]);
});

test('Rootless snapshot merges preserve ownership-only changes and deletions', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-owners-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower');
  const upper = join(root, 'upper');
  const merged = join(root, 'merged');
  await mkdir(lower);
  await writeFile(join(lower, 'file'), 'data');
  execFileSync('cp', ['-a', lower, upper]);
  execFileSync('cp', ['-a', lower, merged]);
  await writeOwnership(lower, new Map([['file', { uid: 11, gid: 12 }]]));
  await writeOwnership(upper, new Map([['file', { uid: 21, gid: 22 }]]));
  await copyOwnership(lower, merged);
  await applySnapshotLayer({ lower, upper }, merged, new AbortController().signal);
  assert.deepEqual((await readOwnership(merged)).get('file'), { uid: 21, gid: 22 });
  await rm(join(upper, 'file'));
  await writeOwnership(upper, new Map());
  await applySnapshotLayer({ lower, upper }, merged, new AbortController().signal);
  assert.equal((await readOwnership(merged)).has('file'), false);
});

test('Rootless ADD preserves archive ownership and limits chown to extracted entries', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'add-owners-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  const contents = join(root, 'contents');
  await mkdir(context);
  await mkdir(contents);
  await writeFile(join(context, 'keep'), 'keep');
  await writeFile(join(contents, 'file'), 'data');
  execFileSync('tar', ['--owner=111', '--group=222', '-cf', join(context, 'files.tar'), '-C', contents, 'file']);
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY keep /dest/keep\nADD --chown=1234:4321 files.tar /dest/\nADD files.tar /plain/\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, buildkit: true, onProgress() {},
  });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const owners = await readOwnership(output);
  assert.deepEqual(owners.get('dest/file'), { uid: 1234, gid: 4321 });
  assert.deepEqual(owners.get('plain/file'), { uid: 111, gid: 222 });
  assert.equal(owners.has('dest/keep'), false);
  assert.equal(await readFile(join(output, 'dest/keep'), 'utf8'), 'keep');
});

test('Rootless local and tar exports retain image ownership across platform splits', { skip: process.getuid?.() === 0 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'export-owners-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'data');
  await writeOwnership(source, new Map([['file', { uid: 1234, gid: 4321 }]]));
  const image = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'fixture' });
  let files;
  let archive;
  const sessions = {
    async sendFiles(_session, _root, _id, _signal, owners) {files = new Map(owners);},
    async sendBytes(_session, stream) {archive = await collect(stream);},
  };
  const control = new BuildkitControl(images, {}, defaultEngineConfig(), sessions);
  const signal = new AbortController().signal;
  await control.exportSingleImage(image, { session: 'fixture', exporters: [{ type: 'local' }] }, signal, 0);
  assert.deepEqual(files.get('file'), { uid: 1234, gid: 4321 });
  await control.exportSingleImage(image, { session: 'fixture', exporters: [{ type: 'local', attrs: { 'platform-split': 'true' } }] }, signal, 1);
  assert.deepEqual(files.get('linux_amd64/file'), { uid: 1234, gid: 4321 });
  await control.exportSingleImage(image, { session: 'fixture', exporters: [{ type: 'tar' }] }, signal, 2);
  assert.deepEqual(tarOwners(archive).file, [1234, 4321]);
});
