import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodePluginLog } from '../dist/containers/log-format.js';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { readPluginLogs } from '../dist/containers/log-plugin.js';
import { readContainerLogs } from '../dist/containers/log-reader.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-protocol-'));
  const socketPath = join(root, 'plugin.sock');
  const state = { frames: [], status: 200, capability: true, requests: [] };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {chunks.push(chunk);}
    state.requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(state.status);
    for (const frame of state.frames) {response.write(frame);}
    response.end();
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const client = { socketPathForCapability: () => socketPath,
    callForCapability: async () => ({ Cap: { ReadLogs: state.capability } }) };
  const container = { id: '123', name: 'sample', path: 'echo', args: [], imageId: 'image', imageReference: 'sample',
    createdAt: '2026-01-01T00:00:00Z', config: {} };
  const config = parseLogConfig({ Type: 'example', Config: {} }, true);
  const read = async (options) => {
    const result = [];
    for await (const entry of readPluginLogs(client, container, config, options)) {result.push(entry);}
    return result;
  };
  const runtime = { readPluginLogs: (_container, options) => readPluginLogs(client, container, config, options) };
  return { state, read, runtime };
}

test('Plugin log reads preserve partial lines and apply time bounds', async (t) => {
  const { state, read } = await fixture(t);
  const frames = [encodePluginLog(1, Buffer.from('old\n'), 1000),
    encodePluginLog(1, Buffer.from('part'), 2000, { id: 'line', ordinal: 1, last: false }),
    encodePluginLog(2, Buffer.from('end'), 3000, { id: 'line', ordinal: 2, last: true }),
    encodePluginLog(1, Buffer.from('later\n'), 4000)];
  const bytes = Buffer.concat(frames);
  state.frames = [bytes.subarray(0, 2), bytes.subarray(2, 17), bytes.subarray(17)];
  const result = await read({ since: 2000, until: 3000, tail: Infinity, follow: false });
  assert.deepEqual(result.map(({ stream, time, content }) => [stream, time, content.toString()]),
    [[1, 2000, 'part'], [2, 3000, 'end\n']]);
  assert.deepEqual(state.requests[0].ReadConfig, { Since: new Date(2000).toISOString(), Until: new Date(3000).toISOString(), Tail: -1, Follow: false });
});

test('A native plugin tail preserves a fragmented binary line and its timestamp', async (t) => {
  const { state, runtime } = await fixture(t);
  const line = Buffer.alloc(1024 * 1024, 0xff);
  const bytes = Buffer.concat([
    encodePluginLog(1, line, 1234, { id: 'large', ordinal: 1, last: false }),
    encodePluginLog(1, Buffer.from('end\n'), 1234, { id: 'large', ordinal: 2, last: true }),
  ]);
  for (let start = 0; start < bytes.length; start += 8191) {state.frames.push(bytes.subarray(start, start + 8191));}
  const container = { hostConfig: { LogConfig: { Type: 'example' } }, logPluginRead: true };
  const output = await readContainerLogs(container, runtime, { streams: [1], tail: 1, timestamps: true, tty: true });
  assert.ok(output.equals(Buffer.concat([Buffer.from('1970-01-01T00:00:01.234000000Z '), line, Buffer.from('end\n')])));
  assert.equal(state.requests[0].ReadConfig.Tail, 1);
});

test('Plugin log reads report failed responses and incomplete records', async (t) => {
  const { state, read } = await fixture(t);
  const options = { tail: 5, follow: false };
  state.status = 503;
  await assert.rejects(read(options), { statusCode: 500 });
  state.status = 200;
  for (const length of [1, 2, 3, 4, 5]) {
    state.frames = [Buffer.from([0, 0, 0, 4, 0x0a]).subarray(0, length)];
    await assert.rejects(read(options), /truncated record/);
  }
  state.frames = [Buffer.from([1, 0, 0, 1])];
  await assert.rejects(read(options), /exceeds size limit/);
  state.frames = [Buffer.from([0, 0, 0, 1, 0x08])];
  await assert.rejects(read(options), /Invalid logging plugin protobuf/);
  state.frames = [Buffer.from([0, 0, 0, 0])];
  await assert.rejects(read(options), /Invalid logging plugin stream/);
  state.capability = false;
  await assert.rejects(read(options), { statusCode: 501 });
});
