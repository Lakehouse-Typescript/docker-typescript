import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { containerPathStat, exportContainer, getContainerPathArchive, putContainerArchive } from '../dist/containers/archive.js';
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
    hostConfig: {}, state: { running: false, pid: 0 } };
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
  assert.ok(names(all).includes('./data/file'));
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
  const alias = { ...container, mounts: [{ type: 'bind', source: join(rootfsPath, 'data'), destination: '/alias', readWrite: false }] };
  const bytes = await archiveBytes(await getContainerPathArchive(alias, '/alias'));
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
  const upload = () => putContainerArchive(container, '/volume-link', Readable.from([bytes]), root, false, false);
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
    putContainerArchive(target, path, Readable.from([bytes]), root, false, noOverwrite);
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
  await assert.rejects(upload('/data', true), /replace a directory/);
  container.mounts[0].readWrite = true;
  await upload('/mounted');
  assert.equal(await readFile(join(mount, 'folder', 'new'), 'utf8'), 'new data');
  await assert.rejects(putContainerArchive(container, '/data', Readable.from(['invalid tar']), root, false, false),
    { statusCode: 400 });
  assert.ok((await lstat(join(rootfsPath, 'data', 'link'))).isSymbolicLink());
});

test('Container archive uploads reject unsafe entries and symlink parents', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  for (const [bytes, expected] of [
    [tarEntry('../outside', 'unsafe'), /unsafe path/],
    [Buffer.concat([tarEntry('duplicate', 'one', false), tarEntry('duplicate', 'two', false), Buffer.alloc(1024)]), /duplicate path/],
    [tarEntry('link/child', 'blocked'), /traverses a symlink or non-directory/],
  ]) {
    await assert.rejects(putContainerArchive(container, '/data', Readable.from([bytes]), root, false, false), expected);
  }
  await assert.rejects(readFile(join(rootfsPath, 'outside')), { code: 'ENOENT' });
});

test('Container archive uploads preserve stored owners when requested by a rootful daemon', async (t) => {
  t.mock.method(process, 'getuid', () => 0);
  const { root, rootfsPath, container } = await fixture(t);
  const source = join(root, 'owner-source');
  await mkdir(source);
  await writeFile(join(source, 'owned'), 'archive owner');
  const bytes = execFileSync('tar', ['-cf', '-', '-C', source, 'owned']);
  const sourceInfo = await lstat(join(source, 'owned'));
  await putContainerArchive(container, '/data', Readable.from([bytes]), root, true, false);
  const info = await lstat(join(rootfsPath, 'data', 'owned'));
  assert.deepEqual([info.uid, info.gid], [sourceInfo.uid, sourceInfo.gid]);
});

test('Container archive paths resolve tmpfs mounts and directory ancestors', async (t) => {
  const { rootfsPath, container } = await fixture(t);
  const tmpfs = { ...container, mounts: [{ type: 'tmpfs', source: 'tmpfs', destination: '/tmp', readWrite: true }],
    state: { running: true, pid: process.pid } };
  assert.equal(statValue(await containerPathStat(tmpfs, '/tmp')).name, 'tmp');
  await assert.rejects(containerPathStat(container, '/data/file/child'), { statusCode: 400 });
  await assert.rejects(putContainerArchive(container, '/data/file', Readable.from([]), rootfsPath, false, false), { statusCode: 400 });
});

test('Container archive uploads honor the ownership copy option', async (t) => {
  const { root, rootfsPath, container } = await fixture(t);
  const bytes = tarEntry('owned', 'content');
  await putContainerArchive(container, '/data', Readable.from([bytes]), root, true, false);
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
    await assert.rejects(putContainerArchive(container, '/data', Readable.from([bytes]), root, false, false),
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
    for await (const _chunk of archive.source) {}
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
