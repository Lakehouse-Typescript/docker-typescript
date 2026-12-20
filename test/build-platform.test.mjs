import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { endianness, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { buildEmulator, nativeBuildArchitecture, prepareBuildEmulator, supportedBuildPlatforms } from '../dist/containers/build-platform.js';

test('Native build architectures follow OCI names and host byte order', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'arch');
  try {
    for (const [host, expected] of [['x64', 'amd64'], ['ia32', '386'],
      ['ppc64', endianness() === 'LE' ? 'ppc64le' : 'ppc64'], ['arm64', 'arm64']]) {
      Object.defineProperty(process, 'arch', { ...descriptor, value: host });
      assert.equal(nativeBuildArchitecture(), expected);
    }
  } finally {Object.defineProperty(process, 'arch', descriptor);}
});

test('build platforms use installed emulators and fixed kernel registrations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-platform-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const registrations = join(root, 'binfmt');
  await mkdir(bin);
  await mkdir(registrations);
  const emulator = join(root, 'emulator');
  await writeFile(emulator, 'emulator');
  await chmod(emulator, 0o755);
  await symlink(emulator, join(bin, 'buildkit-qemu-aarch64'));
  await writeFile(join(bin, 'buildkit-qemu-s390x'), 'not executable', { mode: 0o644 });
  await writeFile(join(registrations, 'status'), 'enabled\n');
  await writeFile(join(registrations, 'qemu-riscv64'), 'enabled\ninterpreter /usr/bin/qemu-riscv64\nflags: OCF\n');
  await writeFile(join(registrations, 'qemu-arm'), 'enabled\ninterpreter /usr/bin/qemu-arm\nflags: OC\n');
  const options = { path: ['relative', bin].join(delimiter), binfmtDirectory: registrations, hostArchitecture: 'amd64' };
  assert.equal(await buildEmulator({ os: 'linux', architecture: 'arm64' }, options), await realpath(emulator));
  assert.equal(await buildEmulator({ os: 'linux', architecture: 'amd64' }, options), undefined);
  assert.equal(await buildEmulator({ os: 'windows', architecture: 'arm64' }, options), undefined);
  assert.equal(await buildEmulator({ os: 'linux', architecture: '../emulator' }, options), undefined);
  assert.deepEqual((await supportedBuildPlatforms(options)).map((p) => p.architecture), ['amd64', 'arm64', 'riscv64']);
  await writeFile(join(registrations, 'qemu-aarch64'), 'enabled\ninterpreter /usr/bin/qemu-aarch64\nflags: F\n');
  assert.equal(await buildEmulator({ os: 'linux', architecture: 'arm64' }, options), undefined);
  await writeFile(join(registrations, 'status'), 'disabled\n');
  assert.deepEqual((await supportedBuildPlatforms(options)).map((p) => p.architecture), ['amd64', 'arm64']);
  await chmod(emulator, 0o700);
  const prepared = await prepareBuildEmulator({ os: 'linux', architecture: 'arm64' }, options);
  assert.equal(await readFile(prepared.source, 'utf8'), 'emulator');
  assert.equal((await lstat(prepared.source)).mode & 0o777, 0o555);
  await prepared.cleanup();
  await assert.rejects(lstat(prepared.source), { code: 'ENOENT' });
});

test('emulator preparation removes its temporary copy after a filesystem error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-platform-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'buildkit-qemu-aarch64'), 'emulator', { mode: 0o755 });
  const originalCopyFile = fs.copyFile;
  const originalRm = fs.rm;
  const removed = [];
  fs.copyFile = async () => {throw new Error('copy interrupted');};
  fs.rm = async (path, options) => {
    if (String(path).startsWith(join(tmpdir(), 'build-emulator-'))) {removed.push(path);}
    return originalRm(path, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareBuildEmulator({ os: 'linux', architecture: 'arm64' }, {
      path: bin, hostArchitecture: 'amd64', binfmtDirectory: join(root, 'missing-binfmt'),
    }), /copy interrupted/);
    assert.equal(removed.length, 1);
    await assert.rejects(lstat(removed[0]), { code: 'ENOENT' });
  } finally {
    fs.copyFile = originalCopyFile;
    fs.rm = originalRm;
    syncBuiltinESMExports();
  }
});
