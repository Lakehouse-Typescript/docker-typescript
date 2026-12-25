import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { encodePluginLog } from '../dist/containers/log-format.js';
import { containerLogConfig, mergeLogConfig, parseLogConfig } from '../dist/containers/log-config.js';
import { readPluginLogs, pluginCanRead, LogPluginTransport } from '../dist/containers/log-plugin.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { joinLiveOutput, subscribeLiveOutput } from '../dist/containers/live-output.js';
import { callPluginSocket } from '../dist/plugins/client.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}

async function fixture(t, readLogs) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-plugin-'));
  const directory = join(root, 'fifo');
  const socketPath = join(root, 'plugin.sock');
  await mkdir(directory);
  const records = [];
  const events = new EventEmitter();
  const waitForRecords = async (count) => {while (records.length < count) {await once(events, 'record');}};
  const calls = [];
  const readers = new Map();
  let notify;
  const received = new Promise((resolve) => {notify = resolve;});
  let closeFollow;
  const followClosed = new Promise((resolve) => {closeFollow = resolve;});
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {chunks.push(chunk);}
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    calls.push([request.url, body]);
    if (request.url === '/LogDriver.Capabilities') {
      response.end(JSON.stringify({ Cap: { ReadLogs: readLogs } }));
    } else if (request.url === '/LogDriver.StartLogging') {
      const path = join(directory, body.File.split('/').at(-1));
      const reader = createReadStream(path);
      let pending = Buffer.alloc(0);
      reader.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const size = pending.readUInt32BE(0);
          if (pending.length < size + 4) {break;}
          records.push(Buffer.from(pending.subarray(0, size + 4)));
          pending = pending.subarray(size + 4);
          notify();
          events.emit('record');
        }
      });
      readers.set(body.File, reader);
      response.end('{}');
    } else if (request.url === '/LogDriver.StopLogging') {
      readers.get(body.File)?.destroy();
      readers.delete(body.File);
      response.end('{}');
    } else if (request.url === '/LogDriver.ReadLogs') {
      if (body.ReadConfig.Follow) {
        response.write(Buffer.concat(records));
        response.once('close', closeFollow);
      } else {response.end(Buffer.concat(records));}
    } else {response.writeHead(404).end();}
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(async () => {
    for (const reader of readers.values()) {reader.destroy();}
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const client = {
    canonicalName: () => 'example:latest',
    socketPathForCapability: () => socketPath,
    loggingDirectoryForCapability: () => directory,
    callForCapability: (_name, _capability, method, body) => callPluginSocket(socketPath, method, body),
  };
  const config = { Type: 'example:latest', Config: { destination: 'somewhere' } };
  const container = {
    id: '123456789012abcdef', name: 'sample', path: '/bin/sh', args: ['-c', 'echo hello'],
    imageId: 'sha256:1234', imageReference: 'example:latest', createdAt: '2026-01-01T00:00:00Z',
    config: { Env: ['APP=web'], Labels: { team: 'core' } }, hostConfig: { LogConfig: config },
    stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log'),
  };
  return { client, container, config, calls, records, received, directory, waitForRecords, followClosed };
}

test('Logging plugin options preserve driver names and cache settings', () => {
  assert.throws(() => parseLogConfig({ Type: 'example' }), { statusCode: 400 });
  const config = parseLogConfig({ Type: 'example', Config: { destination: 'x', 'cache-max-size': '2k' } }, true);
  assert.equal(config.type, 'plugin');
  assert.equal(config.driverName, 'example');
  assert.equal(config.maxSize, 2000);
  assert.equal(mergeLogConfig({ Config: { destination: 'y' } }, { Type: 'example' }, true).driverName, 'example');
  assert.equal(containerLogConfig({ hostConfig: { LogConfig: { Type: 'example' } }, logPluginRead: true }).storageType, undefined);
});

test('Plugin receives framed logs and supplies native reads without a cache', { timeout: 10000 }, async (t) => {
  const { client, container, config, calls, records, received, directory, waitForRecords } = await fixture(t, true);
  container.logPluginRead = true;
  assert.equal(await pluginCanRead(client, config.Type), true);
  const live = [];
  const unsubscribe = subscribeLiveOutput(container.stdoutPath, async (stream, data) => live.push([stream, data.toString()]));
  t.after(unsubscribe);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, {}, 'sample', { client, container });
  await write(writer.stdout, 'hello\n');
  await received;
  await write(writer.stderr, 'oops\n');
  await waitForRecords(2);
  await writer.close();
  const start = calls.find(([method]) => method === '/LogDriver.StartLogging')[1];
  assert.match(start.File, /^\/run\/docker\/logging\/[a-f0-9]{64}$/);
  assert.equal(start.Info.ContainerID, container.id);
  assert.deepEqual(start.Info.Config, config.Config);
  assert.equal(calls.at(-1)[0], '/LogDriver.StopLogging');
  assert.deepEqual(live, [[1, 'hello\n'], [2, 'oops\n']]);
  await assert.rejects(access(container.stdoutPath), { code: 'ENOENT' });
  await assert.rejects(access(join(directory, start.File.split('/').at(-1))), { code: 'ENOENT' });
  const chunks = [];
  for await (const chunk of readPluginLogs(client, container, parseLogConfig(config, true), { tail: Infinity, follow: false })) {
    chunks.push([chunk.stream, chunk.content.toString()]);
  }
  assert.deepEqual(chunks, [[1, 'hello\n'], [2, 'oops\n']]);
});

test('Write-only logging plugins use the local cache', { timeout: 10000 }, async (t) => {
  const { client, container, config, received } = await fixture(t, false);
  assert.equal(await pluginCanRead(client, config.Type), false);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, {}, 'sample', { client, container });
  await write(writer.stdout, 'cached\n');
  await received;
  await writer.close();
  assert.deepEqual((await readLogBatch(container, [1, 2])).map((chunk) => chunk.content.toString()), ['cached\n']);
  await assert.rejects(async () => {
    for await (const chunk of readPluginLogs(client, container, parseLogConfig(config, true), { tail: 1, follow: false })) {void chunk;}
  }, { statusCode: 501 });
});

test('Plugin readers reject malformed frames', async (t) => {
  const { client, container, config, records } = await fixture(t, true);
  records.push(Buffer.from([0, 0, 0, 3, 0x0a]));
  await assert.rejects(async () => {
    for await (const chunk of readPluginLogs(client, container, parseLogConfig(config, true), { tail: 1, follow: false })) {void chunk;}
  }, { statusCode: 502 });
});

test('Plugin reader validates frame limits, protobuf fields and time filters', async (t) => {
  const { client, container, config, records } = await fixture(t, true);
  const parsed = parseLogConfig(config, true);
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(16 * 1024 * 1024 + 1);
  records.push(oversized);
  await assert.rejects(async () => {
    for await (const chunk of readPluginLogs(client, container, parsed, { tail: 1, follow: false })) {void chunk;}
  }, /exceeds size limit/);
  records.length = 0;
  const framed = (bytes) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    return Buffer.concat([header, bytes]);
  };
  records.push(framed(Buffer.from([0x1a, 0x05, 0x01])));
  await assert.rejects(async () => {
    for await (const chunk of readPluginLogs(client, container, parsed, { tail: 1, follow: false })) {void chunk;}
  }, /Invalid logging plugin protobuf/);
  records.length = 0;
  const valid = encodePluginLog(1, Buffer.from('filtered'), 100);
  const payload = valid.subarray(4);
  records.push(framed(Buffer.concat([
    payload, Buffer.from([0x39, 1, 2, 3, 4, 5, 6, 7, 8, 0x45, 1, 2, 3, 4]),
  ])));
  const chunks = [];
  for await (const chunk of readPluginLogs(client, container, parsed, { since: 200, until: 50, tail: 1, follow: false })) {chunks.push(chunk);}
  assert.deepEqual(chunks, []);
});

test('Plugin logging cleans up failed starts and handles short and blocked writes', async (t) => {
  const { client, container, config, directory } = await fixture(t, true);
  const parsed = parseLogConfig(config, true);
  const unavailable = { ...client, callForCapability: async () => {throw new Error('start failed');} };
  await assert.rejects(LogPluginTransport.open(unavailable, container, parsed), /start failed/);
  assert.deepEqual(await readdir(directory), []);

  const path = join(directory, 'fixture');
  await writeFile(path, '');
  let attempts = 0, closed = 0;
  const handle = {
    async write(_message, _offset, length) {
      attempts++;
      if (attempts === 1) {throw Object.assign(new Error('busy'), { code: 'EAGAIN' });}
      return { bytesWritten: Math.min(3, length) };
    },
    async close() {closed++;},
  };
  const calls = [];
  const plugin = new LogPluginTransport({ async callForCapability(...args) {calls.push(args); return {}; } },
    'example', path, '/run/docker/logging/fixture', handle);
  await plugin.send(1, Buffer.from('hello'), 100);
  assert.ok(attempts > 2);
  await plugin.close();
  assert.equal(closed, 1);
  assert.equal(calls[0][2], 'LogDriver.StopLogging');
  await assert.rejects(access(path), { code: 'ENOENT' });

  const blocked = new LogPluginTransport({ async callForCapability() {return {};} }, 'example', path, 'file', {
    async write() {return { bytesWritten: 0 };}, async close() {},
  });
  await assert.rejects(blocked.send(1, Buffer.from('hello'), 100), /FIFO closed/);
  await blocked.close();

  const times = [100, 5100];
  t.mock.method(Date, 'now', () => times.shift() ?? 5100);
  const expired = new LogPluginTransport({ async callForCapability() {return {};} }, 'example', path, 'file', {
    async write() {throw Object.assign(new Error('busy'), { code: 'EAGAIN' });}, async close() {},
  });
  await assert.rejects(expired.send(1, Buffer.from('hello'), 100), { code: 'EAGAIN' });
  await expired.close();
});

test('Native plugin logs reach the engine and attach replay', async (t) => {
  const { client, container, config, records } = await fixture(t, true);
  container.logPluginRead = true;
  container.state = { status: 'exited', running: false, startedAt: 'first' };
  records.push(encodePluginLog(1, Buffer.from('hello\n'), Date.now()));
  records.push(encodePluginLog(2, Buffer.from('oops\n'), Date.now()));
  const runtime = {
    canReadPluginLogs: () => pluginCanRead(client, config.Type),
    readPluginLogs: (current, options) => readPluginLogs(client, current, parseLogConfig(config, true), options),
    refreshState: async () => container,
  };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), { logReaders: new Map(),
    containers: { get: async () => container }, runtime,
  });
  const query = new URLSearchParams('stdout=1&stderr=1');
  assert.equal((await engine.logs(container.id, query, true)).toString(), 'hello\noops\n');
  const output = [];
  for await (const chunk of engine.streamLogs(container.id, query, new AbortController().signal)) {output.push(chunk);}
  assert.equal(Buffer.concat(output).subarray(8, 14).toString(), 'hello\n');
  const session = await prepareContainerAttach({ get: async () => container }, runtime, container.id,
    new URLSearchParams('logs=1&stdout=1&stderr=1'));
  const attached = [];
  await session.run({ resume() {} }, async (chunk) => attached.push(chunk), new AbortController().signal, () => {});
  assert.equal(Buffer.concat(attached).includes(Buffer.from('oops\n')), true);
});

test('Native plugin follow streams close when the client disconnects', { timeout: 10000 }, async (t) => {
  const { client, container, config, records, followClosed } = await fixture(t, true);
  container.logPluginRead = true;
  records.push(encodePluginLog(1, Buffer.from('live\n'), Date.now()));
  const runtime = {
    canReadPluginLogs: () => pluginCanRead(client, config.Type),
    readPluginLogs: (current, options) => readPluginLogs(client, current, parseLogConfig(config, true), options),
  };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), { logReaders: new Map(),
    containers: { get: async () => container }, runtime,
  });
  const controller = new AbortController();
  const stream = engine.streamLogs(container.id, new URLSearchParams('stdout=1&follow=1'), controller.signal);
  const first = await stream.next();
  assert.equal(first.value.subarray(8).toString(), 'live\n');
  controller.abort();
  assert.equal((await stream.next()).done, true);
  await followClosed;
});

test('Attach continues the log of a plugin without repeating lines', { timeout: 10000 }, async (t) => {
  const { client, container, config, waitForRecords } = await fixture(t, true);
  container.logPluginRead = true;
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, {}, 'sample', { client, container });
  let expected = '';
  for (let index = 0; index < 20; index++) {
    expected += 'before ' + index + '\n';
    await write(writer.stdout, 'before ' + index + '\n');
    await waitForRecords(2 * index + 1);
    let text = '';
    const joined = joinLiveOutput(container.stdoutPath, async (_stream, data) => {text += data;}, async (last) => ({
      close: async () => {},
      async* read() {
        for await (const { stream, content } of readPluginLogs(client, container, parseLogConfig(config, true), { tail: Infinity, follow: false, last })) {yield { stream, data: content };}
      },
    }));
    // In the same millisecond, most likely.
    expected += 'after ' + index + '\n';
    await write(writer.stdout, 'after ' + index + '\n');
    await joined.replayed;
    await joined.delivered();
    joined.leave();
    assert.equal(text, expected);
    await waitForRecords(2 * index + 2);
  }
  await writer.close();
});
