import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const enabled = process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST === '1';
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** Starts the daemon like a user does, because only the command line enters a user namespace. */
async function fixture(t) {
  assert.notEqual(process.getuid(), 0, 'Run this test as an unprivileged user');
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-users-'));
  const socket = join(root, 'd.sock');
  const dataRoot = join(root, 'data');
  let daemon;
  const docker = async (...args) => (await run('docker', ['--host', 'unix://' + socket, ...args], { timeout: 60_000 })).stdout.trim();
  const start = async (...options) => {
    await rm(socket, { force: true });
    const child = spawn(process.execPath, [cli, '--host', 'unix://' + socket, '--data-root', dataRoot, ...options], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {stream.on('data', (chunk) => {output += chunk;});}
    for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt += 1) {
      if (await stat(socket).then(() => docker('version')).then(() => true, () => false)) {daemon = child; return output;}
      await delay(50);
    }
    if (child.exitCode === null) {child.kill('SIGKILL');}
    throw new Error(output);
  };
  const stop = async (signal = 'SIGTERM') => {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) {return;}
    const exited = once(daemon, 'exit');
    daemon.kill(signal);
    await exited;
  };
  const context = join(root, 'context');
  await mkdir(context);
  await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(context, 'busybox'));
  await writeFile(join(context, 'passwd'), 'root:x:0:0:root:/:/bin/sh\nuser:x:1000:1000:user:/:/bin/sh\n');
  await writeFile(join(context, 'file'), 'content');
  await writeFile(join(context, 'Dockerfile'), ['FROM scratch', 'COPY busybox /bin/busybox', 'COPY passwd /etc/passwd',
    'RUN ["/bin/busybox", "ln", "-s", "/bin/busybox", "/bin/sh"]', 'COPY --chown=user file /owned/file', 'ENV PATH=/bin', ''].join('\n'));
  t.after(async () => {
    await docker('ps', '-aq').then((ids) => ids && docker('rm', '-f', ...ids.split('\n'))).catch(() => undefined);
    await stop();
    // Files of subordinate users can only be removed from inside a user namespace.
    await rm(root, { recursive: true, force: true })
      .catch(() => run('unshare', ['--user', '--map-root-user', '--map-auto', 'rm', '-rf', root]));
  });
  return { root, dataRoot, docker, start, stop, build: (tag, ...args) => docker('build', '-q', '-t', tag, ...args, context) };
}

const owner = (docker, image, ...args) => docker('run', '--rm', '--network', 'none', ...args, image, 'busybox', 'stat', '-c', '%u:%g', '/owned/file');

test('Rootless containers use several users and survive a killed daemon', { skip: !enabled, timeout: 180_000 }, async (t) => {
  const { dataRoot, docker, start, stop, build } = await fixture(t);
  await start();
  await build('users');
  assert.equal(await owner(docker, 'users'), '1000:1000');
  assert.equal(await docker('run', '--rm', '--network', 'none', '--user', 'user', 'users', 'busybox', 'id', '-u'), '1000');
  await docker('run', '-d', '--name', 'server', '--network', 'none', '--user', '1000', '-v', 'data:/data', 'users', 'busybox', 'sleep', '600');
  assert.equal(await docker('exec', '--user', '0', 'server', 'sh', '-c',
    'busybox chown user /data && busybox touch /data/root && busybox stat -c %u /data /data/root | busybox xargs busybox echo'), '1000 0');
  assert.equal(await docker('exec', 'server', 'sh', '-c', 'busybox touch /data/user && busybox stat -c %u /data/user'), '1000');
  const volume = await docker('volume', 'inspect', '-f', '{{.Mountpoint}}', 'data');
  assert.notEqual((await stat(join(volume, 'user'))).uid, userInfo().uid, 'the owner is a subordinate user');
  assert.equal((await stat(join(volume, 'root'))).uid, userInfo().uid);

  await stop('SIGKILL');
  await start();
  assert.match(await docker('ps', '--format', '{{.Names}} {{.Status}}'), /^server Up /);
  assert.equal(await docker('exec', 'server', 'busybox', 'id', '-u'), '1000');
  assert.equal(await docker('exec', 'server', 'busybox', 'stat', '-c', '%u', '/data/user'), '1000');
  await stop('SIGKILL');
  await assert.rejects(start('--no-subordinate-ids'), /belong to subordinate user IDs/);
  await start();
  assert.equal(await docker('rm', '-f', 'server'), 'server');
  await stop();
  const ended = (message) => assert.rejects(stat(join(dataRoot, 'user-namespace.json')), { code: 'ENOENT' }, message);
  await ended('a clean stop ends the namespace');
  await assert.rejects(start('--no-subordinate-ids'), /belong to subordinate user IDs/);
  await ended('a daemon that does not start ends it too');
});

test('A data directory without subordinate users can start to use them', { skip: !enabled, timeout: 180_000 }, async (t) => {
  const { dataRoot, docker, start, stop, build } = await fixture(t);
  await start('--no-subordinate-ids');
  await build('single');
  await docker('create', '--name', 'early', 'single', 'busybox', 'stat', '-c', '%u:%g', '/owned/file');
  await assert.rejects(owner(docker, 'single', '--user', '1000'), /the daemon has no subordinate user IDs, so containers can only run as root/);
  await docker('run', '-d', '--name', 'server', '--network', 'none', 'single', 'busybox', 'sleep', '600');
  await stop('SIGKILL');
  await start('--no-subordinate-ids');
  assert.match(await docker('ps', '--format', '{{.Names}} {{.Status}}'), /^server Up /);
  assert.equal(await docker('exec', 'server', 'busybox', 'id', '-u'), '0');
  await stop('SIGKILL');
  assert.match(await start(), /containers of an earlier daemon are still running/);
  assert.equal(await docker('rm', '-f', 'server'), 'server');
  await stop();

  await start();
  assert.match(await readFile(join(dataRoot, 'id-mapping.json'), 'utf8'), /"uid":"0 \d+ 1\\n1 \d+ \d+/);
  assert.equal(await owner(docker, 'single'), '1000:1000');
  assert.equal(await owner(docker, 'single', '--user', '1000'), '1000:1000');
  assert.equal(await docker('start', '-a', 'early'), '1000:1000', 'containers from before keep their owners too');
});

test('A daemon and its containers start again after the host stopped without a warning', { skip: !enabled, timeout: 180_000 }, async (t) => {
  const { dataRoot, docker, start, stop, build } = await fixture(t);
  await start();
  await build('users');
  await docker('volume', 'create', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', 'o=size=3m', 'memory');
  await docker('run', '-d', '--name', 'server', '--network', 'none', '-v', 'memory:/data', 'users', 'busybox', 'sleep', '600');
  const size = () => docker('exec', 'server', 'busybox', 'df', '-m', '/data');
  assert.match(await size(), /^tmpfs +3 /m);

  const namespacePath = join(dataRoot, 'user-namespace.json');
  const namespace = JSON.parse(await readFile(namespacePath, 'utf8'));
  await stop('SIGKILL');
  for (const pid of (await readdir('/proc')).filter((name) => /^\d+$/.test(name))) {
    if (await readlink('/proc/' + pid + '/ns/user').catch(() => '') === namespace.namespace) {
      try {process.kill(Number(pid), 'SIGKILL');} catch { /* It ended with another process. */ }
    }
  }
  // After a restart, the numbers of the container process and of the namespace can belong to others.
  await writeFile(namespacePath, JSON.stringify({ ...namespace, namespace: await readlink('/proc/self/ns/user') }));
  const records = join(dataRoot, 'containers', 'records');
  const [name] = (await readdir(records)).filter((file) => file.endsWith('.json'));
  const record = JSON.parse(await readFile(join(records, name), 'utf8'));
  await writeFile(join(records, name), JSON.stringify({ ...record, state: { ...record.state, pid: process.pid } }));

  assert.doesNotMatch(await start(), /still running|could not/i);
  assert.match(await docker('ps', '-a', '--format', '{{.Names}} {{.Status}}'), /^server Exited /);
  await docker('start', 'server');
  assert.match(await size(), /^tmpfs +3 /m, 'the volume is mounted again');
});
