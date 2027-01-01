import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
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
  const result = [];
  for (let bytes = Buffer.concat(chunks); bytes.length;) {
    const end = bytes.readUInt32BE(4) + 8;
    assert.ok(end <= bytes.length);
    result.push([bytes[0], bytes.subarray(8, end).toString()]);
    bytes = bytes.subarray(end);
  }
  return result;
}

test('Container log streaming filters, tails, follows and stops with the original process', { timeout: 10000 }, async (t) => {
  const { container, engine, write } = await fixture(t);
  await write('stdout', 'first\npart');
  await write('stderr', 'error\n');
  await write('stdout', 'ial\nlast\n');
  const query = (value) => new URLSearchParams(value);
  const output = await engine.logs(container.id, query('stdout=1&stderr=1&tail=2'), true);
  assert.equal(output.toString(), 'partial\nlast\n');
  await assert.rejects(engine.validateLogs(container.id, query('stdout=0')), { statusCode: 400 });
  assert.equal((await engine.logs(container.id, query('stdout=1&tail=-2'), true)).toString(), 'first\npartial\nlast\n');
  await assert.rejects(engine.validateLogs(container.id, query('stdout=1&since=invalid')), { statusCode: 400 });
  const initial = [];
  for await (const chunk of engine.streamLogs(container.id, query('stdout=1&stderr=1&tail=2'), new AbortController().signal)) {
    initial.push(chunk);
  }
  assert.deepEqual(frames(initial), [[1, 'partial\n'], [1, 'last\n']]);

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

  const duringPoll = new AbortController();
  const polling = engine.streamLogs(container.id, query('stdout=1&follow=1&tail=0'), duringPoll.signal).next();
  await new Promise((resolve) => setTimeout(resolve, 20));
  duringPoll.abort();
  assert.equal((await polling).done, true);
  container.hostConfig.LogConfig = { Type: 'none' };
  await assert.rejects(engine.logs(container.id, query('stdout=1')), { statusCode: 501 });
});

test('Container log readers discard chunks after cancellation', { timeout: 5000 }, async (t) => {
  const { container, engine } = await fixture(t);
  const query = (value) => new URLSearchParams(value);
  container.hostConfig.LogConfig = { Type: 'example:latest' };
  container.logPluginRead = true;
  engine.runtime.canReadPluginLogs = async () => true;
  const cancelled = new AbortController();
  engine.runtime.readPluginLogs = async function* () {
    cancelled.abort();
    yield { stream: 1, content: Buffer.from('after-cancel\n') };
  };
  const output = [];
  for await (const chunk of engine.streamLogs(container.id, query('stdout=1&follow=1'), cancelled.signal)) {
    output.push(chunk);
  }
  assert.deepEqual(output, []);

  const failed = new AbortController();
  engine.runtime.readPluginLogs = async function* () {
    failed.abort();
    throw new Error('reader closed during cancellation');
  };
  const discarded = [];
  for await (const chunk of engine.streamLogs(container.id, query('stdout=1&follow=1'), failed.signal)) {
    discarded.push(chunk);
  }
  assert.deepEqual(discarded, []);

  engine.runtime.readPluginLogs = async function* () {
    yield { stream: 1, content: Buffer.from('untimed plugin output\n'), sequence: 0 };
  };
  assert.equal((await engine.logs(container.id, query('stdout=1&since=1'))).length, 0);
});

test('Container log snapshots flush a final record without a newline', async (t) => {
  const { container, engine, write, writer } = await fixture(t);
  await write('stdout', 'final partial record');
  assert.equal((await engine.logs(container.id, new URLSearchParams('stdout=1'), true)).toString(), '');
  await writer.close();
  assert.equal((await engine.logs(container.id, new URLSearchParams('stdout=1'), true)).toString(), 'final partial record');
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
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=maybe')),
    { statusCode: 400 });
  container.state.paused = true;
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=1')), { statusCode: 409 });
  container.state.paused = false;
  container.config.OpenStdin = false;
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id, new URLSearchParams('stream=1&stdin=1')),
    { statusCode: 409 });
  container.config.OpenStdin = true;

  container.config.Tty = true;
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

test('Attach releases stdin on cancellation, detach, and normal completion', { timeout: 10_000 }, async (t) => {
  const { container, engine, writer, stdin } = await fixture(t);
  container.config.Tty = true;
  container.config.StdinOnce = true;
  const session = await engine.prepareAttach(container.id, new URLSearchParams('stream=1&stdin=1&stdout=1'));
  const received = [];
  stdin.on('data', (chunk) => received.push(chunk));
  const listeners = () => ['close', 'error', 'finish', 'unpipe'].map((event) => stdin.listenerCount(event));
  const initial = listeners();
  for (const reason of ['cancel', 'already cancelled', 'detach', 'exit']) {
    const controller = new AbortController();
    const input = new PassThrough();
    if (reason === 'already cancelled') {controller.abort();}
    const running = session.run(input, async () => {}, controller.signal, () => controller.abort());
    if (reason === 'detach') {
      input.write('before\x10\x11ignored');
    } else if (reason === 'exit') {
      container.state.running = false;
      await writer.close();
    } else {
      controller.abort();
    }
    if (reason !== 'exit') {input.write('after');}
    await running;
    assert.equal(input.listenerCount('data'), 0, reason);
    assert.deepEqual(listeners(), initial, reason);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, reason);
    assert.equal(stdin.writableEnded, false, reason);
    input.end();
  }
  assert.equal(Buffer.concat(received).toString(), 'before');
});

test('A failed attach writer ends its session while other clients keep receiving output', { timeout: 10_000 }, async (t) => {
  const { container, engine, write } = await fixture(t);
  const session = await engine.prepareAttach(container.id, new URLSearchParams('stream=1&stdout=1'));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const good = [];
  const listening = session.run(new PassThrough(), async (data) => {good.push(data);}, controller.signal, () => {});
  const failure = new Error('cannot write to client');
  const stopped = assert.rejects(session.run(new PassThrough(), async () => {throw failure;}, controller.signal, () => {}), failure);
  await write('stdout', 'first');
  await write('stdout', 'second');
  assert.equal(container.state.running, true);
  controller.abort();
  await Promise.all([stopped, listening]);
  assert.deepEqual(frames(good), [[1, 'first'], [1, 'second']]);
});

test('Container engine forwards resize, attach and stdin operations', async (t) => {
  const { container, engine, stdin } = await fixture(t);
  const calls = [];
  engine.runtime.resize = async (value, height, width) => {calls.push([value.id, height, width]);};
  await engine.resize(container.id, 27, 91);
  const session = await engine.prepareAttach(container.id, new URLSearchParams('stream=1&stdin=1'));
  assert.equal(typeof session.run, 'function');
  assert.equal(engine.containerStdin(container.id), stdin);
  assert.deepEqual(calls, [[container.id, 27, 91]]);
});

test('Attach accepts literal, control and DEL detach sequences', { timeout: 10000 }, async (t) => {
  const { container, store, engine } = await fixture(t);
  container.config.Tty = true;
  for (const [keys, bytes, expected] of [
    ['a,!', [97, 33], 'before'],
    ['DEL', [127], 'before'],
    ['ctrl-[', [27], 'before'],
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

test('Attach preserves binary stdin and overlapping detach prefixes at every split', { timeout: 10000 }, async (t) => {
  const { container, store, engine } = await fixture(t);
  container.config.Tty = true;
  container.config.StdinOnce = true;
  const prefix = Buffer.from([0, 255, 128, 10]);
  const body = Buffer.from('ababababcignored');
  for (let split = 0; split <= body.length; split++) {
    const stdin = new PassThrough();
    engine.runtime.stdin = () => stdin;
    const received = [];
    stdin.on('data', (chunk) => received.push(chunk));
    const query = new URLSearchParams({ stream: '1', stdin: '1', detachKeys: 'a,b,a,b,c' });
    const session = await prepareContainerAttach(store, engine.runtime, container.id, query);
    const controller = new AbortController();
    const input = new PassThrough();
    let detaches = 0;
    const running = session.run(input, async () => {}, controller.signal, () => {detaches++;});
    const finished = once(stdin, 'finish');
    input.write(Buffer.concat([prefix, body.subarray(0, split)]));
    input.write(body.subarray(split));
    input.end('after');
    await finished;
    controller.abort();
    await running;
    assert.equal(detaches, 1, 'split ' + split);
    assert.deepEqual(Buffer.concat(received), Buffer.concat([prefix, Buffer.from('abab')]), 'split ' + split);
  }
});

test('Attach filters replay, rejects unavailable stdin, and flushes partial detach keys', { timeout: 10000 }, async (t) => {
  const { container, store, engine, stdin, write } = await fixture(t);
  await write('stdout', 'visible\n');
  await write('stderr', 'hidden\n');
  const filtered = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('logs=1&stdout=1'));
  const output = [];
  await filtered.run(new PassThrough(), async (chunk) => {output.push(chunk);}, new AbortController().signal, () => {});
  assert.deepEqual(frames(output), [[1, 'visible\n']]);

  const cancelled = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('logs=1&stdout=1'));
  const controller = new AbortController();
  controller.abort();
  const discarded = [];
  await cancelled.run(new PassThrough(), async (chunk) => {discarded.push(chunk);}, controller.signal, () => {});
  assert.deepEqual(discarded, []);

  engine.runtime.stdin = () => undefined;
  await assert.rejects(prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1')), { statusCode: 409 });

  container.state = { running: false, status: 'exited', startedAt: 'first' };
  let stateChecks = 0;
  engine.runtime.refreshState = async () => {
    stateChecks++;
    return stateChecks === 1 ? container : { ...container, state: { running: true, status: 'running', startedAt: 'second' } };
  };
  const reconnect = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1'));
  const reconnectController = new AbortController();
  const reconnected = reconnect.run(new PassThrough(), async () => {}, reconnectController.signal, () => {});
  await delay(50);
  reconnectController.abort();
  await reconnected;

  container.state = { running: true, status: 'running', startedAt: 'first' };
  engine.runtime.refreshState = async () => container;
  engine.runtime.stdin = () => stdin;
  const partial = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1&detachKeys=ctrl-p,ctrl-q'));
  const input = new PassThrough();
  const partialController = new AbortController();
  const received = [];
  stdin.on('data', (chunk) => received.push(chunk));
  const running = partial.run(input, async () => {}, partialController.signal, () => {});
  input.end(Buffer.from([16]));
  await new Promise((resolve) => setImmediate(resolve));
  partialController.abort();
  await running;
  assert.deepEqual(Buffer.concat(received), Buffer.from([16]));
});

test('Attach unpipes stdin after it closes and ignores input after detach', { timeout: 10000 }, async (t) => {
  const { container, store, engine, stdin } = await fixture(t);
  const attach = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1&detachKeys=ctrl-p,ctrl-q'));
  const input = new PassThrough();
  const controller = new AbortController();
  let unpipeCalls = 0;
  let resumeCalls = 0;
  const originalUnpipe = input.unpipe.bind(input);
  const originalResume = input.resume.bind(input);
  input.unpipe = (...args) => {unpipeCalls++; return originalUnpipe(...args);};
  input.resume = (...args) => {resumeCalls++; return originalResume(...args);};
  const running = attach.run(input, async () => {}, controller.signal, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  const previousUnpipes = unpipeCalls;
  const previousResumes = resumeCalls;
  stdin.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(unpipeCalls > previousUnpipes);
  assert.ok(resumeCalls > previousResumes);
  controller.abort();
  await running;

  const detachingStdin = new PassThrough();
  engine.runtime.stdin = () => detachingStdin;
  container.config.Tty = true;
  const detaching = await prepareContainerAttach(store, engine.runtime, container.id,
    new URLSearchParams('stream=1&stdin=1&detachKeys=ctrl-p,ctrl-q'));
  const detachingInput = new PassThrough();
  const detachingController = new AbortController();
  const received = [];
  detachingStdin.on('data', (chunk) => received.push(chunk));
  let detached = false;
  const detachedRun = detaching.run(detachingInput, async () => {}, detachingController.signal, () => {detached = true;});
  detachingInput.write(Buffer.from([16, 17]));
  detachingInput.write('after');
  await new Promise((resolve) => setImmediate(resolve));
  detachingController.abort();
  await detachedRun;
  assert.equal(detached, true);
  assert.deepEqual(Buffer.concat(received), Buffer.alloc(0));
});

test('Historical logs finish immediately for stopped containers and cancelled readers', async (t) => {
  const { container, engine, write } = await fixture(t);
  await write('stdout', 'first\nsecond\n');
  await write('stderr', 'last\n');
  container.state.running = false;
  const query = new URLSearchParams('stdout=1&stderr=1&follow=1&tail=2');
  const stream = engine.streamLogs(container.id, query, new AbortController().signal);
  assert.deepEqual(frames([(await stream.next()).value]), [[1, 'second\n'], [2, 'last\n']]);
  assert.equal((await stream.next()).done, true);

  const controller = new AbortController();
  const cancelled = engine.streamLogs(container.id, new URLSearchParams('stdout=1&stderr=1'), controller.signal);
  assert.deepEqual(frames([(await cancelled.next()).value]), [[1, 'first\n'], [1, 'second\n'], [2, 'last\n']]);
  controller.abort();
  assert.equal((await cancelled.next()).done, true);
  assert.equal((await engine.streamLogs(container.id, query, controller.signal).next()).done, true);
});

test('Following logs stops at the requested time and flushes a part of a long line', { timeout: 10000 }, async (t) => {
  const { container, engine, write } = await fixture(t);
  const ready = Promise.withResolvers();
  engine.runtime.refreshState = async () => {ready.resolve(); return container;};
  const query = new URLSearchParams({ stdout: '1', follow: '1', tail: '0', until: String((Date.now() + 300) / 1000) });
  const stream = engine.streamLogs(container.id, query, new AbortController().signal);
  const next = stream.next();
  await ready.promise;
  await write('stdout', 'x'.repeat(16 * 1024) + 'unfinished');
  const result = await next;
  assert.deepEqual(frames([result.value]), [[1, 'x'.repeat(16 * 1024)]]);
  assert.equal((await stream.next()).done, true);
});

test('Non-TTY attach preserves detach bytes across chunks', async (t) => {
  const { container, engine, stdin } = await fixture(t);
  const session = await engine.prepareAttach(container.id, new URLSearchParams('stream=1&stdin=1'));
  const input = new PassThrough();
  const controller = new AbortController();
  const received = [];
  stdin.on('data', chunk => received.push(chunk));
  const running = session.run(input, async () => {}, controller.signal, () => assert.fail('unexpected detach'));
  input.write(Buffer.from([97, 16]));
  input.end(Buffer.from([17, 98]));
  await once(input, 'end');
  controller.abort();
  await running;
  assert.deepEqual(Buffer.concat(received), Buffer.from([97, 16, 17, 98]));
});
