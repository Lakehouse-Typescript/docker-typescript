import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openTextBuildContext } from '../dist/images/build.js';

test('Text build contexts retain the archive when the consumer starts late', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dts-context-'));
  let context;
  try {
    context = await openTextBuildContext(root, Readable.from(['FROM scratch\n']));
    await context.finished;
    const chunks = [];
    for await (const chunk of context.source) {chunks.push(Buffer.from(chunk));}
    const archive = Buffer.concat(chunks);
    assert.match(execFileSync('tar', ['-xOf', '-', './Dockerfile'], { input: archive }).toString(), /FROM scratch/);
  } finally {
    await context?.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});
