import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig, startEngine } from '../dist/index.js';
import { bytesCodec, contentCodecs, controlMethod, filePacketCodec, gatewayMethod, grpcFrame, grpcMessages,
  llbDefinitionCodec, llbOpCodec, policyCodec } from '../dist/daemon/buildkit-codec.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { getImageAttestations } from '../dist/images/attestations.js';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { lstat, readdir, readFile } from 'node:fs/promises';

function upgrade(socketPath, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', headers: { connection: 'Upgrade', upgrade: 'h2c', ...headers } });
    req.once('upgrade', (_response, socket, head) => {if (head.length) {socket.unshift(head);} resolve(socket);});
    req.once('error', reject);
    req.once('response', (response) => reject(new Error('Upgrade returned ' + response.statusCode)));
    req.end();
  });
}

test('BuildKit Dockerfile frontend builds a local image through a session', { timeout: 180000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-buildkit-test-'));
  const socketPath = join(root, 'engine.sock');
  const uploads = [];
  const outputs = [];
  const layoutBlobs = new Map();
  const registry = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/fixture.txt') {res.writeHead(200).end('remote contents'); return;}
    if (req.method === 'GET' && req.url?.startsWith('/v2/example/blobs/')) {
      const digest = decodeURIComponent(req.url.slice('/v2/example/blobs/'.length));
      const bytes = layoutBlobs.get(digest);
      if (bytes) {res.writeHead(200).end(bytes); return;}
    }
    if (req.method === 'HEAD') {res.writeHead(404).end(); return;}
    if (req.method === 'POST') {res.writeHead(202, { location: '/v2/example/blobs/uploads/one' }).end(); return;}
    if (req.method === 'PUT') {
      void (async () => {
        const chunks = [];
        for await (const chunk of req) {chunks.push(chunk);}
        const digest = 'sha256:' + createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
        uploads.push({ url: req.url, digest });
        res.writeHead(201, { 'docker-content-digest': digest }).end();
      })().catch(() => res.destroy());
      return;
    }
    res.writeHead(404).end();
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const registryHost = '127.0.0.1:' + registry.address().port;
  const engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot: join(root, 'data'),
    insecureRegistries: [registryHost] });
  const files = createServer();
  let contextEntries = [['hello.txt', 'hello buildkit\n']];
  let dockerfile = 'FROM scratch\nCOPY . /app/\n';
  let checkPolicy = () => ({ decision: { action: 0 } });
  files.on('stream', (stream, headers) => {
    if (headers[':path'] === '/moby.filesync.v1.FileSend/DiffCopy') {
      const local = headers['buildkit-exporter-multi-platform'] === '1';
      const output = { id: headers['buildkit-attachable-exporter-id'], entries: [], chunks: [], files: new Map() };
      outputs.push(output);
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
      const finish = () => {
        stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      };
      void (async () => {
        let remaining = 0;
        for await (const message of grpcMessages(stream)) {
          if (!local) {
            const packet = bytesCodec.requestDeserialize(message);
            if (packet.data) {output.chunks.push(packet.data);}
            continue;
          }
          const packet = filePacketCodec.requestDeserialize(message);
          if (packet.stat) {output.entries.push(packet.stat);}
          else if ((packet.type ?? 0) === 0) {
            for (const [id, entry] of output.entries.entries()) {
              if (entry.mode & (0x80000000 | 0x08000000)) {continue;}
              output.files.set(entry.path, []);
              remaining++;
              send({ type: 1, id });
            }
            if (!remaining) {send({ type: 3 });}
          } else if (packet.type === 2) {
            const entry = output.entries[packet.id ?? 0];
            if (packet.data?.length) {output.files.get(entry.path).push(packet.data);}
            else if (--remaining === 0) {send({ type: 3 });}
          } else if (packet.type === 3) {finish();}
        }
        if (!local) {finish();}
      })().catch(() => stream.destroy());
      return;
    }
    if (headers[':path']?.startsWith('/containerd.services.content.v1.Content/')) {
      const method = headers[':path'].split('/').at(-1);
      assert.equal(headers['buildkit-attachable-store-id'], 'oci:fixture-layout');
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      void (async () => {
        for await (const message of grpcMessages(stream)) {
          const input = contentCodecs[method].requestDeserialize(message);
          const data = layoutBlobs.get(input.digest);
          if (!data) {
            stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '5' }));
            stream.end();
            return;
          }
          const response = method === 'Info' ? { info: { digest: input.digest, size: data.length } } : { offset: 0, data };
          stream.write(grpcFrame(contentCodecs[method].responseSerialize(response)));
        }
        stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      })().catch(() => stream.destroy());
      return;
    }
    if (headers[':path'] === '/moby.buildkit.v1.sourcepolicy.policysession.PolicyVerifier/CheckPolicy') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      void (async () => {
        for await (const message of grpcMessages(stream)) {
          const input = policyCodec.requestDeserialize(message);
          stream.write(grpcFrame(policyCodec.responseSerialize(checkPolicy(input))));
        }
        stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      })().catch(() => stream.destroy());
      return;
    }
    if (headers[':path'] === '/moby.upload.v1.Upload/Pull') {
      assert.equal(headers.urlhost, 'buildkit-session');
      assert.equal(headers.urlpath, '/fixture-upload');
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      for (const data of ['uploaded ', 'contents']) {
        stream.write(grpcFrame(bytesCodec.responseSerialize({ data: Buffer.from(data) })));
      }
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end();
      return;
    }
    if (headers[':path'] === '/moby.buildkit.secrets.v1.Secrets/GetSecret') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      void (async () => {
        let id;
        for await (const message of grpcMessages(stream)) {id = bytesCodec.requestDeserialize(message).data.toString();}
        stream.write(grpcFrame(bytesCodec.responseSerialize({ data: Buffer.from(id === 'key' ? 'expected' : 'token') })));
        stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      })().catch(() => stream.destroy());
      return;
    }
    assert.equal(headers[':path'], '/moby.filesync.v1.FileSync/DiffCopy');
    const entries = headers['dir-name'] === 'dockerfile'
      ? [['Dockerfile', dockerfile]]
      : headers['dir-name'] === 'extra' ? (headers.followpaths ? [] : [['value', 'mounted']]) : contextEntries;
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
    entries.forEach(([path, _data, mode]) => send({ stat: { path, mode: mode ?? 0o644 } }));
    send({});
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.type === 1) {
          send({ type: 2, id: packet.id, data: Buffer.from(entries[packet.id][1]) });
          send({ type: 2, id: packet.id });
        } else if (packet.type === 3) {
          send({ type: 3 });
          stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      }
    })().catch(() => stream.destroy());
  });
  let control;
  try {
    const session = await upgrade(socketPath, '/session', {
      'x-docker-expose-session-uuid': 'fixture-session',
      'x-docker-expose-session-grpc-method': ['/moby.filesync.v1.FileSync/DiffCopy', '/moby.buildkit.secrets.v1.Secrets/GetSecret',
        '/moby.filesync.v1.FileSend/DiffCopy',
        '/moby.upload.v1.Upload/Pull', '/moby.buildkit.v1.sourcepolicy.policysession.PolicyVerifier/CheckPolicy',
        '/containerd.services.content.v1.Content/Info', '/containerd.services.content.v1.Content/Read'],
    });
    files.emit('connection', session);
    const socket = await upgrade(socketPath, '/grpc');
    control = connect('http://localhost', { createConnection: () => socket });
    await once(control, 'connect');
    const method = controlMethod('Solve');
    const stream = control.request({ ':method': 'POST', ':path': '/moby.buildkit.v1.Control/Solve',
      'content-type': 'application/grpc', te: 'trailers' });
    stream.end(grpcFrame(method.requestSerialize({ ref: 'fixture-build', session: 'fixture-session', frontend: 'dockerfile.v0',
      frontendAttrs: { filename: 'Dockerfile' }, exporters: [{ type: 'moby', attrs: { name: 'buildkit-check' } }] })));
    const messages = [];
    for await (const message of grpcMessages(stream)) {messages.push(method.responseDeserialize(message));}
    assert.match(messages[0].exporterResponse['containerimage.digest'], /^sha256:/);
    assert.equal(messages[0].exporterResponse['image.name'], 'buildkit-check');
    const images = new ImageStore(join(root, 'data'));
    const image = await images.find('buildkit-check');
    for (const digest of [image.manifestDigest, image.configDigest, ...image.manifest.layers.map((layer) => layer.digest)]) {
      layoutBlobs.set(digest, await images.readBlob(digest, 16 * 1024 * 1024));
    }
    const indexBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ mediaType: image.manifest.mediaType, digest: image.manifestDigest,
        size: layoutBlobs.get(image.manifestDigest).length, platform: image.platform }] }));
    const indexDigest = 'sha256:' + createHash('sha256').update(indexBytes).digest('hex');
    layoutBlobs.set(indexDigest, indexBytes);
    const rootfs = join(root, 'rootfs');
    await prepareContainerRootfs(images, image, rootfs);
    assert.deepEqual(await readdir(join(rootfs, 'app')), ['hello.txt']);
    assert.equal(await readFile(join(rootfs, 'app', 'hello.txt'), 'utf8'), 'hello buildkit\n');
    const unsupported = control.request({ ':method': 'POST', ':path': '/moby.buildkit.v1.Control/Solve',
      'content-type': 'application/grpc', te: 'trailers' });
    let status;
    unsupported.on('trailers', (headers) => {status = headers['grpc-status'];});
    unsupported.end(grpcFrame(method.requestSerialize({ ref: 'unsupported-build', session: 'fixture-session', frontend: 'unknown.v0' })));
    for await (const _message of grpcMessages(unsupported)) {}
    assert.equal(status, '12');

    const unary = async (service, name, body, buildId = '', expectedStatus = '0') => {
      const codec = service === 'gateway' ? gatewayMethod(name) : controlMethod(name);
      const path = service === 'gateway' ? '/moby.buildkit.v1.frontend.LLBBridge/' : '/moby.buildkit.v1.Control/';
      const call = control.request({ ':method': 'POST', ':path': path + name, 'content-type': 'application/grpc',
        te: 'trailers', ...(buildId ? { 'buildkit-controlapi-buildid': buildId } : {}) });
      call.end(grpcFrame(codec.requestSerialize(body)));
      const responses = [];
      let code;
      let message;
      call.on('response', (headers) => {code = headers['grpc-status']; message = headers['grpc-message'];});
      call.on('trailers', (headers) => {code = headers['grpc-status']; message = headers['grpc-message'] ?? message;});
      for await (const message of grpcMessages(call)) {responses.push(codec.responseDeserialize(message));}
      assert.equal(code, expectedStatus, service + '/' + name + ' ' + (message ?? ''));
      return responses[0];
    };
    const workers = await unary('control', 'ListWorkers', {});
    assert.equal(workers.record[0].platforms[0].architecture, nativeBuildArchitecture());
    const statusWarnings = async (ref) => {
      const codec = controlMethod('Status');
      const call = control.request({ ':method': 'POST', ':path': '/moby.buildkit.v1.Control/Status',
        'content-type': 'application/grpc', te: 'trailers' });
      call.end(grpcFrame(codec.requestSerialize({ ref })));
      const warnings = [];
      for await (const message of grpcMessages(call)) {warnings.push(...(codec.responseDeserialize(message).warnings ?? []));}
      return warnings;
    };
    const ping = unary('gateway', 'Ping', {}, 'gateway-build');
    const solve = unary('control', 'Solve', { ref: 'gateway-build', session: 'fixture-session',
      exporters: [{ type: 'moby', attrs: { name: 'gateway-check' } }] });
    assert.ok((await ping).frontendAPICaps.some((cap) => cap.id === 'return'));
    await unary('gateway', 'Warn', { digest: 'sha256:' + '1'.repeat(64), short: Buffer.from('fixture warning'),
      detail: [Buffer.from('details')], info: { filename: 'Dockerfile', data: Buffer.from('FROM scratch') },
      ranges: [{ start: { line: 1 }, end: { line: 1 } }] }, 'gateway-build');
    const result = await unary('gateway', 'Solve', { frontend: 'dockerfile.v0', frontendOpt: { filename: 'Dockerfile' } }, 'gateway-build');
    assert.ok(result.result.ref.id);
    const ref = result.result.ref.id;
    const file = await unary('gateway', 'ReadFile', { ref, filePath: '/app/hello.txt', range: { offset: 6, length: 8 } }, 'gateway-build');
    assert.equal(file.data.toString(), 'buildkit');
    await unary('gateway', 'ReadFile', { ref: 'missing-buildkit-ref', filePath: '/app/hello.txt' }, 'gateway-build', '5');
    await unary('gateway', 'ReadFile', { ref, filePath: '/app/hello.txt', mountIndex: 1 }, 'gateway-build', '12');
    await unary('gateway', 'ReadFile', { ref, filePath: '/app' }, 'gateway-build', '3');
    await unary('gateway', 'ReadFile', { ref, filePath: '/app/missing.txt' }, 'gateway-build', '5');
    await unary('gateway', 'ReadFile', { ref, filePath: '/app/hello.txt', range: { offset: -1, length: 1 } }, 'gateway-build', '3');
    const fileStat = await unary('gateway', 'StatFile', { ref, path: '/app' }, 'gateway-build');
    assert.ok(fileStat.stat.mode & 0x80000000);
    const directory = await unary('gateway', 'ReadDir', { ref, dirPath: '/app', includePattern: '*.txt' }, 'gateway-build');
    assert.deepEqual(directory.entries.map((entry) => entry.path), ['hello.txt']);
    assert.equal(directory.entries[0].size, 15);
    await unary('gateway', 'ReadDir', { ref, dirPath: '/app/hello.txt' }, 'gateway-build', '3');
    await unary('gateway', 'Evaluate', { ref }, 'gateway-build');
    const resolved = await unary('gateway', 'ResolveImageConfig', { ref: 'buildkit-check' }, 'gateway-build');
    await unary('gateway', 'ResolveImageConfig', {}, 'gateway-build', '12');
    await unary('gateway', 'ResolveImageConfig', { ref: 'buildkit-check', resolverType: 2 }, 'gateway-build', '12');
    assert.match(resolved.digest, /^sha256:/);
    assert.equal(JSON.parse(resolved.config.toString()).os, 'linux');
    const metadata = await unary('gateway', 'ResolveSourceMeta', { source: { identifier: 'docker-image://buildkit-check' },
      image: {} }, 'gateway-build');
    assert.equal(metadata.image.digest, resolved.digest);
    assert.deepEqual(metadata.image.config, resolved.config);
    const httpMetadata = await unary('gateway', 'ResolveSourceMeta', { source: { identifier: 'http://' + registryHost + '/fixture.txt' },
      http: { checksumRequest: { algo: 2, suffix: Buffer.from('suffix') } } }, 'gateway-build');
    assert.equal(httpMetadata.http.checksum, 'sha256:' + createHash('sha256').update('remote contents').digest('hex'));
    assert.equal(httpMetadata.http.checksumResponse.digest, 'sha512:' + createHash('sha512').update('remote contentssuffix').digest('hex'));
    assert.deepEqual(httpMetadata.http.checksumResponse.suffix, Buffer.from('suffix'));
    await unary('gateway', 'ResolveSourceMeta', {}, 'gateway-build', '3');
    await unary('gateway', 'ResolveSourceMeta', { source: { identifier: 'docker-image://buildkit-check' }, image: {},
      sourcePolicies: [{ rules: [{ action: 1, selector: { identifier: 'docker-image://buildkit-check', matchType: 1 } }] }] },
      'gateway-build', '7');
    const layout = await unary('gateway', 'ResolveImageConfig', { ref: 'example/layout@' + image.manifestDigest,
      resolverType: 1, sessionID: 'fixture-session', storeID: 'fixture-layout' }, 'gateway-build');
    assert.equal(layout.digest, image.manifestDigest);
    assert.deepEqual(layout.config, resolved.config);
    const indexedLayout = await unary('gateway', 'ResolveImageConfig', { ref: 'example/layout@' + indexDigest,
      resolverType: 1, sessionID: 'fixture-session', storeID: 'fixture-layout' }, 'gateway-build');
    assert.equal(indexedLayout.digest, indexDigest);
    assert.deepEqual(indexedLayout.config, resolved.config);
    await unary('gateway', 'Return', { result: { ref: result.result.ref, metadata: result.result.metadata } }, 'gateway-build');
    const gatewayWarnings = await statusWarnings('gateway-build');
    assert.equal(gatewayWarnings[0].short.toString(), 'fixture warning');
    assert.equal(gatewayWarnings[0].level, 1);
    assert.equal(gatewayWarnings[0].info.filename, 'Dockerfile');
    const originalDefinition = dockerfile;
    try {
      await unary('control', 'Solve', { ref: 'unsupported-capability', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { 'frontend.caps': 'unknown' } }, '', '12');
      for (const platform of ['invalid', 'linux/amd64,linux/amd64']) {
        await unary('control', 'Solve', { ref: 'invalid-platform-' + platform, session: 'fixture-session', frontend: 'dockerfile.v0',
          frontendAttrs: { platform } }, '', '3');
      }
      dockerfile = 'from scratch AS base\nCOPY . /app/\n';
      await unary('control', 'Solve', { ref: 'lint-warning-build', session: 'fixture-session', frontend: 'dockerfile.v0' });
      const warnings = await statusWarnings('lint-warning-build');
      assert.match(warnings[0].short.toString(), /FromAsCasing/);
      assert.equal(warnings[0].ranges[0].start.line, 1);
      dockerfile = '# check=error=true\n' + dockerfile;
      await unary('control', 'Solve', { ref: 'lint-error-build', session: 'fixture-session', frontend: 'dockerfile.v0' }, '', '2');
      dockerfile = '# check=skip=FromAsCasing,ConsistentInstructionCasing;error=true\nfrom scratch AS base\nCOPY . /app/\n';
      await unary('control', 'Solve', { ref: 'lint-skip-build', session: 'fixture-session', frontend: 'dockerfile.v0' });
      assert.deepEqual(await statusWarnings('lint-skip-build'), []);
    } finally {dockerfile = originalDefinition;}
    assert.equal((await solve).exporterResponse['image.name'], 'gateway-check');

    const bootstrap = unary('control', 'Solve', { ref: 'bootstrap', session: 'fixture-session' });
    await unary('gateway', 'Return', { result: { ref: {} } }, 'bootstrap');
    assert.deepEqual(await bootstrap, {});

    const inspection = unary('control', 'Solve', { ref: 'inspection', session: 'fixture-session' });
    const discovery = await unary('gateway', 'Solve', { frontend: 'dockerfile.v0', frontendOpt: {
      requestid: 'frontend.subrequests.describe', 'frontend.caps': 'moby.buildkit.frontend.subrequests+forward',
    } }, 'inspection');
    assert.deepEqual(JSON.parse(discovery.result.metadata['result.json']).map(({ name }) => name),
      ['frontend.outline', 'frontend.targets', 'frontend.subrequests.describe']);
    await unary('gateway', 'Solve', { frontend: 'dockerfile.v0', frontendOpt: {
      requestid: 'frontend.targets', 'frontend.caps': 'unknown',
    } }, 'inspection', '12');
    const targets = await unary('gateway', 'Solve', { frontend: 'dockerfile.v0',
      frontendOpt: { requestid: 'frontend.targets' } }, 'inspection');
    assert.equal(JSON.parse(targets.result.metadata['result.json']).targets[0].base, 'scratch');
    await unary('gateway', 'Return', { result: { metadata: targets.result.metadata } }, 'inspection');
    assert.deepEqual(await inspection, {});

    const definitions = JSON.parse(await readFile(new URL('./fixtures/buildkit-llb.json', import.meta.url), 'utf8'));
    const definition = Buffer.from(definitions.files, 'base64');
    const localSource = llbOpCodec.requestSerialize({ source: { identifier: 'local://context' } });
    const localTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(localSource).digest('hex') }] });
    const localDefinition = llbDefinitionCodec.requestSerialize({ def: [localSource, localTerminal] });
    const layoutSource = llbOpCodec.requestSerialize({ source: { identifier: 'oci-layout://example/layout@' + image.manifestDigest,
      attrs: { 'oci.session': 'fixture-session', 'oci.store': 'fixture-layout' } } });
    const layoutTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(layoutSource).digest('hex') }] });
    const layoutDefinition = llbDefinitionCodec.requestSerialize({ def: [layoutSource, layoutTerminal] });
    let layoutPolicyCalls = 0;
    checkPolicy = (input) => {
      layoutPolicyCalls++;
      const source = input.source.source;
      if (layoutPolicyCalls === 1) {return { request: { source, image: {} } };}
      assert.equal(input.source.image.digest, image.manifestDigest);
      assert.deepEqual(input.source.image.config, resolved.config);
      return { decision: { action: 0 } };
    };
    await unary('control', 'Solve', { ref: 'layout-policy', session: 'fixture-session', definition: layoutDefinition,
      sourcePolicySession: 'fixture-session' });
    assert.equal(layoutPolicyCalls, 2);
    checkPolicy = () => ({ decision: { action: 0 } });
    for (const [scheme, name, attrs] of [
      ['oci-layout', 'fixture-layout', { 'oci.session': 'fixture-session', 'oci.store': 'fixture-layout' }],
      ['docker-image', registryHost + '/example', {}],
    ]) {
      const blob = llbOpCodec.requestSerialize({ source: { identifier: scheme + '+blob://' + name + '@' + image.configDigest,
        attrs: { ...attrs, 'http.filename': 'config.json', 'http.perm': '0640' } } });
      const terminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(blob).digest('hex') }] });
      const definition = llbDefinitionCodec.requestSerialize({ def: [blob, terminal] });
      await unary('control', 'Solve', { ref: scheme + '-blob', session: 'fixture-session', definition,
        exporters: [{ type: 'moby', attrs: { name: scheme + '-blob-check' } }] });
      const blobRoot = join(root, scheme + '-blob-root');
      await prepareContainerRootfs(images, await images.find(scheme + '-blob-check'), blobRoot);
      assert.deepEqual(await readFile(join(blobRoot, 'config.json')), resolved.config);
      assert.equal((await lstat(join(blobRoot, 'config.json'))).mode & 0o777, 0o640);
    }
    const layoutSolve = await unary('control', 'Solve', { ref: 'layout-definition', session: 'fixture-session', definition: layoutDefinition,
      exporters: [{ type: 'moby', attrs: { name: 'layout-check' } }] });
    assert.match(layoutSolve.exporterResponse['containerimage.digest'], /^sha256:/);
    const layoutImage = await images.find('layout-check');
    assert.deepEqual(layoutImage.manifest.layers, image.manifest.layers);
    const originalDockerfile = dockerfile;
    dockerfile = 'FROM base\nCOPY --from=base /app/hello.txt /copied.txt\n';
    try {
      await unary('control', 'Solve', { ref: 'layout-context', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { filename: 'Dockerfile', 'context:base': 'oci-layout://fixture-layout@' + image.manifestDigest },
        exporters: [{ type: 'moby', attrs: { name: 'layout-context-check' } }] });
      const layoutRoot = join(root, 'layout-root');
      await prepareContainerRootfs(images, await images.find('layout-context-check'), layoutRoot);
      assert.equal(await readFile(join(layoutRoot, 'copied.txt'), 'utf8'), 'hello buildkit\n');
    } finally {dockerfile = originalDockerfile;}
    dockerfile = 'FROM scratch\nCOPY --from=base /value /copied\n';
    try {
      await unary('control', 'Solve', { ref: 'local-named-context', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { filename: 'Dockerfile', 'context:base': 'local:extra' },
        exporters: [{ type: 'moby', attrs: { name: 'local-named-check' } }] });
      const localOutput = join(root, 'local-named-output');
      await prepareContainerRootfs(images, await images.find('local-named-check'), localOutput);
      assert.equal(await readFile(join(localOutput, 'copied'), 'utf8'), 'mounted');
      await unary('control', 'Solve', { ref: 'bad-named-local', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { filename: 'Dockerfile', 'context:base': 'local:bad/name' } }, '', '3');
      await unary('control', 'Solve', { ref: 'unsupported-named', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { filename: 'Dockerfile', 'context:base': 'unsupported:value' } }, '', '12');
      dockerfile = 'FROM base\nCOPY --from=base /app/hello.txt /copied\n';
      await unary('control', 'Solve', { ref: 'image-named-context', session: 'fixture-session', frontend: 'dockerfile.v0',
        frontendAttrs: { filename: 'Dockerfile', 'context:base': 'docker-image://buildkit-check' },
        exporters: [{ type: 'moby', attrs: { name: 'image-named-check' } }] });
      const imageOutput = join(root, 'image-named-output');
      await prepareContainerRootfs(images, await images.find('image-named-check'), imageOutput);
      assert.equal(await readFile(join(imageOutput, 'copied'), 'utf8'), 'hello buildkit\n');
    } finally {dockerfile = originalDockerfile;}
    const denyLocal = { rules: [{ action: 1, selector: { identifier: 'local://*' } }] };
    await unary('control', 'Solve', { ref: 'denied-definition', session: 'fixture-session', definition: localDefinition,
      sourcePolicy: denyLocal }, '', '7');
    await unary('control', 'Solve', { ref: 'denied-context', session: 'fixture-session', frontend: 'dockerfile.v0',
      sourcePolicy: denyLocal }, '', '7');
    const policyGateway = unary('control', 'Solve', { ref: 'gateway-policy', session: 'fixture-session' });
    await unary('gateway', 'Solve', { definition: localDefinition, sourcePolicies: [denyLocal] }, 'gateway-policy', '7');
    await unary('gateway', 'Return', {}, 'gateway-policy');
    await policyGateway;
    const denyImages = { rules: [{ action: 1, selector: { identifier: 'docker-image://*' } }] };
    const provenance = await unary('control', 'Solve', { ref: 'provenance-build', session: 'fixture-session', frontend: 'dockerfile.v0',
      frontendAttrs: { 'attest:provenance': 'mode=min', 'build-arg:PRIVATE': 'private-value' },
      exporters: [{ type: 'moby', attrs: { name: 'provenance-check' } }] });
    assert.match(provenance.exporterResponse['containerimage.digest'], /^sha256:/);
    const statements = await getImageAttestations(images, 'provenance-check', { types: [], includeStatement: true });
    assert.equal(statements[0].PredicateType, 'https://slsa.dev/provenance/v1');
    assert.equal(statements[0].Statement.predicate.buildDefinition.externalParameters.request.frontend, 'dockerfile.v0');
    assert.ok(!JSON.stringify(statements).includes('private-value'));
    const maximum = await unary('control', 'Solve', { ref: 'provenance-max', session: 'fixture-session', frontend: 'dockerfile.v0',
      frontendAttrs: { 'attest:provenance': 'mode=max', 'build-arg:GREETING': 'hello' },
      exporters: [{ type: 'moby', attrs: { name: 'provenance-max-check' } }] });
    assert.match(maximum.exporterResponse['containerimage.digest'], /^sha256:/);
    const maxStatements = await getImageAttestations(images, 'provenance-max-check', { types: [], includeStatement: true });
    const maxDefinition = maxStatements[0].Statement.predicate.buildDefinition;
    assert.equal(maxDefinition.externalParameters.request.args['build-arg:GREETING'], 'hello');
    assert.match(Buffer.from(maxDefinition.internalParameters.buildConfig.dockerfile.data, 'base64').toString(), /FROM scratch/);
    await unary('control', 'Solve', { ref: 'provenance-complete', session: 'fixture-session', frontend: 'dockerfile.v0',
      frontendAttrs: { 'attest:provenance': 'mode=max,complete-materials=true' } }, '', '12');
    await unary('control', 'Solve', { ref: 'provenance-sbom', session: 'fixture-session', frontend: 'dockerfile.v0',
      frontendAttrs: { 'attest:provenance': 'mode=min', 'attest:sbom': 'generator=example' },
      sourcePolicy: denyImages }, '', '7');
    dockerfile = 'FROM example.invalid/base:latest\n';
    await unary('control', 'Solve', { ref: 'denied-dockerfile', session: 'fixture-session', frontend: 'dockerfile.v0',
      sourcePolicy: denyImages }, '', '7');
    checkPolicy = (input) => {
      assert.equal(input.source.source.identifier, 'local://context');
      return { decision: { action: 1, denyMessages: [{ message: 'Context denied' }] } };
    };
    await unary('control', 'Solve', { ref: 'denied-policy-session', session: 'fixture-session',
      sourcePolicySession: 'fixture-session', definition: localDefinition }, '', '7');
    let policyCalls = 0;
    const remoteSource = llbOpCodec.requestSerialize({ source: { identifier: 'http://' + registryHost + '/fixture.txt' } });
    const remoteTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(remoteSource).digest('hex') }] });
    const remoteDefinition = llbDefinitionCodec.requestSerialize({ def: [remoteSource, remoteTerminal] });
    checkPolicy = (input) => {
      policyCalls++;
      const source = input.source.source;
      if (policyCalls === 1) {return { request: { source, http: { checksumRequest: { algo: 1, suffix: Buffer.from('suffix') } } } };}
      const expected = 'sha384:' + createHash('sha384').update('remote contentssuffix').digest('hex');
      assert.equal(input.source.http.checksumResponse.digest, expected);
      assert.equal(input.source.http.checksumResponse.suffix.toString(), 'suffix');
      return { decision: { action: 0 } };
    };
    await unary('control', 'Solve', { ref: 'verified-policy-session', session: 'fixture-session',
      sourcePolicySession: 'fixture-session', definition: remoteDefinition });
    assert.equal(policyCalls, 2);
    const imageSource = llbOpCodec.requestSerialize({ source: { identifier: 'docker-image://docker.io/library/buildkit-check:latest' },
      platform: { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch } });
    const imageTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(imageSource).digest('hex') }] });
    const imageDefinition = llbDefinitionCodec.requestSerialize({ def: [imageSource, imageTerminal] });
    policyCalls = 0;
    checkPolicy = (input) => {
      policyCalls++;
      if (policyCalls === 1) {return { request: { source: input.source.source, platform: input.platform, image: {} } };}
      assert.match(input.source.image.digest, /^sha256:/);
      assert.equal(JSON.parse(input.source.image.config).os, 'linux');
      return { decision: { action: 0 } };
    };
    await unary('control', 'Solve', { ref: 'image-policy-session', session: 'fixture-session',
      sourcePolicySession: 'fixture-session', definition: imageDefinition });
    assert.equal(policyCalls, 2);
    const attestedSource = llbOpCodec.requestSerialize({ source: { identifier: 'docker-image://docker.io/library/provenance-max-check:latest' } });
    const attestedTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(attestedSource).digest('hex') }] });
    const attestedDefinition = llbDefinitionCodec.requestSerialize({ def: [attestedSource, attestedTerminal] });
    policyCalls = 0;
    checkPolicy = (input) => {
      policyCalls++;
      if (policyCalls === 1) {return { request: { source: input.source.source, image: { noConfig: true,
        resolveAttestations: ['https://slsa.dev/provenance/v1'] } } };}
      const image = input.source.image;
      assert.equal(image.config, undefined);
      const chain = image.attestationChain;
      assert.match(chain.root, /^sha256:/);
      assert.match(chain.imageManifest, /^sha256:/);
      assert.match(chain.attestationManifest, /^sha256:/);
      assert.ok(chain.blobs[chain.root]);
      assert.ok(chain.blobs[chain.attestationManifest]);
      const statements = Object.values(chain.blobs).filter((blob) => blob.descriptor.mediaType === 'application/vnd.in-toto+json');
      assert.equal(statements.length, 1);
      assert.equal(statements[0].descriptor.annotations['in-toto.io/predicate-type'], 'https://slsa.dev/provenance/v1');
      for (const [digest, blob] of Object.entries(chain.blobs)) {
        assert.equal(digest, 'sha256:' + createHash('sha256').update(blob.data).digest('hex'));
        assert.equal(blob.descriptor.size, blob.data.length);
      }
      return { decision: { action: 0 } };
    };
    await unary('control', 'Solve', { ref: 'attestation-policy-session', session: 'fixture-session',
      sourcePolicySession: 'fixture-session', definition: attestedDefinition });
    assert.equal(policyCalls, 2);
    policyCalls = 0;
    const alias = llbOpCodec.requestSerialize({ source: { identifier: 'local://alias' } });
    const aliasTerminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(alias).digest('hex') }] });
    const aliasDefinition = llbDefinitionCodec.requestSerialize({ def: [alias, aliasTerminal] });
    checkPolicy = (input) => {
      policyCalls++;
      if (policyCalls === 1) {
        assert.equal(input.source.source.identifier, 'local://alias');
        return { decision: { action: 2, update: { identifier: 'local://context' } } };
      }
      assert.equal(input.source.source.identifier, 'local://context');
      return { decision: { action: 0 } };
    };
    await unary('control', 'Solve', { ref: 'converted-policy-session', session: 'fixture-session',
      sourcePolicySession: 'fixture-session', definition: aliasDefinition });
    assert.equal(policyCalls, 2);
    checkPolicy = () => ({ decision: { action: 0 } });
    const checksum = 'sha256:' + createHash('sha256').update('remote contents').digest('hex');
    const remote = 'http://' + registryHost + '/fixture.txt';
    dockerfile = 'FROM scratch\nADD --checksum=' + checksum + ' ' + remote + ' /fixture.txt\n';
    await unary('control', 'Solve', { ref: 'denied-http-add', session: 'fixture-session', frontend: 'dockerfile.v0',
      sourcePolicy: { rules: [{ action: 1, selector: { identifier: 'http://*' } }] } }, '', '7');
    const added = await unary('control', 'Solve', { ref: 'checked-http-add', session: 'fixture-session', frontend: 'dockerfile.v0',
      exporters: [{ type: 'moby', attrs: { name: 'checked-http-add' } }] });
    assert.match(added.exporterResponse['containerimage.digest'], /^sha256:/);
    dockerfile = 'FROM scratch\nADD --checksum=sha256:' + '0'.repeat(64) + ' ' + remote + ' /fixture.txt\n';
    await unary('control', 'Solve', { ref: 'invalid-http-add', session: 'fixture-session', frontend: 'dockerfile.v0' }, '', '3');
    dockerfile = 'FROM scratch\nCOPY . /app/\n';
    const direct = await unary('control', 'Solve', { ref: 'direct-definition', definition,
      exporters: [{ type: 'moby', attrs: { name: 'direct-definition-check' } }] });
    assert.match(direct.exporterResponse['containerimage.digest'], /^sha256:/);
    for (const type of ['local', 'tar', 'docker', 'oci']) {
      const response = await unary('control', 'Solve', { ref: 'output-' + type, session: 'fixture-session', definition,
        exporters: [{ type, attrs: { name: 'example:output' } }] });
      const output = outputs.at(-1);
      assert.equal(output.id, '0');
      if (type === 'local') {
        assert.equal(Buffer.concat(output.files.get('app/hello')).toString(), 'hello world');
        assert.equal(output.entries.find((entry) => entry.path === 'app/link').linkname, 'hello');
      } else {
        const archive = Buffer.concat(output.chunks);
        const entries = execFileSync('tar', ['-tf', '-'], { input: archive }).toString();
        if (type === 'tar') {
          assert.match(entries, /app\/hello/);
          assert.equal(execFileSync('tar', ['-xOf', '-', './app/hello'], { input: archive }).toString(), 'hello world');
        } else {
          assert.match(entries, type === 'oci' ? /oci-layout/ : /manifest.json/);
          assert.match(response.exporterResponse['containerimage.digest'], /^sha256:/);
        }
      }
    }
    await unary('control', 'Solve', { ref: 'bad-exporter', definition, exporters: [{ type: 'unknown' }] }, '', '12');
    await unary('control', 'Solve', { ref: 'missing-export-session', definition, exporters: [{ type: 'local' }] }, '', '3');
    await unary('control', 'Solve', { ref: 'bad-platform-split', session: 'fixture-session', definition,
      exporters: [{ type: 'local', attrs: { 'platform-split': 'invalid' } }] }, '', '3');
    await unary('control', 'Solve', { ref: 'bad-tar', session: 'fixture-session', definition,
      exporters: [{ type: 'oci', attrs: { tar: 'invalid' } }] }, '', '3');
    const uploadData = Buffer.from('uploaded contents');
    const source = llbOpCodec.requestSerialize({ source: { identifier: 'http://buildkit-session/fixture-upload', attrs: {
      'http.filename': 'upload.txt', 'http.checksum': 'sha256:' + createHash('sha256').update(uploadData).digest('hex'),
    } } });
    const terminal = llbOpCodec.requestSerialize({ inputs: [{ digest: 'sha256:' + createHash('sha256').update(source).digest('hex') }] });
    const uploadDefinition = llbDefinitionCodec.requestSerialize({ def: [source, terminal] });
    await unary('control', 'Solve', { ref: 'upload-definition', session: 'fixture-session', definition: uploadDefinition,
      exporters: [{ type: 'moby', attrs: { name: 'upload-check' } }] });
    const uploadImage = await images.find('upload-check');
    const uploadRoot = join(root, 'upload-root');
    await prepareContainerRootfs(images, uploadImage, uploadRoot);
    assert.deepEqual(await readFile(join(uploadRoot, 'upload.txt')), uploadData);
    const definitionBuild = unary('control', 'Solve', { ref: 'gateway-definition', session: 'fixture-session',
      exporters: [{ type: 'moby', attrs: { name: 'gateway-definition-check' } }] });
    const definitionResult = await unary('gateway', 'Solve', { definition }, 'gateway-definition');
    const definitionFile = await unary('gateway', 'ReadFile', { ref: definitionResult.result.ref.id,
      filePath: '/app/hello' }, 'gateway-definition');
    assert.equal(definitionFile.data.toString(), 'hello world');
    const linkStat = await unary('gateway', 'StatFile', { ref: definitionResult.result.ref.id, path: '/app/link' }, 'gateway-definition');
    assert.equal(linkStat.stat.path, 'hello');
    assert.equal(linkStat.stat.mode & 0x08000000, 0);
    const linkedFile = await unary('gateway', 'ReadFile', { ref: definitionResult.result.ref.id, filePath: '/app/link' }, 'gateway-definition');
    assert.equal(linkedFile.data.toString(), 'hello world');
    const customConfig = { os: 'linux', architecture: 'amd64',
      config: { Env: ['GREETING=hello'], Cmd: ['/app/hello'], Labels: { example: 'value' } },
      rootfs: { type: 'layers', diff_ids: [] } };
    await unary('gateway', 'Return', { result: { ref: definitionResult.result.ref,
      metadata: { 'containerimage.config': Buffer.from(JSON.stringify(customConfig)) } } }, 'gateway-definition');
    assert.equal((await definitionBuild).exporterResponse['image.name'], 'gateway-definition-check');
    const configured = await images.find('gateway-definition-check');
    assert.deepEqual(configured.config.config, customConfig.config);
    assert.equal(configured.config.rootfs.diff_ids.length, 1);

    if (process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST === '1') {
      contextEntries = [['busybox', await readFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox'), 0o755]];
      const executed = await unary('control', 'Solve', { ref: 'execute-definition', session: 'fixture-session',
        definition: Buffer.from(definitions.exec, 'base64'), exporters: [{ type: 'moby', attrs: { name: 'llb-exec-check' } }] });
      assert.match(executed.exporterResponse['containerimage.digest'], /^sha256:/);
      const output = join(root, 'llb-output');
      await prepareContainerRootfs(images, await images.find('llb-exec-check'), output);
      assert.equal(await readFile(join(output, 'result'), 'utf8'), 'executed\n');
      for (const path of ['etc/hosts', 'etc/hostname', 'etc/resolv.conf', 'proc', 'dev', 'sys']) {
        await assert.rejects(lstat(join(output, path)), { code: 'ENOENT' });
      }
      const secrets = await unary('control', 'Solve', { ref: 'secret-definition', session: 'fixture-session',
        definition: Buffer.from(definitions.secrets, 'base64'), exporters: [{ type: 'moby', attrs: { name: 'llb-secret-check' } }] });
      assert.match(secrets.exporterResponse['containerimage.digest'], /^sha256:/);
      const secretOutput = join(root, 'secret-output');
      await prepareContainerRootfs(images, await images.find('llb-secret-check'), secretOutput);
      assert.equal(await readFile(join(secretOutput, 'result'), 'utf8'), 'verified\n');
      await assert.rejects(lstat(join(secretOutput, 'run/secrets/key')), { code: 'ENOENT' });
      const mounted = await unary('control', 'Solve', { ref: 'mounted-definition', session: 'fixture-session',
        definition: Buffer.from(definitions.mounts, 'base64'), exporters: [{ type: 'moby', attrs: { name: 'llb-mount-check' } }] });
      assert.match(mounted.exporterResponse['containerimage.digest'], /^sha256:/);
      const mountOutput = join(root, 'mount-output');
      await prepareContainerRootfs(images, await images.find('llb-mount-check'), mountOutput);
      assert.equal(await readFile(join(mountOutput, 'result'), 'utf8'), 'verified\n');
      for (const path of ['input', 'tmp/data']) {await assert.rejects(lstat(join(mountOutput, path)), { code: 'ENOENT' });}
      contextEntries = [['hello.txt', 'hello buildkit\n']];
    }

    if (process.env.DOCKER_TYPESCRIPT_FRONTEND_BINARY) {
      const frontendRoot = join(root, 'frontend-root');
      await mkdir(frontendRoot);
      await copyFile(process.env.DOCKER_TYPESCRIPT_FRONTEND_BINARY, join(frontendRoot, 'run'));
      await saveFilesystemImage(images, { rootfsPath: frontendRoot, platform: { os: 'linux', architecture: nativeBuildArchitecture() },
        config: { Entrypoint: ['/run'], Labels: { 'moby.buildkit.frontend.network.none': 'true' } },
        tags: ['fixture-frontend:latest'], history: [], createdBy: 'frontend fixture' });
      const original = dockerfile;
      try {
        dockerfile = '# syntax=fixture-frontend:latest\nFROM scratch\nCOPY . /app/\n';
        const response = await unary('control', 'Solve', { ref: 'external-frontend', session: 'fixture-session',
          frontend: 'dockerfile.v0', frontendAttrs: { filename: 'Dockerfile' },
          exporters: [{ type: 'moby', attrs: { name: 'external-frontend-check' } }] });
        assert.match(response.exporterResponse['containerimage.digest'], /^sha256:/);
        const output = join(root, 'external-frontend-output');
        await prepareContainerRootfs(images, await images.find('external-frontend-check'), output);
        assert.equal(await readFile(join(output, 'app/hello.txt'), 'utf8'), 'hello buildkit\n');
        dockerfile = 'FROM scratch\nCOPY . /direct/\n';
        await unary('control', 'Solve', { ref: 'direct-frontend', session: 'fixture-session', frontend: 'gateway.v0',
          frontendAttrs: { source: 'fixture-frontend:latest', filename: 'Dockerfile' },
          exporters: [{ type: 'moby', attrs: { name: 'direct-frontend-check' } }] });
        const directOutput = join(root, 'direct-frontend-output');
        await prepareContainerRootfs(images, await images.find('direct-frontend-check'), directOutput);
        assert.equal(await readFile(join(directOutput, 'direct/hello.txt'), 'utf8'), 'hello buildkit\n');
        const other = nativeBuildArchitecture() === 'arm64' ? 'amd64' : 'arm64';
        await unary('control', 'Solve', { ref: 'multi-frontend', session: 'fixture-session', frontend: 'gateway.v0',
          frontendAttrs: { source: 'frontend-alias', 'context:frontend-alias': 'docker-image://fixture-frontend:latest',
            platform: 'linux/' + nativeBuildArchitecture() + ',linux/' + other },
          exporters: [{ type: 'moby', attrs: { name: 'multi-frontend-check' } }] });
        const multi = await images.find('multi-frontend-check');
        assert.ok(multi.indexDigest);
        assert.equal((await images.indexVariants(multi.indexDigest)).length, 2);
        await unary('control', 'Solve', { ref: 'unsupported-frontend-cap', session: 'fixture-session', frontend: 'gateway.v0',
          frontendAttrs: { source: 'fixture-frontend:latest', 'frontend.caps': 'moby.buildkit.frontend.missing' } }, '', '12');
      } finally {dockerfile = original;}
    }

    const pushed = unary('control', 'Solve', { ref: 'push-build', session: 'fixture-session',
      exporters: [
        { type: 'image', attrs: { name: registryHost + '/example:latest', push: 'true', 'push-by-digest': 'true' } },
        { type: 'image', attrs: { name: registryHost + '/example:normal', push: 'true' } },
      ] });
    const pushResult = await unary('gateway', 'Solve', { frontend: 'dockerfile.v0' }, 'push-build');
    assert.equal(uploads.length, 0);
    await unary('gateway', 'Return', { result: { ref: pushResult.result.ref } }, 'push-build');
    const pushResponse = await pushed;
    assert.ok(uploads.some(({ url }) => url === '/v2/example/manifests/'
      + encodeURIComponent(pushResponse.exporterResponse['containerimage.digest'])));
    assert.equal(uploads.at(-1).url, '/v2/example/manifests/normal');
    assert.equal(uploads.at(-1).digest, pushResponse.exporterResponse['containerimage.digest']);
  } finally {
    control?.destroy();
    await engine.close();
    await new Promise((resolve) => registry.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
