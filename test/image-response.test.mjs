import assert from 'node:assert/strict';
import test from 'node:test';
import { readResponseLimited } from '../dist/images/response.js';

test('image metadata honors exact byte limits and unlocks a completed response', async () => {
  const response = new Response('abc');
  assert.deepEqual(await readResponseLimited(response, 3), Buffer.from('abc'));
  assert.equal(response.body.locked, false);
});

test('a failed stream cancellation preserves the registry size error', async () => {
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.alloc(10)); },
    cancel() { throw new Error('cleanup failed'); },
  });
  await assert.rejects(readResponseLimited(new Response(body), 9, 'too large', 500),
    { statusCode: 500, message: 'too large' });
  assert.equal(body.locked, false);
});
