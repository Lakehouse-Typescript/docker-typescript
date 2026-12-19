import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { driverLogPath } from '../dist/containers/log-format.js';
import { listLogSegments, readLogBatch } from '../dist/containers/log-storage.js';
import { ContainerLogWriter, subscribeLiveLogs } from '../dist/containers/log-writer.js';

const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-syslog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}
function config(address, options = {}) {
  return { Type: 'syslog', Config: { 'syslog-address': address, ...options } };
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
function receiveBytes(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('connection', (socket) => {
      const chunks = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
  });
}

test('Syslog validates addresses, facilities, formats and cache options', () => {
  const parsed = parseLogConfig(config('udp://[::1]', { 'syslog-facility': 'local7', 'cache-max-size': '1k' }));
  assert.equal(parsed.storageType, 'local');
  assert.equal(parsed.maxSize, 1000);
  assert.equal(parsed.maxFiles, 5);
  assert.equal(parsed.compress, true);
  assert.equal(parseLogConfig(config('tcp://localhost:514', { 'cache-disabled': 'true' })).storageType, undefined);
  for (const options of [
    { 'syslog-address': 'http://localhost' }, { 'syslog-address': 'udp://' },
    { 'syslog-facility': '24' }, { 'syslog-format': 'json' },
    { 'cache-disabled': 'yes' }, { 'cache-max-file': '1' }, { 'max-size': '1k' },
  ]) {assert.throws(() => parseLogConfig({ Type: 'syslog', Config: options }), { statusCode: 400 });}
});

test('UDP syslog sends severity and tag and retains a rotating local cache', { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  const server = createSocket('udp4');
  server.bind(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const received = [];
  const messages = new Promise((resolve) => server.on('message', (message) => {
    received.push(message.toString());
    if (received.length === 2) {resolve();}
  }));
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    config('udp://127.0.0.1:' + server.address().port, {
      'syslog-facility': 'local0', 'syslog-format': 'rfc3164', 'cache-max-size': '3',
    }), { tag: 'web' });
  await write(writer.stdout, 'hello\n');
  await write(writer.stderr, 'failure\n');
  await messages;
  await writer.close();
  assert.match(received[0], new RegExp('^<134>[A-Z][a-z]{2} .+ ' + hostname().replaceAll('.', '\\.') + ' web\\[\\d+\\]: hello$'));
  assert.match(received[1], /^<131>.* web\[\d+\]: failure$/);
  assert.deepEqual((await readLogBatch(paths, [1, 2])).map((entry) => entry.content.toString()), ['hello\n', 'failure\n']);
  const segments = await listLogSegments(paths);
  assert.equal(segments.length, 2);
  assert.ok((await readFile(driverLogPath(segments[1], 'local'))).length > 0);
});

test('TCP syslog without cache supports live attachment', { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  const server = createServer();
  const received = receiveBytes(server);
  const port = await listen(server);
  t.after(() => server.close());
  const live = [];
  const unsubscribe = subscribeLiveLogs(paths.stdoutPath, async (stream, data) => live.push([stream, data.toString()]));
  t.after(unsubscribe);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    config('tcp://127.0.0.1:' + port, { 'cache-disabled': 'true', 'syslog-format': 'rfc5424micro' }), {}, 'container');
  await write(writer.stderr, 'oops\n');
  await writer.close();
  const message = (await received).toString();
  assert.match(message, /^<27>1 \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z \S+ container \d+ container - oops\n$/);
  assert.deepEqual(live, [[2, 'oops\n']]);
  await assert.rejects(readFile(paths.stdoutPath), { code: 'ENOENT' });
});

test('TLS syslog uses octet-counted RFC 5424 framing', { timeout: 15000 }, async (t) => {
  const paths = await fixture(t);
  const key = join(paths.root, 'key.pem');
  const cert = join(paths.root, 'cert.pem');
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1']);
  const server = createTlsServer({ key: await readFile(key), cert: await readFile(cert) });
  const received = new Promise((resolve, reject) => {
    server.once('tlsClientError', reject);
    server.once('secureConnection', (socket) => {
      socket.once('data', resolve);
      socket.once('error', reject);
    });
  });
  const port = await listen(server);
  t.after(() => server.close());
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    config('tcp+tls://127.0.0.1:' + port, {
      'syslog-format': 'rfc5424', 'syslog-tls-ca-cert': cert, 'cache-disabled': 'true',
    }), { tag: 'app' });
  await write(writer.stdout, 'héllo\n');
  await writer.close();
  const message = await received;
  const space = message.indexOf(0x20);
  assert.equal(Number(message.subarray(0, space).toString()), message.length - space - 1);
  assert.match(message.subarray(space + 1).toString(), /^<30>1 .* app \d+ app - héllo$/);
});

test('Unix datagram syslog sends messages through a local socket', { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  const socketPath = join(paths.root, 'syslog.sock');
  const script = [
    'import socket,sys,base64',
    's=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)',
    's.bind(sys.argv[1])',
    'print("ready",flush=True)',
    'print(base64.b64encode(s.recv(65536)).decode(),flush=True)',
  ].join('\n');
  const child = spawn('python3', ['-c', script, socketPath]);
  t.after(() => child.kill());
  let output = '';
  let ready;
  const started = new Promise((resolve) => {ready = resolve;});
  const received = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('ready\n')) {ready();}
      const lines = output.trim().split('\n');
      if (lines.length >= 2) {resolve(Buffer.from(lines[1], 'base64').toString());}
    });
    child.on('error', reject);
  });
  await started;
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    config('unixgram://' + socketPath, { 'cache-disabled': 'true' }), { tag: 'app' });
  await write(writer.stdout, 'unix\n');
  assert.match(await received, /^<30>[A-Z][a-z]{2} .* app\[\d+\]: unix$/);
  await writer.close();
});

test('TCP syslog reconnects after the receiver closes its connection', { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  const server = createServer();
  const connections = [];
  const messages = [];
  let first, second;
  const firstMessage = new Promise((resolve) => {first = resolve;});
  const secondMessage = new Promise((resolve) => {second = resolve;});
  server.on('connection', (socket) => {
    connections.push(socket);
    socket.on('data', (data) => {
      messages.push(data.toString());
      if (messages.length === 1) {first();}
      if (messages.length === 2) {second();}
    });
  });
  const port = await listen(server);
  t.after(() => {for (const socket of connections) {socket.destroy();} server.close();});
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    config('tcp://127.0.0.1:' + port, { 'cache-disabled': 'true' }));
  await write(writer.stdout, 'first\n');
  await firstMessage;
  const ended = once(connections[0], 'close');
  connections[0].end();
  await ended;
  await new Promise((resolve) => setTimeout(resolve, 50));
  await write(writer.stdout, 'second\n');
  await secondMessage;
  await writer.close();
  assert.equal(connections.length, 2);
  assert.match(messages[1], /second\n$/);
});
