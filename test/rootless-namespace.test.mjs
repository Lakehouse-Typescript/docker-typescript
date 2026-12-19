import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RootlessNamespaceManager } from '../dist/containers/rootless-namespace.js';
import { networkNamespaceArgs } from '../dist/containers/namespace-command.js';

async function executable(path, content) {
  await writeFile(path, content);
  await chmod(path, 0o700);
}

test('Rootless namespace lifecycle uses the assigned transport and cleans up', {
  skip: process.platform !== 'linux', timeout: 30000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-'));
  const bin = join(root, 'bin');
  const directory = join(root, 'networks', 'rootless');
  const commands = join(root, 'commands');
  const oldPath = process.env.PATH;
  const oldLog = process.env.ROOTLESS_TEST_LOG;
  const manager = new RootlessNamespaceManager(root);
  await mkdir(bin);
  await executable(join(bin, 'unshare'), [
    '#!/bin/sh',
    'exec "$4" "$5" "$6"',
  ].join('\n'));
  await executable(join(bin, 'nsenter'), [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$ROOTLESS_TEST_LOG"',
    'case " $* " in *" -C "*) exit 1 ;; esac',
    'exit 0',
  ].join('\n'));
  const helper = join(bin, 'slirp4netns.mjs');
  await writeFile(helper, [
    'import { createServer } from "node:net";',
    'import { writeSync } from "node:fs";',
    'const socketPath = process.argv.find((value) => value.startsWith("--api-socket=")).slice(13);',
    'const server = createServer({ allowHalfOpen: true }, (socket) => {',
    '  socket.on("data", () => {});',
    '  socket.on("end", () => socket.end(JSON.stringify({ entries: [] })));',
    '});',
    'server.listen(socketPath, () => writeSync(3, "1"));',
    'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
  ].join('\n'));
  await executable(join(bin, 'slirp4netns'), '#!/bin/sh\nexec "' + process.execPath + '" "' + helper + '" "$@"\n');
  process.env.PATH = bin;
  process.env.ROOTLESS_TEST_LOG = commands;
  try {
    assert.equal(await manager.current(), undefined);
    const [first, second] = await Promise.all([manager.ensure(false, false), manager.ensure(false, false)]);
    assert.deepEqual(first, second);
    assert.deepEqual(await manager.current(), first);
    const transport = await manager.ensure(false, true);
    assert.deepEqual(transport, first);
    assert.equal(await readFile(join(directory, 'transport-enabled'), 'utf8'), 'yes');
    const output = await readFile(commands, 'utf8');
    assert.match(output, /ip link set lo up/);
    assert.match(output, /net.ipv4.ip_forward=1/);
    assert.match(output, /iptables -I FORWARD 1/);
    assert.deepEqual(await manager.ensure(false, true), first);
    const ipv6 = await readFile(join(directory, 'ipv6-enabled'), 'utf8').catch(() => '');
    if (ipv6 === 'yes') {assert.deepEqual(await manager.ensure(true, false), first);}
    else {await assert.rejects(manager.ensure(true, false), /IPv6 networking is unavailable/);}
    await manager.shutdown();
    assert.equal(await manager.current(), undefined);
    await assert.rejects(readFile(join(directory, 'namespace.pid')), { code: 'ENOENT' });
  } finally {
    await manager.shutdown();
    if (oldPath === undefined) {delete process.env.PATH;} else {process.env.PATH = oldPath;}
    if (oldLog === undefined) {delete process.env.ROOTLESS_TEST_LOG;} else {process.env.ROOTLESS_TEST_LOG = oldLog;}
    await rm(root, { recursive: true, force: true });
  }
});

test('Rootless namespace failures release the pending operation', {
  skip: process.platform !== 'linux', timeout: 10000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-failure-'));
  const oldPath = process.env.PATH;
  const manager = new RootlessNamespaceManager(root);
  process.env.PATH = root;
  try {
    await assert.rejects(manager.ensure(false, false), { code: 'ENOENT' });
    await executable(join(root, 'unshare'), '#!/bin/sh\nexit 1\n');
    await assert.rejects(manager.ensure(false, false), /did not become ready/);
    assert.equal(await manager.current(), undefined);
    await manager.shutdown();
  } finally {
    if (oldPath === undefined) {delete process.env.PATH;} else {process.env.PATH = oldPath;}
    await rm(root, { recursive: true, force: true });
  }
});

test('Network namespace commands preserve the caller user namespace where possible', async (t) => {
  const args = ['--target', String(process.pid), '--net', 'ip', 'link'];
  assert.deepEqual(await networkNamespaceArgs(args), args);
  t.mock.method(process, 'getuid', () => 1000);
  assert.deepEqual(await networkNamespaceArgs(args), args);
  assert.deepEqual(await networkNamespaceArgs(['--target', '999999999', '--net']),
    ['--user', '--preserve-credentials', '--target', '999999999', '--net']);
  assert.deepEqual(await networkNamespaceArgs(['--net']), ['--net']);
});
