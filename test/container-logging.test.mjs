import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { mergeLogConfig, parseLogConfig, parseLogSize } from '../dist/containers/log-config.js';
import { driverLogPath, logAttributes } from '../dist/containers/log-format.js';
import { listLogSegments, LogFiles } from '../dist/containers/log-storage.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}
function entries(chunks) {
  return chunks.map(({ stream, content }) => [stream, content.toString()]);
}
function frames(chunks) {
  const bytes = Buffer.concat(chunks);
  const result = [];
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset + 4);
    result.push([bytes[offset], bytes.subarray(offset + 8, offset + 8 + size).toString()]);
    offset += 8 + size;
  }
  return result;
}

test('Logging options validate and inherit defaults for the selected driver', () => {
  assert.equal(parseLogConfig().type, 'json-file');
  assert.equal(parseLogConfig({ Type: 'local' }).maxSize, 20 * 1024 * 1024);
  assert.equal(parseLogConfig({ Type: 'local' }).maxFiles, 5);
  assert.equal(parseLogSize('1.5k'), 1500);
  assert.equal(mergeLogConfig({ Config: { 'max-file': '3' } },
    { Type: 'json-file', Config: { 'max-size': '1k' } }).maxFiles, 3);
  assert.equal(mergeLogConfig({ Type: 'none' }, { Type: 'local' }).type, 'none');
  for (const config of [
    { Type: 'missing' }, { Type: 'json-file', Config: { 'max-size': '0' } },
    { Type: 'json-file', Config: { compress: 'true' } },
    { Type: 'local', Config: { 'max-file': '1' } },
    { Type: 'json-file', Config: { 'max-buffer-size': '1k' } },
    { Type: 'local', Config: { unknown: 'x' } },
  ]) {assert.throws(() => parseLogConfig(config), { statusCode: 400 });}
});

test('Logging modes, buffer sizes and option validation follow the selected driver', () => {
  const config = parseLogConfig({ Type: 'local', Config: { mode: 'non-blocking', 'max-buffer-size': '1.5KiB',
    'max-file': '0', compress: 'false', 'env-regex': '^APP_', 'labels-regex': '^team$' } });
  assert.equal(config.mode, 'non-blocking');
  assert.equal(config.bufferSize, 1536);
  assert.equal(config.maxFiles, 0);
  assert.equal(config.compress, false);
  assert.equal(parseLogSize('2 MB'), 2_000_000);
  assert.equal(parseLogSize('2 MB', true), 2 * 1024 ** 2);
  assert.equal(mergeLogConfig(null, { Type: 'local' }).type, 'local');
  for (const value of ['invalid', [], { Type: 1 }, { Config: [] }, { Config: { mode: 1 } },
    { Config: { mode: 'invalid' } }, { Config: { 'max-file': 'bad' } },
    { Config: { 'max-file': '9007199254740992' } }, { Config: { compress: 'maybe' } },
    { Config: { 'env-regex': '[' } }, { Config: { 'labels-regex': '[' } }]) {
    assert.throws(() => parseLogConfig(value), { statusCode: 400 }, JSON.stringify(value));
  }
  for (const size of ['invalid', '99999PB']) {assert.throws(() => parseLogSize(size), { statusCode: 400 });}
  for (const value of ['invalid', [], { Config: [] }]) {
    assert.throws(() => mergeLogConfig(value), { statusCode: 400 });
  }
});

test('Rotation retains ordered streams, compresses archives and resumes after reopening', async (t) => {
  const paths = await fixture(t);
  const config = { Type: 'json-file', Config: { 'max-size': '4', 'max-file': '2', compress: 'true' } };
  let writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, config);
  await write(writer.stdout, 'one\n');
  const files = await LogFiles.open(paths, true);
  t.after(() => files.close());
  assert.deepEqual(entries(await readLogBatch(paths, [1, 2], files)), [[1, 'one\n']]);
  await write(writer.stderr, 'two\n');
  await write(writer.stdout, 'tri\n');
  assert.deepEqual(entries(await readLogBatch(paths, [1, 2], files)), [[2, 'two\n'], [1, 'tri\n']]);
  await writer.close();
  let segments = await listLogSegments(paths);
  assert.equal(segments.length, 2);
  await access(driverLogPath(segments[0], 'json-file') + '.gz');
  assert.deepEqual(entries(await readLogBatch(paths, [1, 2])), [[2, 'two\n'], [1, 'tri\n']]);
  writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, config);
  await write(writer.stderr, 'for\n');
  await writer.close();
  segments = await listLogSegments(paths);
  assert.equal(segments.length, 2);
  assert.deepEqual(entries(await readLogBatch(paths, [1, 2])), [[1, 'tri\n'], [2, 'for\n']]);
});

test('Rotation splits multi-line writes, and an unfinished line comes at the end', async (t) => {
  const paths = await fixture(t);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    { Type: 'local', Config: { 'max-size': '3', 'max-file': '5', compress: 'false' } });
  await write(writer.stdout, 'a\nb\nc');
  await write(writer.stderr, 'd\n');
  await writer.close();
  assert.equal((await listLogSegments(paths)).length, 4);
  assert.equal((await readLogBatch(paths, [1, 2])).map((chunk) => chunk.content.toString()).join(''), 'a\nb\nd\nc');
});

test('Driver files contain Docker log records and selected metadata', async (t) => {
  const paths = await fixture(t);
  const attributes = logAttributes({ env: 'APP', 'labels-regex': '^team', tag: '{{.Name}}/{{.ID}}' }, {
    id: '123456789012abcdef', name: 'example', imageId: 'sha256:1234567890123456', imageReference: 'example:latest',
    path: '/bin/sh', args: [], config: { Env: ['APP=web', 'OTHER=hidden'], Labels: { team: 'core', private: 'hidden' } },
  });
  assert.deepEqual(attributes, { team: 'core', APP: 'web', tag: 'example/123456789012' });
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' }, attributes);
  await write(writer.stdout, 'hello\n');
  await write(writer.stderr, 'oops\n');
  await writer.close();
  const records = (await readFile(driverLogPath(paths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(({ log, stream, attrs }) => ({ log, stream, attrs })), [
    { log: 'hello\n', stream: 'stdout', attrs: attributes }, { log: 'oops\n', stream: 'stderr', attrs: attributes },
  ]);
  assert.ok(records.every((record) => Number.isFinite(Date.parse(record.time))));
});

test('Local driver writes length-framed protobuf records', async (t) => {
  const paths = await fixture(t);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'local' });
  await write(writer.stdout, 'hello\n');
  await writer.close();
  const [segment] = await listLogSegments(paths);
  const bytes = await readFile(driverLogPath(segment, 'local'));
  const length = bytes.readUInt32BE(0);
  assert.equal(bytes.readUInt32BE(length + 4), length);
  assert.equal(bytes.length, length + 8);
  assert.ok(bytes.subarray(4, length + 4).includes(Buffer.from([0x0a, 0x06, ...Buffer.from('stdout')])));
  assert.ok(bytes.subarray(4, length + 4).includes(Buffer.from([0x1a, 0x05, ...Buffer.from('hello')])));
});

test('None logging streams live attachments without writing or retaining logs', async (t) => {
  const paths = await fixture(t);
  const container = { ...paths, id: 'fixture', config: {}, hostConfig: { LogConfig: { Type: 'none' } },
    state: { status: 'running', running: true, startedAt: 'first' } };
  const store = { get: async () => container };
  const runtime = { refreshState: async () => container };
  const session = await prepareContainerAttach(store, runtime, container.id,
    new URLSearchParams('stream=1&logs=1&stdout=1&stderr=1'));
  const chunks = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const streaming = session.run(Readable.from([]), async (chunk) => {chunks.push(chunk);}, controller.signal, () => {});
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, container.hostConfig.LogConfig);
  await write(writer.stderr, 'error');
  await write(writer.stdout, 'output');
  await writer.close();
  container.state = { status: 'exited', running: false, startedAt: 'first' };
  await streaming;
  assert.deepEqual(frames(chunks), [[2, 'error'], [1, 'output']]);
  await assert.rejects(access(paths.stdoutPath), { code: 'ENOENT' });
  await assert.rejects(ContainerEngine.prototype.logs.call(Object.assign(Object.create(ContainerEngine.prototype), { containers: store }), container.id,
    new URLSearchParams('stdout=1')), { statusCode: 501 });
});

test('Non-blocking logging drops entries that its buffer has no room for', async (t) => {
  const paths = await fixture(t);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    { Type: 'json-file', Config: { mode: 'non-blocking', 'max-buffer-size': '6' } });
  // One entry always fits, and so do more until the buffer is full.
  await write(writer.stdout, 'long entry\ndropped\n');
  await writer.queue;
  await write(writer.stdout, 'a\nb\nc\ntoo much\n');
  await writer.close();
  assert.deepEqual(entries(await readLogBatch(paths, [1, 2])), [[1, 'long entry\n'], [1, 'a\n'], [1, 'b\n'], [1, 'c\n']]);
});
