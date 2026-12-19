import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultEngineConfig, startEngine } from '../dist/index.js';

const run = promisify(execFile);

test('native containerd snapshots support multi-platform Buildx loads and containers', {
  skip: process.env.DOCKER_TYPESCRIPT_CONTAINERD_TEST !== '1', timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dts-containerd-'));
  const address = join(root, 'c.sock');
  const dataRoot = join(root, 'engine');
  const socket = 'unix://' + join(root, 'engine.sock');
  let daemon;
  let engine;
  let ended;
  let log = '';
  const ctr = (...args) => run('ctr', ['--address', address, '--connect-timeout', '1s', ...args], { timeout: 30_000 });
  const docker = (...args) => run('docker', ['--host', socket, ...args], { timeout: 60_000 });
  try {
    await writeFile(join(root, 'config.toml'), 'version = 2\ndisabled_plugins = ["io.containerd.grpc.v1.cri"]\n');
    daemon = spawn('unshare', ['--user', '--map-root-user', '--mount', '--propagation', 'private', 'containerd',
      '--config', join(root, 'config.toml'), '--root', join(root, 'root'), '--state', join(root, 'state'), '--address', address],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    ended = once(daemon, 'exit');
    daemon.stdout.on('data', (chunk) => {log += chunk;});
    daemon.stderr.on('data', (chunk) => {log += chunk;});
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {await ctr('version'); ready = true; break;}
      catch {await new Promise((resolve) => setTimeout(resolve, 100));}
    }
    assert.ok(ready, log.slice(-4000));
    const source = `
      import { mkdir, copyFile } from 'node:fs/promises';
      import { arch } from 'node:os';
      import { ImageStore } from './dist/images/store.js';
      import { saveFilesystemImage } from './dist/images/create.js';
      const root = process.argv[1], store = new ImageStore(root + '/engine');
      await store.initialize(); await mkdir(root + '/filesystem');
      await copyFile(process.env.BUSYBOX_PATH || '/usr/bin/busybox', root + '/filesystem/busybox');
      await saveFilesystemImage(store, { rootfsPath: root + '/filesystem',
        platform: { os: 'linux', architecture: arch() === 'x64' ? 'amd64' : arch() },
        config: { Cmd: ['/busybox', 'echo', 'snapshot works'] }, tags: ['snapshot-test:latest'],
        history: [], createdBy: 'fixture' });`;
    await run('unshare', ['--user', '--map-root-user', process.execPath, '--input-type=module', '-e', source, root]);
    engine = await startEngine({ ...defaultEngineConfig(), host: socket, dataRoot, containerd: { address } });
    const info = JSON.parse((await docker('info', '--format', '{{json .}}')).stdout);
    assert.equal(info.Driver, 'native');
    assert.ok(info.DriverStatus.some(([key, value]) => key === 'driver-type' && value === 'io.containerd.snapshotter.v1'));
    const output = await docker('run', '--rm', '--network', 'none', 'snapshot-test');
    assert.equal(output.stdout.trim(), 'snapshot works');
    const namespace = 'docker-typescript-' + (await import('node:crypto')).createHash('sha256').update(dataRoot).digest('hex').slice(0, 24);
    const snapshots = () => ctr('--namespace', namespace, 'snapshots', '--snapshotter', 'native', 'list');
    assert.doesNotMatch((await snapshots()).stdout, /container-[a-f0-9]{64}/);
    const id = (await docker('create', '--name', 'persistent', '--network', 'none', 'snapshot-test', '/busybox', 'sh', '-c',
      'if [ -f /state ]; then /busybox cat /state; else echo saved > /state; fi')).stdout.trim();
    assert.match(await readlink(join(dataRoot, 'containers', 'rootfs', id)), /\/snapshots\/\d+(?:\/fs)?$/);
    assert.equal((await docker('inspect', '--format', '{{.Driver}}', id)).stdout.trim(), 'native');
    await docker('start', '-a', id);
    assert.equal(await readFile(join(dataRoot, 'containers', 'rootfs', id, 'state'), 'utf8'), 'saved\n');
    await engine.close();
    engine = undefined;
    engine = await startEngine({ ...defaultEngineConfig(), host: socket, dataRoot, containerd: { address } });
    assert.equal((await docker('start', '-a', id)).stdout.trim(), 'saved');
    assert.equal((await docker('logs', id)).stdout.trim(), 'saved');
    await docker('rm', id);
    assert.doesNotMatch((await snapshots()).stdout, /container-[a-f0-9]{64}/);
    const context = join(root, 'context');
    await mkdir(context);
    await copyFile(process.env.BUSYBOX_PATH || '/usr/bin/busybox', join(context, 'busybox'));
    await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nARG TARGETARCH\nCOPY busybox /busybox\nLABEL arch=$TARGETARCH\nCMD ["/busybox", "echo", "built"]\n');
    await docker('buildx', 'build', '--load', '--platform', 'linux/amd64,linux/arm64', '-t', 'multi-test:latest', context);
    for (const architecture of ['amd64', 'arm64']) {
      assert.equal((await docker('image', 'inspect', '--platform', 'linux/' + architecture, '--format', '{{.Architecture}}', 'multi-test')).stdout.trim(), architecture);
    }
    assert.equal((await docker('run', '--rm', '--network', 'none', 'multi-test')).stdout.trim(), 'built');
    const foreign = process.arch === 'x64' ? 'arm64' : 'amd64';
    const foreignId = (await docker('create', '--platform', 'linux/' + foreign, '--network', 'none', 'multi-test')).stdout.trim();
    await docker('rm', foreignId);
    assert.match((await snapshots()).stdout, /sha256:/);
    await docker('image', 'rm', 'snapshot-test', 'multi-test');
    const names = await ctr('--namespace', namespace, 'images', 'list', '--quiet');
    assert.doesNotMatch(names.stdout, /docker-typescript\.local\//);
  } finally {
    await engine?.close();
    if (daemon) {daemon.kill('SIGTERM'); await ended?.catch(() => undefined);}
    await rm(root, { recursive: true, force: true });
  }
});
