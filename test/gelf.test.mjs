import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync, inflateSync } from 'node:zlib';
import { GelfTransport, gelfDatagrams, parseGelfConfig } from '../dist/containers/gelf.js';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { PluginEngine } from '../dist/plugins/engine.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { subscribeLiveOutput } from '../dist/containers/live-output.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-gelf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const container = { id: '123456789012abcdef', name: 'web', path: '/bin/sh', args: ['-c', 'echo hello'],
    imageId: 'sha256:1234', imageReference: 'web:latest', createdAt: '2026-01-01T00:00:00Z',
    hostConfig: { LogConfig: config }, stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
  return container;
}
function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}
function receiveDatagram(socket) {
  return new Promise((resolve) => {
    const chunks = new Map();
    let total;
    socket.on('message', (message) => {
      if (message[0] !== 0x1e || message[1] !== 0x0f) {resolve(message); return;}
      total = message[11];
      chunks.set(message[10], message.subarray(12));
      if (chunks.size === total) {
        resolve(Buffer.concat(Array.from({ length: total }, (_, index) => chunks.get(index))));
      }
    });
  });
}

test('GELF validates addresses, transport options and chunk limits', () => {
  assert.equal(parseGelfConfig({ 'gelf-address': 'udp://[::1]:12201' }).host, '::1');
  for (const options of [
    {}, { 'gelf-address': 'udp://localhost' }, { 'gelf-address': 'http://localhost:1' },
    { 'gelf-address': 'not a URL' },
    { 'gelf-address': 'tcp://localhost:1', 'gelf-compression-type': 'gzip' },
    { 'gelf-address': 'udp://localhost:1', 'gelf-tcp-max-reconnect': '2' },
    { 'gelf-address': 'tcp://localhost:1', 'gelf-tcp-max-reconnect': 'many' },
    { 'gelf-address': 'udp://localhost:1', 'gelf-compression-level': '10' },
    { 'gelf-address': 'udp://localhost:1', 'gelf-compression-type': 'unknown' },
  ]) {assert.throws(() => parseLogConfig({ Type: 'gelf', Config: options }), { statusCode: 400 });}
  assert.equal(gelfDatagrams(Buffer.alloc(1420)).length, 1);
  assert.equal(gelfDatagrams(Buffer.alloc(1421)).length, 2);
  assert.throws(() => gelfDatagrams(Buffer.alloc(128 * 1408 + 1)));
});

for (const compression of ['gzip', 'zlib', 'none']) {
  test('GELF UDP sends ' + compression + ' messages and caches logs', { timeout: 10000 }, async (t) => {
    const socket = createSocket('udp4');
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    t.after(() => socket.close());
    const received = receiveDatagram(socket);
    const config = { Type: 'gelf', Config: { 'gelf-address': 'udp://127.0.0.1:' + socket.address().port,
      'gelf-compression-type': compression } };
    const container = await fixture(t, config);
    const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config,
      { tag: 'web', team: 'core' }, '123456789012', { container });
    const text = randomBytes(5000).toString('base64');
    await write(writer.stderr, text + '\n');
    const bytes = await received;
    const message = JSON.parse((compression === 'gzip' ? gunzipSync(bytes) : compression === 'zlib' ? inflateSync(bytes) : bytes).toString());
    assert.equal(message.version, '1.1');
    assert.equal(message.short_message, text);
    assert.equal(message.level, 3);
    assert.equal(message._container_id, container.id);
    assert.equal(message._tag, 'web');
    assert.equal(message._team, 'core');
    await writer.close();
    assert.equal((await readLogBatch(container, [2]))[0].content.toString(), text + '\n');
  });
}

test('GELF UDP propagates datagram send errors', { timeout: 10000 }, async (t) => {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => socket.close());
  const config = { 'gelf-address': 'udp://127.0.0.1:' + socket.address().port };
  const container = await fixture(t, { Type: 'gelf', Config: config });
  const transport = await GelfTransport.open(config, container, {}, 'tag');
  const datagram = transport.datagram;
  datagram.send = (_message, callback) => callback(new Error('datagram rejected'));
  await assert.rejects(transport.send(1, Buffer.from('hello'), Date.now()), /datagram rejected/);
  transport.close();
});

test('GELF UDP closes its socket when connection setup fails', async (t) => {
  const originalCreateSocket = dgram.createSocket;
  const sockets = [];
  dgram.createSocket = () => {
    const socket = new EventEmitter();
    socket.connect = () => queueMicrotask(() => socket.emit('error', new Error('UDP setup failed')));
    socket.close = () => {socket.closed = true;};
    sockets.push(socket);
    return socket;
  };
  syncBuiltinESMExports();
  t.after(() => {dgram.createSocket = originalCreateSocket; syncBuiltinESMExports();});
  const config = { 'gelf-address': 'udp://127.0.0.1:12201' };
  const container = await fixture(t, { Type: 'gelf', Config: config });
  await assert.rejects(GelfTransport.open(config, container, {}, 'tag'), /UDP setup failed/);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, true);
});

test('GELF TCP uses null framing and supports live attachment without cache', { timeout: 10000 }, async (t) => {
  const server = createServer();
  const received = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('connection', (socket) => {
      let pending = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf(0);
        if (end >= 0) {resolve(JSON.parse(pending.subarray(0, end).toString()));}
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const config = { Type: 'gelf', Config: { 'gelf-address': 'tcp://127.0.0.1:' + server.address().port, 'cache-disabled': 'true' } };
  const container = await fixture(t, config);
  const live = [];
  const unsubscribe = subscribeLiveOutput(container.stdoutPath, async (stream, data) => live.push([stream, data.toString()]));
  t.after(unsubscribe);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, {}, 'short', { container });
  await write(writer.stdout, 'hello\n');
  const message = await received;
  await writer.close();
  assert.equal(message.short_message, 'hello');
  assert.equal(message.level, 6);
  assert.equal(message._tag, 'short');
  assert.deepEqual(live, [[1, 'hello\n']]);
});

test('GELF TCP handles failed connections, empty lines and closed transports', { timeout: 10000 }, async (t) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const config = { 'gelf-address': 'tcp://127.0.0.1:' + port, 'gelf-tcp-max-reconnect': '0' };
  const container = await fixture(t, { Type: 'gelf', Config: config });
  await assert.rejects(GelfTransport.open(config, container, {}, 'tag'), { code: 'ECONNREFUSED' });

  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const transport = await GelfTransport.open({ ...config, 'gelf-address': 'tcp://127.0.0.1:' + server.address().port },
    container, {}, 'tag');
  await transport.send(1, Buffer.from('\n'), 0);
  transport.socket.write = (_message, callback) => callback(new Error('TCP write rejected'));
  await assert.rejects(transport.send(1, Buffer.from('write error'), Date.now()), /TCP write rejected/);
  transport.close();
  await assert.rejects(transport.send(1, Buffer.from('closed'), 0), /GELF connection closed/);
});

test('GELF TCP close cancels a pending reconnect', { timeout: 10000 }, async (t) => {
  const server = createServer();
  let accepted;
  const connection = new Promise((resolve) => {accepted = resolve;});
  server.once('connection', (socket) => {socket.destroy(); accepted();});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const config = { 'gelf-address': 'tcp://127.0.0.1:' + server.address().port,
    'gelf-tcp-max-reconnect': '1', 'gelf-tcp-reconnect-delay': '1' };
  const transport = await GelfTransport.open(config, await fixture(t, { Type: 'gelf', Config: config }), {}, 'tag');
  await connection;
  await once(transport.socket, 'close');
  const pending = transport.send(1, Buffer.from('retry'), 0);
  await new Promise((resolve) => setTimeout(resolve, 25));
  transport.close();
  await assert.rejects(pending, /GELF connection closed/);
});

test('GELF TCP reconnects after the receiver closes', { timeout: 10000 }, async (t) => {
  const server = createServer();
  const sockets = [];
  const messages = [];
  let first, second;
  const firstMessage = new Promise((resolve) => {first = resolve;});
  const secondMessage = new Promise((resolve) => {second = resolve;});
  server.on('connection', (socket) => {
    sockets.push(socket);
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf(0);
      if (end < 0) {return;}
      messages.push(JSON.parse(pending.subarray(0, end).toString()));
      if (messages.length === 1) {first();}
      if (messages.length === 2) {second();}
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {for (const socket of sockets) {socket.destroy();} server.close();});
  const config = { Type: 'gelf', Config: { 'gelf-address': 'tcp://127.0.0.1:' + server.address().port,
    'gelf-tcp-reconnect-delay': '0' } };
  const container = await fixture(t, config);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, {}, 'web', { container });
  await write(writer.stdout, 'first\n');
  await firstMessage;
  const closed = once(sockets[0], 'close');
  sockets[0].end();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 30));
  await write(writer.stdout, 'second\n');
  await secondMessage;
  await writer.close();
  assert.equal(sockets.length, 2);
  assert.equal(messages[1].short_message, 'second');
});

test('Engine information lists the available logging drivers', () => {
  const info = PluginEngine.prototype.info.call({ records: new Map() });
  assert.deepEqual(info.Log, ['awslogs', 'fluentd', 'gcplogs', 'gelf', 'journald', 'json-file', 'local', 'splunk', 'syslog']);
});
