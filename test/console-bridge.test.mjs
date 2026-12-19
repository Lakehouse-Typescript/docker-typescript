import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { consoleBridgePaths, resizeConsoleBridge, startConsoleBridge, stopConsoleBridge } from '../dist/containers/console-bridge.js';

const pythonAvailable = spawnSync('python3', ['--version']).status === 0;
const fixture = fileURLToPath(new URL('./fixtures/console-client.py', import.meta.url));

test('Console bridge forwards a terminal and applies resize requests', {
  skip: process.platform !== 'linux' || !pythonAvailable, timeout: 15000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-'));
  const paths = consoleBridgePaths(root, 'container');
  let bridge;
  let client;
  try {
    bridge = await startConsoleBridge(paths, true, 'pipe', 'pipe', { height: 24, width: 80 });
    const output = once(bridge.stdout, 'data');
    client = spawn('python3', ['-u', fixture, paths.consoleSocketPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
    assert.equal((await output)[0].toString(), 'terminal ready\n');
    await resizeConsoleBridge(paths, { height: 42, width: 120 });
    client.stdin.write('size\n');
    assert.deepEqual(JSON.parse((await lines.next()).value), { height: 42, width: 120 });
    bridge.stdin.write('from host');
    assert.deepEqual(JSON.parse((await lines.next()).value), { input: 'from host' });
    await assert.rejects(resizeConsoleBridge(paths, { height: -1, width: 80 }), { statusCode: 500 });
    assert.equal((await lstat(paths.directory)).mode & 0o077, 0);
  } finally {
    client?.kill('SIGTERM');
    await stopConsoleBridge(bridge, paths);
    await rm(root, { recursive: true, force: true });
  }
  await assert.rejects(resizeConsoleBridge(paths, { height: 24, width: 80 }), { statusCode: 409 });
});

test('Console bridge rejects shared directories and missing helpers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-error-'));
  const paths = { directory: join(root, 'bridge'), consoleSocketPath: join(root, 'bridge', 'c'),
    controlSocketPath: join(root, 'bridge', 'ctl'), readyPath: join(root, 'bridge', 'r') };
  const oldPython = process.env.PYTHON;
  try {
    await mkdir(paths.directory, { mode: 0o755 });
    await chmod(paths.directory, 0o755);
    await assert.rejects(startConsoleBridge(paths, false, 'ignore', 'ignore', { height: 24, width: 80 }), /private directory/);
    await chmod(paths.directory, 0o700);
    process.env.PYTHON = join(root, 'missing-python');
    await assert.rejects(startConsoleBridge(paths, false, 'ignore', 'ignore', { height: 24, width: 80 }), /Could not start/);
  } finally {
    if (oldPython === undefined) {delete process.env.PYTHON;} else {process.env.PYTHON = oldPython;}
    await stopConsoleBridge(undefined, paths);
    await rm(root, { recursive: true, force: true });
  }
});
