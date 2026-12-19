import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { encodePluginLog } from '../dist/containers/log-format.js';
import { containerLogConfig, mergeLogConfig, parseLogConfig } from '../dist/containers/log-config.js';
import { readPluginLogs, pluginCanRead } from '../dist/containers/log-plugin.js';
import { ContainerLogWriter, subscribeLiveLogs } from '../dist/containers/log-writer.js';
import { readLogBatch } from '../dist/containers/log-storage.js';
import { callPluginSocket } from '../dist/plugins/client.js';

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
  const unsubscribe = subscribeLiveLogs(container.stdoutPath, async (stream, data) => live.push([stream, data.toString()]));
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
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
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
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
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
