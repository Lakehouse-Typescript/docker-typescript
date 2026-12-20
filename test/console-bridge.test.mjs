import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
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

test('Console bridge reports malformed and rejected resize responses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-responses-'));
  const paths = consoleBridgePaths(root, 'responses');
  await mkdir(paths.directory, { recursive: true });
  let response = '';
  const server = createServer((socket) => {
    socket.once('data', () => socket.end(response));
  });
  server.listen(paths.controlSocketPath);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  for (const [body, message] of [
    ['not-json', /invalid resize response/],
    ['{"ok":false,"message":"resize denied"}', /resize denied/],
    ['{"ok":false}', /Console resize failed/],
    ['null', /Console resize failed/],
  ]) {
    response = body;
    await assert.rejects(resizeConsoleBridge(paths, { height: 24, width: 80 }), message);
  }
});

test('Stopping an already-exited console bridge only removes its directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-stopped-'));
  const paths = consoleBridgePaths(root, 'stopped');
  await mkdir(paths.directory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const signals = [];
  const helper = {
    exitCode: null,
    signalCode: null,
    kill(signal) {
      signals.push(signal);
      this.signalCode = signal;
      return true;
    },
  };
  await stopConsoleBridge(helper, paths);
  assert.deepEqual(signals, ['SIGTERM']);
  await assert.rejects(lstat(paths.directory), { code: 'ENOENT' });
});

test('Console bridge reports an early helper exit and propagates ready-file errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-startup-'));
  const paths = consoleBridgePaths(root, 'startup');
  const oldPython = process.env.PYTHON;
  t.after(async () => {
    if (oldPython === undefined) {delete process.env.PYTHON;} else {process.env.PYTHON = oldPython;}
    await rm(root, { recursive: true, force: true });
  });

  process.env.PYTHON = process.execPath;
  await assert.rejects(startConsoleBridge(paths, false, 'ignore', 'ignore', { height: 24, width: 80 }), /exited before it was ready/);

  const fakePython = join(root, 'fake-python');
  await writeFile(fakePython, '#!/bin/sh\nsleep 0.15\nmkdir -p "$4"\nsleep 0.3\n');
  await chmod(fakePython, 0o700);
  process.env.PYTHON = fakePython;
  await assert.rejects(startConsoleBridge(paths, false, 'ignore', 'ignore', { height: 24, width: 80 }), { code: 'EISDIR' });
});

test('Console bridge kills a helper that never creates its ready file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-not-ready-'));
  const paths = consoleBridgePaths(root, 'not-ready');
  const oldPython = process.env.PYTHON;
  const helper = join(root, 'slow-helper');
  t.after(async () => {
    if (oldPython === undefined) {delete process.env.PYTHON;} else {process.env.PYTHON = oldPython;}
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(helper, '#!/bin/sh\nexec sleep 10\n');
  await chmod(helper, 0o700);
  process.env.PYTHON = helper;
  await assert.rejects(startConsoleBridge(paths, false, 'ignore', 'ignore', { height: 24, width: 80 }), /did not become ready/);
});

test('Console bridge escalates a helper that does not stop after SIGTERM', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-console-timeout-'));
  const paths = consoleBridgePaths(root, 'timeout');
  await mkdir(paths.directory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const signals = [];
  const helper = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill(signal) {
      signals.push(signal);
      if (signal === 'SIGKILL') {this.signalCode = signal;}
      return true;
    },
  });
  await stopConsoleBridge(helper, paths);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});
