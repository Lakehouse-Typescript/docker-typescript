import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
