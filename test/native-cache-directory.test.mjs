import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildkitDigest } from '../dist/daemon/buildkit-cache-keys.js';
import { buildkitImageSourceNodes, buildkitOperationNode, marshalNativeCache, nativeCacheDescriptors, NativeCacheGraph } from '../dist/daemon/buildkit-native-cache.js';

test('Directory cache keys follow included children and symbolic links', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cache-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'app', 'nested'), { recursive: true });
  await mkdir(join(root, 'ignored'));
  await writeFile(join(root, 'app', 'nested', 'file'), 'one');
  await writeFile(join(root, 'ignored', 'file'), 'hidden');
  await symlink('nested/file', join(root, 'app', 'link'));
  const map = { digest: buildkitDigest('operation'), selectors: [''], content: [[{ path: '/', follow: false }]] };
  const input = { root, nodes: [], local: true, include: (path) => !path.startsWith('ignored') };
  const key = async () => (await buildkitOperationNode(map, 0, [input])).inputs[0][0].node.digest;
  const initial = await key();
  await writeFile(join(root, 'ignored', 'file'), 'changed');
  assert.equal(await key(), initial);
  await writeFile(join(root, 'app', 'nested', 'file'), 'two');
  const changed = await key();
  assert.notEqual(changed, initial);
  await rm(join(root, 'app', 'link'));
  await symlink('nested/other', join(root, 'app', 'link'));
  assert.notEqual(await key(), changed);

  for (const path of ['/missing', '/app/link', '/../outside', 'relative', '/app/*']) {
    const selectors = { ...map, content: [[{ path, follow: true }]] };
    assert.equal(await buildkitOperationNode(selectors, 0, [input]), undefined, path);
    const fallback = { digest: buildkitDigest('source'), inputs: [] };
    const node = await buildkitOperationNode(selectors, 0, [{ ...input, nodes: [fallback] }]);
    assert.equal(node.inputs[0][0].node, fallback);
  }
});

test('Native cache graphs match selectors and restore ordered layer chains', () => {
  const key = (value) => buildkitDigest(value);
  const first = { digest: key('first'), size: 12, mediaType: 'application/vnd.oci.image.layer.v1.tar' };
  const second = { digest: key('second'), size: 24, mediaType: first.mediaType };
  const parent = { digest: key('source'), inputs: [] };
  const result = { digest: key('copy'), inputs: [[{ node: parent, selector: key('selector') }]],
    result: [{ descriptor: first, diffId: key('diff1') }, { descriptor: second, diffId: key('diff2') }] };
  const config = marshalNativeCache([result, result]);
  assert.equal(config.records.length, 2);
  assert.equal(config.layers.length, 2);
  const graph = new NativeCacheGraph(config, new Map([[first.digest, first], [second.digest, second]]));
  assert.deepEqual(graph.find(result), result.result);
  const wrong = { ...result, inputs: [[{ node: parent, selector: key('other') }]] };
  assert.equal(graph.find(wrong), undefined);
  assert.deepEqual(nativeCacheDescriptors([result, result]).map((item) => item.digest), [first.digest, second.digest]);

  const chain = { layers: config.layers, records: [{ digest: result.digest, chains: [{ layers: [0, 1] }] }] };
  assert.deepEqual(new NativeCacheGraph(chain, new Map([[first.digest, first], [second.digest, second]]))
    .find({ digest: result.digest, inputs: [] }), result.result);
});

test('Image source keys account for platform and layer limits', () => {
  const image = { manifestDigest: buildkitDigest('manifest'), config: { rootfs: { diff_ids: [buildkitDigest('one'), buildkitDigest('two')] } } };
  const platform = { os: 'windows', architecture: 'arm64', variant: 'v8', osVersion: '10.0', osFeatures: ['feature'] };
  const all = buildkitImageSourceNodes(image, platform);
  const limited = buildkitImageSourceNodes(image, platform, 1);
  assert.equal(all.length, 2);
  assert.equal(limited.length, 2);
  assert.notEqual(all[0].digest, limited[0].digest);
  assert.notEqual(all[1].digest, limited[1].digest);
  assert.equal(buildkitImageSourceNodes({ ...image, config: { rootfs: { diff_ids: [] } } }, platform).length, 1);
});

test('Native cache graphs reject malformed links, layers and records', () => {
  const key = (value) => buildkitDigest(value);
  const layer = { digest: key('layer'), size: 10, mediaType: 'application/vnd.oci.image.layer.v1.tar' };
  const descriptors = new Map([[layer.digest, layer]]);
  const rejects = (config, available = descriptors) => assert.throws(
    () => new NativeCacheGraph(config, available), /Invalid BuildKit cache graph/);

  rejects({ layers: true });
  rejects({ records: true });
  rejects({ layers: [{ blob: 'invalid' }] });
  rejects({ layers: [{ blob: layer.digest }] }, new Map());
  rejects({ layers: [{ blob: layer.digest, parent: 1 }] });
  rejects({ layers: [{ blob: layer.digest, annotations: { size: 11 } }] });
  rejects({ layers: [{ blob: layer.digest, annotations: { diffID: 'invalid' } }] });
  rejects({ records: [{ digest: 'invalid' }] });
  rejects({ records: [{ digest: key('input-type'), inputs: true }] });
  rejects({ records: [{ digest: key('empty-input'), inputs: [[]] }] });
  rejects({ records: [{ digest: key('bad-link'), inputs: [[{ link: 1 }]] }] });
  rejects({ records: [{ digest: key('bad-selector'), inputs: [[{ link: 0, selector: 'invalid' }]] }] });
  rejects({ records: [{ digest: key('bad-layer-reference'), layers: [{ layer: 0 }] }] });
  rejects({ records: [{ digest: key('cycle'), inputs: [[{ link: 0 }]] }] });
});

test('Native cache matching reuses shared dependency results', () => {
  const key = (value) => buildkitDigest(value);
  const descriptor = { digest: key('layer'), size: 1, mediaType: 'application/vnd.oci.image.layer.v1.tar' };
  const parent = { digest: key('parent'), inputs: [] };
  const node = { digest: key('operation'), inputs: [[{ node: parent, selector: '' }, { node: parent, selector: '' }]] };
  const graph = new NativeCacheGraph({ layers: [{ blob: descriptor.digest, parent: -1 }], records: [
    { digest: parent.digest }, { digest: node.digest, inputs: [[{ link: 0 }, { link: 0 }]], layers: [{ layer: 0 }] },
  ] }, new Map([[descriptor.digest, descriptor]]));
  assert.deepEqual(graph.find(node), [{ descriptor }]);
  assert.equal(graph.find({ digest: node.digest, inputs: [] }), undefined);
  const recursive = { digest: node.digest, inputs: [] };
  recursive.inputs.push([{ node: recursive, selector: '' }]);
  assert.equal(graph.find(recursive), undefined);

  const deepRecords = Array.from({ length: 4098 }, (_, index) => ({ digest: key('depth-' + index),
    ...(index ? { inputs: [[{ link: index - 1 }]] } : {}) }));
  assert.throws(() => new NativeCacheGraph({ records: deepRecords }, new Map()), /Invalid BuildKit cache graph/);
});

test('Directory cache keys reject excluded and special entries and hash extended attributes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cache-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'ignored'));
  await writeFile(join(root, 'ignored', 'file'), 'hidden');
  const mapFor = (path) => ({ digest: buildkitDigest(path), selectors: [], content: [[{ path, follow: false }]] });
  assert.equal(await buildkitOperationNode(mapFor('/ignored/file'), 0, [{ root, nodes: [], local: true, include: () => false }]), undefined);

  const fifo = join(root, 'fifo');
  execFileSync('mkfifo', [fifo]);
  assert.equal(await buildkitOperationNode(mapFor('/fifo'), 0, [{ root, nodes: [], local: true }]), undefined);
  assert.equal(await buildkitOperationNode(mapFor('/'), 0, [{ root, nodes: [], local: true }]), undefined);

  const attributed = join(root, 'attributed');
  await writeFile(attributed, 'value');
  execFileSync('python3', ['-c', 'import os,sys; os.setxattr(sys.argv[1], "user.coverage", b"yes")', attributed]);
  const attributes = await buildkitOperationNode(mapFor('/attributed'), 0, [{ root, nodes: [], local: true }]);
  assert.ok(attributes);

  const originalPath = process.env.PATH;
  const python = join(root, 'python3');
  await writeFile(python, '#!' + process.execPath + '\nprocess.stdout.write("invalid json");\n');
  await chmod(python, 0o700);
  try {
    process.env.PATH = root + ':' + originalPath;
    assert.equal(await buildkitOperationNode(mapFor('/attributed'), 0, [{ root, nodes: [], local: true }]), undefined);
    await writeFile(python, '#!' + process.execPath + '\nprocess.exit(1);\n');
    assert.equal(await buildkitOperationNode(mapFor('/attributed'), 0, [{ root, nodes: [], local: true }]), undefined);
    process.env.PATH = join(root, 'missing-bin');
    assert.equal(await buildkitOperationNode(mapFor('/attributed'), 0, [{ root, nodes: [], local: true }]), undefined);
  }
  finally {process.env.PATH = originalPath;}
});

test('Native cache marshaling rejects recursive operation graphs', () => {
  const node = { digest: buildkitDigest('cycle'), inputs: [] };
  node.inputs.push([{ node, selector: '' }]);
  assert.throws(() => marshalNativeCache([node]), /Invalid BuildKit cache graph/);
});
