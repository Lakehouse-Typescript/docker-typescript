import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { containerLogEventsPath, logCursors, logSegment, logSegmentsDirectory, readLogBatch } from '../dist/containers/log-storage.js';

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
