import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { gatewayMethod, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('External frontends exchange gateway requests and clean up their contexts', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-frontend-'));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const frontendRoot = join(root, 'frontend');
  await mkdir(frontendRoot);
  await writeFile(join(frontendRoot, 'run'), 'fixture');
  await saveFilesystemImage(images, { rootfsPath: frontendRoot, platform: { os: 'linux', architecture: nativeBuildArchitecture() },
    config: { Entrypoint: ['/run'], Labels: { 'moby.buildkit.frontend.caps': 'moby.buildkit.frontend.inputs',
      'moby.buildkit.frontend.network.none': 'true' } }, tags: ['fixture-frontend:latest'], history: [], createdBy: 'fixture' });
  let writer;
  let outputPath;
  let stdin;
  const calls = [];
  let mode = 'success';
  let dockerfile = 'FROM scratch\nLABEL result=ready\n';
  const sessions = {
    async receiveFiles(_session, name, destination) {
      await mkdir(destination, { recursive: true });
      if (name === 'dockerfile') {await writeFile(join(destination, 'Dockerfile'), dockerfile);}
      if (name === 'context') {await writeFile(join(destination, 'input.txt'), 'context');}
    },
    async registryAuth() {return undefined;},
    secretProvider() {return { async getSecret() {return undefined;} };},
  };
  const containers = {
    containers: { async get() {return { stdoutPath: outputPath };} },
    async create(spec) {
      stdin = new PassThrough();
      outputPath = join(root, 'out-' + calls.length);
      writer = await ContainerLogWriter.open(outputPath, outputPath + '-err', { Type: 'none' });
      calls.push(['create', spec]);
      return { Id: 'frontend' };
    },
    async start() {calls.push(['start']);},
    async kill(id) {calls.push(['kill', id]);},
    containerStdin() {return stdin;},
    async remove(id, force, volumes) {calls.push(['remove', id, force, volumes]); await writer.close();},
    async wait() {
      const toFrontend = new PassThrough();
      toFrontend.pipe(writer.stdout, { end: false });
      const transport = Duplex.from({ readable: stdin, writable: toFrontend });
      const client = connect('http://frontend', { createConnection: () => transport });
      client.on('error', () => {});
      const unary = async (name, body, expected = '0') => {
        const codec = gatewayMethod(name);
        const stream = client.request({ ':method': 'POST', ':path': '/moby.buildkit.v1.frontend.LLBBridge/' + name,
          'content-type': 'application/grpc', te: 'trailers' });
        let status;
        let message;
        stream.on('response', (headers) => {status = headers['grpc-status']; message = headers['grpc-message'];});
        stream.on('trailers', (headers) => {status = headers['grpc-status']; message = headers['grpc-message'] ?? message;});
        stream.end(grpcFrame(codec.requestSerialize(body)));
        const responses = [];
        for await (const data of grpcMessages(stream)) {responses.push(codec.responseDeserialize(data));}
        assert.equal(status, expected, name + ' ' + (message ?? ''));
        return responses[0];
      };
      try {
        await once(client, 'connect');
        if (mode === 'container-error') {throw new Error('frontend container transport failed');}
        if (mode === 'gateway-and-container-error') {
          control.gateways.values().next().value.fail(new Error('frontend gateway rejected the build'));
          throw new Error('frontend container transport failed');
        }
        if (mode === 'missing') {return { StatusCode: 0 };}
        if (mode === 'failure') {
          await unary('Return', { error: { code: 7, message: 'Frontend stopped' } });
          return { StatusCode: 0 };
        }
        if (mode === 'multi' || mode === 'multi-deprecated') {
          const refs = {};
          const metadata = {};
          for (const platform of ['linux/amd64', 'linux/arm64']) {
            const result = await unary('Solve', { frontend: 'dockerfile.v0', frontendOpt: {
              filename: 'Dockerfile', cmdline: 'fixture-frontend:latest', platform,
            } });
            refs[platform] = result.result.ref;
            const config = JSON.parse(result.result.metadata['containerimage.config']);
            config.config.Labels.platform = platform;
            metadata['containerimage.config/' + platform] = Buffer.from(JSON.stringify(config));
          }
          const result = mode === 'multi' ? { refs: { refs }, metadata }
            : { refsDeprecated: { refs: Object.fromEntries(Object.entries(refs).map(([key, ref]) => [key, ref.id])) }, metadata };
          await unary('Return', { result });
          return { StatusCode: 0 };
        }
        assert.ok((await unary('Ping', {})).frontendAPICaps.some((cap) => cap.id === 'return'));
        await unary('ReadFile', { ref: 'unknown', filePath: '/file' }, '5');
        const resolved = await unary('ResolveImageConfig', { ref: 'fixture-frontend:latest' });
        assert.equal(JSON.parse(resolved.config).config.Entrypoint[0], '/run');
        const result = await unary('Solve', { frontend: 'dockerfile.v0', frontendOpt: {
          filename: 'Dockerfile', cmdline: 'fixture-frontend:latest',
        } });
        assert.ok(result.result.ref.id);
        assert.equal((await unary('Evaluate', { ref: result.result.ref.id })).length, undefined);
        await unary('Return', { result: { ref: result.result.ref, metadata: result.result.metadata } });
        return { StatusCode: 0 };
      } finally {client.destroy(); toFrontend.unpipe(writer.stdout);}
    },
  };
  const control = new BuildkitControl(images, containers, defaultEngineConfig(), sessions);
  t.after(async () => {
    control.close();
    stdin?.destroy();
    await writer?.close();
    await rm(root, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const request = { ref: 'external', session: 'fixture-session', frontend: 'gateway.v0', frontendAttrs: {
    source: 'frontend-alias', 'context:frontend-alias': 'docker-image://fixture-frontend:latest',
    'frontend.caps': 'moby.buildkit.frontend.inputs',
  } };
  const result = await control.externalFrontend(request, signal);
  assert.equal(result.image.config.config.Labels.result, 'ready');
  const singleResponse = control.frontendResponse({ refs: new Map() }, result);
  assert.ok(singleResponse.result.ref.id);
  assert.equal(calls[0][1].HostConfig.NetworkMode, 'none');
  assert.deepEqual(calls.at(-1), ['remove', 'frontend', true, true]);
  assert.deepEqual(await readdir(images.dataRoot).then((entries) => entries.filter((name) => name.startsWith('.frontend-context-'))), []);
  const solveStream = new PassThrough();
  try {
    let image;
    let frontend;
    assert.deepEqual(await control.solve(request, solveStream, (value) => {image = value;}, signal, true,
      (value) => {frontend = value;}), {});
    assert.equal(image.config.config.Labels.result, 'ready');
    assert.equal(frontend.image.id, image.id);
    dockerfile = '# syntax=fixture-frontend:latest\nFROM scratch\nLABEL result=ready\n';
    const exported = await control.solve({ ref: 'syntax', session: 'fixture-session', frontend: 'dockerfile.v0',
      exporters: [{ type: 'moby', attrs: { name: 'syntax-result' } }] }, solveStream, undefined, signal);
    assert.equal(exported.exporterResponse['image.name'], 'syntax-result');
    assert.equal((await images.find('syntax-result')).config.config.Labels.result, 'ready');
  } finally {solveStream.destroy();}
  for (mode of ['multi', 'multi-deprecated']) {
    const result = await control.externalFrontend(request, signal);
    assert.ok(result.image.indexDigest);
    assert.deepEqual(Object.keys(result.images).sort(), ['linux/amd64', 'linux/arm64']);
    for (const [platform, image] of Object.entries(result.images)) {
      assert.equal(image.config.config.Labels.platform, platform);
    }
    const build = { refs: new Map() };
    const response = control.frontendResponse(build, result);
    const resolved = await control.gatewayResult(build, response.result);
    assert.equal(resolved.image.indexDigest, result.image.indexDigest);
    assert.deepEqual(Object.keys(resolved.images).sort(), ['linux/amd64', 'linux/arm64']);
  }
  mode = 'multi';
  const progress = new PassThrough();
  try {
    await control.solve({ ...request, ref: 'multi-export',
      exporters: [{ type: 'moby', attrs: { name: 'multi-frontend:latest' } }] }, progress, undefined, signal);
    for (const platform of ['linux/amd64', 'linux/arm64']) {
      assert.equal((await images.find('multi-frontend:latest', platform)).config.config.Labels.platform, platform);
    }
  } finally {progress.destroy();}
  mode = 'success';
  const count = calls.length;
  await assert.rejects(control.externalFrontend({ ...request, frontendAttrs: { ...request.frontendAttrs,
    'frontend.caps': 'unsupported' } }, signal), /Unsupported BuildKit frontend capability/);
  assert.equal(calls.length, count);
  mode = 'missing';
  await assert.rejects(control.externalFrontend(request, signal), /without returning a result/);
  mode = 'failure';
  await assert.rejects(control.externalFrontend(request, signal), /Frontend stopped/);
  mode = 'container-error';
  await assert.rejects(control.externalFrontend(request, signal), /frontend container transport failed/);
  mode = 'gateway-and-container-error';
  await assert.rejects(control.externalFrontend(request, signal), /frontend gateway rejected the build/);
  mode = 'success';
  const aborted = new AbortController();
  aborted.abort(new Error('frontend request cancelled'));
  await assert.rejects(control.externalFrontend(request, aborted.signal), /frontend request cancelled/);
  assert.deepEqual(calls.at(-1), ['remove', 'frontend', true, true]);
  await assert.rejects(control.frontendImage({ session: 'fixture-session', frontendAttrs: {} }, signal), /source and session/);
});
