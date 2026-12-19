import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-stream-'));
  const container = { id: 'container', stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'),
    config: { Tty: false, OpenStdin: true }, hostConfig: { LogConfig: { Type: 'json-file' } },
    state: { running: true, status: 'running', startedAt: 'first' } };
  const store = { dataRoot: root, async get() {return container;} };
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath);
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  engine.runtime.refreshState = async () => container;
  const stdin = new PassThrough();
  engine.runtime.stdin = () => stdin;
  const write = (stream, data) => new Promise((resolve, reject) => writer[stream].write(data, (error) => error ? reject(error) : resolve()));
  t.after(async () => {stdin.destroy(); await writer.close(); await rm(root, { recursive: true, force: true });});
  return { container, store, engine, writer, stdin, write };
}

function frames(chunks) {
  return chunks.map((chunk) => {
    assert.equal(chunk.length, chunk.readUInt32BE(4) + 8);
    return [chunk[0], chunk.subarray(8).toString()];
  });
}

test('Container log streaming filters, tails, follows and stops with the original process', { timeout: 10000 }, async (t) => {
  const { container, engine, write } = await fixture(t);
  await write('stdout', 'first\npart');
  await write('stderr', 'error\n');
  await write('stdout', 'ial\nlast\n');
  const query = (value) => new URLSearchParams(value);
  const output = await engine.logs(container.id, query('stdout=1&stderr=1&tail=2'), true);
  assert.equal(output.toString(), 'error\nlast\n');
  await assert.rejects(engine.validateLogs(container.id, query('stdout=0')), { statusCode: 400 });
  await assert.rejects(engine.validateLogs(container.id, query('stdout=1&tail=-2')), { statusCode: 400 });
  await assert.rejects(engine.validateLogs(container.id, query('stdout=1&since=invalid')), { statusCode: 400 });
  const initial = [];
  for await (const chunk of engine.streamLogs(container.id, query('stdout=1&stderr=1&tail=2'), new AbortController().signal)) {
    initial.push(chunk);
  }
  assert.deepEqual(frames(initial), [[2, 'error\n'], [1, 'last\n']]);

  const controller = new AbortController();
  let started;
  const ready = new Promise((resolve) => {started = resolve;});
  engine.runtime.refreshState = async () => {started(); return container;};
  const follow = engine.streamLogs(container.id, query('stdout=1&follow=1&tail=0&timestamps=1'), controller.signal);
  const next = follow.next();
  await ready;
  await write('stdout', 'followed\n');
  const line = await next;
  assert.match(frames([line.value])[0][1], /^\d{4}-\d\d-\d\dT.*Z followed\n$/);
  container.state.startedAt = 'second';
  assert.equal((await follow.next()).done, true);

  const cancelled = new AbortController();
  const pending = engine.streamLogs(container.id, query('stdout=1&follow=1&tail=0'), cancelled.signal).next();
  cancelled.abort();
  assert.equal((await pending).done, true);
  container.hostConfig.LogConfig = { Type: 'none' };
  await assert.rejects(engine.logs(container.id, query('stdout=1')), { statusCode: 501 });
});

test('Attach replays logs and handles detach keys across input chunks', { timeout: 10000 }, async (t) => {
  const { container, store, engine, stdin, write } = await fixture(t);
  await write('stdout', 'output\n');
  await write('stderr', 'problem\n');
  const replay = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('logs=1&stdout=1&stderr=1'));
  const replayed = [];
  assert.equal(replay.contentType, 'application/vnd.docker.multiplexed-stream');
  await replay.run(new PassThrough(), async (chunk) => {replayed.push(chunk);}, new AbortController().signal, () => {});
  assert.deepEqual(frames(replayed), [[1, 'output\n'], [2, 'problem\n']]);

  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams()), { statusCode: 400 });
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('logs=1&stdin=1')),
    { statusCode: 400 });
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=1&detachKeys=invalid')),
    { statusCode: 400 });
  container.state.paused = true;
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=1')), { statusCode: 409 });
  container.state.paused = false;
  container.config.OpenStdin = false;
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=1&stdin=1')),
    { statusCode: 409 });
  container.config.OpenStdin = true;

  const attach = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1&stdout=1&detachKeys=ctrl-p,ctrl-q'));
  const input = new PassThrough();
  const controller = new AbortController();
  const received = [];
  stdin.on('data', (chunk) => received.push(chunk));
  let detached = false;
  const running = attach.run(input, async () => {}, controller.signal, () => {detached = true; controller.abort();});
  input.write('hello');
  input.write(Buffer.from([16]));
  input.write(Buffer.from([17]));
  await running;
  assert.equal(detached, true);
  assert.equal(Buffer.concat(received).toString(), 'hello');
  input.destroy();
});

test('Attach accepts literal, control and DEL detach sequences', { timeout: 10000 }, async (t) => {
  const { container, store, engine } = await fixture(t);
  for (const [keys, bytes, expected] of [
    ['a,!', [97, 33], 'before'],
    ['DEL', [127], 'before'],
    ['ctrl-\\,ctrl-]', [28, 29], 'before'],
    ['ctrl-@,ctrl-^,ctrl-_', [0, 30, 31], 'before'],
    ['x,x,y', [120, 120, 120, 121], 'beforex'],
  ]) {
    const stdin = new PassThrough();
    const input = new PassThrough();
    engine.runtime.stdin = () => stdin;
    const received = [];
    stdin.on('data', (chunk) => received.push(chunk));
    const query = new URLSearchParams({ stream: '1', stdin: '1', detachKeys: keys });
    const attach = await prepareContainerAttach(store, engine.runtime, container.id, query);
    const controller = new AbortController();
    let detached = false;
    const running = attach.run(input, async () => {}, controller.signal, () => {detached = true; controller.abort();});
    input.write('before');
    for (const byte of bytes) {input.write(Buffer.from([byte]));}
    await running;
    assert.equal(detached, true, keys);
    assert.equal(Buffer.concat(received).toString(), expected, keys);
    input.destroy();
    stdin.destroy();
  }
  for (const keys of ['', 'é', 'ctrl-?', 'ctrl-,', 'a,,b']) {
    await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id,
      new URLSearchParams({ stream: '1', detachKeys: keys })), { statusCode: 400 }, keys);
  }
});

test('Historical logs finish immediately for stopped containers and cancelled readers', async (t) => {
  const { container, engine, write } = await fixture(t);
  await write('stdout', 'first\nsecond\n');
  await write('stderr', 'last\n');
  container.state.running = false;
  const query = new URLSearchParams('stdout=1&stderr=1&follow=1&tail=2');
  const stream = engine.streamLogs(container.id, query, new AbortController().signal);
  assert.deepEqual(frames([(await stream.next()).value, (await stream.next()).value]), [[1, 'second\n'], [2, 'last\n']]);
  assert.equal((await stream.next()).done, true);

  const controller = new AbortController();
  const cancelled = engine.streamLogs(container.id, new URLSearchParams('stdout=1&stderr=1'), controller.signal);
  assert.deepEqual(frames([(await cancelled.next()).value]), [[1, 'first\n']]);
  controller.abort();
  assert.equal((await cancelled.next()).done, true);
  assert.equal((await engine.streamLogs(container.id, query, controller.signal).next()).done, true);
});

test('Following logs stops at the requested time and flushes a partial line', { timeout: 10000 }, async (t) => {
  const { container, engine, write } = await fixture(t);
  const ready = Promise.withResolvers();
  engine.runtime.refreshState = async () => {ready.resolve(); return container;};
  const query = new URLSearchParams({ stdout: '1', follow: '1', tail: '0', until: String((Date.now() + 300) / 1000) });
  const stream = engine.streamLogs(container.id, query, new AbortController().signal);
  const next = stream.next();
  await ready.promise;
  await write('stdout', 'unfinished');
  const result = await next;
  assert.deepEqual(frames([result.value]), [[1, 'unfinished']]);
  assert.equal((await stream.next()).done, true);
});
