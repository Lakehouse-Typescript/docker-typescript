import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectFilesystemDiff, saveFilesystemDiff } from '../dist/images/layer-diff.js';
import { changedExtendedAttributes } from '../dist/containers/xattrs.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-layer-diff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lower = join(root, 'lower');
  const upper = join(root, 'upper');
  await Promise.all([lower, upper].map((path) => mkdir(path)));
  return { root, lower, upper };
}

test('Filesystem diff compares matching FIFO and Unix socket entries', async (t) => {
  const { lower, upper } = await fixture(t);
  const fixedTime = new Date('2025-01-01T00:00:00.000Z');
  for (const root of [lower, upper]) {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    await utimes(join(root, 'pipe'), fixedTime, fixedTime);
  }
  const sockets = [];
  for (const root of [lower, upper]) {
    const server = createServer();
    server.listen(join(root, 'socket'));
    await once(server, 'listening');
    await utimes(join(root, 'socket'), fixedTime, fixedTime);
    sockets.push(server);
  }
  t.after(async () => {
    await Promise.all(sockets.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  const diff = await inspectFilesystemDiff(lower, upper, []);
  assert.deepEqual([...diff.changed], []);
  assert.deepEqual([...diff.added], []);
  assert.deepEqual([...diff.removed], []);
});

test('Filesystem diff hashes same-sized files whose metadata matches', async (t) => {
  const { lower, upper } = await fixture(t);
  const fixedTime = new Date('2025-01-01T00:00:00.000Z');
  for (const [name, before, after] of [['same', 'unchanged', 'unchanged'], ['different', 'before', 'after!']]) {
    await writeFile(join(lower, name), before);
    await writeFile(join(upper, name), after);
    await utimes(join(lower, name), fixedTime, fixedTime);
    await utimes(join(upper, name), fixedTime, fixedTime);
  }

  const diff = await inspectFilesystemDiff(lower, upper, []);
  assert.deepEqual([...diff.changed], ['different']);
});

test('Filesystem diff recognizes character and block devices available under /dev', async (t) => {
  const names = await readdir('/dev');
  const devices = [];
  for (const name of names) {
    const info = await lstat(join('/dev', name));
    if (info.isCharacterDevice() && !devices.some((device) => device.kind === 'character')) {
      devices.push({ name, kind: 'character' });
    } else if (info.isBlockDevice() && !devices.some((device) => device.kind === 'block')) {
      devices.push({ name, kind: 'block' });
    }
    if (devices.some((device) => device.kind === 'character') && devices.some((device) => device.kind === 'block')) {break;}
  }
  if (devices.length === 0) {t.skip('No character or block devices are available'); return;}
  const selected = new Set(devices.map((device) => device.name));
  const ignored = names.filter((name) => !selected.has(name));
  const diff = await inspectFilesystemDiff('/dev', '/dev', ignored);
  assert.deepEqual([...diff.changed], []);
  assert.deepEqual([...diff.added], []);
  assert.deepEqual([...diff.removed], []);
});

test('Filesystem diff propagates lstat errors other than missing entries', async (t) => {
  const { lower, upper } = await fixture(t);
  const privateLower = join(lower, 'blocked');
  const readableUpper = join(upper, 'blocked');
  await mkdir(privateLower);
  await mkdir(readableUpper);
  await writeFile(join(privateLower, 'file'), 'lower');
  await writeFile(join(readableUpper, 'file'), 'upper');
  await chmod(privateLower, 0o400);
  try {
    await assert.rejects(inspectFilesystemDiff(lower, upper, []), { code: 'EACCES' });
  } finally {
    await chmod(privateLower, 0o700);
  }
});

test('Filesystem diff rejects OCI whiteout-like filenames', async (t) => {
  const { root, lower, upper } = await fixture(t);
  await writeFile(join(upper, '.wh.fixture'), 'content');
  await assert.rejects(saveFilesystemDiff({ dataRoot: root }, lower, upper, []),
    /OCI layers cannot represent paths beginning with \.wh\.: \.wh\.fixture/);
});

test('Filesystem diff reports a failed excluded-directory preservation copy', async (t) => {
  const { root, lower, upper } = await fixture(t);
  await mkdir(join(lower, 'app', 'mounted'), { recursive: true });
  await writeFile(join(lower, 'app', 'mounted', 'data'), 'mounted');
  await writeFile(join(lower, 'app', 'file'), 'file');
  execFileSync('python3', ['-c', "import os,sys; os.setxattr(sys.argv[1], 'user.directory', b'old')", join(lower, 'app')]);
  execFileSync('cp', ['-a', lower + '/.', upper]);
  execFileSync('python3', ['-c', "import os,sys; os.removexattr(sys.argv[1], 'user.directory')", join(upper, 'app')]);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const copy = join(bin, 'cp');
  await writeFile(copy, '#!/bin/sh\nprintf "copy rejected by fixture\\n" >&2\nexit 23\n');
  await chmod(copy, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(saveFilesystemDiff({ dataRoot: root }, lower, upper, ['app/mounted']),
      /Filesystem copy failed: copy rejected by fixture/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Filesystem diff reports tar stderr and closes the failed archive process', async (t) => {
  const { root, lower, upper } = await fixture(t);
  await writeFile(join(upper, 'file'), 'content');
  const bin = join(root, 'bin');
  await mkdir(bin);
  const tar = join(bin, 'tar');
  await writeFile(tar, '#!/bin/sh\nprintf "tar rejected by fixture\\n" >&2\nexit 23\n');
  await chmod(tar, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(saveFilesystemDiff({
      dataRoot: root,
      async putBlobStream(stream) {
        for await (const _chunk of stream) {}
        return { digest: 'sha256:' + '0'.repeat(64), size: 0 };
      },
    }, lower, upper, []), /Could not archive filesystem changes: tar rejected by fixture/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Filesystem attribute comparison includes subprocess diagnostics', async (t) => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'file'), '');
  await assert.rejects(changedExtendedAttributes(join(root, 'file'), root, ['child']), /Filesystem attributes failed:[\s\S]*NotADirectoryError/);
  // A running container can remove a file after the paths were listed.
  assert.deepEqual(await changedExtendedAttributes(root, root, ['missing']), []);
});
