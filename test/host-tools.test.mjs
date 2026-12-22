import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridgeNetworkingWarning } from '../dist/daemon/host-tools.js';

test('Bridge networking checks for an executable ip on PATH', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-host-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'directory');
  const nonExecutable = join(root, 'non-executable');
  const executable = join(root, 'executable');
  await Promise.all([mkdir(join(directory, 'ip'), { recursive: true }), mkdir(nonExecutable), mkdir(executable)]);
  await Promise.all([writeFile(join(nonExecutable, 'ip'), ''), writeFile(join(executable, 'real-ip'), '')]);
  await chmod(join(nonExecutable, 'ip'), 0o644);
  await chmod(join(executable, 'real-ip'), 0o755);
  await symlink('real-ip', join(executable, 'ip'));

  const missing = [directory, nonExecutable].join(delimiter);
  assert.match(await bridgeNetworkingWarning(missing), /iproute2.*PATH/);
  assert.equal(await bridgeNetworkingWarning([missing, executable].join(delimiter)), undefined);
});

test('Daemon starts with a warning when ip is unavailable', { skip: process.platform !== 'linux', timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-no-ip-'));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, '--host', 'unix://' + join(root, 'engine.sock'), '--data-root', join(root, 'data')], {
    env: { ...process.env, PATH: join(root, 'missing') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {stderr += chunk;});
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('Listening on ')) {resolve();}
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Daemon exited before listening: ' + stderr)));
  });
  child.kill('SIGTERM');
  await exited;
  assert.match(stderr, /Bridge networking requires the ip command.*iproute2/);
});
