import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { StartupOutput } from '../dist/containers/startup-output.js';

const flushed = () => new Promise((resolve) => setImmediate(resolve));

function hold() {
  const output = new StartupOutput();
  const streams = { out: new PassThrough(), err: new PassThrough() };
  const received = [];
  const attached = [];
  for (const [name, stream] of Object.entries(streams)) {
    output.add(stream, (chunk) => received.push(name + ':' + chunk), () => {
      attached.push(name);
      stream.on('data', (chunk) => received.push(name + ':' + chunk));
    });
  }
  return { output, ...streams, received, attached };
}

test('Startup output is released in order across streams and then flows directly', async () => {
  const { output, out, err, received, attached } = hold();
  out.write('1'); await flushed();
  err.write('2'); await flushed();
  out.write('3'); await flushed();
  assert.deepEqual(received, []);
  output.release();
  await output.decided;
  assert.deepEqual(received, ['out:1', 'err:2', 'out:3']);
  assert.deepEqual(attached, ['out', 'err']);
  err.write('4'); await flushed();
  assert.equal(received.at(-1), 'err:4');
  output.discard();
  assert.equal(received.length, 4);
});

test('Startup output of a process that never ran is dropped without blocking the runtime', async () => {
  const { output, out, received, attached } = hold();
  out.write(Buffer.alloc(1024 * 1024 + 1)); await flushed();
  assert.equal(out.isPaused(), true);
  output.discard();
  await output.decided;
  assert.equal(out.isPaused(), false);
  out.write('runtime error'); await flushed();
  assert.deepEqual(received, []);
  assert.deepEqual(attached, []);
});

test('A source that was paused for its large output continues with its destination', async () => {
  const output = new StartupOutput();
  const source = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
  let received = 0;
  output.add(source, (chunk) => {received += chunk.length;}, () => {
    source.on('data', (chunk) => {received += chunk.length;});
    source.resume();
  });
  source.write(Buffer.alloc(1024 * 1024 + 1)); await flushed();
  source.end(Buffer.alloc(1000)); await flushed();
  assert.equal(source.isPaused(), true);
  output.release();
  await flushed(); await flushed();
  assert.equal(received, 1024 * 1024 + 1001);
});
