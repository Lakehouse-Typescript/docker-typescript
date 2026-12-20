import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RootlessNamespaceManager } from '../dist/containers/rootless-namespace.js';

test('Rootless namespace reports unavailable IPv6 and ignores missing namespace state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-namespace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new RootlessNamespaceManager(root);
  const namespace = { pid: 1234, directory: join(root, 'networks', 'rootless') };
  manager.ensureNamespace = async () => namespace;
  await assert.rejects(manager.ensure(true, false), /IPv6 networking is unavailable/);
  assert.deepEqual(await manager.ensure(false, false), namespace);
  assert.equal(await manager.current(), undefined);
  await manager.shutdown();
});

test('Rootless namespace starts from a fresh helper and shuts it down cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-namespace-start-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const helper = join(bin, 'unshare');
  await writeFile(helper, `#!${process.execPath}\nconst fs = require('node:fs');\n`
    + 'fs.writeFileSync(process.argv.at(-1), String(process.pid));\nsetInterval(() => {}, 1000);\n');
  await chmod(helper, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = bin + (oldPath ? ':' + oldPath : '');
  const manager = new RootlessNamespaceManager(root);
  t.after(async () => {
    if (oldPath === undefined) {delete process.env.PATH;} else {process.env.PATH = oldPath;}
    await manager.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  const namespace = await manager.ensure(false, false);
  assert.deepEqual(await manager.current(), namespace);
  await manager.shutdown();
  assert.equal(await manager.current(), undefined);
});

test('Rootless namespace reports when the launcher has no process ID', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-namespace-no-pid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const originalSpawn = childProcess.spawn;
  const child = new EventEmitter();
  child.pid = undefined;
  child.unref = () => undefined;
  childProcess.spawn = () => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(new RootlessNamespaceManager(root).ensure(false, false), /Could not start the rootless network namespace/);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});

test('Rootless namespace removes startup state when its child exits early', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-namespace-exit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const originalSpawn = childProcess.spawn;
  const child = new EventEmitter();
  child.pid = 4321;
  child.exitCode = 1;
  child.signalCode = null;
  child.unref = () => undefined;
  child.kill = () => true;
  childProcess.spawn = () => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(new RootlessNamespaceManager(root).ensure(false, false), /did not become ready/);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});

test('Rootless namespace surfaces unexpected shutdown errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-namespace-shutdown-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const helper = join(bin, 'unshare');
  await writeFile(helper, `#!${process.execPath}\nconst fs = require('node:fs');\n`
    + 'fs.writeFileSync(process.argv.at(-1), String(process.pid));\nsetInterval(() => {}, 1000);\n');
  await chmod(helper, 0o700);
  const oldPath = process.env.PATH;
  const originalKill = process.kill;
  process.env.PATH = bin + (oldPath ? ':' + oldPath : '');
  const manager = new RootlessNamespaceManager(root);
  let namespace;
  t.after(async () => {
    process.kill = originalKill;
    if (oldPath === undefined) {delete process.env.PATH;} else {process.env.PATH = oldPath;}
    if (namespace) {try {originalKill(namespace.pid, 'SIGTERM');} catch {}}
    await rm(root, { recursive: true, force: true });
  });
  namespace = await manager.ensure(false, false);
  process.kill = () => {throw Object.assign(new Error('permission denied'), { code: 'EPERM' });};
  await assert.rejects(manager.shutdown(), { code: 'EPERM' });
  process.kill = originalKill;
  try {originalKill(namespace.pid, 'SIGTERM');} catch {}
});
