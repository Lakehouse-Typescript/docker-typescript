import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { commandOutput } from '../dist/containers/command-output.js';
import { containerOutput, joinLiveOutput, storedOutput, subscribeLiveOutput } from '../dist/containers/live-output.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { keepAlive } from './fixtures/keep-alive.mjs';

keepAlive();

async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'dts-live-output-'));
  const paths = { stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr') };
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, config);
  t.after(async () => {await writer.close(); await rm(root, { recursive: true, force: true });});
  const write = (stream, data) => new Promise((resolve) => writer[stream].write(data, resolve));
  return { paths, writer, write };
}

async function collect(parts) {
  let text = '';
  for await (const { data } of parts) {text += data;}
  return text;
}

async function log(paths) {
  const stored = await storedOutput(paths);
  try {return await collect(stored.read());}
  finally {await stored.close();}
}

test('Joined output has the log, the begun line and all that follows exactly once', { timeout: 10_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  let expected = '';
  let clients = [];
  for (let index = 0; index < 400; index++) {
    // The texts end within lines, and the clients join at any time.
    const text = index % 3 ? index + ' ' : index + '\n';
    expected += text;
    const written = write('stdout', text);
    if (index % 40 === 7) {
      const client = { text: '' };
      clients.push(client);
      client.joined = joinLiveOutput(paths.stdoutPath, async (_stream, data) => {
        await delay(index % 5);
        client.text += data;
      }, () => storedOutput(paths));
    }
    if (index % 7 === 0) {await written;}
  }
  await writer.close();
  for (const client of clients) {
    await client.joined.replayed;
    await client.joined.delivered();
    client.joined.leave();
    assert.equal(client.text, expected);
  }
});

test('The output of a command ends with its container, or with what the log has', { timeout: 10_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  await write('stdout', 'one\ntw');
  const running = collect(containerOutput(paths, new AbortController().signal));
  await write('stdout', 'o\n...');
  await writer.close();
  assert.equal(await running, 'one\ntwo\n...');
  assert.equal(await collect(containerOutput(paths, new AbortController().signal)), 'one\ntwo\n...');
});

test('Cancelled output ends without an error, and a reader that stops early leaves', { timeout: 10_000 }, async (t) => {
  const { paths, write } = await fixture(t, { Type: 'none' });
  const controller = new AbortController();
  const cancelled = collect(containerOutput(paths, controller.signal));
  await write('stdout', 'seen');
  await delay(20);
  controller.abort();
  assert.equal(await cancelled, 'seen');

  const stopped = containerOutput(paths, new AbortController().signal);
  const first = stopped.next();
  const writing = write('stdout', 'a');
  // No log has the line that was begun.
  assert.equal((await first).value.data.toString(), 'seen');
  await stopped.return();
  await writing;
  for (let index = 0; index < 40; index++) {await write('stdout', 'more');}
  assert.equal(await collect(containerOutput(paths, AbortSignal.abort())), '');
});

test('A client that does not read does not keep a container from ending', { timeout: 10_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  let running = true;
  writer.watchContainer(async () => running);
  const received = [];
  const blocked = Promise.withResolvers();
  const unsubscribe = subscribeLiveOutput(paths.stdoutPath, async (_stream, data) => {received.push(data.toString()); await blocked.promise;});
  let written = false;
  const writing = write('stdout', 'one\n').then(() => {written = true;});
  await delay(500);
  assert.equal(written, false);
  running = false;
  await writing;
  await write('stdout', 'two\n');
  await writer.close();
  assert.deepEqual(received, ['one\n', 'two\n']);
  assert.equal(await log(paths), 'one\ntwo\n');
  blocked.resolve();
  unsubscribe();
});

test('A client that does not ask for the log gets only what comes after it', { timeout: 10_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  await write('stdout', 'one\nbegun ');
  let text = '';
  const { leave, delivered } = joinLiveOutput(paths.stdoutPath, async (_stream, data) => {text += data;});
  await write('stdout', 'line\n');
  await delivered();
  leave();
  await write('stdout', 'later\n');
  await writer.close();
  assert.equal(text, 'line\n');
});

test('A client that attaches before the start gets output without a line end at once', { timeout: 10_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  const container = { ...paths, id: 'container', config: { OpenStdin: true, StdinOnce: true }, hostConfig: {}, state: { status: 'created', running: false } };
  const stdin = new PassThrough();
  let started = false;
  const runtime = { refreshState: async () => container, stdin: () => started ? stdin : undefined };
  const session = await prepareContainerAttach({ get: async () => container }, runtime, 'container', new URLSearchParams('stream=1&stdin=1&stdout=1'));
  const input = new PassThrough();
  input.end('typed');
  const output = [];
  const running = session.run(input, async (bytes) => {output.push(bytes.subarray(8).toString());}, new AbortController().signal, () => {});
  await write('stdout', 'Name: ');
  assert.deepEqual(output, ['Name: ']);
  started = true;
  Object.assign(container.state, { status: 'running', running: true, startedAt: 'now' });
  assert.equal(await stdin.toArray().then((chunks) => Buffer.concat(chunks).toString()), 'typed');
  await writer.close();
  setTimeout(() => {Object.assign(container.state, { status: 'exited', running: false });}, 50);
  await running;
  assert.equal(container.state.running, false);
});

test('Command output is complete when the container ends while its log is read', { timeout: 20_000 }, async (t) => {
  for (const wait of [0, 1, 5]) {
    const { paths, writer, write } = await fixture(t);
    const text = Array.from({ length: 3000 }, (_, index) => 'line ' + index + '\n').join('') + 'ERROR';
    await write('stdout', text);
    const reading = collect(containerOutput(paths, new AbortController().signal));
    await delay(wait);
    await writer.close();
    assert.equal(await reading, text);
  }
});

test('A reader that stops early lets the container go on, whatever waits for it', { timeout: 10_000 }, async (t) => {
  const { paths, write } = await fixture(t);
  for (let index = 0; index < 100; index++) {await write(index % 2 ? 'stdout' : 'stderr', index + '\n');}
  const output = containerOutput(paths, new AbortController().signal);
  assert.equal((await output.next()).value.data.toString(), '0\n');
  const writing = write('stdout', 'next\n');
  await output.return();
  await writing;
  await write('stdout', 'later\n');
});

test('A client that leaves during the replay of a large log does not hold up the container', { timeout: 30_000 }, async (t) => {
  const { paths, writer, write } = await fixture(t);
  await write('stdout', 'x'.repeat(999).concat('\n').repeat(60_000));
  const container = { ...paths, id: 'container', config: {}, hostConfig: {}, state: { status: 'running', running: true, startedAt: 'now' } };
  const session = await prepareContainerAttach({ get: async () => container }, { refreshState: async () => container }, 'container',
    new URLSearchParams('stream=1&stdout=1&logs=1'));
  const controller = new AbortController();
  let received = 0;
  const running = session.run(new PassThrough(), async (bytes) => {received += bytes.length; controller.abort();}, controller.signal, () => {});
  await running;
  const start = performance.now();
  await write('stdout', 'next\n');
  assert.ok(performance.now() - start < 1000);
  assert.ok(received < 1_000_000);
  await writer.close();
});

test('A replay that cannot read the log ends the client and leaves the container alone', { timeout: 10_000 }, async (t) => {
  const { paths, write } = await fixture(t);
  await write('stdout', 'one\n');
  let received = 0;
  const { replayed, delivered } = joinLiveOutput(paths.stdoutPath, async () => {received++;}, async () => {throw new Error('unreadable');});
  await assert.rejects(replayed, /unreadable/);
  await write('stdout', 'two\n');
  await delivered();
  assert.equal(received, 0);
});

test('Command output keeps an incomplete character at the end', async () => {
  const containers = { async* output() {
    yield { stream: 1, data: Buffer.from([0x63, 0xc3]) };
    yield { stream: 1, data: Buffer.from([0xa9, 0xe9]) };
  } };
  let text = '';
  for await (const part of commandOutput(containers, 'id', new AbortController().signal)) {text += part.text;}
  assert.equal(text, 'c\u00e9\ufffd');
});

test('Attach continues the log of a container from an old version without repeating lines', { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-live-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = { stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr') };
  await writeFile(paths.stdoutPath, 'old\n');
  const writer = await ContainerLogWriter.open(paths.stdoutPath, paths.stderrPath, { Type: 'json-file' });
  t.after(() => writer.close());
  let expected = 'old\n';
  for (let index = 0; index < 50; index++) {
    let text = '';
    const joined = joinLiveOutput(paths.stdoutPath, async (_stream, data) => {text += data;}, () => storedOutput(paths));
    expected += index + '\n';
    writer.stdout.write(index + '\n');
    await joined.replayed;
    await joined.delivered();
    joined.leave();
    assert.equal(text, expected);
  }
});

test('Command output preserves a leading U+FEFF on each stream across chunks', async () => {
  const containers = { async* output() {
    yield { stream: 1, data: Buffer.from([0xef]) };
    yield { stream: 2, data: Buffer.from('\ufefferr') };
    yield { stream: 1, data: Buffer.from([0xbb, 0xbf, 0x61]) };
  } };
  assert.deepEqual(await Array.fromAsync(commandOutput(containers, 'id', new AbortController().signal)), [
    { stream: 2, text: '\ufefferr' }, { stream: 1, text: '\ufeffa' },
  ]);
});
