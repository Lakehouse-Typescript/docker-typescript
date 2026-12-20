import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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

test('Text build context cleanup stops a tar process with no active consumer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-context-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await openTextBuildContext(root, Readable.from([Buffer.alloc(16 * 1024 * 1024, 0x78)]));
  await context.cleanup();
  assert.deepEqual(await readdir(root), []);
});

test('Text build context failures release their temporary files and subprocesses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-context-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(openTextBuildContext(root, Readable.from([Buffer.alloc(16 * 1024 * 1024 + 1)])), { statusCode: 413 });
  await assert.rejects(openTextBuildContext(root, Readable.from((async function* () {throw new Error('source failed');})())), /source failed/);
  assert.deepEqual(await readdir(root), []);

  const previousPath = process.env.PATH;
  try {
    process.env.PATH = root + delimiter + (previousPath ?? '');
    await writeFile(join(root, 'tar'), '#!/bin/sh\necho tar failed >&2\nexit 1\n');
    await chmod(join(root, 'tar'), 0o700);
    const failedPackage = await openTextBuildContext(root, Readable.from(['FROM scratch\n']));
    await assert.rejects(failedPackage.finished, /Could not package Dockerfile/);
    await failedPackage.cleanup();
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
  }
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.text-build-')), []);
});
