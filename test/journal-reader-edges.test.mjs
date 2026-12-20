import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeJournalEntry, readJournalLogs } from '../dist/containers/journald.js';

async function command(t, script) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-journal-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'journalctl');
  await writeFile(path, '#!/usr/bin/env node\n' + script);
  await chmod(path, 0o755);
  return path;
}

test('Journal reads filter priorities and time ranges', async (t) => {
  const entries = [
    { MESSAGE: 'ignored', PRIORITY: '5', __REALTIME_TIMESTAMP: '1000000' },
    { MESSAGE: 'old', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' },
    { MESSAGE: [104, 105], PRIORITY: '3', __REALTIME_TIMESTAMP: '2000000' },
    { MESSAGE: 'later', PRIORITY: '6', __REALTIME_TIMESTAMP: '4000000' },
  ];
  const path = await command(t, 'process.stdout.write(' + JSON.stringify(entries.map(JSON.stringify).join('\n') + '\n') + ');');
  const logs = [];
  for await (const entry of readJournalLogs({ id: 'abc' }, { tail: Infinity, follow: false, since: 1500, until: 3000 }, path)) {
    logs.push([entry.stream, entry.time, entry.sequence, entry.content.toString()]);
  }
  assert.deepEqual(logs, [[2, 2000, 0, 'hi\n']]);
  assert.equal(decodeJournalEntry(JSON.stringify({ MESSAGE: null, PRIORITY: '6' })), undefined);
  assert.throws(() => decodeJournalEntry('[]'), { statusCode: 502 });
  assert.throws(() => decodeJournalEntry(JSON.stringify({ MESSAGE: 'x', PRIORITY: '6', __REALTIME_TIMESTAMP: 'bad' })), { statusCode: 502 });
});

test('Journal reader skips blank and irrelevant entries', async (t) => {
  const valid = { MESSAGE: 'visible', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' };
  const ignored = { MESSAGE: null, PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' };
  const path = await command(t, 'process.stdout.write(' + JSON.stringify('\n' + JSON.stringify(ignored) + '\n' + JSON.stringify(valid) + '\n') + ');');
  const entries = [];
  for await (const entry of readJournalLogs({ id: 'abc' }, { tail: Infinity, follow: false }, path)) {entries.push(entry);}
  assert.deepEqual(entries.map((entry) => entry.content.toString()), ['visible\n']);
});

test('Journal reader reports command failures and stops on cancellation', { timeout: 10000 }, async (t) => {
  const failed = await command(t, 'process.stderr.write("journal unavailable"); process.exitCode = 1;');
  const collect = async (options, path) => {
    const entries = [];
    for await (const entry of readJournalLogs({ id: 'abc' }, options, path)) {entries.push(entry);}
    return entries;
  };
  await assert.rejects(collect({ tail: 1, follow: false }, failed), /journal unavailable/);
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await collect({ tail: 1, follow: true, signal: controller.signal }, failed), []);

  const entry = JSON.stringify({ MESSAGE: 'live', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' });
  const live = await command(t, 'process.stdout.write(' + JSON.stringify(entry + '\n') + '); setInterval(() => {}, 1000);');
  const stop = new AbortController();
  const logs = readJournalLogs({ id: 'abc' }, { tail: Infinity, follow: true, signal: stop.signal }, live);
  assert.equal((await logs.next()).value.content.toString(), 'live\n');
  stop.abort();
  assert.equal((await logs.next()).done, true);
});
