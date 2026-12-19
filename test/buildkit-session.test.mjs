import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { BuildSessionManager } from '../dist/daemon/build-session.js';
import { credentialsCodec, filePacketCodec, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';

test('File sync waits for the session upgrade and supports cancellation', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'build-session-wait-'));
  const sessions = new BuildSessionManager();
  const engine = createHttpServer();
  const client = createHttp2Server();
  engine.on('upgrade', (req, socket, head) => {void sessions.acceptUpgrade(req, socket, head).catch(() => socket.destroy());});
  client.on('stream', (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
    send({ stat: { path: 'hello', mode: 0o644 } });
    send({});
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.type === 1) {send({ type: 2, id: packet.id, data: Buffer.from('hello') }); send({ type: 2, id: packet.id });}
        if (packet.type === 3) {send({ type: 3 }); stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' })); stream.end();}
      }
    })().catch(() => stream.destroy());
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  try {
    const transfer = sessions.receiveFiles('prefix:late', 'context', root, []);
    const cancelled = new AbortController();
    const waiting = sessions.receiveFiles('missing', 'context', root, [], cancelled.signal);
    cancelled.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.equal(await Promise.race([transfer.then(() => 'finished'), delay(20, 'waiting')]), 'waiting');
    const socket = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: engine.address().port, path: '/session', method: 'POST',
        headers: { connection: 'Upgrade', upgrade: 'h2c', 'x-docker-expose-session-uuid': 'late',
          'x-docker-expose-session-grpc-method': '/moby.filesync.v1.FileSync/DiffCopy' } });
      req.once('upgrade', (_response, socket, head) => {if (head.length) {socket.unshift(head);} resolve(socket);});
      req.once('error', reject);
      req.end();
    });
    client.emit('connection', socket);
    await transfer;
    assert.equal(await readFile(join(root, 'hello'), 'utf8'), 'hello');
  } finally {
    sessions.closeAll();
    await new Promise((resolve) => engine.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('BuildKit session resolves registry credentials without retaining them', { timeout: 5000 }, async () => {
  const sessions = new BuildSessionManager();
  const engine = createHttpServer();
  const client = createHttp2Server();
  const hosts = [];
  engine.on('upgrade', (req, socket, head) => {
    void sessions.acceptUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  client.on('stream', (stream, headers) => {
    assert.equal(headers[':path'], '/moby.filesync.v1.Auth/Credentials');
    void (async () => {
      const messages = [];
      for await (const message of grpcMessages(stream)) {messages.push(credentialsCodec.requestDeserialize(message));}
      const host = messages[0].host;
      hosts.push(host);
      const credentials = host === 'registry.example' ? { username: 'user', secret: 'password' }
        : host === 'token.example' ? { secret: 'token' } : {};
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.write(grpcFrame(credentialsCodec.responseSerialize(credentials)));
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end();
    })().catch(() => stream.destroy());
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  try {
    const socket = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: engine.address().port, path: '/session', method: 'POST',
        headers: { connection: 'Upgrade', upgrade: 'h2c', 'x-docker-expose-session-uuid': 'session',
          'x-docker-expose-session-grpc-method': '/moby.filesync.v1.Auth/Credentials' } });
      req.once('upgrade', (_response, socket, head) => {if (head.length) {socket.unshift(head);} resolve(socket);});
      req.once('error', reject);
      req.end();
    });
    client.emit('connection', socket);
    assert.deepEqual(await sessions.registryAuth('session', 'registry.example'), { username: 'user', password: 'password' });
    assert.deepEqual(await sessions.registryAuth('session', 'token.example'), { identityToken: 'token' });
    assert.equal(await sessions.registryAuth('session', 'public.example'), undefined);
    assert.deepEqual(hosts, ['registry.example', 'token.example', 'public.example']);
  } finally {
    sessions.closeAll();
    await new Promise((resolve) => engine.close(resolve));
  }
});
