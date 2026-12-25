import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

test('attach before restarting an exited container streams the next run', { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-attach-'));
  const controller = new AbortController();
  t.after(async () => {controller.abort(); await rm(root, { recursive: true, force: true });});
  const container = { id: 'container', config: {}, stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'),
    state: { status: 'exited', running: false, startedAt: 'first' } };
  const run = async (output) => {
    const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath);
    writer.stdout.write(output);
    await writer.close();
  };
  await run('old output');
  const store = { get: async () => container };
  const runtime = { refreshState: async () => container };
  const session = await prepareContainerAttach(store, runtime, container.id, new URLSearchParams('stream=1&stdout=1'));
  const chunks = [];
  let finished = false;
  const streaming = session.run(Readable.from([]), async (chunk) => {chunks.push(chunk);}, controller.signal, () => {})
    .then(() => {finished = true;});
  await delay(100);
  assert.equal(finished, false);
  await run('new output');
  container.state = { status: 'exited', running: false, startedAt: 'second' };
  await streaming;
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes[0], 1);
  assert.equal(bytes.subarray(8).toString(), 'new output');
});

test('attach preserves stdout and stderr journal order during replay and streaming', { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-attach-order-'));
  const controller = new AbortController();
  const container = { id: 'container', config: {}, stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'),
    state: { status: 'running', running: true, startedAt: 'first' } };
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath);
  t.after(async () => {controller.abort(); await writer.close(); await rm(root, { recursive: true, force: true });});
  const store = { get: async () => container };
  const runtime = { refreshState: async () => container };
  const write = (stream, text) => new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));
  const collect = async (session) => {
    const chunks = [];
    await session.run(Readable.from([]), async (chunk) => {chunks.push(chunk);}, controller.signal, () => {});
    const bytes = Buffer.concat(chunks);
    const frames = [];
    for (let offset = 0; offset < bytes.length;) {
      const size = bytes.readUInt32BE(offset + 4);
      frames.push([bytes[offset], bytes.subarray(offset + 8, offset + 8 + size).toString()]);
      offset += 8 + size;
    }
    return frames;
  };
  const live = await prepareContainerAttach(store, runtime, container.id, new URLSearchParams('stream=1&stdout=1&stderr=1'));
  const streaming = collect(live);
  await write(writer.stderr, 'error');
  await write(writer.stdout, 'output');
  await write(writer.stderr, 'last\n');
  await write(writer.stderr, 'end\n');
  await writer.close();
  container.state = { status: 'exited', running: false, startedAt: 'first' };
  const expected = [[2, 'error'], [1, 'output'], [2, 'last\n'], [2, 'end\n']];
  assert.deepEqual(await streaming, expected);
  const replay = await prepareContainerAttach(store, runtime, container.id, new URLSearchParams('logs=1&stdout=1&stderr=1'));
  assert.deepEqual(await collect(replay), [[2, 'errorlast\nend\n'], [1, 'output']]);
});
