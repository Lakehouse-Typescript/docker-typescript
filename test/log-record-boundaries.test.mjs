import assert from 'node:assert/strict';
import test from 'node:test';
import { readDriverLog } from '../dist/containers/log-driver-reader.js';
import { encodeDriverLog } from '../dist/containers/log-format.js';
import { readContainerLogs, streamContainerLogs } from '../dist/containers/log-reader.js';

function fixture(format, bytes, step) {
  const handle = {
    async read(target, offset, length, position) {
      return { bytesRead: bytes.copy(target, offset, position, position + Math.min(step, length)) };
    },
  };
  return { format, handle, position: 0, limit: bytes.length, compressed: false };
}

async function read(file, limit = file.limit) {
  const entries = [];
  for await (const batch of readDriverLog(file, [2], limit)) {entries.push(...batch);}
  return entries.map(({ content }) => content.toString());
}

for (const format of ['json-file', 'local']) {
  test(format + ' reads fragmented records and resumes at the last complete one', async () => {
    const record = (stream, text) => encodeDriverLog({ type: format }, stream, Buffer.from(text), 1234, {});
    const first = record(2, 'first 🚀\n');
    const filtered = record(1, 'other\n');
    const last = record(2, 'last\n');
    const bytes = Buffer.concat([first, filtered, last]);
    for (const step of [1, 2, 3, 7, first.length + 1, first.length + 3, bytes.length]) {
      const file = fixture(format, bytes, step);
      assert.deepEqual(await read(file, bytes.length - 1), ['first 🚀\n']);
      assert.equal(file.position, first.length + filtered.length);
      assert.deepEqual(await read(file), ['last\n']);
      assert.equal(file.position, bytes.length);
    }
  });

  test(format + ' preserves binary lines and changing microsecond times across filtered records', async () => {
    const time = 1_700_000_000_123.456;
    const times = [0, time, time, time + 0.001, time, 1, 0];
    const lengths = [0, 1, 127, 128, 16383, 16384, 17];
    const messages = lengths.map((n) => Buffer.concat([Buffer.alloc(n, 0xff), Buffer.from('\n')]));
    const record = (stream, content, at) => encodeDriverLog({ type: format }, stream, content, at, { app: 'worker' });
    const bytes = Buffer.concat(times.flatMap((at, i) => [
      record(1, Buffer.from('skip\n'), at + 100),
      record(2, messages[i], at),
    ]));
    const file = fixture(format, bytes, 4093);
    const entries = [];
    for await (const batch of readDriverLog(file, [2], bytes.length)) {entries.push(...batch);}
    assert.deepEqual(entries.map((entry) => entry.time), times);
    assert.deepEqual(entries.map((entry) => entry.content), messages);
    assert.equal(file.position, file.limit);
  });
}

test('A split local header and trailer still enforce the record size and boundary', async () => {
  await assert.rejects(read(fixture('local', Buffer.from([4, 0, 0, 1]), 1)), /Invalid local log record size/);
  await assert.rejects(read(fixture('local', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), 1)), /Invalid local log record boundary/);
});

test('Log prefixes count towards frame sizes and preserve stream order', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const runtime = { async *readPluginLogs() {
    yield { stream: 1, time: 0, content: Buffer.from('hi\nbye\n') };
    yield { stream: 2, time: 1, content: Buffer.alloc(32768, 0xff), ends: true };
    yield { stream: 1, content: Buffer.from('end\n') };
  } };
  const details = 'name=café';
  const options = { streams: [1, 2], timestamps: true, details, tail: 10 };
  const first = Buffer.from('1970-01-01T00:00:00.000000000Z ' + details + ' hi\n');
  const second = Buffer.from('1970-01-01T00:00:00.000000000Z ' + details + ' bye\n');
  const long = Buffer.concat([Buffer.from('1970-01-01T00:00:00.001000000Z ' + details + ' '), Buffer.alloc(32768, 0xff)]);
  const last = Buffer.from(details + ' end\n');
  const frame = (stream, data) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data]);
  };
  assert.deepEqual(await readContainerLogs(container, runtime, { ...options, tty: false }), Buffer.concat([
    frame(1, first), frame(1, second), frame(2, long.subarray(0, 32768)), frame(2, long.subarray(32768)), frame(1, last),
  ]));
  assert.deepEqual(await readContainerLogs(container, runtime, { ...options, tty: true }), Buffer.concat([first, second, long, last]));
});

test('A prefix can fill a frame and split a UTF-8 character across frames', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const runtime = { async *readPluginLogs() {yield { stream: 2, content: Buffer.from('ok\n') };} };
  const details = 'a'.repeat(32767) + 'é';
  const output = await readContainerLogs(container, runtime, { streams: [2], tail: Infinity, tty: false, details });
  assert.deepEqual(output.subarray(0, 8), Buffer.from([2, 0, 0, 0, 0, 0, 128, 0]));
  assert.deepEqual(output.subarray(32776, 32784), Buffer.from([2, 0, 0, 0, 0, 0, 0, 5]));
  assert.deepEqual(Buffer.concat([output.subarray(8, 32776), output.subarray(32784)]), Buffer.from(details + ' ok\n'));
});

test('A plugin tail counts split lines once and keeps the order of both streams', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const first = Buffer.alloc(1024 * 1024, 0xff);
  const second = Buffer.alloc(1024 * 1024, 0xfe);
  const runtime = { async *readPluginLogs() {
    yield { stream: 1, time: 0, content: first };
    yield { stream: 2, time: 1, content: Buffer.from('old\n'.repeat(200)) };
    yield { stream: 2, time: 2, content: second };
    yield { stream: 1, time: 3, content: Buffer.from('end\n') };
    yield { stream: 2, time: 4, content: Buffer.from('last') };
  } };
  const options = { streams: [1, 2], timestamps: true, tty: true };
  const prefix = (n) => Buffer.from('1970-01-01T00:00:00.00' + n + '000000Z ');
  const readTail = (tail) => readContainerLogs(container, runtime, { ...options, tail });
  assert.equal((await readTail(0)).length, 0);
  assert.ok((await readTail(1)).equals(Buffer.concat([prefix(2), second, Buffer.from('last')])));
  const chunks = await Array.fromAsync(streamContainerLogs(container, runtime, { ...options, tail: 2 }, new AbortController().signal));
  assert.ok(Buffer.concat(chunks).equals(Buffer.concat([prefix(0), first, prefix(2), second, Buffer.from('end\nlast')])));
  assert.ok(chunks.every((chunk) => chunk.length <= first.length + 64));
});

test('A plugin tail ranks an exact MiB by its last nonempty piece', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const line = Buffer.alloc(1024 * 1024, 'x');
  const runtime = { async *readPluginLogs() {
    yield { stream: 1, content: line };
    yield { stream: 2, content: Buffer.from('later\n') };
  } };
  const options = { streams: [1, 2], tty: true };
  assert.equal((await readContainerLogs(container, runtime, { ...options, tail: 1 })).toString(), 'later\n');
  assert.ok((await readContainerLogs(container, runtime, { ...options, tail: 2 })).equals(Buffer.concat([line, Buffer.from('later\n')])));
});

test('A plugin can return many lines in one record for a small tail', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const runtime = { async *readPluginLogs() {
    yield { stream: 1, content: Buffer.from('x\n'.repeat(150_000) + 'last\n') };
  } };
  const output = await readContainerLogs(container, runtime, { streams: [1], tail: 2, tty: true });
  assert.equal(output.toString(), 'x\nlast\n');
});

test('Cancelling a plugin snapshot stops the reader while it is collecting the tail', async () => {
  const container = { hostConfig: { LogConfig: { Type: 'example-plugin' } }, logPluginRead: true };
  const controller = new AbortController();
  let closed = false;
  const runtime = { async *readPluginLogs(_container, { signal }) {
    assert.equal(signal, controller.signal);
    try {
      yield { stream: 1, content: Buffer.from('first\n') };
      controller.abort();
      signal.throwIfAborted();
    } finally {closed = true;}
  } };
  const output = streamContainerLogs(container, runtime, { streams: [1], tail: 1, tty: true }, controller.signal);
  assert.deepEqual(await Array.fromAsync(output), []);
  assert.ok(closed);
});
