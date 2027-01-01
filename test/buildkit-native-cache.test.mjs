import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { llbDefinitionCodec, llbOpCodec } from '../dist/daemon/buildkit-codec.js';
import { buildkitOperationCacheMap, buildkitOutputKey } from '../dist/daemon/buildkit-cache-keys.js';
import { buildkitOperationNode, NativeCacheGraph, marshalNativeCache } from '../dist/daemon/buildkit-native-cache.js';
import { nativeCacheImporter, exportNativeCache } from '../dist/daemon/buildkit-cache.js';
import { solveLlbDefinition } from '../dist/daemon/buildkit-llb.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { buildImage } from '../dist/images/build.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/buildkit-native-copy.json', import.meta.url)));
const vectors = JSON.parse(await readFile(new URL('./fixtures/buildkit-cache-maps.json', import.meta.url)));
const frontendVectors = JSON.parse(await readFile(new URL('./fixtures/buildkit-dockerfile-cache-maps.json', import.meta.url)));
const ownershipVectors = JSON.parse(await readFile(new URL('./fixtures/buildkit-ownership-cache-maps.json', import.meta.url)));
const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const copy = { src: '/hello', dest: '/hello', mode: -1, timestamp: -1, followSymlink: true,
  dirCopyContents: true, createDestPath: true, allowWildcard: true, allowEmptyWildcard: true };
const action = { input: -1, secondaryInput: 0, output: 0, copy };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'native-buildkit-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'hello'), 'hello\n');
  await chmod(join(source, 'hello'), 0o664);
  const images = new ImageStore(join(root, 'images'));
  await images.initialize();
  return { root, source, images };
}

function definition() {
  const source = llbOpCodec.requestSerialize({ source: { identifier: 'local://context' } });
  const file = llbOpCodec.requestSerialize({ inputs: [{ digest: digest(source) }], file: { actions: [action] } });
  const terminal = llbOpCodec.requestSerialize({ inputs: [{ digest: digest(file) }] });
  return llbDefinitionCodec.requestSerialize({ def: [source, file, terminal] });
}

function localStore(initial = new Map()) {
  const data = new Map(initial);
  return {
    async info(key) {const bytes = data.get(key); return bytes && { size: bytes.length };},
    read(key) {if (!data.has(key)) {throw new Error('Missing blob');} return Readable.from([data.get(key)]);},
    async write(key, size, stream) {
      const chunks = [];
      for await (const chunk of stream) {chunks.push(chunk);}
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, size);
      assert.equal(digest(bytes), key);
      data.set(key, bytes);
      return true;
    },
  };
}

function fixtureStore() {
  const config = Buffer.from(JSON.stringify(fixture.config));
  const manifest = structuredClone(fixture.manifest);
  manifest.config.digest = digest(config);
  manifest.config.size = config.length;
  const bytes = Buffer.from(JSON.stringify(manifest));
  const data = new Map([[digest(config), config], [digest(bytes), bytes]]);
  for (const [key, value] of Object.entries(fixture.blobs)) {data.set(key, Buffer.from(value, 'base64'));}
  return { store: localStore(data), manifest: digest(bytes) };
}

test('BuildKit operation cache maps match upstream Go vectors', () => {
  for (const vector of vectors) {
    const op = llbOpCodec.requestDeserialize(Buffer.from(vector.definition, 'base64'));
    op.inputs = vector.selectors.map(() => ({}));
    const actual = buildkitOperationCacheMap(op);
    assert.equal(actual.digest, vector.digest);
    assert.deepEqual(actual.selectors, vector.selectors);
  }
  for (const vector of [...frontendVectors, ...ownershipVectors]) {
    const actual = buildkitOperationCacheMap(llbOpCodec.requestDeserialize(Buffer.from(vector.definition, 'base64')));
    assert.equal(actual.digest, vector.digest);
    assert.deepEqual(actual.selectors, vector.selectors);
  }
});

test('BuildKit operation cache maps reject empty and unsupported operations', () => {
  assert.equal(buildkitOperationCacheMap({ file: { actions: [] } }), undefined);
  assert.equal(buildkitOperationCacheMap({ file: { actions: [{ input: -1, output: -1, unknown: {} }] } }), undefined);
  const cacheOpt = { id: 'different', sharing: 1 };
  const mapped = buildkitOperationCacheMap({ inputs: [{}], exec: { mounts: [{ mountType: 0, input: 0,
    selector: 'source', output: -1, readonly: true, dest: '/cache', cacheOpt }] } });
  assert.ok(mapped);
});

test('Dockerfile COPY ownership uses upstream cache keys', async (t) => {
  const { root, source, images } = await setup(t);
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const seen = [];
  await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY hello /hello\nCOPY --chown=0 hello /root\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
    nativeCache: {async import(node) {seen.push(node.digest); return undefined;}},
  });
  assert.equal(seen[1], buildkitOutputKey(ownershipVectors[1].digest, 0));
});

test('Rootless builds preserve numeric ownership in exported layers', { skip: process.getuid?.() === 0 }, async (t) => {
  const { root, source, images } = await setup(t);
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY --chown=1234:4321 hello /hello\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
  });
  const layer = images.blobPath(image.manifest.layers.at(-1).digest);
  const owners = JSON.parse((await promisify(execFile)('python3', ['-c',
    'import json,sys,tarfile\nwith tarfile.open(sys.argv[1]) as t:\n m=next(m for m in t if m.name.removeprefix("./")=="hello"); print(json.dumps([m.uid,m.gid]))', layer])).stdout);
  assert.deepEqual(owners, [1234, 4321]);
  const restored = join(root, 'restored');
  await prepareContainerRootfs(images, image, restored);
  const { readOwnership } = await import('../dist/images/root-ownership.js');
  assert.deepEqual((await readOwnership(restored)).get('hello'), { uid: 1234, gid: 4321 });
});

test('Rootless ownership survives native cache hits and stage copies', { skip: process.getuid?.() === 0 }, async (t) => {
  const { root, source, images } = await setup(t);
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const cache = new Map();
  const options = {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch AS first\nCOPY --chown=1234:4321 hello /hello\nFROM first\nCOPY --chown=2345:5432 hello /other\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
    nativeCache: { exportMode: 'max', async import(node) {return cache.get(node.digest);},
      onExport(nodes) {
        const visit = (node) => {
          if (node.result) {cache.set(node.digest, node.result);}
          for (const inputs of node.inputs) {for (const input of inputs) {visit(input.node);}}
        };
        for (const node of nodes) {visit(node);}
      } },
  };
  await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), options);
  assert.ok(cache.size >= 2);
  let hits = 0;
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    ...options, nativeCache: { async import(node) {const result = cache.get(node.digest); if (result) {hits++;} return result;} },
  });
  assert.ok(hits > 0);
  const restored = join(root, 'restored');
  await prepareContainerRootfs(images, image, restored);
  const { readOwnership } = await import('../dist/images/root-ownership.js');
  const owners = await readOwnership(restored);
  assert.deepEqual(owners.get('hello'), { uid: 1234, gid: 4321 });
  assert.deepEqual(owners.get('other'), { uid: 2345, gid: 5432 });
});

test('Dockerfile cache keys follow the upstream frontend for COPY, WORKDIR and RUN', async (t) => {
  const { root, source, images } = await setup(t);
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const seen = [];
  await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nCOPY hello /hello\nWORKDIR /app\nENV A=foo\nRUN echo hello\n',
    tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
    nativeCache: {async import(node) {
      seen.push(node.digest);
      return seen.length === 3 ? [] : undefined;
    }},
  });
  assert.deepEqual(seen, frontendVectors.map((vector) => buildkitOutputKey(vector.digest, 0)));
});

test('Native cache links match upstream COPY content and reject changed input', async (t) => {
  const { source } = await setup(t);
  const map = buildkitOperationCacheMap({ inputs: [{}], file: { actions: [action] } });
  const node = await buildkitOperationNode(map, 0, [{ root: source, nodes: [], local: true }]);
  const graph = new NativeCacheGraph(fixture.config, new Map(fixture.manifest.layers.map((item) => [item.digest, item])));
  assert.ok(graph.find(node));
  const roundTrip = new NativeCacheGraph(marshalNativeCache([node]), new Map());
  assert.equal(roundTrip.find(node), undefined);
  await writeFile(join(source, 'hello'), 'changed\n');
  const changed = await buildkitOperationNode(map, 0, [{ root: source, nodes: [], local: true }]);
  assert.equal(graph.find(changed), undefined);
});

test('Copying the context root matches the upstream cache keys', async (t) => {
  const { source } = await setup(t);
  await writeFile(join(source, 'Dockerfile'), 'FROM scratch\nCOPY . /app/\n');
  await chmod(join(source, 'Dockerfile'), 0o664);
  const map = buildkitOperationCacheMap({ inputs: [{}], file: {
    actions: [{ ...action, copy: { ...copy, src: '/', dest: '/app/' } }],
  } });
  const node = await buildkitOperationNode(map, 0, [{ root: source, nodes: [], local: true }]);
  assert.equal(node.digest, 'sha256:96b2ff3cba817f91955604fb80b2dfb684037159be92ac71fd2e6511912b915f');
  assert.equal(node.inputs[0][0].node.digest, 'sha256:7b29cb2316dc4e7a8937a54b7ff44315bbaea0578673feced541237d16495a69');
  await writeFile(join(source, 'hello'), 'changed\n');
  const changed = await buildkitOperationNode(map, 0, [{ root: source, nodes: [], local: true }]);
  assert.notEqual(changed.inputs[0][0].node.digest, node.inputs[0][0].node.digest);
});

test('COPY includes build files unless the context excludes them', async (t) => {
  const { root, source, images } = await setup(t);
  const dockerfile = 'FROM scratch\nCOPY . /app/\nCOPY Dockerfile /recipe\n';
  await writeFile(join(source, 'Dockerfile'), dockerfile);
  await writeFile(join(source, '.dockerignore'), 'hidden\n');
  await writeFile(join(source, 'hidden'), 'excluded');
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const image = await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
  });
  const restored = join(root, 'restored');
  await prepareContainerRootfs(images, image, restored);
  assert.equal(await readFile(join(restored, 'app/Dockerfile'), 'utf8'), dockerfile);
  assert.equal(await readFile(join(restored, 'app/.dockerignore'), 'utf8'), 'hidden\n');
  assert.equal(await readFile(join(restored, 'recipe'), 'utf8'), dockerfile);
  await assert.rejects(readFile(join(restored, 'app/hidden')), { code: 'ENOENT' });
});

test('Dockerignore filtering matches upstream root cache keys', async (t) => {
  const { root, source, images } = await setup(t);
  for (const [name, contents] of Object.entries({ Dockerfile: 'FROM scratch\nCOPY . /app/\n', '.dockerignore': 'ignored\n', ignored: 'hidden' })) {
    await writeFile(join(source, name), contents);
    await chmod(join(source, name), 0o664);
  }
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  let node;
  await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false, onProgress() {},
    nativeCache: {async import(value) {node = value; return undefined;}},
  });
  assert.equal(node.digest, 'sha256:96b2ff3cba817f91955604fb80b2dfb684037159be92ac71fd2e6511912b915f');
  assert.equal(node.inputs[0][0].node.digest, 'sha256:52988c8054debfd03fc06d9e26a96b768d14b48c01fdde771c0503fb5f17d2ae');
});

test('Native cache importer restores an upstream BuildKit result and exports a reusable graph', async (t) => {
  const { root, source, images } = await setup(t);
  const fixture = fixtureStore();
  const signal = new AbortController().signal;
  const context = { images, signal, insecureRegistries: [], auth: async () => undefined, local: () => fixture.store };
  const importer = nativeCacheImporter(context, [{ type: 'local', attrs: { src: 'fixture', digest: fixture.manifest } }]);
  let hit = false;
  let nodes;
  const image = await solveLlbDefinition({ images, config: defaultEngineConfig(), session: 'fixture', signal,
    sessions: {async receiveFiles(_session, _name, destination) {
      await mkdir(destination);
      await writeFile(join(destination, 'hello'), await readFile(join(source, 'hello')));
      await chmod(join(destination, 'hello'), 0o664);
    }},
    nativeCache: { import: async (node) => {const result = await importer(node); hit ||= !!result; return result; },
      exportMode: 'max', onExport: (value) => {nodes = value;} },
  }, definition());
  assert.equal(hit, true);
  const restored = join(root, 'restored');
  await prepareContainerRootfs(images, image, restored);
  assert.equal(await readFile(join(restored, 'hello'), 'utf8'), 'hello\n');
  const output = localStore();
  const outputContext = { ...context, local: () => output };
  const descriptor = await exportNativeCache(outputContext, { type: 'local', attrs: { dest: 'output' } }, nodes);
  const reimport = nativeCacheImporter(outputContext, [{ type: 'local', attrs: { src: 'output', digest: descriptor.digest } }]);
  assert.ok(await reimport(nodes[0]));
});

test('Native cache rejects cyclic and out-of-range references', () => {
  const invalid = structuredClone(fixture.config);
  invalid.records[0].inputs[0][0].link = 0;
  const descriptors = new Map(fixture.manifest.layers.map((item) => [item.digest, item]));
  assert.throws(() => new NativeCacheGraph(invalid, descriptors), /Invalid BuildKit cache graph/);
});

test('Unrelated ENV preserves an overriding ARG in the RUN cache key', async (t) => {
  const { root, source, images } = await setup(t);
  const archive = join(root, 'context.tar');
  await promisify(execFile)('tar', ['-cf', archive, '-C', source, '.']);
  const digest = async (value) => {
    let key;
    await buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
      dockerfile: 'Dockerfile', dockerfileContent: 'FROM scratch\nENV A=1\nARG A\nENV B=3\nRUN echo "$A"\n',
      tags: [], quiet: true, buildkit: true, buildArgs: { A: value }, labels: {}, pull: false, onProgress() {},
      nativeCache: {async import(node) {key = node.digest; return [];}},
    });
    assert.ok(key);
    return key;
  };
  assert.notEqual(await digest('2'), await digest('3'));
});
