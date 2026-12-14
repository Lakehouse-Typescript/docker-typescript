import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readlink, rm } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError } from '../images/errors.js';
import { type ImageStore } from '../images/store.js';
import { prepareContainerRootfs } from './rootfs.js';
import { type ContainerMount, type StoredContainer } from './types.js';

const MAX_ARCHIVE_INDEX_BYTES = 128 * 1024 * 1024;

export type ContainerPathArchive = Readonly<{ source: Readable; finished: Promise<void> }>;

export async function exportContainer(container: StoredContainer): Promise<ContainerPathArchive> {
  return startTar(container.rootfsPath, ['.']);
}

export async function getContainerPathArchive(container: StoredContainer, requestedPath: string): Promise<ContainerPathArchive> {
  const resolved = await resolveContainerPath(container, requestedPath);
  const info = await lstat(resolved.hostPath).catch((error: unknown) => {
    if (isMissing(error)) {throw new ImageEngineError(404, 'Could not find the path ' + requestedPath + ' in the container');}
    throw error;
  });
  if (resolved.containerPath === '/') {return startTar(container.rootfsPath, ['.']);}
  const parent = dirname(resolved.hostPath);
  const name = resolved.hostPath === parent ? '.' : resolved.containerPath === '/' ? '.' : posix.basename(resolved.containerPath);
  return startTar(parent, [name], info.isSymbolicLink());
}

export async function containerPathStat(container: StoredContainer, requestedPath: string): Promise<string> {
  const resolved = await resolveContainerPath(container, requestedPath);
  const info = await lstat(resolved.hostPath).catch((error: unknown) => {
    if (isMissing(error)) {throw new ImageEngineError(404, 'Could not find the path ' + requestedPath + ' in the container');}
    throw error;
  });
  const value = {
    name: posix.basename(resolved.containerPath) || '/',
    size: info.size,
    mode: info.mode,
    mtime: info.mtime.toISOString(),
    ...(info.isSymbolicLink() ? { linkTarget: await readlink(resolved.hostPath) } : {}),
  };
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

export async function putContainerArchive(
  container: StoredContainer,
  requestedPath: string,
  source: NodeJS.ReadableStream,
  dataRoot: string,
  copyUidGid: boolean,
  noOverwriteDirNonDir: boolean,
): Promise<void> {
  const resolved = await resolveContainerPath(container, requestedPath, true);
  const mount = deepestMount(resolved.containerPath, container.mounts);
  if (container.hostConfig.ReadonlyRootfs === true && (!mount || !mount.readWrite)) {throw new ImageEngineError(403, 'Container root filesystem is read-only');}
  if (mount && !mount.readWrite) {throw new ImageEngineError(403, 'Container mount is read-only');}
  const target = await lstat(resolved.hostPath).catch((error: unknown) => {
    if (isMissing(error)) {throw new ImageEngineError(404, 'Could not find the directory ' + requestedPath + ' in the container');}
    throw error;
  });
  if (!target.isDirectory() || target.isSymbolicLink()) {throw new ImageEngineError(400, 'not a directory');}
  const temporary = await mkdtemp(join(dataRoot, '.container-archive-'));
  const archive = join(temporary, 'upload.tar');
  try {
    await pipeline(Readable.from(source), createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    const entries = await listArchiveEntries(archive);
    for (const entry of entries) {
      if (entry) {await ensureNoSymlinkParents(resolved.hostPath, resolve(resolved.hostPath, entry));}
    }
    if (noOverwriteDirNonDir) {
      const staging = join(temporary, 'staging');
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await runTar(['--extract', '--file=' + archive, '--directory=' + staging, '--no-same-owner', '--same-permissions'], 'Could not inspect container archive');
      for (const entry of entries) {
        if (!entry) {continue;}
        const sourcePath = resolve(staging, entry);
        const destinationPath = resolve(resolved.hostPath, entry);
        const [sourceInfo, destinationInfo] = await Promise.all([
          lstat(sourcePath).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;}),
          lstat(destinationPath).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;}),
        ]);
        if (sourceInfo && destinationInfo && sourceInfo.isDirectory() !== destinationInfo.isDirectory()) {
          throw new ImageEngineError(400, 'archive would replace a directory with a non-directory or a non-directory with a directory');
        }
      }
    }
    const args = ['--extract', '--file=' + archive, '--directory=' + resolved.hostPath, '--warning=no-unknown-keyword'];
    args.push('--same-permissions');
    if (copyUidGid && (process.getuid?.() ?? 1) === 0) {args.push('--same-owner');}
    else {args.push('--no-same-owner');}
    await runTar(args, 'Could not extract container archive');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function containerFilesystemChanges(images: ImageStore, container: StoredContainer): Promise<readonly Readonly<{ Path: string; Kind: 0 | 1 | 2 }>[]> {
  const temporary = await mkdtemp(join(images.dataRoot, '.container-diff-'));
  const baseRoot = join(temporary, 'base');
  try {
    const image = await images.find(container.imageId);
    await prepareContainerRootfs(images, image, baseRoot);
    const [base, current] = await Promise.all([walkTree(baseRoot), walkTree(container.rootfsPath)]);
    const changes: Array<Readonly<{ Path: string; Kind: 0 | 1 | 2 }>> = [];
    const paths = new Set([...base.keys(), ...current.keys()]);
    for (const path of [...paths].sort()) {
      if (isMountedPath(path, container.mounts)) {continue;}
      const left = base.get(path);
      const right = current.get(path);
      if (!left && right) {changes.push({ Path: '/' + path, Kind: 1 });}
      else if (left && !right) {changes.push({ Path: '/' + path, Kind: 2 });}
      else if (left && right && !sameEntry(left, right)) {changes.push({ Path: '/' + path, Kind: 0 });}
    }
    return changes;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function containerFilesystemSizes(images: ImageStore, container: StoredContainer): Promise<Readonly<{ SizeRw: number; SizeRootFs: number }>> {
  const temporary = await mkdtemp(join(images.dataRoot, '.container-size-'));
  const baseRoot = join(temporary, 'base');
  try {
    const image = await images.find(container.imageId);
    await prepareContainerRootfs(images, image, baseRoot);
    const [base, current] = await Promise.all([walkTree(baseRoot), walkTree(container.rootfsPath)]);
    let sizeRw = 0;
    let sizeRootFs = 0;
    for (const [path, entry] of current) {
      if (isMountedPath(path, container.mounts) || entry.kind === 'directory') {continue;}
      sizeRootFs += entry.size;
      const original = base.get(path);
      if (!original || !sameEntry(original, entry)) {sizeRw += entry.size;}
    }
    return { SizeRw: sizeRw, SizeRootFs: sizeRootFs };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function resolveContainerPath(
  container: StoredContainer,
  requestedPath: string,
  requireDirectory = false,
): Promise<Readonly<{ containerPath: string; hostPath: string }>> {
  if (!requestedPath || requestedPath.includes('\0')) {throw new ImageEngineError(400, 'path must name a resource in the container');}
  if (requestedPath.split('/').some((part) => part === '..')) {throw new ImageEngineError(400, 'path escapes the container root filesystem');}
  const containerPath = posix.normalize(requestedPath.startsWith('/') ? requestedPath : '/' + requestedPath);
  const mount = deepestMount(containerPath, container.mounts);
  let root = container.rootfsPath;
  let path = containerPath.replace(/^\/+/, '');
  if (mount && mount.type !== 'tmpfs' && mount.source.startsWith('/')) {
    root = mount.source;
    path = posix.relative(mount.destination, containerPath);
  } else if (mount?.type === 'tmpfs' && container.state.running && container.state.pid > 0) {
    root = '/proc/' + container.state.pid + '/root';
    path = containerPath.replace(/^\/+/, '');
  }
  const hostPath = path ? resolve(root, path) : root;
  if (hostPath !== root && !hostPath.startsWith(root + sep)) {throw new ImageEngineError(400, 'path escapes the container root filesystem');}
  await ensureNoSymlinkParents(root, hostPath);
  if (requireDirectory) {
    const existing = await lstat(hostPath).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;});
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {throw new ImageEngineError(400, 'not a directory');}
  }
  return { containerPath, hostPath };
}

function deepestMount(path: string, mounts: readonly ContainerMount[]): ContainerMount | undefined {
  return [...mounts].sort((left, right) => right.destination.length - left.destination.length)
    .find((mount) => path === mount.destination || path.startsWith(mount.destination.replace(/\/$/, '') + '/'));
}

async function ensureNoSymlinkParents(root: string, path: string): Promise<void> {
  const pathFromRoot = relative(root, path);
  if (pathFromRoot.startsWith('..') || pathFromRoot.split(sep).some((part) => part === '..')) {throw new ImageEngineError(400, 'path escapes the container root filesystem');}
  const parts = pathFromRoot.split(sep).filter(Boolean).slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;});
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {throw new ImageEngineError(400, 'path traverses a symlink or non-directory entry');}
  }
}

async function listArchiveEntries(archive: string): Promise<Set<string>> {
  const child = spawn('tar', ['--list', '--file=' + archive], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_ARCHIVE_INDEX_BYTES) {child.kill('SIGTERM'); return;}
    output.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (size > MAX_ARCHIVE_INDEX_BYTES) {throw new ImageEngineError(413, 'Container archive contains too many entries');}
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Container request body is not a valid tar archive');}
  const result = new Set<string>();
  for (const raw of Buffer.concat(output, size).toString('utf8').split('\n')) {
    if (!raw) {continue;}
    const name = raw.replace(/^\.\//, '').replace(/\/$/, '');
    if (name.startsWith('/') || name.includes('\\') || name.split('/').some((part) => part === '..')) {
      throw new ImageEngineError(400, 'Container archive contains an unsafe path: ' + raw);
    }
    const normalized = name.replace(/\/$/, '');
    if (normalized && result.has(normalized)) {throw new ImageEngineError(400, 'Container archive contains duplicate path: ' + normalized);}
    if (normalized) {result.add(normalized);}
  }
  return result;
}

function startTar(directory: string, paths: readonly string[], symlink = false): ContainerPathArchive {
  const args = ['--create', '--file=-', '--directory=' + directory, '--numeric-owner'];
  if (symlink) {args.push('--no-recursion');}
  args.push('--', ...paths);
  const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const finished = waitForChild(child).then((code) => {
    if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not archive container filesystem');}
  });
  return { source: child.stdout!, finished };
}

async function runTar(args: readonly string[], failureMessage: string): Promise<void> {
  const child = spawn('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || failureMessage);}
}

async function walkTree(root: string, directory = ''): Promise<Map<string, EntrySnapshot>> {
  const result = new Map<string, EntrySnapshot>();
  const current = directory ? join(root, directory) : root;
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const relativePath = directory ? join(directory, entry.name) : entry.name;
    const path = join(root, relativePath);
    const info = await lstat(path);
    const snapshot: EntrySnapshot = {
      kind: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : info.isSymbolicLink() ? 'symlink'
        : info.isFIFO() ? 'fifo' : info.isCharacterDevice() ? 'character' : info.isBlockDevice() ? 'block' : 'other',
      mode: info.mode & 0o7777,
      size: info.size,
      mtime: info.mtimeMs,
      ...(info.isSymbolicLink() ? { link: await readlink(path) } : {}),
      ...(info.isFile() ? { digest: await fileDigest(path) } : {}),
    };
    result.set(relativePath.split(sep).join('/'), snapshot);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      const children = await walkTree(root, relativePath);
      for (const [childPath, child] of children) {result.set(childPath, child);}
    }
  }
  return result;
}

type EntrySnapshot = Readonly<{ kind: string; mode: number; size: number; mtime: number; digest?: string; link?: string }>;

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {hash.update(chunk);}
  return hash.digest('hex');
}

function sameEntry(left: EntrySnapshot, right: EntrySnapshot): boolean {
  if (left.kind !== right.kind || left.mode !== right.mode) {return false;}
  if (left.kind === 'directory') {return true;}
  return left.size === right.size && left.mtime === right.mtime && left.digest === right.digest && left.link === right.link;
}

function isMountedPath(path: string, mounts: readonly ContainerMount[]): boolean {
  const target = '/' + path;
  return mounts.some((mount) => target === mount.destination || target.startsWith(mount.destination.replace(/\/$/, '') + '/'));
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
