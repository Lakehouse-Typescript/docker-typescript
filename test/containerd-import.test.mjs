import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerdSnapshotter } from '../dist/containers/containerd-snapshotter.js';

test('Containerd import handles a reader closing after accepting the archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-import-pipe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  await mkdir(dataRoot);
  const reader = join(root, 'ctr');
  await writeFile(reader, '#!/usr/bin/env node\nprocess.stdin.once("data", () => process.exit(0));\n', { mode: 0o755 });
  const blob = join(root, 'blob');
  await writeFile(blob, Buffer.alloc(8 * 1024 * 1024));
  const digest = 'sha256:' + 'a'.repeat(64);
  const image = { manifest: { config: { digest }, layers: [] }, manifestDigest: digest,
    platform: { os: 'linux', architecture: 'amd64' } };
  const snapshotter = new ContainerdSnapshotter({ address: join(root, 'containerd.sock'), ctrBinary: reader }, dataRoot);
  await snapshotter.importImage({ blobPath() {return blob;} }, image, 'fixture');
  await writeFile(reader, '#!/usr/bin/env node\nprocess.stderr.write("import rejected"); process.exit(1);\n', { mode: 0o755 });
  await assert.rejects(snapshotter.importImage({ blobPath() {return blob;} }, image, 'fixture'), /import rejected/);
});
