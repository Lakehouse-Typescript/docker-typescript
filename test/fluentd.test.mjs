import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeMultiStream, encode, ExtData } from '@msgpack/msgpack';
import { FluentTransport, encodeFluentMessage, parseFluentConfig } from '../dist/containers/fluentd.js';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { readLogBatch } from '../dist/containers/log-storage.js';

async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-fluent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { id: '123456789012abcdef', name: 'web', path: '/bin/sh', args: [], imageId: 'sha256:1234',
    imageReference: 'web:latest', createdAt: '2026-01-01T00:00:00Z', hostConfig: { LogConfig: config },
    stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}
function receiver(t, onMessage) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    void (async () => {
      for await (const message of decodeMultiStream(socket)) {await onMessage(message, socket);}
    })().catch(() => undefined);
  });
  t.after(() => {for (const socket of sockets) {socket.destroy();} server.close();});
  return server;
}
async function listen(server, ...args) {server.listen(...args); await once(server, 'listening');}

test('Fluentd validates options and encodes event time', () => {
  assert.equal(parseFluentConfig({}).port, 24224);
  assert.equal(parseFluentConfig({ 'fluentd-max-retries': '0' }).maxRetries, 13);
  assert.equal(parseFluentConfig({ 'fluentd-buffer-limit': '1k' }).bufferLimit, 1024);
  for (const options of [
    { 'fluentd-address': 'udp://localhost:123' }, { 'fluentd-address': 'tcp://localhost/path' },
    { 'fluentd-address': 'unix:///' }, { 'fluentd-async': 'yes' }, { 'fluentd-max-retries': '-1' },
    { 'fluentd-async-reconnect-interval': '20ms' }, { 'fluentd-read-timeout': '-1s' },
    { 'fluentd-buffer-limit': 'abc' }, { 'fluentd-write-timeout': 'forever' },
  ]) {assert.throws(() => parseLogConfig({ Type: 'fluentd', Config: options }), { statusCode: 400 });}
  const bytes = encodeFluentMessage('web', { log: 'hello' }, 1700000000123, true, 'chunk');
  assert.ok(bytes.includes(Buffer.from([0xd7, 0x00])));
});

test('Fluentd sends acknowledged messages and maintains the local cache', { timeout: 10000 }, async (t) => {
  const messages = [];
  const server = receiver(t, async (message, socket) => {
    messages.push(message);
    const ack = Buffer.from(encode({ ack: message[3].chunk }));
    socket.write(ack.subarray(0, 3));
    await new Promise((resolve) => setImmediate(resolve));
    socket.write(ack.subarray(3));
  });
  await listen(server, 0, '127.0.0.1');
  const config = { Type: 'fluentd', Config: { 'fluentd-address': 'tcp://127.0.0.1:' + server.address().port,
    'fluentd-request-ack': 'true', 'fluentd-sub-second-precision': 'true', 'fluentd-read-timeout': '2s',
    'fluentd-max-retries': '2', 'fluentd-retry-wait': '1ms' } };
  const container = await fixture(t, config);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config,
    { tag: 'web', team: 'core' }, 'default', { container });
  try {
    await write(writer.stdout, 'hello\n');
    await write(writer.stderr, 'problem\n');
    assert.equal(messages.length, 2);
    const [tag, time, record, options] = messages[0];
    assert.equal(tag, 'web');
    assert.ok(time instanceof ExtData);
    assert.equal(time.type, 0);
    assert.equal(time.data.length, 8);
    assert.equal(record.container_id, container.id);
    assert.equal(record.container_name, '/web');
    assert.equal(record.source, 'stdout');
    assert.equal(record.log, 'hello');
    assert.equal(record.team, 'core');
    assert.ok(options.chunk);
    assert.equal(messages[1][2].source, 'stderr');
  } finally {await writer.close();}
  assert.equal((await readLogBatch(container, [1]))[0].content.toString(), 'hello\n');
  assert.equal((await readLogBatch(container, [2]))[0].content.toString(), 'problem\n');
});

test('Fluentd retries invalid acknowledgments and reports failure', { timeout: 10000 }, async (t) => {
  let attempts = 0;
  const server = receiver(t, (message, socket) => {attempts++; socket.write(encode({ ack: 'wrong' }));});
  await listen(server, 0, '127.0.0.1');
  const container = await fixture(t, {});
  const transport = await FluentTransport.open({ 'fluentd-address': '127.0.0.1:' + server.address().port,
    'fluentd-request-ack': 'true', 'fluentd-max-retries': '2', 'fluentd-retry-wait': '1ms' }, container, {}, 'web');
  try {await assert.rejects(transport.send(1, Buffer.from('hello\n'), Date.now()), /Invalid Fluentd acknowledgment/);}
  finally {await transport.close();}
  assert.equal(attempts, 2);
});

test('Fluentd reconnects after an acknowledgment timeout or connection close', { timeout: 10000 }, async (t) => {
  for (const failure of ['timeout', 'close']) {
    let attempts = 0;
    const server = receiver(t, (message, socket) => {
      attempts += 1;
      if (attempts === 1) {if (failure === 'close') {socket.destroy();} return;}
      socket.write(encode({ ack: message[3].chunk }));
    });
    await listen(server, 0, '127.0.0.1');
    const container = await fixture(t, {});
    const transport = await FluentTransport.open({ 'fluentd-address': '127.0.0.1:' + server.address().port,
      'fluentd-request-ack': 'true', 'fluentd-read-timeout': '100ms',
      'fluentd-max-retries': '2', 'fluentd-retry-wait': '1ms' }, container, {}, 'web');
    try {await transport.send(1, Buffer.from('hello\n'), Date.now());}
    finally {await transport.close();}
    assert.equal(attempts, 2);
  }
});

test('Fluentd async delivery reconnects to a Unix socket and enforces its buffer', { timeout: 10000 }, async (t) => {
  const config = { Type: 'fluentd', Config: { 'fluentd-async': 'true', 'cache-disabled': 'true' } };
  const container = await fixture(t, config);
  const path = join(container.stdoutPath, '..', 'fluent.sock');
  const options = { 'fluentd-address': 'unix://' + path, 'fluentd-async': 'true',
    'fluentd-buffer-limit': '1', 'fluentd-max-retries': '20', 'fluentd-retry-wait': '10ms' };
  const transport = await FluentTransport.open(options, container, {}, 'web');
  let received;
  const delivered = new Promise((resolve) => {received = resolve;});
  const server = receiver(t, (message) => received(message));
  try {
    await transport.send(1, Buffer.from('first\n'), Date.now());
    await assert.rejects(transport.send(1, Buffer.from('second\n'), Date.now()), /buffer is full/);
    await listen(server, path);
    const message = await delivered;
    assert.equal(message[2].log, 'first');
    assert.deepEqual(message[3], {});
  } finally {await transport.close();}
});

test('Fluentd async close cancels pending retries', { timeout: 10000 }, async (t) => {
  const container = await fixture(t, {});
  const transport = await FluentTransport.open({ 'fluentd-address': 'unix://' + join(container.stdoutPath, '..', 'missing.sock'),
    'fluentd-async': 'true', 'fluentd-retry-wait': '10s' }, container, {}, 'web');
  await transport.send(1, Buffer.from('hello\n'), Date.now());
  await transport.close();
});
