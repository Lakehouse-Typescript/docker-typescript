import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { decodeJournalEntry, encodeJournalFields, JournalTransport, readJournalLogs } from '../dist/containers/journald.js';
import { containerLogConfig, parseLogConfig } from '../dist/containers/log-config.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function fields(bytes) {
  const result = {};
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(10, offset);
    const header = bytes.subarray(offset, newline).toString();
    offset = newline + 1;
    const equal = header.indexOf('=');
    if (equal >= 0) {result[header.slice(0, equal)] = header.slice(equal + 1); continue;}
    const size = Number(bytes.readBigUInt64LE(offset));
    offset += 8;
    result[header] = bytes.subarray(offset, offset + size).toString();
    offset += size + 1;
  }
  return result;
}

test('Journald validates options and encodes native journal fields', () => {
  assert.equal(parseLogConfig({ Type: 'journald' }).storageType, undefined);
  assert.equal(containerLogConfig({ hostConfig: { LogConfig: { Type: 'journald' } } }).type, 'journald');
  assert.throws(() => parseLogConfig({ Type: 'journald', Config: { 'max-size': '1k' } }), { statusCode: 400 });
  assert.deepEqual(fields(encodeJournalFields({ MESSAGE: 'one\ntwo', PRIORITY: '6', _BAD: 'ignored' })),
    { MESSAGE: 'one\ntwo', PRIORITY: '6' });
  assert.deepEqual(decodeJournalEntry(JSON.stringify({
    MESSAGE: [104, 105], PRIORITY: '3', __REALTIME_TIMESTAMP: '1234567890',
  })), { stream: 2, time: 1234567.89, content: Buffer.from('hi\n') });
  assert.equal(decodeJournalEntry(JSON.stringify({
    MESSAGE: 'part', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000', CONTAINER_PARTIAL_MESSAGE: 'true',
  })).content.toString(), 'part');
  assert.throws(() => decodeJournalEntry('{'), { statusCode: 502 });
});

test('Journal transport sends container metadata and partial lines to a Unix socket', { timeout: 10000 }, async (t) => {
  const root = await fixture(t);
  const path = join(root, 'journal.sock');
  const script = [
    'import socket,sys,base64',
    's=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)',
    's.bind(sys.argv[1])',
    'print("ready",flush=True)',
    'for i in range(2): print(base64.b64encode(s.recv(65536)).decode(),flush=True)',
  ].join('\n');
  const child = spawn('python3', ['-c', script, path]);
  t.after(() => child.kill());
  let output = '';
  let ready;
  const started = new Promise((resolve) => {ready = resolve;});
  const received = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const lines = output.trim().split('\n');
      if (lines[0] === 'ready') {ready();}
      if (lines.length === 3) {resolve(lines.slice(1).map((line) => fields(Buffer.from(line, 'base64'))));}
    });
    child.on('error', reject);
  });
  await started;
  const transport = await JournalTransport.open({ id: '123456789012abcdef', name: '/web', imageReference: 'web:latest' },
    'tag', { 'app.name': 'demo', tag: 'tag' }, path);
  await transport.send(1, Buffer.from('hello\n'), 1000);
  await transport.send(2, Buffer.from('part'), 2000, { id: 'partial', ordinal: 1, last: false });
  const [first, second] = await received;
  transport.close();
  assert.equal(first.CONTAINER_ID_FULL, '123456789012abcdef');
  assert.equal(first.CONTAINER_NAME, 'web');
  assert.equal(first.CONTAINER_TAG, 'tag');
  assert.equal(first.APP_NAME, 'demo');
  assert.equal(first.MESSAGE, 'hello');
  assert.equal(first.PRIORITY, '6');
  assert.equal(first.CONTAINER_LOG_ORDINAL, '1');
  assert.equal(second.PRIORITY, '3');
  assert.equal(second.CONTAINER_PARTIAL_MESSAGE, 'true');
  assert.equal(second.CONTAINER_LOG_EPOCH, first.CONTAINER_LOG_EPOCH);
});

test('Journal reader uses host journal filters and propagates failures', async (t) => {
  const root = await fixture(t);
  const command = join(root, 'journalctl');
  const argsFile = join(root, 'args');
  const records = [
    { MESSAGE: 'one', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' },
    { MESSAGE: 'two', PRIORITY: '3', __REALTIME_TIMESTAMP: '2000000' },
  ];
  await writeFile(command, '#!/usr/bin/env node\n' +
    'require("node:fs").writeFileSync(' + JSON.stringify(argsFile) + ', JSON.stringify(process.argv.slice(2)));\n' +
    'process.stdout.write(' + JSON.stringify(records.map((entry) => JSON.stringify(entry)).join('\n') + '\n') + ');\n');
  await chmod(command, 0o755);
  const chunks = [];
  for await (const chunk of readJournalLogs({ id: 'abc' }, { tail: 2, follow: false, since: 1000, until: 3000 }, command)) {
    chunks.push([chunk.stream, chunk.time, chunk.content.toString()]);
  }
  assert.deepEqual(chunks, [[1, 1000, 'one\n'], [2, 2000, 'two\n']]);
  const args = JSON.parse(await readFile(argsFile, 'utf8'));
  assert.ok(args.includes('CONTAINER_ID_FULL=abc'));
  assert.ok(args.includes('--lines=2'));
  assert.ok(args.includes('--since=@1'));
  assert.ok(args.includes('--until=@3'));
  await assert.rejects(async () => {
    for await (const chunk of readJournalLogs({ id: 'abc' }, { tail: 1, follow: false }, join(root, 'missing'))) {void chunk;}
  }, { statusCode: 501 });
});

test('Journal reader stops when cancellation reaches a buffered record', async (t) => {
  const root = await fixture(t);
  const command = join(root, 'journalctl-buffered');
  const records = [
    { MESSAGE: 'first', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' },
    { MESSAGE: 'second', PRIORITY: '6', __REALTIME_TIMESTAMP: '2000000' },
  ];
  await writeFile(command, '#!/usr/bin/env node\nprocess.stdout.write('
    + JSON.stringify(records.map((entry) => JSON.stringify(entry)).join('\n') + '\n') + ');\n');
  await chmod(command, 0o755);
  const controller = new AbortController();
  const reader = readJournalLogs({ id: 'abc' }, { tail: 2, follow: false, signal: controller.signal }, command);
  assert.equal((await reader.next()).value.content.toString(), 'first\n');
  controller.abort();
  assert.deepEqual(await reader.next(), { value: undefined, done: true });
});

test('Journal logs are available through the engine and attach replay', { timeout: 10000 }, async (t) => {
  const root = await fixture(t);
  const command = join(root, 'journalctl');
  const entry = JSON.stringify({ MESSAGE: 'hello', PRIORITY: '6', __REALTIME_TIMESTAMP: '1000000' });
  await writeFile(command, '#!/usr/bin/env node\nprocess.stdout.write(' + JSON.stringify(entry + '\n') + ');\n' +
    'if(process.argv.includes("--follow")) setInterval(()=>{}, 1000);\n');
  await chmod(command, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = root + ':' + oldPath;
  t.after(() => {process.env.PATH = oldPath;});
  const container = { id: 'abc', config: {}, hostConfig: { LogConfig: { Type: 'journald' } },
    state: { running: true, startedAt: 'first' } };
  const runtime = { refreshState: async () => container };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), { containers: { get: async () => container }, runtime, logReaders: new Map() });
  const query = new URLSearchParams('stdout=1');
  assert.equal((await engine.logs(container.id, query, true)).toString(), 'hello\n');
  const controller = new AbortController();
  const stream = engine.streamLogs(container.id, new URLSearchParams('stdout=1&follow=1'), controller.signal);
  assert.equal((await stream.next()).value.subarray(8).toString(), 'hello\n');
  controller.abort();
  assert.equal((await stream.next()).done, true);
  const session = await prepareContainerAttach({ get: async () => container }, runtime, container.id,
    new URLSearchParams('logs=1&stdout=1'));
  const attached = [];
  await session.run({ resume() {} }, async (chunk) => attached.push(chunk), new AbortController().signal, () => {});
  assert.ok(Buffer.concat(attached).includes(Buffer.from('hello\n')));
});

test('Large journal entries use a file descriptor when the socket buffer is too small', { timeout: 10000 }, async (t) => {
  const root = await fixture(t);
  const path = join(root, 'journal.sock');
  const script = [
    'import array,os,socket,sys',
    's=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)',
    's.bind(sys.argv[1])',
    'print("ready",flush=True)',
    'data,anc,flags,addr=s.recvmsg(65536,socket.CMSG_SPACE(4))',
    'fds=array.array("i")',
    'fds.frombytes(anc[0][2][:4])',
    'with os.fdopen(fds[0],"rb") as f: data=f.read()',
    'print(len(data),flush=True)',
  ].join('\n');
  const child = spawn('python3', ['-c', script, path]);
  t.after(() => child.kill());
  let output = '';
  let ready;
  const started = new Promise((resolve) => {ready = resolve;});
  const received = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const lines = output.trim().split('\n');
      if (lines[0] === 'ready') {ready();}
      if (lines.length > 1) {resolve(Number(lines[1]));}
    });
    child.on('error', reject);
  });
  await started;
  const transport = await JournalTransport.open({ id: 'abc', name: 'web', imageReference: 'web' }, 'abc', {}, path);
  await transport.send(1, Buffer.alloc(300000, 0x61), 1000);
  assert.ok(await received > 300000);
  transport.close();
});
