import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { containerLogEventsPath, logCursors, logSegment, logSegmentsDirectory, readLogBatch } from '../dist/containers/log-storage.js';
import { readLogIndex } from '../dist/containers/log-index.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}

test('Legacy log cursors read only appended bytes until a journal appears', async (t) => {
  const paths = await fixture(t);
  await writeFile(paths.stdoutPath, 'old stdout\n');
  const cursors = await logCursors(paths);
  assert.equal(cursors.get(-1), 11);
  assert.equal(cursors.get(-2), 0);
  await appendFile(paths.stdoutPath, 'new stdout\n');
  await writeFile(paths.stderrPath, 'new stderr\n');
  const added = await readLogBatch(paths, [1, 2], cursors);
  assert.deepEqual(added.map(({ stream, content }) => [stream, content.toString()]), [[1, 'new stdout\n'], [2, 'new stderr\n']]);
  assert.deepEqual(await readLogBatch(paths, [1, 2], cursors), []);
  const journal = [{ version: 1, base: { stdout: 22, stderr: 11 } }, { stream: 1, time: 1234, offset: 22, length: 5 }];
  await appendFile(paths.stdoutPath, 'next\n');
  await writeFile(containerLogEventsPath(paths.stdoutPath), journal.map(JSON.stringify).join('\n') + '\n');
  const indexed = await readLogBatch(paths, [1, 2], cursors);
  assert.deepEqual(indexed.map(({ time, content }) => [time, content.toString()]), [[1234, 'next\n']]);
});

test('Empty log journals initialize missing legacy cursors and skip absent streams', async (t) => {
  const paths = await fixture(t);
  await writeFile(containerLogEventsPath(paths.stdoutPath), '');
  const cursors = await logCursors(paths);
  assert.deepEqual([...cursors], [[0, 0], [-1, 0], [-2, 0]]);
  const replay = await readLogBatch(paths, [1, 2], new Map([[0, 0]]), false);
  assert.deepEqual(replay, []);
});

test('Log replay reads compressed rotated segments and drops expired cursors', async (t) => {
  const paths = await fixture(t);
  const first = logSegment(paths.stdoutPath, 1);
  const second = logSegment(paths.stdoutPath, 2);
  await mkdir(dirname(first.stdoutPath), { recursive: true });
  await mkdir(dirname(second.stdoutPath), { recursive: true });
  await writeFile(first.stdoutPath + '.gz', gzipSync(Buffer.from('old\nfirst\n')));
  await writeFile(first.stderrPath + '.gz', gzipSync(Buffer.from('error\n')));
  await writeFile(containerLogEventsPath(first.stdoutPath), [
    { version: 1, base: { stdout: 4, stderr: 0 } },
    { stream: 2, time: 1000, offset: 0, length: 6 },
    { stream: 1, time: 1001, offset: 4, length: 6 },
  ].map(JSON.stringify).join('\n') + '\n');
  await writeFile(second.stdoutPath, 'second\n');
  await writeFile(containerLogEventsPath(second.stdoutPath), JSON.stringify({ stream: 1, time: 1002, offset: 0, length: 7 }) + '\n');
  const replay = await readLogBatch(paths, [1, 2]);
  assert.deepEqual(replay.map(({ stream, content }) => [stream, content.toString()]),
    [[1, 'old\n'], [2, 'error\n'], [1, 'first\n'], [1, 'second\n']]);
  const cursors = await logCursors(paths);
  await rm(dirname(first.stdoutPath), { recursive: true });
  assert.deepEqual(await readLogBatch(paths, [1, 2], cursors), []);
  assert.equal(cursors.has(1), false);
  assert.ok(logSegmentsDirectory(paths.stdoutPath).endsWith('.segments'));
});

test('Log indexes skip malformed JSON and non-record entries', async (t) => {
  const paths = await fixture(t);
  const indexPath = containerLogEventsPath(paths.stdoutPath);
  const contents = [
    '{invalid json', 'null', '[]',
    JSON.stringify({ version: 1, base: { stdout: -1, stderr: 0 } }),
    JSON.stringify({ stream: 1, time: 1234, offset: 0, length: 4 }),
  ].join('\n') + '\n';
  await writeFile(indexPath, contents);
  const index = await readLogIndex(indexPath, 8);
  assert.equal(index.cursor, Buffer.byteLength(contents));
  assert.deepEqual(index.events, [{ stream: 1, time: 1234, offset: 0, length: 4 }]);
  assert.equal(index.base, undefined);
  assert.deepEqual(await readLogIndex(join(paths.stdoutPath, 'missing'), 12), { events: [], cursor: 12 });
  await assert.rejects(readLogIndex('\0'), { code: 'ERR_INVALID_ARG_VALUE' });
});

test('Log indexes tolerate a journal truncated after its size is read', async (t) => {
  const paths = await fixture(t);
  const indexPath = containerLogEventsPath(paths.stdoutPath);
  await writeFile(indexPath, JSON.stringify({ stream: 1, time: 1234, offset: 0, length: 4 }) + '\n');
  const originalOpen = fs.promises.open;
  fs.promises.open = async (path, ...args) => {
    const handle = await originalOpen(path, ...args);
    if (path === indexPath) {
      const stat = handle.stat.bind(handle);
      handle.stat = async (...statArgs) => {
        const result = await stat(...statArgs);
        await fs.promises.truncate(indexPath, 0);
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await readLogIndex(indexPath), { events: [], cursor: 0 });
  } finally {
    fs.promises.open = originalOpen;
    syncBuiltinESMExports();
  }
});

test('Legacy log replay reports unexpected errors while reading offsets', async (t) => {
  const paths = await fixture(t);
  await writeFile(paths.stdoutPath, 'legacy\n');
  await writeFile(containerLogEventsPath(paths.stdoutPath), '');
  paths.stderrPath = '\0';
  await assert.rejects(readLogBatch(paths, [1], new Map([[0, 0]]), true), { code: 'ERR_INVALID_ARG_VALUE' });
});

test('Legacy log replay reports unexpected stream open errors', async (t) => {
  const paths = await fixture(t);
  await writeFile(containerLogEventsPath(paths.stdoutPath), '');
  paths.stderrPath = '\0';
  await assert.rejects(readLogBatch(paths, [2], new Map([[0, 0]])), { code: 'ERR_INVALID_ARG_VALUE' });
});

test('Log replay tolerates short indexed files and reports unreadable rotated files', async (t) => {
  const paths = await fixture(t);
  await writeFile(paths.stdoutPath, 'short');
  await writeFile(containerLogEventsPath(paths.stdoutPath), JSON.stringify({ stream: 1, time: 1234, offset: 100, length: 2 }) + '\n');
  assert.deepEqual(await readLogBatch(paths, [1], new Map([[0, 0]]), false), []);

  await rm(paths.stdoutPath);
  await mkdir(paths.stdoutPath + '.gz');
  await assert.rejects(readLogBatch(paths, [1], new Map([[0, 0]]), false), { code: 'EISDIR' });
});

test('A client that is attached while a container starts keeps its first output', async (t) => {
  const paths = await fixture(t);
  const journal = containerLogEventsPath(paths.stdoutPath);
  // The journal has no format when the reader looks for it, but has one right afterwards.
  const original = fs.promises.open;
  let writer;
  let raced = false;
  fs.promises.open = async (path, ...args) => {
    if (path !== journal || raced || args[0] !== 'r') {return original(path, ...args);}
    raced = true;
    writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath);
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  syncBuiltinESMExports();
  t.after(() => {fs.promises.open = original; syncBuiltinESMExports();});
  const cursors = new Map();
  assert.deepEqual(await readLogBatch(paths, [1, 2], cursors), []);
  assert.equal(raced, true);
  writer.stdout.write('first output\n');
  await writer.close();
  assert.equal(Buffer.concat((await readLogBatch(paths, [1, 2], cursors)).map(({ content }) => content)).toString(), 'first output\n');
  assert.deepEqual(await readLogBatch(paths, [1, 2], cursors), []);
});
