import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { BuildSessionManager } from '../dist/daemon/build-session.js';
import { bytesCodec, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';

const check = '/moby.sshforward.v1.SSH/CheckAgent';
const forward = '/moby.sshforward.v1.SSH/ForwardAgent';
const upload = '/moby.upload.v1.Upload/Pull';
const output = '/moby.filesync.v1.FileSend/DiffCopy';

async function fixture(t, handle) {
  const sessions = new BuildSessionManager();
  const engine = createHttpServer();
  const client = createHttp2Server();
  engine.on('upgrade', (req, socket, head) => {void sessions.acceptUpgrade(req, socket, head).catch(() => socket.destroy());});
  client.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    void Promise.resolve(handle(stream, headers)).catch(() => stream.destroy());
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  t.after(async () => {sessions.closeAll(); await new Promise((resolve) => engine.close(resolve));});
  const socket = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: engine.address().port, path: '/session', method: 'POST',
      headers: { connection: 'Upgrade', upgrade: 'h2c', 'x-docker-expose-session-uuid': 'session',
        'x-docker-expose-session-grpc-method': [check, forward, upload, output] } });
    req.once('upgrade', (_response, socket, head) => {if (head.length) {socket.unshift(head);} resolve(socket);});
    req.once('error', reject);
    req.end();
  });
  client.emit('connection', socket);
  return sessions;
}

function respond(stream, status = '0') {
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
}

test('Build session transfers uploads and archive output', { timeout: 5000 }, async (t) => {
  const received = [];
  const sessions = await fixture(t, async (stream, headers) => {
    if (headers[':path'] === upload) {
      assert.equal(headers.urlpath, '/a b');
      assert.equal(headers.urlhost, 'buildkit-session');
      for await (const _ of grpcMessages(stream)) {}
      respond(stream, headers.urlhost === 'buildkit-session' ? '0' : '13');
      stream.write(grpcFrame(bytesCodec.responseSerialize({ data: Buffer.from('first ') })));
      stream.end(grpcFrame(bytesCodec.responseSerialize({ data: Buffer.from('second') })));
    } else if (headers[':path'] === output) {
      assert.equal(headers['buildkit-attachable-exporter-id'], '7');
      respond(stream);
      for await (const message of grpcMessages(stream)) {received.push(bytesCodec.requestDeserialize(message).data);}
      stream.end();
    } else {throw new Error('Unexpected method');}
  });
  const chunks = [];
  for await (const chunk of sessions.receiveUpload('prefix:session', new URL('http://buildkit-session/a%20b'))) {chunks.push(chunk);}
  assert.equal(Buffer.concat(chunks).toString(), 'first second');
  await sessions.sendBytes('session', (async function* () {yield 'one'; yield Buffer.from('two');})(), 7);
  assert.equal(Buffer.concat(received).toString(), 'onetwo');
});

test('Build session forwards a local stream in both directions', { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ts-ssh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = await fixture(t, async (stream, headers) => {
    if (headers[':path'] === check) {
      for await (const _ of grpcMessages(stream)) {}
      respond(stream);
      stream.end(grpcFrame(Buffer.alloc(0)));
      return;
    }
    assert.equal(headers[':path'], forward);
    assert.equal(headers['buildkit.ssh.id'], 'default');
    respond(stream);
    for await (const message of grpcMessages(stream)) {
      const bytes = bytesCodec.requestDeserialize(message).data;
      const frame = grpcFrame(bytesCodec.responseSerialize({ data: bytes }));
      stream.write(frame.subarray(0, 3));
      await delay(10);
      stream.write(frame.subarray(3));
    }
    stream.end();
  });
  const socketPath = join(root, 'socket');
  const stop = await sessions.listenSshAgent('session', 'default', socketPath, { uid: 0, gid: 0, mode: 0o600 });
  assert.equal(typeof stop, 'function');
  try {
    await assert.rejects(sessions.listenSshAgent('session', 'default', socketPath, { uid: 0, gid: 0, mode: 0o600 }),
      { code: 'EADDRINUSE' });
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const received = new Promise((resolve, reject) => {
      const chunks = [];
      socket.on('data', (chunk) => {chunks.push(chunk); if (Buffer.concat(chunks).length >= 11) {resolve(Buffer.concat(chunks));}});
      socket.once('error', reject);
    });
    socket.write('local ');
    socket.write('stream');
    assert.equal((await received).toString(), 'local stream');
    socket.end();
    await once(socket, 'close');
  } finally {await stop();}
});
