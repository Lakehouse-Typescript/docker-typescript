import assert from 'node:assert/strict';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bytesCodec, filePacketCodec, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';
import { receiveBuildkitFiles, sendBuildkitBytes, sendBuildkitFiles } from '../dist/daemon/buildkit-files.js';

test('BuildKit file sync receives files and completes the transfer', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-filesync-test-'));
  const server = createServer();
  server.on('stream', (stream, headers) => {
    assert.equal(headers['dir-name'], 'context');
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
    send({ stat: { path: 'app', mode: 0x80000000 | 0o755 } });
    send({ stat: { path: 'app/hello', mode: 0o755 } });
    send({});
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.type === 1) {
          send({ type: 2, id: packet.id, data: Buffer.from('hello') });
          send({ type: 2, id: packet.id });
        } else if (packet.type === 3) {
          send({ type: 3 });
          stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  try {
    await receiveBuildkitFiles(connection, 'context', root);
    assert.equal(await readFile(join(root, 'app/hello'), 'utf8'), 'hello');
    assert.equal((await stat(join(root, 'app/hello'))).mode & 0o777, 0o755);
  } finally {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('BuildKit file sync preserves links, empty files, modes and timestamps', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-filesync-links-'));
  const server = createServer();
  const timestamp = 1_700_000_000;
  server.on('stream', (stream, headers) => {
    assert.equal(headers['followpaths'], 'app%2Foriginal');
    assert.equal(headers['include-patterns'], '*.txt');
    assert.equal(headers['exclude-patterns'], 'tmp%2F*');
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
    const modTime = timestamp * 1e9;
    send({ stat: { path: 'app', mode: 0x80000000 | 0o750, modTime } });
    send({ stat: { path: 'app/original', mode: 0o640, modTime } });
    send({ stat: { path: 'app/hard', mode: 0o640, linkname: 'app/original' } });
    send({ stat: { path: 'app/link', mode: 0x08000000 | 0o777, linkname: 'original', modTime } });
    send({ stat: { path: 'app/empty', mode: 0o600, modTime } });
    send({});
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.type === 1) {
          if (packet.id === 1) {
            send({ type: 2, id: packet.id, data: Buffer.from('first ') });
            send({ type: 2, id: packet.id, data: Buffer.from('second') });
          }
          send({ type: 2, id: packet.id });
        } else if (packet.type === 3) {
          send({ type: 3 });
          stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  try {
    await receiveBuildkitFiles(connection, 'context', root, ['app/original'], undefined, {
      include: ['*.txt'], exclude: ['tmp/*'],
    });
    const directory = await stat(join(root, 'app'));
    const original = await stat(join(root, 'app/original'));
    assert.equal(directory.mode & 0o777, 0o750);
    assert.equal(original.mode & 0o777, 0o640);
    assert.equal(Math.round(directory.mtimeMs / 1000), timestamp);
    assert.equal(Math.round(original.mtimeMs / 1000), timestamp);
    assert.equal((await stat(join(root, 'app/hard'))).ino, original.ino);
    assert.equal(await readFile(join(root, 'app/hard'), 'utf8'), 'first second');
    assert.equal(await readlink(join(root, 'app/link')), 'original');
    assert.equal(Math.round((await lstat(join(root, 'app/link'))).mtimeMs / 1000), timestamp);
    assert.equal((await stat(join(root, 'app/empty'))).size, 0);
    assert.equal((await stat(join(root, 'app/empty'))).mode & 0o777, 0o600);
  } finally {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('BuildKit file exports send logical ownership', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-filesend-test-'));
  await writeFile(join(root, 'file'), 'data');
  const server = createServer();
  let received;
  server.on('stream', (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.stat) {received = packet.stat;}
        else if (!packet.type) {stream.write(grpcFrame(filePacketCodec.responseSerialize({ type: 3 })));}
        else if (packet.type === 3) {
          stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  try {
    await sendBuildkitFiles(connection, root, 0, undefined, new Map([['file', { uid: 1234, gid: 4321 }]]));
    assert.equal(received.uid, 1234);
    assert.equal(received.gid, 4321);
  } finally {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('BuildKit file exports preserve hard links across directories', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-filesend-links-'));
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, 'original'), 'shared content');
  await link(join(root, 'original'), join(root, 'nested/hard'));
  await symlink('../original', join(root, 'nested/symbolic'));
  const server = createServer();
  const entries = [];
  const contents = [];
  server.on('stream', (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const send = (packet) => stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));
    void (async () => {
      for await (const message of grpcMessages(stream)) {
        const packet = filePacketCodec.requestDeserialize(message);
        if (packet.stat) {entries.push(packet.stat);}
        else if (!packet.type) {send({ type: 1, id: 1 });}
        else if (packet.type === 2) {
          if (packet.data) {contents.push(packet.data);}
          else {send({ type: 3 });}
        } else if (packet.type === 3) {
          stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  try {
    await sendBuildkitFiles(connection, root, 0);
    assert.deepEqual(entries.map((entry) => entry.path), ['nested', 'nested/hard', 'nested/symbolic', 'original']);
    assert.equal(entries[1].linkname, undefined);
    assert.equal(entries[2].linkname, '../original');
    assert.equal(entries[3].linkname, 'nested/hard');
    assert.equal(entries[3].size, 0);
    assert.equal(Buffer.concat(contents).toString(), 'shared content');
  } finally {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('BuildKit byte exports frame large chunks and report exporter failures', { timeout: 10000 }, async () => {
  const server = createServer();
  const received = [];
  const sizes = [];
  server.on('stream', (stream, headers) => {
    assert.equal(headers['buildkit-attachable-exporter-id'], '7');
    assert.equal(headers['buildkit-exporter-multi-platform'], undefined);
    const failed = received.length > 0;
    const chunks = [];
    received.push(chunks);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    void (async () => {
      for await (const frame of grpcMessages(stream)) {
        const { data } = bytesCodec.requestDeserialize(frame);
        chunks.push(data);
        sizes.push(data.length);
      }
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': failed ? '13' : '0' }));
      stream.end();
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  try {
    const large = Buffer.alloc(3 * 1024 * 1024 + 17, 0x61);
    async function* source() {yield large; yield 'tail'; yield Buffer.alloc(0);}
    await sendBuildkitBytes(connection, source(), 7);
    assert.deepEqual(sizes, [3 * 1024 * 1024, 17, 4]);
    assert.deepEqual(Buffer.concat(received[0]), Buffer.concat([large, Buffer.from('tail')]));
    await assert.rejects(sendBuildkitBytes(connection, source(), 7), /Build output transfer failed \(gRPC 13\)/);
  } finally {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
