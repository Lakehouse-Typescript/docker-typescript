import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findLogFileEnd } from '../dist/containers/log-driver-reader.js';
import { driverLogPath, encodeDriverLog, encodeLocalLogBatch } from '../dist/containers/log-format.js';
import { listLogSegments } from '../dist/containers/log-storage.js';
import { containerLogEventsPath, ContainerLogWriter } from '../dist/containers/log-writer.js';
import { subscribeLiveOutput } from '../dist/containers/live-output.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}

function write(stream, value) {
  return new Promise((resolve, reject) => stream.write(value, (error) => error ? reject(error) : resolve()));
}

const local = { Type: 'local' };
const record = (data) => encodeDriverLog({ type: 'local' }, 1, Buffer.from(data), 1234, {});

test('Reopening a local log preserves every complete frame before a damaged tail', async (t) => {
  const paths = await fixture(t);
  const open = () => ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, local);
  await (await open()).close();
  const path = driverLogPath((await listLogSegments(paths))[0], 'local');
  const valid = encodeLocalLogBatch(1, Buffer.from('valid\n'.repeat(400)), 1234, {});
  const wrongTrailer = record('broken\n');
  wrongTrailer[wrongTrailer.length - 1] ^= 1;
  const partial = record(Buffer.alloc(300)).subarray(0, 200);
  for (const torn of [Buffer.alloc(4, 0xff), wrongTrailer, partial]) {
    await writeFile(path, Buffer.concat([valid, torn]));
    const writer = await open();
    try {
      assert.ok((await readFile(path)).equals(valid));
      await write(writer.stdout, 'after\n');
    } finally {await writer.close();}
    const bytes = await readFile(path);
    assert.ok(bytes.length > valid.length);
    assert.ok(bytes.subarray(0, valid.length).equals(valid));
  }
});

test('An internal local log error leaves later records intact, even with a second torn write', async (t) => {
  const paths = await fixture(t);
  const open = () => ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, local);
  await (await open()).close();
  const path = driverLogPath((await listLogSegments(paths))[0], 'local');
  for (const tail of [Buffer.alloc(0), Buffer.from([0, 0, 0, 40, 10])]) {
    const bytes = Buffer.concat([record('first\n'), Buffer.alloc(4, 0xff), record('last\n'), tail]);
    await writeFile(path, bytes);
    await assert.rejects(open(), /Invalid local log record at offset/);
    assert.deepEqual(await readFile(path), bytes);
  }
});

test('Local recovery checks split length fields and starts at the last known write', async () => {
  const block = 64 * 1024;
  const sample = record(Buffer.alloc(block));
  for (let delta = -3; delta <= 3; delta++) {
    const first = record(Buffer.alloc(2 * block - sample.length + delta));
    const prefix = Buffer.concat([first, record('ok\n')]);
    const bytes = Buffer.concat([prefix, Buffer.alloc(4, 0xff)]);
    const handle = {
      async stat() {return { size: bytes.length };},
      async read(target, offset, length, position) {
        return { bytesRead: bytes.copy(target, offset, position, position + Math.min(length, 8191)) };
      },
    };
    assert.equal(await findLogFileEnd(handle, 'local'), prefix.length);
    assert.equal(await findLogFileEnd(handle, 'local', first.length), prefix.length);
  }
});

test('Local recovery propagates read failures instead of truncating unread data', async () => {
  const handle = {
    async stat() {return { size: 128 * 1024 };},
    async read(target, offset, length, position) {
      if (!position) {throw new Error('disk read failed');}
      target.fill(0xff);
      return { bytesRead: length };
    },
  };
  await assert.rejects(findLogFileEnd(handle, 'local'), /disk read failed/);
});

test('A failed local write keeps complete records from the same batch', async (t) => {
  const paths = await fixture(t);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, local);
  t.after(() => writer.close());
  const driver = writer.handles.driver;
  const original = driver.writeFile.bind(driver);
  const errors = t.mock.method(console, 'error', () => {});
  await write(writer.stdout, 'before\n');
  const position = writer.handles.driverOffset;
  const saved = record('kept\n');
  driver.writeFile = async () => {
    await original(Buffer.concat([saved, Buffer.alloc(4, 0xff)]));
    throw new Error('out of space');
  };
  await write(writer.stdout, 'kept\nlost\n');
  assert.match(errors.mock.calls[0].arguments.join(' '), /out of space/);
  assert.equal(writer.handles.driverOffset, position + saved.length);
  driver.writeFile = original;
  await write(writer.stdout, 'after\n');
  await writer.close();
  const path = driverLogPath((await listLogSegments(paths))[0], 'local');
  const bytes = await readFile(path);
  assert.deepEqual(bytes.subarray(position, position + saved.length), saved);
  assert.equal(bytes.length, writer.handles.driverOffset);
});

test('Driver logs rebuild from legacy streams and the ordered event journal', async (t) => {
  const paths = await fixture(t);
  const stdout = 'old output\n';
  const stderr = 'old error\n';
  const out = 'next output\n';
  const err = 'next error\n';
  const time = 1_700_000_000_000;
  await writeFile(paths.stdoutPath, stdout + out);
  await writeFile(paths.stderrPath, stderr + err);
  const journal = [
    { version: 1, base: { stdout: Buffer.byteLength(stdout), stderr: Buffer.byteLength(stderr) } },
    { stream: 2, time, offset: Buffer.byteLength(stderr), length: Buffer.byteLength(err) },
    { stream: 1, time: time + 1, offset: Buffer.byteLength(stdout), length: Buffer.byteLength(out) },
  ];
  await writeFile(containerLogEventsPath(paths.stdoutPath), journal.map(JSON.stringify).join('\n') + '\n');
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' }, { app: 'web' });
  await write(writer.stdout, 'new output\n');
  await writer.close();
  const log = (await readFile(driverLogPath(paths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(({ stream, log }) => [stream, log]), [
    ['stdout', stdout], ['stderr', stderr], ['stderr', err], ['stdout', out], ['stdout', 'new output\n'],
  ]);
  assert.equal(log[2].time, '2023-11-14T22:13:20Z');
  assert.ok(log.every(({ attrs }) => attrs.app === 'web'));
});

test('Driver logs rebuild when older journals have no base record', async (t) => {
  const paths = await fixture(t);
  await writeFile(paths.stdoutPath, 'before\nafter\n');
  await writeFile(paths.stderrPath, 'legacy\n');
  const event = { stream: 1, time: 1_700_000_000_000, offset: 7, length: 6 };
  await writeFile(containerLogEventsPath(paths.stdoutPath), JSON.stringify(event) + '\n');
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' });
  await writer.close();
  const log = (await readFile(driverLogPath(paths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(({ stream, log }) => [stream, log]), [
    ['stdout', 'before\n'], ['stderr', 'legacy\n'], ['stdout', 'after\n'],
  ]);
});

test('A failed live log subscriber does not interrupt other subscribers', async (t) => {
  const paths = await fixture(t);
  let failures = 0;
  const received = [];
  const unsubscribeFailure = subscribeLiveOutput(paths.stdoutPath, async () => {failures++; throw new Error('closed');});
  const unsubscribeReader = subscribeLiveOutput(paths.stdoutPath, async (stream, data) => {received.push([stream, data.toString()]);});
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'none' });
  await write(writer.stdout, 'first');
  await write(writer.stderr, 'second');
  await writer.close();
  unsubscribeFailure();
  unsubscribeReader();
  assert.equal(failures, 1);
  assert.deepEqual(received, [[1, 'first'], [2, 'second']]);
});
