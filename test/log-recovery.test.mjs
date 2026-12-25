import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { driverLogPath } from '../dist/containers/log-format.js';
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
