import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import test from 'node:test';
import { BuildSessionManager } from '../dist/daemon/build-session.js';
import { grpcFrame, grpcMessages, policyCodec } from '../dist/daemon/buildkit-codec.js';
import { SourcePolicyError } from '../dist/daemon/buildkit-source-policy.js';

const secret = '/moby.buildkit.secrets.v1.Secrets/GetSecret';
const auth = '/moby.filesync.v1.Auth/Credentials';
const policy = '/moby.buildkit.v1.sourcepolicy.policysession.PolicyVerifier/CheckPolicy';
const sshCheck = '/moby.sshforward.v1.SSH/CheckAgent';
const sshForward = '/moby.sshforward.v1.SSH/ForwardAgent';
const upload = '/moby.upload.v1.Upload/Pull';

async function openSession(methods, handle) {
  const sessions = new BuildSessionManager();
  const engine = createHttpServer();
  const client = createHttp2Server();
  engine.on('upgrade', (req, socket, head) => {
    void sessions.acceptUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  client.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    void (async () => {
      const messages = [];
      for await (const message of grpcMessages(stream)) {messages.push(message);}
      await handle(stream, headers, messages);
    })().catch(() => stream.destroy());
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  try {
    const socket = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: engine.address().port, path: '/session', method: 'POST',
        headers: { connection: 'Upgrade', upgrade: 'h2c', 'x-docker-expose-session-uuid': 'session',
          'x-docker-expose-session-grpc-method': methods },
      });
      req.once('upgrade', (_response, socket, head) => {if (head.length) {socket.unshift(head);} resolve(socket);});
      req.once('error', reject);
      req.end();
    });
    client.emit('connection', socket);
  } catch (error) {
    sessions.closeAll();
    await new Promise((resolve) => engine.close(resolve));
    throw error;
  }
  return {
    sessions,
    async close() {
      sessions.closeAll();
      await new Promise((resolve) => engine.close(resolve));
    },
  };
}

function respond(stream, { status = '0', message, body = Buffer.alloc(0), httpStatus = 200 } = {}) {
  stream.respond({ ':status': httpStatus, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.once('wantTrailers', () => stream.sendTrailers({
    ...(status === undefined ? {} : { 'grpc-status': status }),
    ...(message === undefined ? {} : { 'grpc-message': message }),
  }));
  stream.end(body);
}

test('Build session rejects invalid upgrades and releases waiting requests on close', async () => {
  const sessions = new BuildSessionManager();
  const request = (method, rawHeaders) => ({ method, rawHeaders });
  const socket = { destroyed: false };
  const headers = ['Upgrade', 'h2c', 'Connection', 'keep-alive, Upgrade',
    'X-Docker-Expose-Session-Uuid', 'session'];
  await assert.rejects(sessions.acceptUpgrade(request('GET', headers), socket, Buffer.alloc(0)), /requires POST/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', []), socket, Buffer.alloc(0)), /Upgrade: h2c/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', headers.slice(0, 2)), socket, Buffer.alloc(0)), /Connection: Upgrade/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', headers.slice(0, 4)), socket, Buffer.alloc(0)), /valid session UUID/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', [...headers.slice(0, 4), 'x-docker-expose-session-uuid', 'x'.repeat(513)]),
    socket, Buffer.alloc(0)), /valid session UUID/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', headers), { destroyed: true }, Buffer.alloc(0)), /connection is closed/);

  const waiting = sessions.receiveFiles('missing', 'context', '/unused', []);
  sessions.closeAll();
  await assert.rejects(waiting, /does not provide local files/);
  await assert.rejects(sessions.acceptUpgrade(request('POST', headers), socket, Buffer.alloc(0)), /service is closing/);
  assert.equal(await sessions.secretProvider('missing').getSecret('example'), undefined);
  assert.equal(await sessions.registryAuth('missing', 'example'), undefined);
  assert.equal(await sessions.listenSshAgent('missing', 'default', '/unused', { uid: 0, gid: 0, mode: 0o600 }), undefined);
  await assert.rejects(sessions.sendFiles('missing', '/unused', 1), /does not accept local output/);
  await assert.rejects(sessions.sendBytes('missing', (async function* () {})(), 1), /does not accept archive output/);
  assert.throws(() => sessions.contentStore('missing', 'store', new AbortController().signal), /does not provide a content store/);
  await assert.rejects(sessions.checkPolicy('missing', {}, new AbortController().signal), SourcePolicyError);
  await assert.rejects(async () => {for await (const _ of sessions.receiveUpload('missing', new URL('http://example/file'))) {}},
    /does not provide uploads/);
});

test('Build session reports gRPC status, framing and policy failures', { timeout: 15000 }, async () => {
  let mode = 'not-found';
  const fixture = await openSession([secret, auth, policy, sshCheck, sshForward, upload], (stream, headers) => {
    if (mode === 'not-found') {respond(stream, { status: '5' }); return;}
    if (mode === 'unimplemented') {respond(stream, { status: '12' }); return;}
    if (mode === 'denied') {respond(stream, { status: '7', message: 'Access%20denied' }); return;}
    if (mode === 'http') {respond(stream, { httpStatus: 503 }); return;}
    if (mode === 'invalid-frame') {respond(stream, { body: Buffer.from([1, 0, 0, 0, 0]) }); return;}
    if (mode === 'invalid-length') {respond(stream, { body: Buffer.from([0, 0, 0, 0, 4, 10]) }); return;}
    if (mode === 'invalid-varint') {respond(stream, { body: grpcFrame(Buffer.from([0x80])) }); return;}
    if (mode === 'truncated') {respond(stream, { body: grpcFrame(Buffer.from([10, 4, 1])) }); return;}
    if (mode === 'wire-type') {respond(stream, { body: grpcFrame(Buffer.from([0x0b])) }); return;}
    if (mode === 'missing-status') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      stream.end();
      return;
    }
    if (mode === 'policy') {
      assert.equal(headers[':path'], policy);
      respond(stream, { body: grpcFrame(policyCodec.responseSerialize({ decision: { action: 0 } })) });
      return;
    }
    respond(stream, { body: grpcFrame(Buffer.from([0x10, 0x01, 0x0a, 0x03, 0x61, 0x62, 0x63])) });
  });
  try {
    const { sessions } = fixture;
    assert.equal(await sessions.getSecret('prefix:session', 'id'), undefined);
    assert.equal(await sessions.registryAuth('session', 'registry'), undefined);
    assert.equal(await sessions.listenSshAgent('session', 'default', '/unused', { uid: 0, gid: 0, mode: 0o600 }), undefined);
    mode = 'unimplemented';
    assert.equal(await sessions.getSecret('session', 'id'), undefined);
    assert.equal(await sessions.registryAuth('session', 'registry'), undefined);
    mode = 'denied';
    await assert.rejects(sessions.getSecret('session', 'id'), /gRPC status 7/);
    await assert.rejects(sessions.registryAuth('session', 'registry'), /gRPC status 7/);
    // Clients refuse an agent that they were not asked to forward.
    assert.equal(await sessions.listenSshAgent('session', 'default', '/unused', { uid: 0, gid: 0, mode: 0o600 }), undefined);
    await assert.rejects(sessions.checkPolicy('session', {}, new AbortController().signal),
      (error) => error instanceof SourcePolicyError && error.status === 7 && error.message === 'Access denied');
    for (const [value, pattern] of [
      ['http', /HTTP status 503/], ['invalid-frame', /invalid gRPC frame/], ['invalid-length', /invalid gRPC message length/],
      ['invalid-varint', /invalid protobuf varint/], ['truncated', /truncated secret value/],
      ['wire-type', /unsupported protobuf field/], ['missing-status', /missing a valid gRPC status/],
    ]) {
      mode = value;
      await assert.rejects(sessions.getSecret('session', 'id'), pattern);
    }
    mode = 'ok';
    assert.equal((await sessions.secretProvider('session').getSecret('id')).toString(), 'abc');
    mode = 'policy';
    assert.equal((await sessions.checkPolicy('session', {}, new AbortController().signal)).decision.action, 0);
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(sessions.checkPolicy('session', {}, cancelled.signal), /cancelled/);
  } finally {
    await fixture.close();
  }
});

test('Build session rejects duplicate IDs and unavailable file methods', async () => {
  const fixture = await openSession([secret], (stream) => respond(stream));
  try {
    const duplicate = { method: 'POST', rawHeaders: ['Upgrade', 'h2c', 'Connection', 'Upgrade',
      'X-Docker-Expose-Session-Uuid', 'session'] };
    await assert.rejects(fixture.sessions.acceptUpgrade(duplicate, { destroyed: false }, Buffer.alloc(0)),
      { statusCode: 409 });
    await assert.rejects(fixture.sessions.receiveFiles('', 'context', '/unused', []), /does not provide local files/);
    await assert.rejects(fixture.sessions.receiveFiles('session', 'context', '/unused', []), /does not provide local files/);
  } finally {
    await fixture.close();
  }
});

test('Build session destroys failed upgrades and releases the reserved ID', async () => {
  const sessions = new BuildSessionManager();
  const request = { method: 'POST', rawHeaders: ['upgrade', 'h2c', 'connection', 'Upgrade',
    'x-docker-expose-session-uuid', 'retry'] };
  const unshiftFailure = { destroyed: false, write() {}, unshift() {throw new Error('head unavailable');},
    destroy() {this.destroyed = true;}, once() {} };
  await assert.rejects(sessions.acceptUpgrade(request, unshiftFailure, Buffer.from([1])), /head unavailable/);
  assert.equal(unshiftFailure.destroyed, true);
  const writeFailure = { destroyed: false, write() {throw new Error('write unavailable');},
    destroy() {this.destroyed = true;}, once() {} };
  await assert.rejects(sessions.acceptUpgrade(request, writeFailure, Buffer.alloc(0)), /write unavailable/);
  assert.equal(writeFailure.destroyed, true);
  sessions.closeAll();
});

test('Build session releases file requests after their session wait expires', async (t) => {
  const sessions = new BuildSessionManager();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = sessions.receiveFiles('late-session', 'context', '/unused', []);
  await t.mock.timers.tick(30_000);
  await assert.rejects(waiting, /does not provide local files/);
  sessions.closeAll();
});

test('Build session cancels gRPC requests after their timeout', { timeout: 5000 }, async (t) => {
  const fixture = await openSession([secret], async () => new Promise(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = fixture.sessions.getSecret('session', 'id');
    await t.mock.timers.tick(30_000);
    await assert.rejects(pending, /gRPC request timed out/);
  } finally {
    await fixture.close();
  }
});

test('Build session handles direct gRPC headers and caps response size', { timeout: 15000 }, async () => {
  let mode = 'direct-headers';
  const fixture = await openSession([secret, policy], (stream, headers) => {
    if (mode === 'direct-headers') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '7', 'grpc-message': 'bad%ZZ' });
      stream.end();
      return;
    }
    assert.equal(headers[':path'], secret);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
    stream.end(Buffer.alloc(4 * 1024 * 1024 + 6));
  });
  try {
    await assert.rejects(fixture.sessions.checkPolicy('session', {}, new AbortController().signal),
      (error) => error instanceof SourcePolicyError && error.status === 7 && error.message === 'bad%ZZ');
    mode = 'oversize';
    await assert.rejects(fixture.sessions.getSecret('session', 'id'), /exceeds the 4 MiB limit/);
  } finally {
    await fixture.close();
  }
});

test('Build uploads reject aborted requests and nonzero gRPC statuses', { timeout: 5000 }, async (t) => {
  const fixture = await openSession([upload], (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '13' });
    stream.end();
  });
  try {
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(async () => {
      for await (const _ of fixture.sessions.receiveUpload('session', new URL('http://example/file'), cancelled.signal)) {}
    }, /Build upload cancelled/);
    await assert.rejects(async () => {
      for await (const _ of fixture.sessions.receiveUpload('session', new URL('http://example/file'))) {}
    }, /Build upload failed \(gRPC 13\)/);
  } finally {
    await fixture.close();
  }
});

test('Build session decodes supported protobuf wire types and truncation errors', { timeout: 10000 }, async () => {
  let body = Buffer.concat([
    Buffer.from([0x10, 0x01, 0x19, 1, 2, 3, 4, 5, 6, 7, 8, 0x12, 0x02, 0x61, 0x62,
      0x25, 1, 2, 3, 4, 0x0a, 0x03, 0x61, 0x62, 0x63]),
  ]);
  const fixture = await openSession([secret], async (stream) => {
    for await (const _ of grpcMessages(stream)) {}
    respond(stream, { body: grpcFrame(body) });
  });
  try {
    assert.equal((await fixture.sessions.getSecret('session', 'x'.repeat(300))).toString(), 'abc');
    body = Buffer.from([0x19, 1, 2]);
    await assert.rejects(fixture.sessions.getSecret('session', 'id'), /truncated protobuf message/);
    body = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7f]);
    await assert.rejects(fixture.sessions.getSecret('session', 'id'), /exceeds the safe integer range/);
    await assert.rejects(fixture.sessions.getSecret('session', 'x'.repeat(4 * 1024 * 1024)), /exceeds the 4 MiB limit/);
  } finally {
    await fixture.close();
  }
});

test('BuildKit gRPC framing rejects unsupported compression and truncated frames', async () => {
  const collect = async (chunks) => {
    const output = [];
    for await (const message of grpcMessages(chunks)) {output.push(message);}
    return output;
  };
  async function* invalidFlag() {yield Buffer.from([1, 0, 0, 0, 0]);}
  async function* incomplete() {yield Buffer.from([0, 0, 0]);}
  async function* oversized() {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(4 * 1024 * 1024 + 1, 1);
    yield header;
  }
  await assert.rejects(collect(invalidFlag()), /Invalid BuildKit gRPC frame/);
  await assert.rejects(collect(incomplete()), /Incomplete BuildKit gRPC frame/);
  await assert.rejects(collect(oversized()), /Invalid BuildKit gRPC frame/);
});

test('BuildKit gRPC preserves coalesced and fragmented messages at every split', async () => {
  const messages = [Buffer.alloc(0), Buffer.from([0, 255, 127]), Buffer.from('hello'), Buffer.alloc(0)];
  const input = Buffer.concat(messages.map(grpcFrame));
  for (let split = 0; split <= input.length; split++) {
    const chunks = [input.subarray(0, split), Buffer.alloc(0), input.subarray(split)];
    assert.deepEqual(await Array.fromAsync(grpcMessages(chunks)), messages, 'split ' + split);
  }
  const parts = [...input].map((byte) => Buffer.from([byte]));
  assert.deepEqual(await Array.fromAsync(grpcMessages(parts)), messages);
  await assert.rejects(Array.fromAsync(grpcMessages([input.subarray(0, 12)])), /Incomplete BuildKit gRPC frame/);
});

test('BuildKit gRPC accepts a fragmented 4 MiB payload and a following frame', async () => {
  const payload = Buffer.alloc(4 * 1024 * 1024, 'abcde');
  const input = Buffer.concat([grpcFrame(payload), grpcFrame(Buffer.from('next'))]);
  async function* chunks() {
    for (let offset = 0; offset < input.length; offset += 16384) {
      yield input.subarray(offset, offset + 16384);
    }
  }
  const output = await Array.fromAsync(grpcMessages(chunks()));
  input.fill(0);
  assert.deepEqual(output, [payload, Buffer.from('next')]);
});
