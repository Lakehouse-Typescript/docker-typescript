import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import test from 'node:test';
import { acceptWebSocket } from '../dist/daemon/websocket.js';

class TestSocket extends EventEmitter {
  writes = [];
  ended = false;
  destroyed = false;
  paused = false;
  backpressure = false;
  write(bytes) {
    this.writes.push(Buffer.from(bytes));
    if (this.backpressure) {
      this.backpressure = false;
      setImmediate(() => this.emit('drain'));
      return false;
    }
    return true;
  }
  pause() {this.paused = true;}
  resume() {this.paused = false;}
  end() {this.ended = true;}
}

const headers = {
  upgrade: 'websocket', connection: 'keep-alive, Upgrade', 'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': 'binary',
};

function frame(opcode, data, fin = true) {
  const payload = Buffer.from(data);
  const size = payload.length;
  const header = Buffer.alloc(size < 126 ? 2 : size <= 0xffff ? 4 : 10);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 0x80 | (size < 126 ? size : size <= 0xffff ? 126 : 127);
  if (header.length === 4) {header.writeUInt16BE(size, 2);}
  if (header.length === 10) {header.writeBigUInt64BE(BigInt(size), 2);}
  const mask = Buffer.from([1, 2, 3, 4]);
  for (let index = 0; index < size; index++) {payload[index] ^= mask[index % 4];}
  return Buffer.concat([header, mask, payload]);
}

test('WebSocket upgrades, receives fragments and responds to control frames', async () => {
  const socket = new TestSocket();
  const initial = frame(2, 'hello ', false);
  const stream = acceptWebSocket({ headers }, socket, initial.subarray(0, 3));
  const received = [];
  stream.input.on('data', (bytes) => received.push(bytes));
  socket.emit('data', initial.subarray(3));
  socket.emit('data', frame(0, 'world'));
  socket.backpressure = true;
  socket.emit('data', frame(9, 'ping'));
  socket.emit('data', frame(10, 'pong'));
  assert.match(socket.writes[0].toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  assert.match(socket.writes[0].toString(), /Sec-WebSocket-Protocol: binary/);
  assert.equal(Buffer.concat(received).toString(), 'hello world');
  assert.deepEqual(socket.writes[1], Buffer.from([0x8a, 4, ...Buffer.from('ping')]));
  for (const size of [1, 126, 65536]) {
    const payload = Buffer.alloc(size, 65);
    socket.backpressure = true;
    await stream.write(payload);
    const output = socket.writes.at(-1);
    assert.equal(output[0], 0x82);
    assert.equal(output[1], size < 126 ? size : size <= 0xffff ? 126 : 127);
    assert.deepEqual(output.subarray(output.length - size), payload);
    socket.emit('data', frame(2, payload));
  }
  socket.emit('data', frame(8, Buffer.from([3, 232])));
  assert.equal(socket.ended, true);
  assert.deepEqual(socket.writes.at(-1), Buffer.from([0x88, 2, 3, 232]));
  const count = socket.writes.length;
  await stream.write(Buffer.from('late'));
  stream.close();
  assert.equal(socket.writes.length, count);
});

test('WebSocket validates upgrades and closes on invalid frames', () => {
  for (const overrides of [
    { upgrade: 'other' }, { connection: 'close' }, { 'sec-websocket-version': '12' },
    { 'sec-websocket-key': 'invalid' }, { 'sec-websocket-key': undefined },
  ]) {
    assert.throws(() => acceptWebSocket({ headers: { ...headers, ...overrides } }, new TestSocket(), Buffer.alloc(0)), { statusCode: 400 });
  }
  for (const bytes of [
    Buffer.from([0x82, 0]), Buffer.from([0xf2, 0x80, 0, 0, 0, 0]),
    frame(0, 'unexpected'), frame(9, 'fragmented', false), frame(9, Buffer.alloc(126)), frame(3, 'unknown'),
    Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 0x80, 0, 1]),
    Buffer.concat([frame(1, 'a', false), frame(2, 'b')]),
  ]) {
    const socket = new TestSocket();
    acceptWebSocket({ headers }, socket, bytes);
    assert.equal(socket.ended, true);
    assert.deepEqual(socket.writes.at(-1), Buffer.from([0x88, 2, 3, 234]));
  }
  const socket = new TestSocket();
  const stream = acceptWebSocket({ headers }, socket, Buffer.alloc(0));
  stream.close();
  assert.deepEqual(socket.writes.at(-1), Buffer.from([0x88, 2, 3, 232]));
  assert.equal(socket.ended, true);
});

test('WebSocket close and socket errors finish their streams', () => {
  const closedSocket = new TestSocket();
  const closed = acceptWebSocket({ headers }, closedSocket, Buffer.alloc(0));
  closedSocket.emit('close');
  assert.equal(closed.input.writableEnded, true);

  const erroredSocket = new TestSocket();
  const errored = acceptWebSocket({ headers }, erroredSocket, Buffer.alloc(0));
  erroredSocket.emit('error', new Error('socket failure'));
  assert.equal(errored.input.destroyed, true);
});

test('WebSocket resumes after input backpressure and accepts split extended headers', async () => {
  const socket = new TestSocket();
  const payload = Buffer.alloc(65536, 65);
  const bytes = frame(2, payload);
  const stream = acceptWebSocket({ headers }, socket, bytes.subarray(0, 8));
  const received = [];
  stream.input.on('data', (chunk) => received.push(chunk));
  socket.emit('data', bytes.subarray(8));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.paused, false);
  assert.equal(Buffer.concat(received).length, payload.length);
  stream.close();

  const destroyedSocket = new TestSocket();
  const destroyed = acceptWebSocket({ headers }, destroyedSocket, Buffer.alloc(0));
  destroyedSocket.destroyed = true;
  destroyed.close();
  assert.equal(destroyedSocket.ended, true);
  assert.equal(destroyedSocket.writes.length, 1);
});

test('WebSocket pauses the socket when its input stream applies backpressure', async () => {
  const socket = new TestSocket();
  const stream = acceptWebSocket({ headers }, socket, Buffer.alloc(0));
  socket.emit('data', frame(2, Buffer.alloc(256 * 1024, 65)));
  assert.equal(socket.paused, true);
  const received = [];
  stream.input.on('data', (chunk) => received.push(chunk));
  await once(stream.input, 'drain');
  assert.equal(socket.paused, false);
  assert.equal(Buffer.concat(received).length, 256 * 1024);
  stream.close();
});
