import assert from 'node:assert/strict';
import test from 'node:test';
import { openUnixgram } from '../dist/containers/unix-datagram.js';

test('Unix datagram helper reports startup failures', async () => {
  await assert.rejects(openUnixgram('/this/path/does/not/exist'), /Unix datagram helper closed|error/);
});
