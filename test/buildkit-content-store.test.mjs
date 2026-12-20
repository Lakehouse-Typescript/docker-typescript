import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:http2';
import { Readable } from 'node:stream';
import test from 'node:test';
import { contentCodecs, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';
import { SessionContentStore } from '../dist/daemon/buildkit-content-store.js';

test('Build content stores stream, verify and reuse blobs over gRPC', { timeout: 20000 }, async (t) => {
  const blobs = new Map();
  const requests = [];
  const server = createServer();
  const connections = new Set();
  server.on('session', (session) => {
    connections.add(session);
    session.once('close', () => connections.delete(session));
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const method = headers[':path'].split('/').at(-1);
    assert.equal(headers['buildkit-attachable-store-id'], 'fixture');
    requests.push(method);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '0' }, { waitForTrailers: true });
    let status = '0';
    stream.once('wantTrailers', () => {if (!stream.destroyed) {stream.sendTrailers({ 'grpc-status': status });}});
    void (async () => {
      const messages = [];
      for await (const message of grpcMessages(stream)) {messages.push(contentCodecs[method].requestDeserialize(message));}
      if (method === 'Info') {
        const digest = messages[0].digest;
        const bytes = blobs.get(digest);
        if (digest === 'bad-info-status') {status = '13';}
        else if (digest === 'bad-info-digest') {
          stream.write(grpcFrame(contentCodecs.Info.responseSerialize({ info: { digest: 'different', size: 1 } })));
        }
        else if (digest === 'bad-info-size') {
          stream.write(grpcFrame(contentCodecs.Info.responseSerialize({ info: { digest, size: -1 } })));
        }
        else if (!bytes) {status = '5';}
        else {stream.write(grpcFrame(contentCodecs.Info.responseSerialize({ info: { digest, size: bytes.length } })));}
      } else if (method === 'Read') {
        const digest = messages[0].digest;
        const bytes = blobs.get(digest);
        if (digest === 'read-failure') {status = '13';}
        else if (!bytes) {status = '5';}
        else {
          const offset = digest === 'bad-offset' ? 1 : 0;
          stream.write(grpcFrame(contentCodecs.Read.responseSerialize({ offset, data: bytes })));
        }
      } else if (method === 'Write') {
        const commit = messages.at(-1);
        assert.equal(commit.action, 2);
        const parts = messages.slice(0, -1);
        let offset = 0;
        for (const part of parts) {
          assert.equal(part.action, 1);
          assert.equal(part.offset ?? 0, offset);
          offset += part.data.length;
        }
        if (commit.expected === 'already-write') {
          status = '6';
        } else if (commit.expected === 'write-race') {
          blobs.set(commit.expected, Buffer.concat(parts.map((part) => part.data)));
          stream.write(grpcFrame(contentCodecs.Write.responseSerialize({ action: 2, offset, digest: 'different' })));
        } else if (commit.expected === 'bad-write') {
          stream.write(grpcFrame(contentCodecs.Write.responseSerialize({ action: 2, offset, digest: 'different' })));
        } else {
          blobs.set(commit.expected, Buffer.concat(parts.map((part) => part.data)));
          stream.write(grpcFrame(contentCodecs.Write.responseSerialize({ action: 2, offset, digest: commit.expected })));
        }
      }
      stream.end();
    })().catch(() => {if (!stream.destroyed) {stream.close();}});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  t.after(async () => {
    connection.destroy();
    for (const session of connections) {session.destroy();}
    await new Promise((resolve) => server.close(resolve));
  });
  const methods = new Set(['Info', 'Read', 'Write'].map((name) => ('/containerd.services.content.v1.Content/' + name).toLowerCase()));
  const controller = new AbortController();
  const store = new SessionContentStore(connection, methods, 'fixture', controller.signal);
  const data = Buffer.alloc(1024 * 1024 + 31, 'a');
  const digest = 'sha256:' + createHash('sha256').update(data).digest('hex');
  assert.equal(await store.info(digest), undefined);
  assert.equal(await store.write(digest, data.length, Readable.from([data])), false);
  assert.deepEqual(await store.info(digest), { digest, size: data.length });
  assert.equal(await store.write(digest, data.length, Readable.from([])), true);
  await assert.rejects(store.write(digest, data.length + 1, Readable.from([])), /size mismatch/);
  await assert.rejects(store.info('bad-info-status'), { statusCode: 502 });
  await assert.rejects(store.info('bad-info-digest'), { statusCode: 502 });
  await assert.rejects(store.info('bad-info-size'), { statusCode: 502 });
  const result = [];
  for await (const chunk of store.read(digest)) {result.push(chunk);}
  assert.deepEqual(Buffer.concat(result), data);
  await assert.rejects(async () => {for await (const _ of store.read('missing')) {}}, { statusCode: 404 });
  await assert.rejects(async () => {for await (const _ of store.read('read-failure')) {}}, { statusCode: 502 });
  blobs.set('bad-offset', Buffer.from('x'));
  await assert.rejects(async () => {for await (const _ of store.read('bad-offset')) {}}, /invalid offset/);
  await assert.rejects(store.write('sha256:missing', 2, Readable.from(['x'])), /size mismatch/);
  assert.equal(await store.write('already-write', 1, Readable.from(['x'])), true);
  assert.equal(await store.write('write-race', 1, Readable.from(['x'])), true);
  await assert.rejects(store.write('bad-write', 1, Readable.from(['x'])), /write failed/);
  assert.ok(requests.includes('Write'));
  const restricted = new SessionContentStore(connection, new Set(), 'fixture', controller.signal);
  await assert.rejects(restricted.info(digest), /does not provide content Info/);
  controller.abort(new Error('cancelled'));
  await assert.rejects(store.info(digest), /cancelled/);
});
