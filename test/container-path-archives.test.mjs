import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { containerPathStat, exportContainer, getContainerPathArchive } from '../dist/containers/archive.js';
import { putContainerArchive } from '../dist/containers/archive-upload.js';
import { writeOwnership } from '../dist/images/root-ownership.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-path-archives-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfsPath = join(root, 'rootfs');
  const mount = join(root, 'mount');
  await mkdir(join(rootfsPath, 'data'), { recursive: true });
  await mkdir(mount);
  await writeFile(join(rootfsPath, 'data', 'file'), 'root data');
  await writeFile(join(mount, 'file'), 'mount data');
  await symlink('file', join(rootfsPath, 'data', 'link'));
  const container = { rootfsPath, mounts: [{ type: 'bind', source: mount, destination: '/mounted', readWrite: false }],
    config: {}, hostConfig: {}, state: { running: false, pid: 0 } };
  return { root, rootfsPath, mount, container };
}

async function archiveBytes(archive) {
  const chunks = [];
  for await (const chunk of archive.source) {chunks.push(chunk);}
  await archive.finished;
  return Buffer.concat(chunks);
}

function statValue(value) {return JSON.parse(Buffer.from(value, 'base64').toString());}
function names(bytes) {return execFileSync('tar', ['--quoting-style=literal', '-tf', '-'], { input: bytes, encoding: 'utf8' }).trim().split('\n');}

function tarEntry(name, content = '', end = true) {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  const field = (offset, length, value) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
  header.write(name, 0, 100, 'utf8');
  field(100, 8, 0o644);
  field(108, 8, 0);
  field(116, 8, 0);
  field(124, 12, data.length);
  field(136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const padding = Buffer.alloc((512 - data.length % 512) % 512);
  return Buffer.concat([header, data, padding, ...(end ? [Buffer.alloc(1024)] : [])]);
}

/** Returns a directory on another file system than that of `root`, where a file cannot simply be moved to. */
async function otherFilesystem(t, root) {
  const directory = await mkdtemp('/dev/shm/docker-ts-path-archives-').catch(() => undefined);
  if (!directory) {return undefined;}
  t.after(() => rm(directory, { recursive: true, force: true }));
  return (await lstat(directory)).dev === (await lstat(root)).dev ? undefined : directory;
}

test('An upload to a mount on another file system replaces links instead of writing through them', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  const volume = await otherFilesystem(t, root);
  if (!volume) {t.skip('needs /dev/shm on a file system of its own'); return;}
  await writeFile(join(root, 'host'), 'host data');
  await symlink(join(root, 'host'), join(volume, 'file'));
  await mkdir(join(volume, 'directory'));
  const upload = join(root, 'upload');
  await mkdir(join(upload, 'directory'), { recursive: true });
  await mkdir(join(upload, 'new', 'deep'), { recursive: true });
  await writeFile(join(upload, 'file'), 'new data');
  await chmod(join(upload, 'file'), 0o640);
  await link(join(upload, 'file'), join(upload, 'new', 'hard'));
  await symlink('../file', join(upload, 'new', 'link'));
  await writeFile(join(upload, 'directory', 'inner'), 'inner data');
  await writeFile(join(upload, 'new', 'deep', 'large'), Buffer.alloc(300_000, 'x'));
  await chmod(join(upload, 'new'), 0o710);
  execFileSync('mkfifo', [join(upload, 'pipe')]);
  await utimes(join(upload, 'file'), 1000, 2000);
  const target = { ...container, mounts: [{ type: 'volume', name: 'v', driver: 'local', source: volume, destination: '/v', readWrite: true }] };
  await putContainerArchive(target, '/v', Readable.from([execFileSync('tar', ['-cf', '-', '-C', upload, '.'])]), root);
  assert.equal(await readFile(join(root, 'host'), 'utf8'), 'host data', 'the file of the host is untouched');
  const file = await lstat(join(volume, 'file'));
  assert.deepEqual([file.isFile(), file.mode & 0o7777, file.nlink, file.mtimeMs], [true, 0o640, 2, 2_000_000]);
  assert.equal(await readFile(join(volume, 'new', 'hard'), 'utf8'), 'new data');
  assert.equal(await readlink(join(volume, 'new', 'link')), '../file');
  assert.equal((await lstat(join(volume, 'new'))).mode & 0o7777, 0o710);
  assert.equal((await readFile(join(volume, 'new', 'deep', 'large'))).length, 300_000);
  assert.equal(await readFile(join(volume, 'directory', 'inner'), 'utf8'), 'inner data');
  assert.ok((await lstat(join(volume, 'pipe'))).isFIFO());
  assert.deepEqual((await readdir(volume)).sort(), ['directory', 'file', 'new', 'pipe']);
  assert.deepEqual(await readdir(rootfsPath), ['data']);
});

test('A downloaded directory includes the mounts below it', async (t) => {
  const { root, rootfsPath, mount, container } = await fixture(t);
  await mkdir(join(rootfsPath, 'data', 'volume'));
  await writeFile(join(rootfsPath, 'data', 'volume', 'hidden'), 'below the mount');
  await writeFile(join(rootfsPath, 'data', 'single'), '');
  await mkdir(join(mount, 'nested'));
  await writeFile(join(root, 'one'), 'one file');
  const mounts = [
    { type: 'bind', source: mount, destination: '/data/volume', readWrite: true },
    { type: 'bind', source: join(root, 'one'), destination: '/data/single', readWrite: true },
    { type: 'bind', source: rootfsPath + '/data', destination: '/data/volume/nested', readWrite: true },
    { type: 'tmpfs', source: 'tmpfs', destination: '/data/memory', readWrite: true },
    { type: 'bind', source: join(root, 'gone'), destination: '/data/gone', readWrite: true },
  ];
  const mounted = { ...container, mounts };
  const list = async (path) => {
    const bytes = await archiveBytes(await getContainerPathArchive(mounted, path));
    assert.equal(execFileSync('tar', ['-xOf', '-', names(bytes).find((name) => name.endsWith('single'))], { input: bytes, encoding: 'utf8' }), 'one file');
    return names(bytes).sort();
  };
  const expected = ['', 'file', 'link', 'single', 'volume/', 'volume/file', 'volume/nested/', 'volume/nested/file', 'volume/nested/link',
    'volume/nested/single', 'volume/nested/volume/', 'volume/nested/volume/hidden'];
  assert.deepEqual(await list('/data'), expected.map((name) => 'data/' + name));
  assert.deepEqual(await list('/data/.'), expected.map((name) => './' + name));
});

test('Container path archives respect mounts and preserve symbolic links', async (t) => {
  const { container } = await fixture(t);
  const file = statValue(await containerPathStat(container, '/mounted/file'));
  assert.equal(file.name, 'file');
  assert.equal(file.size, 10);
  const linkStat = statValue(await containerPathStat(container, '/data/link'));
  assert.equal(linkStat.linkTarget, 'file');
  const linkArchive = await archiveBytes(await getContainerPathArchive(container, '/data/link'));
  assert.deepEqual(names(linkArchive), ['link']);
  const mounted = await archiveBytes(await getContainerPathArchive(container, '/mounted/file'));
  assert.equal(execFileSync('tar', ['-xOf', '-', 'file'], { input: mounted, encoding: 'utf8' }), 'mount data');
  const all = await archiveBytes(await exportContainer(container));
  assert.ok(names(all).includes('data/file'));
  assert.ok(!names(all).some((name) => name.startsWith('.')));
  assert.ok(!names(all).some((name) => name.includes('mounted')));
  await assert.rejects(containerPathStat(container, '/missing'), { statusCode: 404 });
  await assert.rejects(getContainerPathArchive(container, ''), { statusCode: 400 });
  await assert.rejects(containerPathStat(container, '/data/../file'), { statusCode: 400 });
});

test('Container archives use the visible mount name and honor directory suffixes', async (t) => {
  const { root, mount, container } = await fixture(t);
  await link(join(mount, 'file'), join(mount, 'hardlink'));
  await symlink('file', join(mount, 'symlink'));
  const mounted = await archiveBytes(await getContainerPathArchive(container, '/mounted'));
  assert.deepEqual(new Set(names(mounted)), new Set(['mounted/', 'mounted/file', 'mounted/hardlink', 'mounted/symlink']));
  const details = execFileSync('tar', ['-tvf', '-'], { input: mounted, encoding: 'utf8' });
  assert.match(details, /mounted\/symlink -> file/);
  assert.match(details, /mounted\/hardlink link to mounted\/file|mounted\/file link to mounted\/hardlink/);

  const contents = await archiveBytes(await getContainerPathArchive(container, '/mounted/.'));
  assert.deepEqual(new Set(names(contents)), new Set(['./', './file', './hardlink', './symlink']));
  const source = join(root, 'host-file');
  await writeFile(source, 'bound file');
  const fileMount = { ...container, mounts: [{ type: 'bind', source, destination: '/visible & | \\ name', readWrite: false }] };
  const file = await archiveBytes(await getContainerPathArchive(fileMount, '/visible & | \\ name'));
  assert.deepEqual(names(file), ['visible & | \\ name']);
  assert.equal(execFileSync('tar', ['-xOf', '-', 'visible & | \\ name'], { input: file, encoding: 'utf8' }), 'bound file');
  for (const path of ['/data/file/', '/data/file/.']) {
    await assert.rejects(getContainerPathArchive(container, path), { statusCode: 400 });
    await assert.rejects(containerPathStat(container, path), { statusCode: 400 });
  }
});

test('Container path stat encodes Docker file modes', async (t) => {
  const { rootfsPath, container } = await fixture(t);
  await chmod(join(rootfsPath, 'data'), 0o1770);
  await chmod(join(rootfsPath, 'data', 'file'), 0o6754);
  execFileSync('mkfifo', [join(rootfsPath, 'data', 'pipe')]);
  const mode = async (path) => statValue(await containerPathStat(container, path)).mode;
  assert.equal(await mode('/data'), 0x80000000 + 0x00100000 + 0o770);
  assert.equal(await mode('/data/file'), 0x00800000 + 0x00400000 + 0o754);
  assert.equal(await mode('/data/link'), 0x08000000 + 0o777);
  const pipe = await lstat(join(rootfsPath, 'data', 'pipe'));
  assert.equal(await mode('/data/pipe'), 0x02000000 + (pipe.mode & 0o777));
  assert.equal(statValue(await containerPathStat(container, '/data/file')).linkTarget, '');
  const socket = createServer();
  socket.listen(join(rootfsPath, 'data', 'socket'));
  await once(socket, 'listening');
  try {
    const info = await lstat(join(rootfsPath, 'data', 'socket'));
    assert.equal(await mode('/data/socket'), 0x01000000 + (info.mode & 0o777));
  } finally {await new Promise((resolve) => socket.close(resolve));}
  const device = { ...container, mounts: [{ type: 'bind', source: '/dev/null', destination: '/device', readWrite: false }] };
  const info = await lstat('/dev/null');
  assert.equal(statValue(await containerPathStat(device, '/device')).mode, 0x04200000 + (info.mode & 0o777));
});

test('Rebased container archives retain rootless file ownership', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { rootfsPath, container } = await fixture(t);
  await writeOwnership(rootfsPath, new Map([['data/file', { uid: 1234, gid: 4321 }]]));
  await symlink('data', join(rootfsPath, 'alias'));
  const bytes = await archiveBytes(await getContainerPathArchive(container, '/alias/'));
  const listing = execFileSync('tar', ['--numeric-owner', '-tvf', '-'], { input: bytes, encoding: 'utf8' });
  assert.match(listing, /1234\/4321[^\n]*alias\/file/);
  const rootBytes = await archiveBytes(await getContainerPathArchive(container, '/'));
  assert.ok(names(rootBytes).includes('./data/file'));
});

test('Container archive paths rebase links to the root and fall back for missing bind sources', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  await symlink('/', join(rootfsPath, 'root-link'));
  const rebased = await archiveBytes(await getContainerPathArchive(container, '/root-link/'));
  assert.ok(names(rebased).some((name) => name.startsWith('root-link/')));

  const missingBind = { ...container, mounts: [{ type: 'bind', source: join(root, 'missing-mount'),
    destination: '/missing', readWrite: false }] };
  await assert.rejects(containerPathStat(missingBind, '/missing/file'), { statusCode: 404 });
});

test('Container archive paths follow intermediate links and linked upload directories', async (t) => {
  const { root, rootfsPath, mount, container } = await fixture(t);
  await mkdir(join(rootfsPath, 'usr', 'bin'), { recursive: true });
  await writeFile(join(rootfsPath, 'usr', 'bin', 'tool'), 'tool data');
  await symlink('usr/bin', join(rootfsPath, 'bin'));
  await symlink('/mounted', join(rootfsPath, 'volume-link'));
  await symlink('../data', join(rootfsPath, 'usr', 'data-link'));
  await symlink('cycle-b', join(rootfsPath, 'cycle-a'));
  await symlink('cycle-a', join(rootfsPath, 'cycle-b'));

  const tool = await archiveBytes(await getContainerPathArchive(container, '/bin/tool'));
  assert.deepEqual(names(tool), ['tool']);
  assert.equal(execFileSync('tar', ['-xOf', '-', 'tool'], { input: tool, encoding: 'utf8' }), 'tool data');
  const linkArchive = await archiveBytes(await getContainerPathArchive(container, '/bin'));
  assert.match(execFileSync('tar', ['-tvf', '-'], { input: linkArchive, encoding: 'utf8' }), /bin -> usr\/bin/);
  const contents = await archiveBytes(await getContainerPathArchive(container, '/bin/.'));
  assert.deepEqual(new Set(names(contents)), new Set(['./', './tool']));
  const linkedDirectory = await archiveBytes(await getContainerPathArchive(container, '/bin/'));
  assert.deepEqual(new Set(names(linkedDirectory)), new Set(['bin/', 'bin/tool']));
  assert.equal(statValue(await containerPathStat(container, '/bin/')).name, 'bin');
  const mountSourceLink = join(root, 'mount-source-link');
  await symlink(mount, mountSourceLink);
  const sourceLink = { ...container, mounts: [{ type: 'bind', source: mountSourceLink, destination: '/mounted', readWrite: false }] };
  const mounted = await archiveBytes(await getContainerPathArchive(sourceLink, '/mounted'));
  assert.deepEqual(new Set(names(mounted)), new Set(['mounted/', 'mounted/file']));
  assert.equal(statValue(await containerPathStat(container, '/usr/data-link/file')).size, 9);
  await assert.rejects(containerPathStat(container, '/cycle-a/file'), { statusCode: 400 });

  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'new-file'), 'new data');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  const upload = () => putContainerArchive(container, '/volume-link', Readable.from([bytes]), root);
  await assert.rejects(upload(), { statusCode: 403 });
  container.mounts[0].readWrite = true;
  await upload();
  assert.equal(await readFile(join(mount, 'new-file'), 'utf8'), 'new data');
});

test('Container archive uploads enforce mount and directory settings', async (t) => {
  const { root, rootfsPath, mount, container } = await fixture(t);
  const source = join(root, 'source');
  await mkdir(join(source, 'folder'), { recursive: true });
  await writeFile(join(source, 'folder', 'new'), 'new data');
  await writeFile(join(source, 'file'), 'replacement');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  const upload = (path, noOverwrite = false, target = container) =>
    putContainerArchive(target, path, Readable.from([bytes]), root, { noOverwriteDirNonDir: noOverwrite });
  await assert.rejects(upload('/mounted'), { statusCode: 403 });
  await assert.rejects(upload('/data', false, { ...container, hostConfig: { ReadonlyRootfs: true } }), { statusCode: 403 });
  await assert.rejects(upload('/missing'), { statusCode: 404 });
  await assert.rejects(upload('/data/file'), { statusCode: 400 });
  await mkdir(join(rootfsPath, 'data', 'file-dir'));
  await upload('/data', true);
  assert.equal(await readFile(join(rootfsPath, 'data', 'folder', 'new'), 'utf8'), 'new data');
  assert.equal(await readFile(join(rootfsPath, 'data', 'file'), 'utf8'), 'replacement');
  await rm(join(rootfsPath, 'data', 'file'));
  await mkdir(join(rootfsPath, 'data', 'file'));
  await assert.rejects(upload('/data', true), /cannot overwrite directory "file" with non-directory/);
  container.mounts[0].readWrite = true;
  await upload('/mounted');
  assert.equal(await readFile(join(mount, 'folder', 'new'), 'utf8'), 'new data');
  await assert.rejects(putContainerArchive(container, '/data', Readable.from(['invalid tar']), root),
    { statusCode: 400 });
  assert.ok((await lstat(join(rootfsPath, 'data', 'link'))).isSymbolicLink());
});

test('Container archive uploads accept every file name and refuse paths that leave the directory', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  const put = (entries, options) => putContainerArchive(container, '/data', Readable.from([Buffer.concat(entries)]), root, options);
  await assert.rejects(put([tarEntry('../outside', 'unsafe')]), { statusCode: 400, message: 'invalid entry name "../outside"' });
  await assert.rejects(readFile(join(rootfsPath, 'outside')), { code: 'ENOENT' });
  // An archive may repeat a name and end without its two empty blocks.
  await put([tarEntry('repeated', 'one', false), tarEntry('repeated', 'two', false), tarEntry('/absolute', 'three', false)]);
  const read = (name) => readFile(join(rootfsPath, 'data', name), 'utf8');
  assert.deepEqual(await Promise.all(['repeated', 'absolute'].map(read)), ['two', 'three']);
  const source = join(root, 'names');
  await mkdir(source);
  const unusual = ['back\\slash', 'new\nline', '*star* "quoted"', '-dash', 'é ü'];
  for (const name of unusual) {await writeFile(join(source, name), name);}
  await put([execFileSync('tar', ['-czf', '-', '-C', source, '.'])]);
  assert.deepEqual(await Promise.all(unusual.map(read)), unusual);
});

test('Container archive uploads follow links and mounts as the container does', async (t) => {
  const { root, rootfsPath, mount, container } = await fixture(t);
  container.mounts[0].readWrite = true;
  await mkdir(join(rootfsPath, 'run'));
  await symlink('/run', join(rootfsPath, 'data', 'var-run'));
  await symlink('../../../../run', join(rootfsPath, 'data', 'above'));
  await symlink('/mounted/new', join(rootfsPath, 'data', 'volume'));
  await symlink('loop', join(rootfsPath, 'data', 'loop'));
  const put = (path, entries, options) => putContainerArchive(container, path, Readable.from([Buffer.concat(entries)]), root, options);
  await put('/data', [tarEntry('var-run/a', 'one', false), tarEntry('above/b', 'two', false), tarEntry('volume/c', 'three', false),
    tarEntry('fresh/deep/d', 'four')]);
  await put('/', [tarEntry('mounted/e', 'five')]);
  for (const [path, content] of [[join(rootfsPath, 'run', 'a'), 'one'], [join(rootfsPath, 'run', 'b'), 'two'],
    [join(mount, 'new', 'c'), 'three'], [join(rootfsPath, 'data', 'fresh', 'deep', 'd'), 'four'], [join(mount, 'e'), 'five']]) {
    assert.equal(await readFile(path, 'utf8'), content);
  }
  assert.equal((await lstat(join(rootfsPath, 'data', 'fresh'))).mode & 0o777, 0o755);
  await assert.rejects(put('/data', [tarEntry('loop/x', 'x')]), { statusCode: 400, message: /too many symbolic links/ });
  await assert.rejects(put('/data', [tarEntry('file/x', 'x')]), { statusCode: 400, message: 'data/file: not a directory' });
  // A mounted file cannot be exchanged from outside.
  container.mounts.push({ ...container.mounts[0], source: join(mount, 'e'), destination: '/data/config' });
  await assert.rejects(put('/data', [tarEntry('config', 'x')]), { statusCode: 409 });
  await assert.rejects(put('/data', [tarEntry('config/x', 'x')]), { statusCode: 400, message: 'data/config: not a directory' });
});

test('Container archive uploads replace files and directories with each other only when allowed', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  await symlink('elsewhere', join(rootfsPath, 'data', 'link-dir'));
  await mkdir(join(rootfsPath, 'data', 'full', 'sub'), { recursive: true });
  const source = join(root, 'replacements');
  await mkdir(join(source, 'link-dir'), { recursive: true });
  await mkdir(join(source, 'kept'), { mode: 0o750 });
  await mkdir(join(rootfsPath, 'data', 'kept'));
  await writeFile(join(rootfsPath, 'data', 'kept', 'old'), 'old');
  await chmod(join(source, 'kept'), 0o750);
  await writeFile(join(source, 'full'), 'plain');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, 'link-dir', 'kept', 'full']);
  const put = (options) => putContainerArchive(container, '/data', Readable.from([bytes]), root, options);
  await assert.rejects(put({ noOverwriteDirNonDir: true }), { statusCode: 400, message: /^cannot overwrite (?:non-)?directory/ });
  await put();
  const info = (name) => lstat(join(rootfsPath, 'data', name));
  assert.equal((await info('link-dir')).isDirectory(), true);
  assert.equal((await info('full')).isFile(), true);
  assert.equal((await info('kept')).mode & 0o777, 0o750);
  assert.equal(await readFile(join(rootfsPath, 'data', 'kept', 'old'), 'utf8'), 'old');
});

test('Container archive uploads preserve stored owners when requested by a rootful daemon', async (t) => {
  t.mock.method(process, 'getuid', () => 0);
  const { root, rootfsPath, container } = await fixture(t);
  const source = join(root, 'owner-source');
  await mkdir(source);
  await writeFile(join(source, 'owned'), 'archive owner');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, 'owned']);
  const sourceInfo = await lstat(join(source, 'owned'));
  await putContainerArchive(container, '/data', Readable.from([bytes]), root, { copyUidGid: true });
  const info = await lstat(join(rootfsPath, 'data', 'owned'));
  assert.deepEqual([info.uid, info.gid], [sourceInfo.uid, sourceInfo.gid]);
});

test('Container archive paths resolve tmpfs mounts and directory ancestors', async (t) => {
  const { rootfsPath, container } = await fixture(t);
  const tmpfs = { ...container, mounts: [{ type: 'tmpfs', source: 'tmpfs', destination: '/tmp', readWrite: true }],
    state: { running: true, pid: process.pid } };
  assert.equal(statValue(await containerPathStat(tmpfs, '/tmp')).name, 'tmp');
  await assert.rejects(containerPathStat(container, '/data/file/child'), { statusCode: 400 });
  await assert.rejects(putContainerArchive(container, '/data/file', Readable.from([]), rootfsPath), { statusCode: 400 });
});

test('Container archive uploads honor the ownership copy option', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  const bytes = tarEntry('owned', 'content');
  await putContainerArchive(container, '/data', Readable.from([bytes]), root, { copyUidGid: true });
  assert.equal(await readFile(join(rootfsPath, 'data', 'owned'), 'utf8'), 'content');
  const details = execFileSync('tar', ['--numeric-owner', '-tvf', '-'], { input: bytes, encoding: 'utf8' });
  assert.match(details, /owned/);
});

test('Container archive extraction reports tar failures after validating the upload', async (t) => {
  const { root, container } = await fixture(t);
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'content');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, '.']);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const realTar = execFileSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'tar'), `#!/bin/sh\nif [ "$1" = "--list" ]; then exec "${realTar}" "$@"; fi\nprintf 'extract failed\\n' >&2\nexit 2\n`);
  await chmod(join(bin, 'tar'), 0o700);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    await assert.rejects(putContainerArchive(container, '/data', Readable.from([bytes]), root),
      (error) => error.statusCode === 400 && /extract failed/.test(error.message));
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Container filesystem exports surface tar creation failures', async (t) => {
  const { root, container } = await fixture(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'tar'), '#!/bin/sh\nprintf "archive read rejected\\n" >&2\nexit 23\n');
  await chmod(join(bin, 'tar'), 0o700);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + (previousPath ? ':' + previousPath : '');
  try {
    const archive = await exportContainer(container);
    await assert.rejects(async () => {for await (const _chunk of archive.source) {}}, /archive read rejected/);
    await assert.rejects(archive.finished, /archive read rejected/);
  } finally {
    if (previousPath === undefined) {delete process.env.PATH;}
    else {process.env.PATH = previousPath;}
  }
});

test('Disconnecting an archive reader terminates its tar process', async (t) => {
  const { root, container } = await fixture(t);
  const tar = join(root, 'tar');
  const pidFile = join(root, 'tar.pid');
  await writeFile(tar, '#!' + process.execPath + '\n'
    + 'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid));\n'
    + 'process.stdout.on("error", () => process.exit(1));\n'
    + 'setInterval(() => { if (process.stdout.writableLength < 65536) process.stdout.write(Buffer.alloc(16384)); }, 2);\n');
  await chmod(tar, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = root + ':' + (oldPath ?? '');
  try {
    const archive = await exportContainer(container);
    const finished = assert.rejects(archive.finished);
    await once(archive.source, 'data');
    const pid = Number(await readFile(pidFile, 'utf8'));
    archive.source.destroy();
    await finished;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {process.env.PATH = oldPath;}
});

test('A signalled tar cannot complete a partial export', async (t) => {
  const { root, container } = await fixture(t);
  await writeFile(join(root, 'tar'), '#!/bin/sh\nprintf partial\nkill -TERM $$\n', { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = root;
  try {
    const archive = await exportContainer(container);
    await assert.rejects(archiveBytes(archive), { statusCode: 500 });
    await assert.rejects(archive.finished, { statusCode: 500 });
  } finally {process.env.PATH = previous;}
});
