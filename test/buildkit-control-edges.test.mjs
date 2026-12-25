import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { controlMethod, gatewayMethod, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';
import { BuildCommandError, ImageEngineError } from '../dist/images/errors.js';
import { createImageIndex, saveFilesystemImage } from '../dist/images/create.js';
import { InvalidImageReferenceError } from '../dist/images/reference.js';
import { ImageStore } from '../dist/images/store.js';
import { keepAlive } from './fixtures/keep-alive.mjs';

keepAlive();

class RpcStream extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  headersSent = false;
  writes = [];
  response;
  trailers;

  constructor(messages = []) {
    super();
    this.input = Readable.from(messages.map((message) => grpcFrame(message)));
  }

  [Symbol.asyncIterator]() {return this.input[Symbol.asyncIterator]();}
  respond(headers, options = {}) {
    this.headersSent = true;
    this.response = headers;
    if (options.endStream) {this.writableEnded = true; this.emit('finish');}
  }
  write(chunk) {this.writes.push(Buffer.from(chunk)); return true;}
  sendTrailers(headers) {this.trailers = headers;}
  end() {
    this.writableEnded = true;
    this.emit('wantTrailers');
    this.emit('finish');
  }
}

function makeControl() {
  return new BuildkitControl({}, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {});
}

async function makeImageFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-control-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(rootfs);
  await writeFile(join(rootfs, 'value.txt'), 'fixture');
  const image = await saveFilesystemImage(images, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: {}, tags: [], history: [], createdBy: 'fixture' });
  return { images, image };
}

async function responses(stream, method) {
  const result = [];
  for await (const message of grpcMessages(Readable.from([Buffer.concat(stream.writes)]))) {
    result.push(method.responseDeserialize(message));
  }
  return result;
}

async function dispatch(control, path, method, request, buildId = '') {
  const stream = new RpcStream([method.requestSerialize(request)]);
  const done = once(stream, 'finish');
  control.dispatch(stream, path, buildId);
  await done;
  return stream;
}

test('BuildKit control serves info, workers and completed status history', async () => {
  const control = makeControl();
  const infoMethod = controlMethod('Info');
  const infoStream = new RpcStream([infoMethod.requestSerialize({})]);
  await control.handle(infoStream, '/moby.buildkit.v1.Control/Info', '');
  assert.deepEqual((await responses(infoStream, infoMethod))[0].buildkitVersion,
    { package: 'docker-typescript', version: 'v1.2.3' });
  assert.equal(infoStream.trailers['grpc-status'], '0');

  const workerMethod = controlMethod('ListWorkers');
  const workerStream = new RpcStream([workerMethod.requestSerialize({})]);
  await control.handle(workerStream, '/moby.buildkit.v1.Control/ListWorkers', '');
  const workers = (await responses(workerStream, workerMethod))[0].record;
  assert.equal(workers.length, 1);
  assert.equal(workers[0].id, 'docker-typescript');
  assert.equal(workers[0].labels['org.mobyproject.buildkit.worker.snapshotter'], 'vfs');
  assert.equal(workers[0].buildkitVersion.version, 'v1.2.3');

  control.builds.set('finished-build', { history: [{ vertexes: [{ name: 'Build Dockerfile' }] }],
    listeners: new Set(), done: true });
  const statusMethod = controlMethod('Status');
  const statusStream = new RpcStream([statusMethod.requestSerialize({ ref: 'finished-build' })]);
  await control.handle(statusStream, '/moby.buildkit.v1.Control/Status', '');
  assert.ok(statusStream.response['buildkit-current-timestamp']);
  assert.deepEqual((await responses(statusStream, statusMethod))[0], { vertexes: [{ name: 'Build Dockerfile' }] });
});

test('BuildKit status streams events until the build completes', async () => {
  const control = makeControl();
  const method = controlMethod('Status');
  const stream = new RpcStream([method.requestSerialize({ ref: 'live-build' })]);
  const state = control.state('live-build');
  state.history.push({ vertexes: [{ name: 'Build Dockerfile' }] });
  const pending = control.handle(stream, '/moby.buildkit.v1.Control/Status', '');
  while (!state.listeners.size) {await new Promise((resolve) => setImmediate(resolve));}
  for (const listener of [...state.listeners]) {listener({ warnings: [{ short: Buffer.from('live warning') }] });}
  for (const listener of [...state.listeners]) {listener({});}
  await pending;
  const messages = await responses(stream, method);
  assert.deepEqual(messages.map((message) => Object.keys(message)[0]), ['vertexes', 'warnings']);
  assert.equal(messages[1].warnings[0].short.toString(), 'live warning');
  assert.equal(stream.trailers['grpc-status'], '0');
  control.close();
});

test('BuildKit dispatch maps unsupported, invalid and malformed requests to gRPC statuses', async () => {
  const control = makeControl();
  const unsupported = await dispatch(control, '/moby.buildkit.v1.Control/Unknown', controlMethod('Info'), {});
  assert.equal(unsupported.response['grpc-status'], '12');

  const gateway = await dispatch(control, '/moby.buildkit.v1.frontend.LLBBridge/Ping', gatewayMethod('Ping'), {}, '');
  assert.equal(gateway.trailers['grpc-status'], '3');
  assert.match(decodeURIComponent(gateway.trailers['grpc-message']), /build reference/);

  const missingSession = await dispatch(control, '/moby.buildkit.v1.Control/Solve', controlMethod('Solve'), { ref: 'missing-session' });
  assert.equal(missingSession.trailers['grpc-status'], '3');
  assert.match(decodeURIComponent(missingSession.trailers['grpc-message']), /reference and session/);

  const invalidPolicy = await dispatch(control, '/moby.buildkit.v1.Control/Solve', controlMethod('Solve'), {
    ref: 'invalid-policy', session: 'session', sourcePolicy: { rules: [{ action: 0 }] },
  });
  assert.equal(invalidPolicy.trailers['grpc-status'], '3');
  assert.match(decodeURIComponent(invalidPolicy.trailers['grpc-message']), /missing selector/);

  const empty = new RpcStream();
  const emptyDone = once(empty, 'finish');
  control.dispatch(empty, '/moby.buildkit.v1.Control/Info', '');
  await emptyDone;
  assert.equal(empty.response['grpc-status'], '13');
  assert.match(decodeURIComponent(empty.response['grpc-message']), /Missing BuildKit request/);

  const info = controlMethod('Info');
  const multiple = new RpcStream([info.requestSerialize({}), info.requestSerialize({})]);
  const multipleDone = once(multiple, 'finish');
  control.dispatch(multiple, '/moby.buildkit.v1.Control/Info', '');
  await multipleDone;
  assert.equal(multiple.response['grpc-status'], '13');
  assert.match(decodeURIComponent(multiple.response['grpc-message']), /Expected one BuildKit request/);
});

test('BuildKit dispatch leaves an already closed stream untouched', async () => {
  const control = makeControl();
  const stream = new RpcStream();
  stream.destroyed = true;
  control.dispatch(stream, '/moby.buildkit.v1.Control/Unknown', '');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stream.response, undefined);
  assert.deepEqual(stream.writes, []);
  control.close();
});

test('BuildKit gateway lifecycle resolves waiters and fails closed connections', async () => {
  const control = makeControl();
  const waitingStream = new RpcStream();
  const waiting = control.waitForGateway('ready-build', waitingStream);
  const buildPromise = control.gatewayBuild({ ref: 'ready-build', session: 'session' }, new RpcStream());
  const build = await waiting;
  assert.equal(build.request.ref, 'ready-build');
  build.finish({ result: {} });
  assert.deepEqual(await buildPromise, { result: {} });

  const closedStream = new RpcStream();
  const closing = control.gatewayBuild({ ref: 'closed-build', session: 'session' }, closedStream);
  closedStream.emit('close');
  await assert.rejects(closing, /connection closed/);
  assert.equal(control.gateways.has('closed-build'), false);

  await assert.rejects(control.waitForGateway('', new RpcStream()), /build reference/);
  const destroyed = new RpcStream();
  destroyed.destroyed = true;
  await assert.rejects(control.waitForGateway('destroyed-build', destroyed), /connection closed/);
});

test('BuildKit gateway rejects references that were never returned', async () => {
  const control = makeControl();
  const stream = new RpcStream();
  const solve = control.gatewayBuild({ ref: 'unknown-reference-build', session: 'session' }, stream);
  await assert.rejects(control.gateway('Return', { result: { ref: { id: 'missing-reference' } } },
    'unknown-reference-build', stream), /unknown reference/);
  await assert.rejects(solve, /unknown reference/);
  control.close();
});

test('BuildKit gateway maps returned references and exports tagged images', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const localExports = [];
  const tarExports = [];
  const sessions = {
    async sendFiles(session, root, exporterId) {
      localExports.push({ session, root, exporterId, contents: await readFile(join(root, 'value.txt'), 'utf8') });
    },
    async sendBytes(session, stream, exporterId) {
      const chunks = [];
      for await (const chunk of stream) {chunks.push(Buffer.from(chunk));}
      tarExports.push({ session, exporterId, bytes: Buffer.concat(chunks) });
    },
  };
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, sessions);
  const active = control.gatewayBuild({ ref: 'mapped-reference', session: 'session' }, new RpcStream());
  const build = control.gateways.get('mapped-reference');
  build.refs.set('known-ref', image);

  assert.equal((await control.gatewayResult(build, { ref: { id: 'known-ref' } })).image, image);
  const mapped = await control.gatewayResult(build, { refs: { refs: { amd64: { id: 'known-ref' } } } });
  assert.equal(mapped.images.amd64, image);
  const response = control.frontendResponse(build, mapped);
  const returnedId = response.result.refs.refs.amd64.id;
  assert.equal(build.refs.get(returnedId), image);
  assert.deepEqual(control.frontendResponse(build, {}).result, { metadata: {} });
  assert.equal(Object.keys((await control.gatewayResult(build, { refs: { refs: {} } })).images).length, 0);

  const exported = await control.exportSingleImage(image, { exporters: [{ type: 'image', attrs: { name: 'result:latest' } }] },
    new AbortController().signal, 0);
  assert.equal(exported.exporterResponse['containerimage.digest'], image.manifestDigest);
  assert.equal((await images.find('result:latest')).id, image.id);
  await control.exportSingleImage(image, { session: 'session', exporters: [{ type: 'local' }] },
    new AbortController().signal, 4);
  assert.equal(localExports[0].contents, 'fixture');
  await control.exportSingleImage(image, { session: 'session', exporters: [{ type: 'tar' }] },
    new AbortController().signal, 5);
  assert.equal(tarExports[0].session, 'session');
  assert.ok(tarExports[0].bytes.includes(Buffer.from('value.txt')));
  await assert.rejects(control.exportSingleImage(image, { exporters: [{ type: 'registry' }] },
    new AbortController().signal, 0), (error) => error.status === 3);
  await assert.rejects(control.exportSingleImage(image, { exporters: [{ type: 'oci', attrs: { tar: 'sometimes' } }] },
    new AbortController().signal, 0), (error) => error.status === 3);
  const exportedWithCompression = await control.exportSingleImage(image, { exporters: [{ type: 'image',
    attrs: { compression: 'gzip', name: 'compressed:latest' } }] }, new AbortController().signal, 0);
  assert.ok(exportedWithCompression.exporterResponse['containerimage.config.digest']);
  await assert.rejects(control.exportSingleImage(image, { exporters: [{ type: 'unsupported' }] },
    new AbortController().signal, 0), (error) => error.status === 12);
  await assert.rejects(control.exportSingleImage(image, { exporters: [{ type: 'image' }, { type: 'registry' }] },
    new AbortController().signal, 0), (error) => error.status === 12);

  build.finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit image export pushes each platform and the image index by digest', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const armRoot = join(images.dataRoot, 'arm64-rootfs');
  await mkdir(armRoot);
  await writeFile(join(armRoot, 'value.txt'), 'arm64');
  const armImage = await saveFilesystemImage(images, { rootfsPath: armRoot,
    platform: { os: 'linux', architecture: 'arm64' }, config: {}, tags: [], history: [], createdBy: 'arm64 fixture' });
  const index = await createImageIndex(images, [image, armImage]);
  const manifestUploads = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    if (init.method === 'HEAD') {return new Response(null, { status: 404 });}
    if (init.method === 'POST') {return new Response(null, { status: 202, headers: { location: url.origin + '/upload' } });}
    if (init.method === 'PUT' && url.pathname.includes('/manifests/')) {manifestUploads.push(url.pathname);}
    return new Response(null, { status: 201 });
  });
  const registry = 'registry.example.test';
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [registry] }, {
    async registryAuth() {return undefined;},
    contentStore() {return {};},
  });

  const result = await control.exportSingleImage(index, { session: 'session', exporters: [{ type: 'image', attrs: {
    name: registry + '/example:latest', push: 'true', 'push-by-digest': 'true',
  } }] }, new AbortController().signal, 0);
  assert.equal(result.exporterResponse['containerimage.digest'], index.indexDigest);
  assert.ok(manifestUploads.some((path) => path.endsWith('/manifests/' + encodeURIComponent(image.manifestDigest))));
  assert.ok(manifestUploads.some((path) => path.endsWith('/manifests/' + encodeURIComponent(armImage.manifestDigest))));
  assert.ok(manifestUploads.some((path) => path.endsWith('/manifests/' + encodeURIComponent(index.indexDigest))));
  control.close();
});

test('BuildKit gateway return completes empty and failed builds', async () => {
  const control = makeControl();
  const emptyActive = control.gatewayBuild({ ref: 'empty-return', session: 'session' }, new RpcStream());
  assert.deepEqual(await control.gateway('Return', { result: {} }, 'empty-return', new RpcStream()), {});
  assert.deepEqual(await emptyActive, {});

  const failedActive = control.gatewayBuild({ ref: 'failed-return', session: 'session' }, new RpcStream());
  const failure = assert.rejects(failedActive, /frontend rejected request/);
  assert.deepEqual(await control.gateway('Return', { error: { code: 7, message: 'frontend rejected request' } },
    'failed-return', new RpcStream()), {});
  await failure;

  const missingImageActive = control.gatewayBuild({ ref: 'missing-image-return', session: 'session',
    exporters: [{ type: 'image' }] }, new RpcStream());
  await assert.rejects(control.gateway('Return', { result: {} }, 'missing-image-return', new RpcStream()),
    (error) => error.status === 5);
  await assert.rejects(missingImageActive, /returned no reference/);
  control.close();
});

test('BuildKit gateway carries source date metadata to the returned image', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {});
  const active = control.gatewayBuild({ ref: 'source-date-return', session: 'session', exporters: [{ type: 'image' }] }, new RpcStream());
  const build = control.gateways.get('source-date-return');
  build.refs.set('source-date-ref', image);
  control.sourceEpochs.set(image, '1700000000');
  let exported;
  control.exportImage = async (...args) => {exported = args; return { exporterResponse: {} };};

  await control.gateway('Return', { result: { ref: { id: 'source-date-ref' } } }, 'source-date-return', new RpcStream());
  assert.equal(control.sourceEpochs.get(exported[0]), '1700000000');
  build.finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit solve records completion and removes listeners after an unsupported frontend', async () => {
  const control = makeControl();
  const stream = new RpcStream();
  const parent = new AbortController();
  parent.abort();
  const state = control.state('unsupported-solve');
  const published = [];
  state.listeners.add((value) => published.push(value));
  await assert.rejects(control.solve({ ref: 'unsupported-solve', frontend: 'unknown' }, stream, undefined, parent.signal),
    (error) => error.status === 12);
  assert.equal(state.done, true);
  assert.deepEqual(published, [{}]);
  await assert.rejects(control.solve({ frontend: 'dockerfile.v0' }, new RpcStream()), /requires a reference/);
  await assert.rejects(control.solve({ ref: 'no-session', frontend: 'dockerfile.v0' }, new RpcStream()), /requires a local build session/);
  await assert.rejects(control.externalFrontend({}, new AbortController().signal), (error) => error.status === 3);
  control.close();
});

test('BuildKit gateway validates source metadata and unsupported methods', async () => {
  const control = makeControl();
  const active = control.gatewayBuild({ ref: 'gateway-validation', session: 'session' }, new RpcStream());
  await assert.rejects(control.gateway('ResolveSourceMeta', {}, 'gateway-validation', new RpcStream()),
    (error) => error.status === 3);
  await assert.rejects(control.gateway('Other', {}, 'gateway-validation', new RpcStream()),
    (error) => error.status === 12);
  const state = control.state('gateway-validation');
  state.done = true;
  await control.gateway('Warn', { short: Buffer.from('late warning') }, 'gateway-validation', new RpcStream());
  assert.deepEqual(state.history, []);

  const context = control.cacheContext('', new AbortController().signal);
  assert.throws(() => context.local('store'), (error) => error.status === 3);
  assert.equal(await context.auth('registry.example/test'), undefined);
  const image = await control.policyEvaluator({}, [], new AbortController().signal);
  assert.equal(image, undefined);
  control.gateways.get('gateway-validation').finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit gateway solve returns frontend reference maps and rejects empty frontends', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {});
  const active = control.gatewayBuild({ ref: 'frontend-map', session: 'session' }, new RpcStream());
  const build = control.gateways.get('frontend-map');
  control.solve = async (_request, _stream, onImage, _signal, _defer, onFrontend) => {
    onImage(image);
    onFrontend({ images: { linux: image }, metadata: { fixture: Buffer.from('metadata') } });
    return {};
  };
  const response = await control.gateway('Solve', { frontend: 'dockerfile.v0' }, 'frontend-map', new RpcStream());
  assert.ok(response.result.refs.refs.linux.id);
  assert.equal(response.result.metadata.fixture.toString(), 'metadata');
  build.finish({ result: {} });
  await active;

  const emptyActive = control.gatewayBuild({ ref: 'empty-frontend', session: 'session' }, new RpcStream());
  const emptyBuild = control.gateways.get('empty-frontend');
  control.solve = async () => ({});
  await assert.rejects(control.gateway('Solve', { frontend: 'dockerfile.v0' }, 'empty-frontend', new RpcStream()),
    /did not produce an image/);
  emptyBuild.fail(new Error('empty frontend handled'));
  await assert.rejects(emptyActive, /empty frontend handled/);
  control.close();
});

test('BuildKit control validates Dockerfile uploads and unsupported context names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-definition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = {
    async receiveFiles(_session, _name, directory, requested) {
      await mkdir(directory, { recursive: true });
      assert.deepEqual(requested, ['Dockerfile', 'Dockerfile.dockerignore', 'dockerfile']);
      await writeFile(join(directory, 'dockerfile'), 'FROM scratch\n');
      await writeFile(join(directory, 'Dockerfile.dockerignore'), 'cache\n');
    },
  };
  const control = new BuildkitControl({}, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, sessions);
  const signal = new AbortController().signal;
  const definition = await control.readDefinition('session', 'Dockerfile', join(root, 'definition'), signal);
  assert.equal(definition.content, 'FROM scratch\n');
  assert.equal(definition.ignore, 'cache\n');
  await assert.rejects(control.readDefinition('session', '../Dockerfile', join(root, 'invalid'), signal), /Invalid Dockerfile name/);

  const oversized = join(root, 'oversized');
  await mkdir(oversized);
  await writeFile(join(oversized, 'Dockerfile'), Buffer.alloc(16 * 1024 * 1024 + 1));
  await assert.rejects(control.readDefinition('session', 'Dockerfile', root, signal, oversized), /exceeds the 16 MiB limit/);

  const uploaded = join(root, 'uploaded');
  await mkdir(uploaded);
  await writeFile(join(root, 'outside'), 'FROM scratch\n');
  await symlink(join(root, 'outside'), join(uploaded, 'Dockerfile'));
  await assert.rejects(control.readDefinition('session', 'Dockerfile', root, signal, uploaded), /outside the build session/);
  assert.equal(await control.frontendContext('session', { context: 'not a URL' }, root, signal), undefined);
  assert.throws(() => control.namedContexts('session', { 'context:bad\0name': 'local:context' }, root, signal),
    (error) => error.status === 3);
  control.close();
});

test('BuildKit image and named-context lookups preserve unexpected store failures', async (t) => {
  const { images } = await makeImageFixture(t);
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-context-lookup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = { async registryAuth() {return undefined;} };
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, sessions);
  const originalFind = images.findForBuild.bind(images);
  images.findForBuild = async () => {throw new Error('image store read failed');};
  const active = control.gatewayBuild({ ref: 'lookup-failure', session: 'session' }, new RpcStream());
  await assert.rejects(control.gateway('ResolveImageConfig', { ref: 'lookup:latest' }, 'lookup-failure', new RpcStream()),
    /image store read failed/);
  const named = control.namedContexts('session', { 'context:lookup': 'docker-image://lookup:latest' }, root, new AbortController().signal);
  await assert.rejects(named.lookup(), /image store read failed/);
  images.findForBuild = originalFind;
  control.gateways.get('lookup-failure').finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit gateway resolves local images and reads files from returned references', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-gateway-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const rootfs = join(root, 'rootfs');
  await mkdir(join(rootfs, 'directory'), { recursive: true });
  await writeFile(join(rootfs, 'directory', 'value.txt'), 'abcdef');
  await writeFile(join(rootfs, 'large.bin'), Buffer.alloc(4 * 1024 * 1024 + 1));
  const image = await saveFilesystemImage(images, { rootfsPath: rootfs,
    platform: { os: 'linux', architecture: 'amd64' }, config: { Env: ['MODE=test'] },
    tags: ['fixture:latest'], history: [], createdBy: 'BuildKit gateway fixture' });
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {});
  const buildId = 'gateway-files';
  const active = control.gatewayBuild({ ref: buildId, session: 'session' }, new RpcStream());
  const build = control.gateways.get(buildId);
  build.refs.set('image-ref', image);
  const stream = new RpcStream();

  const resolved = await control.gateway('ResolveImageConfig', { ref: 'fixture:latest',
    platform: { os: 'linux', architecture: 'amd64' } }, buildId, stream);
  assert.equal(resolved.digest, image.manifestDigest);
  assert.equal(resolved.ref, 'docker.io/library/fixture@' + image.manifestDigest);
  assert.match(resolved.config.toString(), /MODE=test/);
  await assert.rejects(control.gateway('ResolveImageConfig', { resolverType: 0 }, buildId, stream),
    (error) => error.status === 12);
  await assert.rejects(control.gateway('ResolveImageConfig', { ref: 'fixture:latest', resolverType: 2 }, buildId, stream),
    (error) => error.status === 12);

  const file = await control.gateway('ReadFile', { ref: 'image-ref', filePath: '/directory/value.txt',
    range: { offset: 2, length: 3 } }, buildId, stream);
  assert.equal(file.data.toString(), 'cde');
  const directory = await control.gateway('ReadDir', { ref: 'image-ref', dirPath: '/directory' }, buildId, stream);
  assert.deepEqual(directory.entries.map(({ path }) => path), ['value.txt']);
  const stat = await control.gateway('StatFile', { ref: 'image-ref', filePath: '/directory/value.txt' }, buildId, stream);
  assert.equal(stat.stat.size, 6);
  assert.deepEqual(await control.gateway('Evaluate', { ref: 'image-ref' }, buildId, stream), {});
  const broken = { ...image, manifestDigest: 'sha256:' + 'f'.repeat(64), manifest: { ...image.manifest,
    layers: [{ ...image.manifest.layers[0], digest: 'sha256:' + 'a'.repeat(64) }] } };
  build.refs.set('broken-image', broken);
  await assert.rejects(control.gateway('ReadFile', { ref: 'broken-image', filePath: 'missing' }, buildId, stream),
    (error) => error.statusCode === 500);

  for (const [method, request, status] of [
    ['ReadFile', { ref: 'missing', filePath: 'directory/value.txt' }, 5],
    ['ReadFile', { ref: 'image-ref', filePath: 'missing' }, 5],
    ['ReadFile', { ref: 'image-ref', filePath: 'directory', mountIndex: 1 }, 12],
    ['ReadFile', { ref: 'image-ref', filePath: 'directory' }, 3],
    ['ReadFile', { ref: 'image-ref', filePath: 'directory', range: { offset: -1, length: 1 } }, 3],
    ['ReadFile', { ref: 'image-ref', filePath: 'large.bin' }, 3],
    ['ReadDir', { ref: 'image-ref', dirPath: 'directory/value.txt' }, 3],
  ]) {
    await assert.rejects(control.gateway(method, request, buildId, stream), (error) => error.status === status,
      method + ' ' + JSON.stringify(request));
  }

  const history = control.state(buildId);
  let warning;
  history.listeners.add((value) => {warning = value;});
  await control.gateway('Warn', { digest: 'vertex', short: Buffer.from('warning') }, buildId, stream);
  assert.equal(warning.warnings[0].level, 1);
  assert.equal(warning.warnings[0].short.toString(), 'warning');
  await assert.rejects(control.gateway('Solve', { frontend: 'unknown' }, buildId, stream),
    (error) => error.status === 12);
  await assert.rejects(control.gateway('Solve', { frontend: 'dockerfile.v0', frontendOpt: { requestid: 'unknown' } }, buildId, stream),
    (error) => error.status === 12);

  build.finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit close rejects active work, clears waiters and destroys sessions', async () => {
  const control = makeControl();
  const activeStream = new RpcStream();
  const active = control.gatewayBuild({ ref: 'active-build', session: 'session' }, activeStream);
  await assert.rejects(control.gatewayBuild({ ref: 'active-build', session: 'session' }, new RpcStream()),
    (error) => error.status === 6);
  const waiting = control.waitForGateway('waiting-build', new RpcStream());
  let destroyed = 0;
  control.connections.add({ destroy() {destroyed++;} });
  const state = control.state('retained-build');

  control.close();

  await assert.rejects(active, /BuildKit is closing/);
  await assert.rejects(waiting, /BuildKit is closing/);
  assert.equal(destroyed, 1);
  assert.equal(state.done, true);
  assert.equal(control.gateways.size, 0);
  assert.equal(control.gatewayWaiters.size, 0);
  assert.equal(control.builds.size, 0);
});

test('BuildKit upgrade validation requires an h2c POST', () => {
  const control = makeControl();
  assert.throws(() => control.acceptUpgrade({ method: 'GET', headers: { upgrade: 'h2c' } }, {}, Buffer.alloc(0)),
    /requires POST with Upgrade: h2c/);
  assert.throws(() => control.acceptUpgrade({ method: 'POST', headers: { upgrade: 'websocket' } }, {}, Buffer.alloc(0)),
    /requires POST with Upgrade: h2c/);
});

test('BuildKit accepts an h2c upgrade and covers gateway solve result variants', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {
    contentStore(session, store, signal) {return { session, store, signal };},
  });
  const upgradeCalls = [];
  control.server.emit = (...args) => {upgradeCalls.push(args); return true;};
  const socket = {
    write(value) {upgradeCalls.push(['write', value]);},
    unshift(value) {upgradeCalls.push(['unshift', value]);},
    resume() {upgradeCalls.push(['resume']);},
  };
  control.acceptUpgrade({ method: 'POST', headers: { upgrade: 'H2C' } }, socket, Buffer.from('preface'));
  assert.equal(upgradeCalls[0][0], 'write');
  assert.deepEqual(upgradeCalls[1], ['unshift', Buffer.from('preface')]);
  assert.deepEqual(upgradeCalls[2], ['connection', socket]);
  assert.deepEqual(upgradeCalls[3], ['resume']);

  const signal = new AbortController().signal;
  assert.deepEqual(control.cacheContext('session', signal).local('cache'), { session: 'session', store: 'cache', signal });
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-context-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const named = control.namedContexts('session', { 'context:blocked': 'local:origin' }, root, signal, [],
    async (source) => ({ ...source, identifier: 'git://example.test/repo', attrs: {} }));
  await assert.rejects(named.blocked(), (error) => error.status === 12);

  const active = control.gatewayBuild({ ref: 'gateway-solve-variants', session: 'session' }, new RpcStream());
  const build = control.gateways.get('gateway-solve-variants');
  control.externalFrontend = async () => ({ image });
  const external = await control.gateway('Solve', { frontend: 'gateway.v0', frontendOpt: { source: 'fixture' } },
    'gateway-solve-variants', new RpcStream());
  assert.ok(external.result.ref.id);
  assert.equal(build.refs.get(external.result.ref.id), image);

  control.solve = async (_request, _stream, onImage) => {onImage(image); return {};};
  const definition = await control.gateway('Solve', { definition: { def: Buffer.from('fixture') } },
    'gateway-solve-variants', new RpcStream());
  assert.ok(definition.result.ref.id);
  assert.equal(build.refs.get(definition.result.ref.id), image);
  const singleImageResponse = control.frontendResponse(build, { image, metadata: { fixture: Buffer.from('yes') } });
  assert.ok(singleImageResponse.result.ref.id);
  assert.equal(build.refs.get(singleImageResponse.result.ref.id), image);

  build.finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit resolves image configuration by pulling a missing local image', async (t) => {
  const { images } = await makeImageFixture(t);
  const configBytes = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: {} }));
  const configDigest = 'sha256:' + createHash('sha256').update(configBytes).digest('hex');
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length }, layers: [] }));
  const manifestDigest = 'sha256:' + createHash('sha256').update(manifestBytes).digest('hex');
  t.mock.method(globalThis, 'fetch', async (input) => {
    const path = new URL(input).pathname;
    if (path === '/v2/team/app/manifests/latest') {
      return new Response(manifestBytes, { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json',
        'docker-content-digest': manifestDigest } });
    }
    if (path === '/v2/team/app/blobs/' + encodeURIComponent(configDigest)) {return new Response(configBytes);}
    return new Response('missing', { status: 404 });
  });
  const registryAuth = [];
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: ['registry.example.test'] }, {
    async registryAuth(...args) {registryAuth.push(args); return undefined;},
  });
  const active = control.gatewayBuild({ ref: 'resolve-image-config', session: 'session' }, new RpcStream());
  const resolved = await control.gateway('ResolveImageConfig', { ref: 'registry.example.test/team/app:latest',
    platform: { os: 'linux', architecture: 'amd64' } }, 'resolve-image-config', new RpcStream());
  assert.equal(resolved.digest, manifestDigest);
  assert.deepEqual(resolved.config, configBytes);
  assert.equal(resolved.ref, 'registry.example.test/team/app@' + manifestDigest);
  assert.deepEqual(registryAuth, [['session', 'registry.example.test']]);
  control.gateways.get('resolve-image-config').finish({ result: {} });
  await active;
  control.close();
});

test('BuildKit archive exports terminate tar when the session writer fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-tar-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nsleep 5\nexit 0\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  const control = new BuildkitControl({ dataRoot: root }, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {
    async sendBytes() {throw new Error('session writer failed');},
  });
  try {
    await assert.rejects(control.sendArchive(root, ['.'], 'session', new AbortController().signal, 0), /session writer failed/);
  } finally {
    control.close();
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('BuildKit exports cover inline cache, local output and ignored cache failures', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const calls = [];
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {
    contentStore(session, storeId) {calls.push(['contentStore', session, storeId]); return {};},
    async sendFiles(session, root, exporterId) {calls.push(['sendFiles', session, exporterId, await readFile(join(root, 'value.txt'), 'utf8')]);},
  });
  const signal = new AbortController().signal;
  const diffId = image.config.rootfs.diff_ids[0];
  const node = { digest: 'sha256:' + 'a'.repeat(64), inputs: [],
    inlineResult: [{ descriptor: image.manifest.layers[0], diffId }] };
  const inline = await control.exportImageOutputs(image, {
    cache: { exports: [{ type: 'inline', attrs: { mode: 'min' } }] }, exporters: [],
  }, signal, undefined, [], [node]);
  assert.ok(inline.exporterResponse['containerimage.digest']);

  const local = await control.exportImageOutputs(image, { session: 'session', exporters: [{ type: 'local' }] }, signal);
  assert.deepEqual(local, { exporterResponse: {} });
  await assert.rejects(control.exportImageOutputs(image, { exporters: [{ type: 'local' }] }, signal),
    (error) => error.status === 3);
  assert.ok(calls.some(([kind, session, exporterId, contents]) =>
    kind === 'sendFiles' && session === 'session' && exporterId === 0 && contents === 'fixture'));

  await control.exportImageOutputs(image, { session: 'session', cache: { exports: [
    { type: 'local', attrs: { dest: 'cache', 'ignore-error': 'true' } },
  ] }, exporters: [] }, signal);
  assert.ok(calls.some(([kind, session, storeId]) =>
    kind === 'contentStore' && session === 'session' && storeId === 'local:cache'));
  await assert.rejects(control.exportImageOutputs(image, { session: 'session', exporters: [{ type: 'docker' }] }, signal,
    [{ sbom: [{ filename: 'sbom.json' }] }]), (error) => error.status === 12);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(control.exportImageOutputs(image, { exporters: [{ type: 'image' }] }, aborted.signal),
    { name: 'AbortError' });
  control.close();
});

test('BuildKit Dockerfile solves collect native and instruction cache exports', async (t) => {
  const { root, images } = await makeImageFixture(t);
  let localCacheRequests = 0;
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {
    secretProvider() {return { async getSecret() {return undefined;}, async listenSshAgent() {return undefined;} };},
    async registryAuth() {return undefined;},
    contentStore() {localCacheRequests++; return {};},
    async receiveFiles(_session, _name, directory) {
      await mkdir(directory);
      await writeFile(join(directory, 'Dockerfile'), 'FROM scratch\nCOPY value /value\n');
      await writeFile(join(directory, 'value'), 'cache fixture');
    },
  });
  t.after(() => control.close());

  let image;
  await control.solve({ ref: 'native-cache-export', session: 'session', frontend: 'dockerfile.v0',
    frontendAttrs: { filename: 'Dockerfile', 'build-arg:SOURCE_DATE_EPOCH': '1700000000' }, cache: { exports: [
      { type: 'inline', attrs: { mode: 'min' } },
      { type: 'local', attrs: { dest: 'cache', mode: 'max', 'ignore-error': 'true' } },
    ] },
    exporters: [{ type: 'image', attrs: { name: 'cache-export:latest' } }] }, new RpcStream(),
  (solved) => {image = solved;});

  assert.ok(image);
  assert.equal(control.sourceEpochs.get(image), '1700000000');
  assert.ok(control.nativeCaches.get(image)?.length);
  assert.ok(control.instructionCaches.get(image)?.length);
  assert.ok(localCacheRequests > 0);
  const exported = await images.find('cache-export:latest');
  const config = JSON.parse((await images.readBlob(exported.configDigest, 16 * 1024 * 1024)).toString('utf8'));
  assert.ok(config['moby.buildkit.cache.v0']);
});

test('BuildKit Dockerfile solves reuse registry credentials for repeated base hosts', async (t) => {
  const { images, image } = await makeImageFixture(t);
  const manifest = await images.readBlob(image.manifestDigest);
  const authRequests = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.pathname === '/v2/team/app/manifests/latest' || url.pathname === '/v2/team/app/manifests/second') {
      return new Response(manifest, { headers: { 'content-type': image.manifest.mediaType,
        'docker-content-digest': image.manifestDigest } });
    }
    if (url.pathname.endsWith('/blobs/' + encodeURIComponent(image.configDigest)) || url.pathname.endsWith('/blobs/' + image.configDigest)) {
      return new Response(await images.readBlob(image.configDigest));
    }
    return new Response(null, { status: 404 });
  });
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: ['registry.example.test'] }, {
    secretProvider() {return { async getSecret() {return undefined;}, async listenSshAgent() {return undefined;} };},
    async registryAuth(...args) {authRequests.push(args); return undefined;},
    async receiveFiles(_session, _name, directory) {
      await mkdir(directory);
      await writeFile(join(directory, 'Dockerfile'), 'FROM registry.example.test/team/app:latest AS first\n'
        + 'FROM registry.example.test/team/app:second AS second\n'
        + 'FROM scratch AS final\n'
        + 'COPY --from=first /value.txt /first.txt\nCOPY --from=second /value.txt /second.txt\n');
    },
  });
  t.after(() => control.close());

  await control.solve({ ref: 'registry-auth-cache', session: 'session', frontend: 'dockerfile.v0',
    frontendAttrs: { filename: 'Dockerfile', 'image-resolve-mode': 'pull' }, exporters: [] }, new RpcStream());

  assert.deepEqual(authRequests, [['session', 'registry.example.test']]);
});

test('BuildKit Dockerfile policy rejects unsupported context and HTTP conversions', async (t) => {
  const { images } = await makeImageFixture(t);
  let dockerfile = 'FROM scratch\nCOPY value /value\n';
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {
    secretProvider() {return { async getSecret() {return undefined;}, async listenSshAgent() {return undefined;} };},
    async receiveFiles(_session, name, directory) {
      await mkdir(directory, { recursive: true });
      if (name === 'dockerfile') {await writeFile(join(directory, 'Dockerfile'), dockerfile);}
      else if (name === 'context') {await writeFile(join(directory, 'value'), 'context');}
    },
  });
  t.after(() => control.close());

  await assert.rejects(control.solve({ ref: 'unsupported-local-context', session: 'session', frontend: 'dockerfile.v0',
    frontendAttrs: { filename: 'Dockerfile' }, sourcePolicy: { rules: [{ action: 2,
      selector: { identifier: 'local://context' }, updates: { identifier: 'docker-image://example.test/app:latest' } }] } }, new RpcStream()),
  (error) => error.status === 12);

  dockerfile = 'FROM scratch\nADD https://example.test/file /file\n';
  await assert.rejects(control.solve({ ref: 'unsupported-http-source', session: 'session', frontend: 'dockerfile.v0',
    frontendAttrs: { filename: 'Dockerfile' }, sourcePolicy: { rules: [{ action: 2,
      selector: { identifier: 'https://example.test/file' }, updates: { identifier: 'file:///outside' } }] } }, new RpcStream()),
  (error) => error.status === 12);
});

test('BuildKit expires stale status history', () => {
  const control = makeControl();
  const timers = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, unref() {} };
    timers.push(timer);
    return timer;
  };
  try {
    const state = control.state('expired-build');
    let notified = false;
    state.listeners.add(() => {notified = true;});
    assert.equal(timers[0].delay, 300_000);
    timers[0].callback();
    assert.equal(state.done, true);
    assert.equal(notified, true);
    assert.equal(control.builds.has('expired-build'), false);
  } finally {
    globalThis.setTimeout = original;
  }
  control.close();
});

test('BuildKit clients list and prune the build cache', async (t) => {
  const { images } = await makeImageFixture(t);
  const control = new BuildkitControl(images, {}, { serverVersion: '1.2.3', insecureRegistries: [] }, {});
  t.after(() => control.close());
  const directory = join(images.dataRoot, 'build-cache-v1');
  await mkdir(directory, { recursive: true });
  const keys = ['a', 'b'].map((letter) => letter.repeat(64));
  for (const key of keys) {
    await writeFile(join(directory, key + '.json'), JSON.stringify({ version: 1, key, imageId: 'sha256:' + key }));
  }
  const call = async (name, request) => {
    const method = controlMethod(name);
    const stream = await dispatch(control, '/moby.buildkit.v1.Control/' + name, method, request);
    return { stream, messages: await responses(stream, method) };
  };

  const [usage] = (await call('DiskUsage', {})).messages;
  assert.deepEqual(usage.record.map(({ ID }) => ID).sort(), keys);
  assert.equal(usage.record[0].RecordType, 'regular');
  assert.ok(usage.record[0].Size > 0);
  assert.ok(Math.abs(usage.record[0].LastUsedAt.seconds - Date.now() / 1000) < 60);
  const filtered = await call('DiskUsage', { filter: ['id~=^aaa,type==regular'] });
  assert.deepEqual(filtered.messages[0].record.map(({ ID }) => ID), [keys[0]]);

  assert.deepEqual((await call('Prune', { all: true, keepDuration: 3600 * 1e9 })).messages, []);
  assert.deepEqual((await call('Prune', { all: true, filter: ['type==exec.cachemount'] })).messages, []);
  assert.deepEqual((await call('Prune', { all: true, filter: ['id==' + keys[1]] })).messages.map(({ ID }) => ID), [keys[1]]);
  const pruned = await call('Prune', { filter: ['inuse==false', 'private'] });
  assert.deepEqual(pruned.messages.map(({ ID }) => ID), [keys[0]]);
  assert.ok(pruned.messages[0].Size > 0);
  assert.equal(pruned.stream.trailers['grpc-status'], '0');
  assert.deepEqual((await call('DiskUsage', {})).messages, [{}]);
  for (const filter of ['unknown==1', 'id', 'type~=regular', 'id!=1']) {
    const { stream } = await call('Prune', { filter: [filter] });
    assert.equal(stream.trailers['grpc-status'], '3', filter);
  }
});

test('BuildKit reports errors in a build differently from faults of the builder', async () => {
  const control = makeControl();
  for (const [error, status] of [
    [new BuildCommandError(3, 'command failed'), '2'], [new ImageEngineError(400, 'invalid'), '2'],
    [new ImageEngineError(404, 'missing'), '2'], [new InvalidImageReferenceError('a:', 'invalid'), '2'],
    [new ImageEngineError(501, 'not supported'), '12'], [new Error('fault'), '13'],
  ]) {
    control.solve = async () => {throw error;};
    const stream = await dispatch(control, '/moby.buildkit.v1.Control/Solve', controlMethod('Solve'), { ref: 'failed', frontend: 'dockerfile.v0' });
    assert.equal(stream.trailers['grpc-status'], status, error.message);
  }
});
