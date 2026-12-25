import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { containerLogEventsPath, listLogSegments } from '../dist/containers/log-storage.js';
import { driverLogPath } from '../dist/containers/log-format.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { subscribeLiveOutput } from '../dist/containers/live-output.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}

function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
}

test('Log writer closes partial opens and restores truncated legacy files', async (t) => {
  const paths = await fixture(t);
  await assert.rejects(ContainerLogWriter.open(paths.stdoutPath, join(paths.root, 'missing', 'stderr.log'),
    { Type: 'json-file' }), { code: 'ENOENT' });

  await writeFile(paths.stdoutPath, 'old\n');
  await writeFile(paths.stderrPath, '');
  await writeFile(containerLogEventsPath(paths.stdoutPath), JSON.stringify({ version: 1, base: { stdout: 20, stderr: 0 } }) + '\n');
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' });
  await writer.close();
  const records = (await readFile(driverLogPath(paths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(({ log }) => log), ['old\n']);

  const indexedPaths = await fixture(t);
  await writeFile(indexedPaths.stdoutPath, 'old\nnext\n');
  await writeFile(indexedPaths.stderrPath, '');
  await writeFile(containerLogEventsPath(indexedPaths.stdoutPath), [
    { version: 1, base: { stdout: 4, stderr: 0 } },
    { stream: 1, time: 1234, offset: 4, length: 5 },
  ].map(JSON.stringify).join('\n') + '\n');
  const indexed = await ContainerLogWriter.open(indexedPaths.stdoutPath, indexedPaths.stderrPath, { Type: 'json-file' });
  await indexed.close();
  const indexedRecords = (await readFile(driverLogPath(indexedPaths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(indexedRecords.map(({ log }) => log), ['old\n', 'next\n']);
});

test('Log writer reports missing remote context before opening transports', async (t) => {
  const paths = await fixture(t);
  await assert.rejects(ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath,
    { Type: 'gelf', Config: { 'gelf-address': 'udp://127.0.0.1:12201' } }), /Container logging identity is unavailable/);
  await assert.rejects(ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, undefined, {}, 'container', {
    container: { hostConfig: { LogConfig: { Type: 'external-driver' } } },
  }), /Logging plugins are unavailable/);
});

test('A log that cannot be delivered or written does not stop the container', async (t) => {
  const paths = await fixture(t);
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  t.after(() => {console.error = originalError;});
  writer.transport = { async send() {}, async close() {} };
  await write(writer.stdout, 'first\n');
  writer.reports.clear();
  writer.transport.send = async () => {throw new Error('remote unavailable');};
  await write(writer.stderr, 'second\n');
  writer.reports.clear();
  writer.transport.send = async () => {throw 'remote string failure';};
  await write(writer.stdout, 'third\n');
  assert.equal(errors.length, 2);
  assert.match(String(errors[0][1]), /remote unavailable/);
  assert.match(String(errors[1][1]), /remote string failure/);
  await writer.close();
  const records = (await readFile(driverLogPath(paths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(({ log }) => log), ['first\n']);

  const failedPaths = await fixture(t);
  const failed = await ContainerLogWriter.open(failedPaths.stdoutPath, failedPaths.stderrPath, { Type: 'json-file' });
  const { driver } = failed.handles;
  const writeFileToDisk = driver.writeFile.bind(driver);
  driver.writeFile = async () => {
    await writeFileToDisk('{"log":"half a rec');
    throw new Error('ENOSPC: no space left on device');
  };
  await write(failed.stdout, 'lost\n');
  await write(failed.stdout, 'lost too\n');
  driver.writeFile = writeFileToDisk;
  await write(failed.stdout, 'kept\n');
  await failed.close();
  assert.equal(errors.length, 3);
  assert.match(errors[2].join(' '), /Container log write failed: ENOSPC/);
  const kept = (await readFile(driverLogPath(failedPaths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(kept.map(({ log }) => log), ['kept\n']);
});

test('Log writer removes failed live listeners and closes repeatedly after partial records', async (t) => {
  const paths = await fixture(t);
  let calls = 0;
  const unsubscribe = subscribeLiveOutput(paths.stdoutPath, async () => {calls++; throw new Error('closed client');});
  const live = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'none' });
  await write(live.stdout, 'discarded');
  await write(live.stdout, 'again');
  unsubscribe();
  await live.close();
  assert.equal(calls, 1);

  const recordPaths = await fixture(t);
  const writer = await ContainerLogWriter.open(recordPaths.stdoutPath, recordPaths.stderrPath, { Type: 'json-file' });
  await write(writer.stdout, 'part');
  await write(writer.stdout, 'ial\n');
  const firstClose = writer.close();
  const secondClose = writer.close();
  await Promise.all([firstClose, secondClose]);
  const records = (await readFile(driverLogPath(recordPaths, 'json-file'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(({ log }) => log), ['partial\n']);
});

test('Log writer starts a fresh segment when the latest compressed files are reopened', async (t) => {
  const paths = await fixture(t);
  const config = { Type: 'json-file', Config: { 'max-size': '1', 'max-file': '3', compress: 'true' } };
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, config);
  await write(writer.stdout, 'first\n');
  await write(writer.stdout, 'second\n');
  await write(writer.stdout, 'third\n');
  await writer.close();
  const latest = (await listLogSegments(paths)).at(-1);
  await rm(dirname(latest.stdoutPath), { recursive: true, force: true });
  const reopened = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, config);
  assert.equal((await listLogSegments(paths)).at(-1).id, latest.id);
  await reopened.close();
});

test('Log compression tolerates removed segment files and reports invalid segment paths', async (t) => {
  const config = { Type: 'json-file', Config: { 'max-size': '1', 'max-file': '2', compress: 'true' } };
  const missingPaths = await fixture(t);
  const missingWriter = await ContainerLogWriter.open(missingPaths.stdoutPath, missingPaths.stderrPath, config);
  const missingFirst = (await listLogSegments(missingPaths))[0];
  await write(missingWriter.stdout, 'first\n');
  await rm(driverLogPath(missingFirst, 'json-file'));
  await write(missingWriter.stdout, 'second\n');
  await missingWriter.close();
  assert.equal((await listLogSegments(missingPaths)).length, 2);

  const invalidPaths = await fixture(t);
  const invalidWriter = await ContainerLogWriter.open(invalidPaths.stdoutPath, invalidPaths.stderrPath, config);
  const invalidFirst = (await listLogSegments(invalidPaths))[0];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  t.after(() => {console.error = originalError;});
  await write(invalidWriter.stdout, 'first\n');
  await rm(driverLogPath(invalidFirst, 'json-file'));
  await mkdir(driverLogPath(invalidFirst, 'json-file'));
  await write(invalidWriter.stdout, 'second\n');
  await invalidWriter.close();
  assert.ok(errors.some((args) => args[0] === 'Log compression failed:'));
});
