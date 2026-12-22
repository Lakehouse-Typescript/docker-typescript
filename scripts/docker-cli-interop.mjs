import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const cli = process.env.DOCKER_CLI_BIN || 'docker';
const checkContainers = process.argv.includes('--containers');
try {
  await run(cli, ['--version'], { timeout: 10_000 });
} catch (error) {
  if (process.env.DOCKER_CLI_BIN) throw error;
  process.stdout.write('Skipped Docker CLI compatibility check because docker is unavailable.\n');
  process.exit(0);
}

const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const root = await mkdtemp(join(tmpdir(), 'docker-typescript-cli-interop-'));
const socket = join(root, 'engine.sock');
const daemon = spawn(process.execPath, [
  fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
  '--host', `unix://${socket}`,
  '--data-root', join(root, 'data'),
], { stdio: ['ignore', 'pipe', 'pipe'] });
const daemonExit = once(daemon, 'exit');
let daemonOutput = '';
daemon.stdout.on('data', (chunk) => { daemonOutput += chunk; });
daemon.stderr.on('data', (chunk) => { daemonOutput += chunk; });

const env = { ...process.env, DOCKER_HOST: `unix://${socket}` };
delete env.DOCKER_CONTEXT;
delete env.DOCKER_API_VERSION;
const docker = async (args) => run(cli, args, {
  env,
  timeout: checkContainers ? 60_000 : 15_000,
});
const volumeName = `cli-interop-${process.pid}`;
const containerName = `cli-interop-run-${process.pid}`;
let containerCreated = false;

try {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(socket)) break;
    if (daemon.exitCode !== null || daemon.signalCode !== null) {
      throw new Error(`Docker TypeScript daemon exited before readiness.\n${daemonOutput}`);
    }
    await delay(100);
  }
  assert.equal(existsSync(socket), true, `Docker TypeScript daemon did not start.\n${daemonOutput}`);

  const version = await docker(['version', '--format', '{{.Client.Version}}|{{.Server.Version}}']);
  assert.match(version.stdout.trim(), new RegExp(`\\|${metadata.version}$`));
  const info = await docker(['info', '--format', '{{.Name}}|{{.ServerVersion}}|{{.Driver}}']);
  assert.match(info.stdout.trim(), new RegExp(`\\|${metadata.version}\\|`));
  assert.equal((await docker(['ps', '--format', '{{.ID}}'])).stdout.trim(), '');
  assert.equal((await docker(['images', '--format', '{{.ID}}'])).stdout.trim(), '');

  await docker(['volume', 'create', volumeName]);
  const volume = await docker(['volume', 'inspect', volumeName, '--format', '{{.Name}}|{{.Driver}}']);
  assert.equal(volume.stdout.trim(), `${volumeName}|local`);
  const removed = await docker(['volume', 'rm', volumeName]);
  assert.equal(removed.stdout.trim(), volumeName);

  process.stdout.write('Docker CLI compatibility passed for version, info, ps, images, and volume lifecycle.\n');

  if (checkContainers) {
    const busybox = process.env.BUSYBOX_PATH || '/usr/bin/busybox';
    await run(process.env.RUNC_BIN || 'runc', ['--version'], { timeout: 10_000 });
    await run(busybox, ['--help'], { timeout: 10_000 });

    const context = join(root, 'context');
    await mkdir(join(context, 'bin'), { recursive: true });
    await copyFile(busybox, join(context, 'bin', 'busybox'));
    await writeFile(join(context, 'Dockerfile'), [
      'FROM scratch',
      'COPY bin/busybox /bin/busybox',
      'ENTRYPOINT ["/bin/busybox"]',
      'CMD ["echo", "cli-build-run-ok"]',
      '',
    ].join('\n'));

    const image = `cli-interop:${process.pid}`;
    await docker(['build', '--tag', image, context]);
    const runResult = await docker(['run', '--rm', image]);
    assert.equal(runResult.stdout.trim(), 'cli-build-run-ok');

    await docker([
      'create', '--name', containerName, image, '/bin/busybox', 'sh', '-c',
      'echo log-first; sleep 5; echo log-last',
    ]);
    containerCreated = true;
    await docker(['start', containerName]);
    await delay(500);

    const executed = await docker([
      'exec', containerName, '/bin/busybox', 'echo', 'exec-ok',
    ]);
    assert.equal(executed.stdout.trim(), 'exec-ok');
    await docker(['wait', containerName]);

    const logs = await docker(['logs', containerName]);
    assert.match(logs.stdout, /log-first/u);
    assert.match(logs.stdout, /log-last/u);
    process.stdout.write('Docker CLI runtime compatibility passed for build, run, exec, and logs.\n');
  }
} finally {
  if (daemon.exitCode === null && daemon.signalCode === null) {
    if (containerCreated) {
      await docker(['rm', '--force', containerName]).catch(() => {});
    }
    daemon.kill('SIGTERM');
    await Promise.race([daemonExit, delay(5_000)]);
  }
  await rm(root, { recursive: true, force: true });
}
