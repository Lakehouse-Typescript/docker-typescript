import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { createGunzip, gzipSync } from 'node:zlib';
import { feedProcess } from '../dist/engine/process-input.js';

function start(script) {
  const child = spawn('sh', ['-c', script], { stdio: ['pipe', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.on('data', (chunk) => {output += chunk;});
  return { child, ended: once(child, 'close').then(([code]) => ({ code, output: output.trim() })) };
}

const megabytes = (count) => Readable.from((function* () {for (let index = 0; index < count; index += 1) {yield Buffer.alloc(1024 * 1024);}})());

test('A process gets the whole stream', async () => {
  const { child, ended } = start('wc -c');
  await feedProcess(child.stdin, megabytes(9));
  assert.deepEqual(await ended, { code: 0, output: String(9 * 1024 * 1024) });
  const packed = start('cat');
  await feedProcess(packed.child.stdin, Readable.from([gzipSync('content')]), { through: createGunzip() });
  assert.deepEqual(await packed.ended, { code: 0, output: 'content' });
});

test('A slow process gets every queued chunk after the source ends', async () => {
  const received = [];
  const input = new Writable({
    write(chunk, _encoding, done) {
      setImmediate(() => {
        received.push(chunk.toString());
        done();
      });
    },
  });
  const closed = once(input, 'close');
  await feedProcess(input, Readable.from(['one', 'two', 'three']));
  await closed;
  assert.deepEqual(received, ['one', 'two', 'three']);
  assert.equal(input.writableFinished, true);
});

test('A process that stops reading early tells with its exit status whether that is an error', async () => {
  for (const code of [0, 3]) {
    const source = megabytes(50);
    const { child, ended } = start('head -c 10 > /dev/null; exec 0<&-; sleep 0.1; exit ' + code);
    await feedProcess(child.stdin, source);
    assert.equal((await ended).code, code);
    assert.equal(source.destroyed, true);
  }
});

test('Errors of the source and a cancellation reach the caller', { timeout: 10_000 }, async () => {
  const failing = start('cat');
  await assert.rejects(feedProcess(failing.child.stdin, Readable.from((async function* () {yield Buffer.from('a'); throw new Error('cannot read');})())), /cannot read/);
  await failing.ended;

  const lost = start('cat');
  const source = new PassThrough();
  source.write('a');
  setTimeout(() => source.destroy(), 20);
  await assert.rejects(feedProcess(lost.child.stdin, source), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  await lost.ended;

  const { child, ended } = start('exec sleep 60');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(feedProcess(child.stdin, megabytes(50), { signal: stop.signal }), { name: 'AbortError' });
  child.kill();
  await ended;
});
