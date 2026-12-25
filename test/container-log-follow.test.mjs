import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';

function engineFor(container, runtime) {
  return Object.assign(Object.create(ContainerEngine.prototype), {
    containers: { get: async () => container }, runtime, logReaders: new Map(),
  });
}

test('Journal following ends after a container stops or the requested time arrives', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-journal-follow-'));
  const command = join(root, 'journalctl');
  const entry = JSON.stringify({ MESSAGE: 'line', PRIORITY: '6', __REALTIME_TIMESTAMP: String(Date.now() * 1000) });
  await writeFile(command, '#!' + process.execPath + '\nprocess.stdout.write(' + JSON.stringify(entry + '\n')
    + '); setInterval(() => {}, 1000);\n');
  await chmod(command, 0o700);
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(async () => {process.env.PATH = path; await rm(root, { recursive: true, force: true });});
  const container = { id: 'test', config: {}, hostConfig: { LogConfig: { Type: 'journald' } },
    state: { running: true, startedAt: 'first' } };
  let calls = 0;
  let stopped = false;
  const runtime = { async refreshState() {
    calls++;
    return stopped ? { ...container, state: { running: false, startedAt: 'second' } } : container;
  } };
  const engine = engineFor(container, runtime);
  const stream = engine.streamLogs('test', new URLSearchParams('stdout=1&follow=1'), new AbortController().signal);
  assert.equal((await stream.next()).value.subarray(8).toString(), 'line\n');
  stopped = true;
  assert.equal((await stream.next()).done, true);
  assert.ok(calls >= 2);

  runtime.refreshState = async () => container;
  const until = String((Date.now() + 3000) / 1000);
  const timed = engine.streamLogs('test', new URLSearchParams({ stdout: '1', follow: '1', until }), new AbortController().signal);
  assert.equal((await timed.next()).value.subarray(8).toString(), 'line\n');
  assert.equal((await timed.next()).done, true);
});

test('Plugin log streams filter output, assemble partial lines and propagate failures', async () => {
  const container = { id: 'test', config: {}, logPluginRead: true, hostConfig: { LogConfig: { Type: 'example' } },
    state: { running: true, startedAt: 'first' } };
  const runtime = {
    canReadPluginLogs: async () => true,
    async *readPluginLogs() {
      yield { stream: 2, time: 1000, content: Buffer.from('ignored\n') };
      yield { stream: 1, time: 1000, content: Buffer.from('part') };
      yield { stream: 1, time: 1000, content: Buffer.from('ial\nlast') };
    },
  };
  const engine = engineFor(container, runtime);
  const chunks = [];
  for await (const chunk of engine.streamLogs('test', new URLSearchParams('stdout=1'), new AbortController().signal)) {chunks.push(chunk);}
  const header = (length) => '\x01\0\0\0\0\0\0' + String.fromCharCode(length);
  assert.equal(Buffer.concat(chunks).toString(), header(8) + 'partial\n' + header(4) + 'last');
  runtime.readPluginLogs = async function* () {throw new Error('driver failed');};
  await assert.rejects(async () => {
    for await (const chunk of engine.streamLogs('test', new URLSearchParams('stdout=1'), new AbortController().signal)) {void chunk;}
  }, /driver failed/);
});
