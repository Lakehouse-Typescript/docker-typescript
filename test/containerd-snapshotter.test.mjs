import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerdSnapshotter } from '../dist/containers/containerd-snapshotter.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-snapshotter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blobs = join(root, 'blobs');
  const snapshots = join(root, 'snapshots');
  await mkdir(blobs);
  await mkdir(snapshots);
  const addBlob = async (text) => {
    const digest = 'sha256:' + createHash('sha256').update(text).digest('hex');
    await writeFile(join(blobs, digest.slice(7)), text);
    return digest;
  };
  const config = await addBlob('config');
  const layer = await addBlob('layer');
  const manifestDigest = await addBlob('manifest');
  const diffIds = ['sha256:' + 'a'.repeat(64), 'sha256:' + 'b'.repeat(64)];
  const chain = 'sha256:' + createHash('sha256').update(diffIds.join(' ')).digest('hex');
  const image = { manifestDigest, manifest: { config: { digest: config }, layers: [{ digest: layer }] },
    config: { rootfs: { diff_ids: diffIds } }, platform: { os: 'linux', architecture: 'amd64' } };
  const store = { blobPath: (digest) => join(blobs, digest.slice(7)) };
  const archive = join(root, 'import.tar');
  const binary = join(root, 'ctr.mjs');
  await writeFile(binary, '#!' + process.execPath + '\nimport { createWriteStream } from "node:fs";\n'
    + 'process.stdin.pipe(createWriteStream(' + JSON.stringify(archive) + '));\n', { mode: 0o700 });
  const snapshotter = new ContainerdSnapshotter({ address: join(root, 'containerd.sock'), ctrBinary: binary }, root);
  const entries = new Map();
  const names = new Set(['other/image:latest']);
  const calls = [];
  const create = async (key) => {
    const source = join(snapshots, key.replaceAll(':', '-'));
    await mkdir(source, { recursive: true });
    entries.set(key, { source, owned: true });
    return source;
  };
  const mounts = (source) => JSON.stringify([{ Type: 'bind', Source: source }]);
  snapshotter.ctr = async (args) => {
    calls.push(args);
    if (args[0] === 'images') {
      if (args[1] === 'inspect') {if (!names.has(args[2])) {throw new Error('not found');} return '{}';}
      if (args[1] === 'list') {return [...names].join('\n');}
      if (args[1] === 'remove') {names.delete(args[2]); return '';}
    }
    if (args[1] === 'unpack') {await create(chain); return '';}
    const operation = args[3];
    if (operation === 'prepare') {return mounts(await create(args[5]));}
    if (operation === 'commit') {
      const entry = entries.get(args[5]);
      if (!entry) {throw new Error('not found');}
      entries.set(args[4], entry);
      entries.delete(args[5]);
      return '';
    }
    if (operation === 'view') {
      const parent = entries.get(args[6]);
      if (!parent) {throw new Error('not found');}
      entries.set(args[5], { source: parent.source, owned: false });
      return mounts(parent.source);
    }
    if (operation === 'info') {if (!entries.has(args[4])) {throw new Error('not found');} return '{}';}
    if (operation === 'remove') {
      const entry = entries.get(args[4]);
      if (!entry) {throw new Error('not found');}
      if (entry.owned) {await rm(entry.source, { recursive: true, force: true });}
      entries.delete(args[4]);
      return '';
    }
    if (operation === 'list') {return 'KEY PARENT\n' + [...entries.keys()].map((key) => key + ' -').join('\n');}
    throw new Error('Unexpected command: ' + args.join(' '));
  };
  const importImage = snapshotter.importImage.bind(snapshotter);
  snapshotter.importImage = async (imageStore, value, name) => {await importImage(imageStore, value, name); names.add(name);};
  return { root, archive, snapshotter, store, image, chain, entries, names, calls };
}

test('Native snapshots initialize, import, share views and remove orphaned containers', async (t) => {
  const { root, archive, snapshotter, store, image, chain, entries, names, calls } = await fixture(t);
  await snapshotter.initialize();
  assert.equal(entries.size, 0);
  const paths = await Promise.all([1, 2].map(() => snapshotter.withRootfs(store, image, async (path) => path)));
  assert.equal(paths[0], paths[1]);
  assert.equal(calls.filter((args) => args[1] === 'unpack').length, 1);
  assert.equal(entries.has(chain), true);
  const index = JSON.parse(execFileSync('tar', ['-xOf', archive, './index.json']).toString());
  assert.equal(index.manifests[0].digest, image.manifestDigest);
  assert.ok(names.has(index.manifests[0].annotations['org.opencontainers.image.ref.name']));
  await assert.rejects(snapshotter.withRootfs(store, image, async () => {throw new Error('reader failed');}), /reader failed/);
  assert.ok([...entries.keys()].every((key) => !key.startsWith('view-')));
  const id = 'c'.repeat(64);
  const orphan = 'd'.repeat(64);
  const destination = join(root, 'rootfs');
  await snapshotter.createContainerRootfs(store, image, destination, id);
  assert.match(await readlink(destination), /container-/);
  await snapshotter.createContainerRootfs(store, { ...image, config: { rootfs: { diff_ids: [] } } }, join(root, 'orphan'), orphan);
  await snapshotter.pruneContainers(new Set([id]));
  assert.equal(entries.has('container-' + id), true);
  assert.equal(entries.has('container-' + orphan), false);
  await snapshotter.removeContainerRootfs(id);
  await snapshotter.removeContainerRootfs(id);
  await snapshotter.prune({ async retainedManifestDigests() {return new Set([image.manifestDigest]);} });
  assert.equal(names.size, 2);
  await snapshotter.prune({ async retainedManifestDigests() {return new Set();} });
  assert.deepEqual([...names], ['other/image:latest']);
});

test('Native snapshot errors clean up failed views and container preparations', async (t) => {
  const { root, snapshotter, store, image, entries } = await fixture(t);
  assert.throws(() => new ContainerdSnapshotter({ address: 'relative' }, root));
  await assert.rejects(snapshotter.withRootfs(store, { ...image, config: { rootfs: { diff_ids: [] } } }, async () => {}), /no filesystem layers/);
  await snapshotter.withRootfs(store, image, async () => {});
  await assert.rejects(snapshotter.createContainerRootfs(store, image, join(root, 'invalid'), 'bad'), /Invalid container snapshot identifier/);
  const existing = join(root, 'existing');
  await mkdir(existing);
  const id = 'e'.repeat(64);
  await assert.rejects(snapshotter.createContainerRootfs(store, image, existing, id), { code: 'EEXIST' });
  assert.equal(entries.has('container-' + id), false);
  await access(existing);
});
