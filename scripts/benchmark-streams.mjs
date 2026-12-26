import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { DockerContainer, DockerExec } from '../dist/client.js';
import { prepareContainerAttach } from '../dist/containers/attach.js';
import { grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';

const results = [];
const iterations = 11;

async function measure(operation, run, verify) {
  const samples = [];
  for (let i = -2; i < iterations; i++) {
    const start = performance.now();
    const result = await run();
    const elapsed = performance.now() - start;
    verify(result);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  results.push({ operation, medianMs: Number(samples[Math.floor(iterations / 2)].toFixed(3)) });
}

// Exercise the real stream pipeline against an in-memory container and stdin.
const container = { id: 'bench', stdoutPath: 'bench', config: { OpenStdin: true, StdinOnce: true }, state: { running: true } };
const store = { get: async () => container };
const query = new URLSearchParams('stream=1&stdin=1');
async function attach(chunks) {
  const received = [];
  const stdin = new Writable({ write(chunk, _encoding, callback) { received.push(chunk); callback(); } });
  const runtime = { refreshState: async () => container, stdin: () => stdin };
  const session = await prepareContainerAttach(store, runtime, container.id, query);
  const input = new PassThrough();
  const controller = new AbortController();
  const running = session.run(input, async () => {}, controller.signal, () => assert.fail('unexpected detach'));
  try {
    const finished = once(stdin, 'finish');
    for (const chunk of chunks) {
      if (!input.write(chunk)) await once(input, 'drain');
    }
    input.end();
    await finished;
    return received;
  } finally {
    controller.abort();
    await running;
  }
}

for (const [name, pattern] of [['text', 'a'], ['partial detach keys', Buffer.from([16, 0, 255, 1])]]) {
  const bytes = Buffer.alloc(1024 * 1024, pattern);
  const chunks = Array.from({ length: 16 }, (_, i) => bytes.subarray(i * 65536, (i + 1) * 65536));
  await measure('Attach 1 MiB, ' + name, () => attach(chunks), (parts) => assert.deepEqual(Buffer.concat(parts), bytes));
}

const frames = 100_000;
const body = Buffer.alloc(frames * 32);
for (let i = 0; i < frames; i++) {
  const offset = i * 32;
  body[offset] = 1 + i % 2;
  body.writeUInt32BE(24, offset + 4);
  body.fill(i % 2, offset + 8, offset + 32);
}
const request = async (_method, _path, _body, options) => {
  options.onContentType?.('application/vnd.docker.multiplexed-stream');
  return body;
};
const client = new DockerContainer(request, 'bench');
const exec = new DockerExec(request, 'bench', false);
const stdout = Buffer.alloc(frames * 12);
const stderr = Buffer.alloc(frames * 12, 1);
const logs = Buffer.alloc(frames * 24, Buffer.concat([Buffer.alloc(24), Buffer.alloc(24, 1)]));
await measure('Logs, 100k frames', () => client.logs(), (data) => assert.deepEqual(data, logs));
await measure('Exec, 100k frames', () => exec.start(), (data) => assert.deepEqual(data, { stdout, stderr }));

const payload = Buffer.alloc(4 * 1024 * 1024, 'abcde');
const frame = grpcFrame(payload);
const chunks = [];
for (let i = 0; i < frame.length; i += 16384) chunks.push(frame.subarray(i, i + 16384));
await measure('BuildKit 4 MiB, 16 KiB chunks', () => Array.fromAsync(grpcMessages(chunks)),
  (messages) => assert.deepEqual(messages, [payload]));

console.log(process.version, iterations + ' timed iterations after two warmups');
console.table(results);
