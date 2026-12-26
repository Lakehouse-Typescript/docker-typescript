import assert from 'node:assert/strict';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { driverLogPath, encodeDriverLog, MAX_LOG_ENTRY } from '../dist/containers/log-format.js';
import { storedOutput } from '../dist/containers/live-output.js';
import { parseLogOptions, readContainerLogs, streamContainerLogs } from '../dist/containers/log-reader.js';
import { listLogSegments, LogFiles } from '../dist/containers/log-storage.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

async function fixture(t, LogConfig) {
  const root = await mkdtemp(join(tmpdir(), 'dts-log-reading-'));
  const container = { id: 'container', stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'), config: {},
    hostConfig: { LogConfig }, state: { running: false, startedAt: 'first' } };
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, LogConfig);
  t.after(async () => {await writer.close(); await rm(root, { recursive: true, force: true });});
  const write = (stream, data) => new Promise((resolve) => writer[stream].write(data, resolve));
  const read = async (options) => (await readContainerLogs(container, {}, { streams: [1, 2], tail: Infinity, tty: true, ...options })).toString();
  return { root, container, writer, write, read };
}

for (const Type of ['json-file', 'local']) {
  const configs = { 'one file': { Type, Config: Type === 'local' ? { 'max-size': '100m', compress: 'false' } : {} },
    'several files': { Type, Config: { 'max-size': '60k', 'max-file': '50', compress: 'false' } },
    'compressed files': { Type, Config: { 'max-size': '60k', 'max-file': '50', compress: 'true' } } };
  for (const [name, config] of Object.entries(configs)) {
    test('The tail of a ' + Type + ' log is the end of the whole log, with ' + name, { timeout: 60_000 }, async (t) => {
      const { container, writer, write, read } = await fixture(t, config);
      const line = (index) => index + ' ' + 'x'.repeat(index % 97) + (index % 500 === 499 ? 'y'.repeat(40_000) : '') + '\n';
      for (let index = 0; index < 4000; index += 20) {
        await write('stdout', Array.from({ length: 19 }, (_, position) => line(index + position)).join(''));
        await write('stderr', line(index + 19));
      }
      await writer.close();
      const all = (await read({})).split(/(?<=\n)/);
      assert.equal(all.length, 4000);
      const errors = (await read({ streams: [2] })).split(/(?<=\n)/);
      assert.equal(errors.length, 200);
      for (const tail of [0, 1, 2, 19, 300, 3999, 4000, 5000]) {
        assert.equal(await read({ tail }), tail ? all.slice(-tail).join('') : '', 'tail ' + tail);
        assert.equal(await read({ tail, streams: [2] }), tail ? errors.slice(-tail).join('') : '', 'tail of stderr ' + tail);
      }
      if (name !== 'one file') {assert.ok((await listLogSegments(container)).length > 3);}
      if (name !== 'compressed files') {
        const files = await LogFiles.open(container);
        assert.equal(await files.startAtTail(5), true);
        let records = 0;
        for await (const chunks of files.batches([1, 2])) {records += chunks.length;}
        await files.close();
        assert.equal(records, 5);
      }
    });
  }
}

test('The tail looks back until the time that the client asks for', async (t) => {
  const { container, read } = await fixture(t, { Type: 'json-file' });
  const record = (index, stream) => JSON.stringify({ log: index + '\n', stream, time: new Date(1_700_000_000_000 + index * 1000).toISOString() }) + '\n';
  await appendFile(driverLogPath(container, 'json-file'), Array.from({ length: 1000 }, (_, index) => record(index, index % 100 ? 'stdout' : 'stderr')).join(''));
  const since = 1_700_000_000_000 + 500_000;
  assert.equal(await read({ tail: 2, streams: [2], since }), '800\n900\n');
  assert.equal(await read({ tail: 20, streams: [2], since }), '500\n600\n700\n800\n900\n');
  assert.equal(await read({ tail: 2, until: since }), '498\n499\n');
});

test('A record that is being written does not disturb the reader', async (t) => {
  const { container, write, read } = await fixture(t, { Type: 'local' });
  await write('stdout', 'one\ntwo\n');
  const [segment] = await listLogSegments(container);
  const path = driverLogPath(segment, 'local');
  for (const begun of [[0], [0, 0, 0, 9], [0, 0, 0, 20, 1, 2, 3, 4, 5, 6, 7, 8, 9]]) {
    await appendFile(path, Buffer.from(begun));
    assert.equal(await read({ tail: 1 }), 'two\n');
    assert.equal(await read({}), 'one\ntwo\n');
    const handle = await open(path, 'r+');
    await handle.truncate((await handle.stat()).size - begun.length);
    await handle.close();
  }
  assert.equal(await read({ tail: 1 }), 'two\n');
});

test('A last line without an end counts for the tail', async (t) => {
  const { container, writer, write, read } = await fixture(t, { Type: 'json-file' });
  await write('stdout', 'one\ntwo\nend');
  await writer.close();
  for (const [tail, expected] of [[1, 'end'], [2, 'two\nend']]) {
    assert.equal(await read({ tail }), expected);
    let followed = '';
    for await (const bytes of streamContainerLogs(container, { refreshState: async () => container },
      { streams: [1, 2], tail, follow: true, tty: true }, new AbortController().signal)) {followed += bytes;}
    assert.equal(followed, expected);
  }
});

test('A line without an end comes in pieces, with one time', async (t) => {
  const { writer, write, read } = await fixture(t, { Type: 'json-file' });
  for (let index = 0; index < 5; index++) {await write('stdout', 'z'.repeat(600_000));}
  await write('stdout', '\nnext\n');
  await writer.close();
  const output = await read({ timestamps: true });
  assert.match(output, /^\S+Z z{3000000}\n\S+Z next\n$/);
});

for (const Type of ['json-file', 'local']) {
  test(Type + ' batches a long continuation without losing binary bytes or the next lines', async (t) => {
    const { container, writer, write } = await fixture(t, { Type });
    const first = Buffer.alloc(MAX_LOG_ENTRY, 0xff);
    const rest = Buffer.concat([Buffer.alloc(128 * MAX_LOG_ENTRY + 3, 0xfe), Buffer.from('\na\nb\n')]);
    await write('stdout', first);
    const calls = t.mock.method(writer.handles.driver, 'writeFile');
    await write('stdout', rest);
    await writer.close();
    assert.ok(calls.mock.callCount() < 16);
    const options = { streams: [1], tail: Infinity, tty: true };
    const output = await readContainerLogs(container, {}, options);
    assert.ok(output.equals(Buffer.concat([first, rest])));
    const last = await readContainerLogs(container, {}, { ...options, tail: 2 });
    assert.equal(last.toString(), 'a\nb\n');
  });

  test(Type + ' tail counts whole lines across rotations and bounded output batches', async (t) => {
    const { container, writer, write, read } = await fixture(t,
      { Type, Config: { 'max-size': '300k', 'max-file': '16', compress: 'true' } });
    const line = 'x'.repeat(2 * 1024 * 1024 + 5) + '\n';
    await write('stdout', 'older\n' + line);
    await write('stderr', 'last\n');
    await writer.close();
    assert.equal(await read({ tail: 1 }), 'last\n');
    const chunks = [];
    for await (const bytes of streamContainerLogs(container, {}, { streams: [1, 2], tail: 2, tty: true, timestamps: true },
      new AbortController().signal)) {chunks.push(bytes);}
    // The last piece and the next short line can share a read batch.
    assert.ok(chunks.every((chunk) => chunk.length <= 1024 * 1024 + 64 * 1024));
    const output = Buffer.concat(chunks).toString();
    assert.equal(output.match(/^\S+Z /gm)?.length, 2);
    assert.ok(output.replace(/^\S+Z /gm, '') === line + 'last\n');
    assert.ok(await read({ tail: 1, streams: [1] }) === line);
  });

  test(Type + ' tail follows a line that began before its first read', async (t) => {
    const { container, writer, write } = await fixture(t, { Type });
    const start = 'x'.repeat(65 * MAX_LOG_ENTRY);
    await write('stdout', 'older\n' + start);
    const runtime = { async refreshState() {
      await write('stdout', 'end\n');
      await writer.close();
      return container;
    } };
    const chunks = [];
    for await (const bytes of streamContainerLogs(container, runtime, { streams: [1], tail: 1, follow: true, tty: true },
      new AbortController().signal)) {chunks.push(bytes);}
    assert.ok(Buffer.concat(chunks).equals(Buffer.from(start + 'end\n')));
  });

  test(Type + ' keeps a full unterminated record separate across restarts', async (t) => {
    const { container, writer, write, read } = await fixture(t, { Type });
    const partial = 'a'.repeat(MAX_LOG_ENTRY);
    await write('stdout', 'old\n' + partial);
    await writer.close();
    const next = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, { Type });
    next.stdout.write('new\n');
    await next.close();
    assert.ok(await read({ tail: 1 }) === 'new\n');
    assert.ok(await read({ tail: 2 }) === partial + 'new\n');
    assert.equal((await read({ tail: 2, timestamps: true })).split('Z ').length, 3);
  });

  test(Type + ' ends an exact-size line before a different stream in the next run', async (t) => {
    const { container, writer, write, read } = await fixture(t, { Type });
    const partial = 'a'.repeat(MAX_LOG_ENTRY);
    await write('stdout', partial);
    await write('stderr', 'one\ntwo\n');
    await writer.close();
    assert.ok(await read({ tail: 1 }) === partial);
    const next = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, { Type });
    next.stderr.write('new\n');
    await next.close();
    assert.ok(await read({}) === 'one\ntwo\n' + partial + 'new\n');
    assert.ok(await read({ tail: 1 }) === 'new\n');
    assert.ok(await read({ tail: 2 }) === partial + 'new\n');
    const output = await storedOutput(container);
    try {
      const parts = await Array.fromAsync(output.read());
      assert.ok(parts.every(({ data }) => data.length > 0));
      assert.ok(Buffer.concat(parts.map(({ data }) => data)).equals(Buffer.from(partial + 'one\ntwo\nnew\n')));
    } finally {await output.close();}
  });

  test(Type + ' counts an exact MiB only where it was emitted, before later stderr', async (t) => {
    const { container, writer, write, read } = await fixture(t, { Type });
    const first = 'x'.repeat(1024 * 1024);
    await write('stdout', first);
    await write('stderr', 'later\n');
    await writer.close();
    assert.ok(await read({ tail: 1 }) === 'later\n');
    assert.ok(await read({ tail: 2 }) === first + 'later\n');
    const next = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, { Type });
    next.stdout.write('next run\n');
    await next.close();
    assert.ok(await read({ tail: 2 }) === 'later\nnext run\n');
  });

  test(Type + ' since and until accept the microseconds printed by the log reader', async (t) => {
    const { container, writer, read } = await fixture(t, { Type });
    await writer.close();
    const [segment] = await listLogSegments(container);
    const time = 1_700_000_000_123.456;
    const records = ['before\n', 'at\n', 'after\n'].map((text, index) =>
      encodeDriverLog({ type: Type }, 1, Buffer.from(text), time + (index - 1) / 1000, {}));
    await appendFile(driverLogPath(segment, Type), Buffer.concat(records));
    const at = (await read({ timestamps: true })).split('\n')[1].split(' ')[0];
    const options = (key) => parseLogOptions(new URLSearchParams({ stdout: '1', [key]: at }));
    assert.equal(await read(options('since')), 'at\nafter\n');
    assert.equal(await read(options('until')), 'before\n');
  });
}

test('Following a log goes through new files and has the last lines', { timeout: 20_000 }, async (t) => {
  const { container, writer, write } = await fixture(t, { Type: 'json-file', Config: { 'max-size': '2k', 'max-file': '100', compress: 'true' } });
  container.state.running = true;
  const runtime = { refreshState: async () => container };
  await write('stdout', 'before\n');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const reading = (async () => {
    let text = '';
    for await (const bytes of streamContainerLogs(container, runtime, { streams: [1, 2], tail: 0, follow: true, tty: true }, controller.signal)) {text += bytes;}
    return text;
  })();
  await new Promise((resolve) => setTimeout(resolve, 50));
  let expected = '';
  for (let index = 0; index < 300; index++) {
    expected += 'line ' + index + '\n';
    await write('stdout', 'line ' + index + '\n');
    if (index % 100 === 50) {await new Promise((resolve) => setTimeout(resolve, 150));}
  }
  await write('stdout', 'end');
  // Nothing but the end of the writer tells that the container has ended.
  await writer.close();
  assert.equal(await reading, expected + 'end');
});

test('A log goes on in the old file when a new one cannot be opened', async (t) => {
  const { root, container, writer, write, read } = await fixture(t, { Type: 'json-file', Config: { 'max-size': '10', 'max-file': '3' } });
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  await write('stdout', 'one\n');
  const directory = container.stdoutPath + '.segments';
  await writeFile(join(directory, '0000000000000002'), 'not a directory');
  await write('stdout', 'two\n');
  assert.equal(await read({}), 'one\ntwo\n');
  assert.match(errors.join(), /Container log rotation failed/);
  await rm(join(directory, '0000000000000002'));
  await write('stdout', 'three\n');
  await writer.close();
  assert.equal(await read({}), 'one\ntwo\nthree\n');
  assert.equal((await listLogSegments(container)).length, 2);
  assert.ok(root);
});

test('A tail never begins within a line when both streams have long lines', async (t) => {
  for (const Type of ['json-file', 'local']) {
    const { writer, write, read } = await fixture(t, { Type });
    await write('stdout', 'first\n' + 'A'.repeat(20_000));
    await write('stderr', 'e1\n');
    await write('stdout', 'A\n');
    await write('stderr', 'e2\n');
    await writer.close();
    assert.equal(await read({ tail: 2 }), 'A'.repeat(20_001) + '\ne2\n');
    assert.equal(await read({ tail: 3 }), 'e1\n' + 'A'.repeat(20_001) + '\ne2\n');
  }
});

test('Older JSON records with one timestamp and no continuation flags still form a single line', async (t) => {
  const { container, read } = await fixture(t, { Type: 'json-file' });
  const time = '2026-01-01T00:00:00.000Z';
  const first = 'x'.repeat(MAX_LOG_ENTRY);
  const records = [first, 'end\n'].map((log) => JSON.stringify({ log, stream: 'stdout', time }) + '\n');
  await appendFile(driverLogPath(container, 'json-file'), records.join(''));
  assert.ok(await read({ tail: 1, timestamps: true }) === '2026-01-01T00:00:00.000000000Z ' + first + 'end\n');
});

test('A long line that began before the requested time does not end the search for later lines', async (t) => {
  const { container, read } = await fixture(t, { Type: 'json-file' });
  const time = (seconds) => new Date(1_700_000_000_000 + seconds * 1000).toISOString();
  const record = (log, stream, seconds, more) => JSON.stringify({ log, stream, time: time(seconds), ...more }) + '\n';
  await appendFile(driverLogPath(container, 'json-file'), record('A'.repeat(16384), 'stdout', 0)
    + [1, 2, 3, 4, 5].map((index) => record('e' + index + '\n', 'stderr', 10 + index)).join('')
    + record('A\n', 'stdout', 0, { continues: true }) + record('e6\n', 'stderr', 16));
  assert.equal(await read({ tail: 3, since: 1_700_000_005_000 }), 'e4\ne5\ne6\n');
});

test('A record that was cut off by a crash does not harm those of the next run', async (t) => {
  for (const [Type, torn] of [['json-file', '{"log":"half a rec'], ['local', Buffer.from([0, 0, 0, 40, 10, 6, 115])], ['local', Buffer.concat([Buffer.from([0, 0, 1, 0]), Buffer.alloc(100, 7)])]]) {
    const { container, writer, write, read } = await fixture(t, { Type });
    await write('stdout', 'before\n');
    await writer.close();
    const [segment] = await listLogSegments(container);
    await appendFile(driverLogPath(segment, Type), torn);
    const next = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, { Type });
    next.stdout.write('after\nend\n');
    await next.close();
    assert.equal(await read({}), 'before\nafter\nend\n');
    assert.equal(await read({ tail: 2 }), 'after\nend\n');
  }
});

test('The last line of a run stays apart from the first of the next one', async (t) => {
  for (const Type of ['json-file', 'local']) {
    const { container, writer, write, read } = await fixture(t, { Type });
    await write('stdout', 'one\nBye');
    await writer.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const since = Date.now();
    const next = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, { Type });
    next.stdout.write('hello\n');
    await next.close();
    assert.equal(await read({}), 'one\nByehello\n');
    assert.equal(await read({ since }), 'hello\n');
    assert.equal(await read({ until: since }), 'one\nBye');
    assert.equal(await read({ tail: 1 }), 'hello\n');
    assert.match(await read({ timestamps: true, tail: 2 }), /^\S+Z Bye\S+Z hello\n$/);
  }
});

const pause = (time) => new Promise((resolve) => setTimeout(resolve, time));
const numbers = (from, to) => Array.from({ length: to - from }, (_, index) => 'line ' + (from + index) + '\n').join('');

test('A follower gets every line, although each rotation removes the last file', { timeout: 30_000 }, async (t) => {
  const { container, writer, write } = await fixture(t, { Type: 'json-file', Config: { 'max-size': '20k' } });
  container.state.running = true;
  let text = '';
  const reading = (async () => {
    for await (const bytes of streamContainerLogs(container, { refreshState: async () => container },
      { streams: [1, 2], tail: Infinity, follow: true, tty: true }, new AbortController().signal)) {text += bytes;}
  })();
  await pause(50);
  for (let index = 0; index < 5000; index += 50) {
    await write('stdout', numbers(index, index + 50));
    await pause(1);
  }
  await writer.close();
  await reading;
  assert.equal((await listLogSegments(container)).length, 1);
  assert.equal(text, numbers(0, 5000));
});

test('A slow reader gets the files that a rotation removes while it reads', { timeout: 30_000 }, async (t) => {
  const { container, writer, write } = await fixture(t, { Type: 'local', Config: { 'max-size': '20k', 'max-file': '3', compress: 'false' } });
  await write('stdout', numbers(0, 3000));
  const chunks = [];
  for await (const bytes of streamContainerLogs(container, {}, { streams: [1, 2], tail: Infinity, tty: true }, new AbortController().signal)) {
    if (!chunks.length) {for (let index = 3000; index < 9000; index += 1000) {await write('stdout', numbers(index, index + 1000));}}
    chunks.push(bytes);
  }
  await writer.close();
  const lines = Buffer.concat(chunks).toString().split(/(?<=\n)/);
  assert.ok(lines.length > 500);
  assert.equal(lines.join(''), numbers(3000 - lines.length, 3000));
});

test('A follower that stops reading does not keep more than a few removed files', { timeout: 30_000 }, async (t) => {
  const { container, writer, write } = await fixture(t, { Type: 'json-file', Config: { 'max-size': '1k' } });
  const files = await LogFiles.open(container, true);
  for (let index = 0; index < 400; index += 5) {await write('stdout', numbers(index, index + 5));}
  assert.equal(files.files.length, 16);
  await files.close();
  await writer.close();
});

test('Compression does not hold up the container', { timeout: 30_000 }, async (t) => {
  const { container, writer, write } = await fixture(t, { Type: 'json-file', Config: { 'max-size': '200k', 'max-file': '3', compress: 'true' } });
  let finish;
  writer.compression = new Promise((resolve) => {finish = resolve;});
  await write('stdout', numbers(0, 100));
  finish();
  await write('stdout', numbers(100, 9000));
  await writer.close();
  const [first] = await listLogSegments(container);
  await assert.rejects(open(driverLogPath(first, 'json-file')), { code: 'ENOENT' });
  await (await open(driverLogPath(first, 'json-file') + '.gz')).close();
});
