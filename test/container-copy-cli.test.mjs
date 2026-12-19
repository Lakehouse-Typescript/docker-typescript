import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultEngineConfig, startEngine } from '../dist/index.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const run = promisify(execFile);
const dockerAvailable = spawnSync('docker', ['--version'], { stdio: 'ignore' }).status === 0;

test('Docker CLI copies files, links and mounted directories through the archive API', {
  skip: !dockerAvailable, timeout: 30000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-copy-cli-'));
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const rootfs = join(root, 'rootfs');
  const mount = join(root, 'host-source');
  const output = join(root, 'output');
  const host = 'unix://' + join(root, 'engine.sock');
  const dataRoot = join(root, 'data');
  await mkdir(join(rootfs, 'usr', 'bin'), { recursive: true });
  await mkdir(mount);
  await mkdir(output);
  await writeFile(join(rootfs, 'usr', 'bin', 'tool'), 'tool data');
  await symlink('usr/bin', join(rootfs, 'bin'));
  await writeFile(join(mount, 'file'), 'mounted data');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['copy-fixture:latest'], history: [], createdBy: 'fixture' });
  engine = await startEngine({ ...defaultEngineConfig(), host, dataRoot, cdiSpecDirs: [] });
  const docker = async (...args) => (await run('docker', ['--host', host, ...args], { timeout: 20000 })).stdout.trim();
  await docker('create', '--network', 'none', '--name', 'copy-fixture', '--mount',
    'type=bind,source=' + mount + ',target=/mounted,readonly', 'copy-fixture', '/bin/tool');

  await docker('cp', 'copy-fixture:/bin/tool', output);
  assert.equal(await readFile(join(output, 'tool'), 'utf8'), 'tool data');
  await docker('cp', 'copy-fixture:/mounted', output);
  assert.equal(await readFile(join(output, 'mounted', 'file'), 'utf8'), 'mounted data');
  await docker('cp', 'copy-fixture:/bin', join(output, 'link'));
  assert.ok((await lstat(join(output, 'link'))).isSymbolicLink());
  assert.equal(await readlink(join(output, 'link')), 'usr/bin');
  await docker('cp', 'copy-fixture:/bin/.', join(output, 'contents'));
  assert.equal(await readFile(join(output, 'contents', 'tool'), 'utf8'), 'tool data');
  const upload = join(root, 'upload.txt');
  await writeFile(upload, 'uploaded data');
  await docker('cp', upload, 'copy-fixture:/bin/upload.txt');
  await docker('cp', 'copy-fixture:/usr/bin/upload.txt', join(output, 'returned.txt'));
  assert.equal(await readFile(join(output, 'returned.txt'), 'utf8'), 'uploaded data');
  await docker('rm', 'copy-fixture');
});
