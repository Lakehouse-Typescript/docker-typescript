import { createWriteStream, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readlink, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError } from '../images/errors.js';
import { applyArchiveOwnership, ownedTar, readOwnership, rootlessOwnership, writeOwnership, type Ownership } from '../images/root-ownership.js';
import { type ContainerMount, type StoredContainer } from './types.js';

export { containerFilesystemChanges, containerFilesystemSizes } from './diff.js';

const MAX_ARCHIVE_INDEX_BYTES = 128 * 1024 * 1024;

export type ContainerPathArchive = Readonly<{ source: Readable; finished: Promise<void> }>;

export async function exportContainer(container: StoredContainer): Promise<ContainerPathArchive> {
  return startTar(container.rootfsPath, container.rootfsPath, ['.']);
}

export async function getContainerPathArchive(container: StoredContainer, requestedPath: string): Promise<ContainerPathArchive & Readonly<{ stat: string }>> {
  const { resolved, info } = await statContainerPath(container, requestedPath);
  const stat = await encodeContainerPathStat(requestedPath, resolved.hostPath, info);
  const visiblePath = normalizedContainerPath(requestedPath);
  let archive: ContainerPathArchive;
  if (visiblePath === '/' || contentsOnlyPath(requestedPath)) {archive = await startTar(container.rootfsPath, resolved.hostPath, ['.']);}
  else {
    const name = posix.basename(visiblePath);
    const parent = dirname(resolved.hostPath);
    const hostName = basename(resolved.hostPath);
    if (resolved.hostPath === container.rootfsPath || resolved.hostPath === parent) {
      archive = await startTar(container.rootfsPath, resolved.hostPath, ['.'], false, name);
    } else {
      archive = await startTar(container.rootfsPath, parent, [hostName], info.isSymbolicLink(), hostName === name ? undefined : name);
    }
  }
  return { ...archive, stat };
}

export async function containerPathStat(container: StoredContainer, requestedPath: string): Promise<string> {
  const { resolved, info } = await statContainerPath(container, requestedPath);
  return encodeContainerPathStat(requestedPath, resolved.hostPath, info);
}

async function encodeContainerPathStat(requestedPath: string, hostPath: string, info: Stats): Promise<string> {
  const value = {
    name: posix.basename(normalizedContainerPath(requestedPath)) || '/',
    size: info.size,
    mode: dockerFileMode(info),
    mtime: info.mtime.toISOString(),
    linkTarget: info.isSymbolicLink() ? await readlink(hostPath) : '',
  };
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

async function statContainerPath(container: StoredContainer, requestedPath: string) {
  const resolved = await resolveContainerPath(container, requestedPath);
  const info = await lstat(resolved.hostPath).catch((error: unknown) => {
    if (isMissing(error)) {throw new ImageEngineError(404, 'Could not find the path ' + requestedPath + ' in the container');}
    throw error;
  });
  if ((contentsOnlyPath(requestedPath) || requestedPath.endsWith('/')) && !info.isDirectory()) {
    throw new ImageEngineError(400, 'not a directory');
  }
  return { resolved, info };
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
    let owners: Awaited<ReturnType<typeof readOwnership>> | undefined;
    if (!mount && rootlessOwnership()) {
      owners = await readOwnership(container.rootfsPath);
      const prefix = relative(container.rootfsPath, resolved.hostPath).split(sep).join('/');
      await applyArchiveOwnership(archive, owners, prefix, copyUidGid ? undefined : { uid: 0, gid: 0 });
    }
    await runTar(args, 'Could not extract container archive');
    if (owners) {await writeOwnership(container.rootfsPath, owners);}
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
  const roots = new Map<string, Promise<string>>();
  const hostPathFor = async (path: string): Promise<string> => {
    const mount = deepestMount(path, container.mounts);
    let root = container.rootfsPath;
    let relativePath = path.slice(1);
    if (mount && mount.type !== 'tmpfs' && mount.source.startsWith('/')) {
      let source = roots.get(mount.source);
      if (!source) {
        source = realpath(mount.source).catch((error: unknown) => {if (isMissing(error)) {return mount.source;} throw error;});
        roots.set(mount.source, source);
      }
      root = await source;
      relativePath = posix.relative(mount.destination, path);
    } else if (mount?.type === 'tmpfs' && container.state.running && container.state.pid > 0) {
      root = '/proc/' + container.state.pid + '/root';
    }
    const hostPath = relativePath ? resolve(root, relativePath) : root;
    const within = relative(root, hostPath);
    if (isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) {
      throw new ImageEngineError(400, 'path escapes the container root filesystem');
    }
    return hostPath;
  };
  const pending = normalizedContainerPath(requestedPath).split('/').filter(Boolean);
  const parts: string[] = [];
  const followFinal = requireDirectory || requestedPath.endsWith('/') || contentsOnlyPath(requestedPath);
  let links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (!part || part === '.') {continue;}
    if (part === '..') {parts.pop(); continue;}
    const candidate = '/' + [...parts, part].join('/');
    const path = await hostPathFor(candidate);
    const info = await lstat(path).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;});
    if (info?.isSymbolicLink() && (pending.length || followFinal)) {
      if (++links > 40) {throw new ImageEngineError(400, 'too many symbolic links in container path');}
      const target = await readlink(path);
      if (target.startsWith('/')) {parts.length = 0;}
      pending.unshift(...target.split('/'));
      continue;
    }
    if (info && pending.length && !info.isDirectory()) {throw new ImageEngineError(400, 'path traverses a non-directory entry');}
    parts.push(part);
  }
  const containerPath = '/' + parts.join('/');
  const hostPath = await hostPathFor(containerPath);
  if (requireDirectory) {
    const existing = await lstat(hostPath).catch((error: unknown) => {if (isMissing(error)) {return undefined;} throw error;});
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {throw new ImageEngineError(400, 'not a directory');}
  }
  return { containerPath, hostPath };
}

function normalizedContainerPath(path: string): string {return posix.normalize(path.startsWith('/') ? path : '/' + path);}
function contentsOnlyPath(path: string): boolean {return /(?:^|\/)\.\/*$/.test(path);}

function dockerFileMode(info: Stats): number {
  // Docker's path stat uses Go's FileMode bits on the wire.
  let mode = info.mode & 0o777;
  if (info.mode & 0o4000) {mode |= 1 << 23;}
  if (info.mode & 0o2000) {mode |= 1 << 22;}
  if (info.mode & 0o1000) {mode |= 1 << 20;}
  if (info.isDirectory()) {mode |= 1 << 31;}
  else if (info.isSymbolicLink()) {mode |= 1 << 27;}
  else if (info.isBlockDevice()) {mode |= 1 << 26;}
  else if (info.isCharacterDevice()) {mode |= (1 << 26) | (1 << 21);}
  else if (info.isFIFO()) {mode |= 1 << 25;}
  else if (info.isSocket()) {mode |= 1 << 24;}
  return mode >>> 0;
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

async function startTar(root: string, directory: string, paths: readonly string[], symlink = false, rebase?: string): Promise<ContainerPathArchive> {
  const prefix = relative(root, directory).split(sep).join('/');
  const inRoot = !isAbsolute(prefix) && prefix !== '..' && !prefix.startsWith('../');
  let owners: Ownership = inRoot ? await readOwnership(root) : new Map();
  if (rebase && owners.size) {
    const original = posix.join(prefix, paths[0] ?? '.');
    const rebased: Ownership = new Map();
    for (const [path, owner] of owners) {
      if (original === '.') {rebased.set(posix.join(rebase, path), owner);}
      else if (path === original || path.startsWith(original + '/')) {
        rebased.set(posix.join(rebase, path.slice(original.length)), owner);
      }
    }
    owners = rebased;
  }
  const args = ['--create', '--file=-', '--directory=' + directory, '--numeric-owner'];
  if (rootlessOwnership()) {args.push('--owner=0', '--group=0');}
  if (symlink) {args.push('--no-recursion');}
  if (rebase) {
    const replacement = rebase.replace(/[\\&|]/g, '\\$&');
    args.push('--transform=flags=rh;s|^[^/]*|' + replacement + '|');
  }
  args.push('--', ...paths);
  const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const source = child.stdout!.pipe(new PassThrough());
  const errors: Buffer[] = [];
  let errorBytes = 0;
  child.stderr?.on('data', (chunk: Buffer) => {
    if (errorBytes < 8192) {errors.push(Buffer.from(chunk.subarray(0, 8192 - errorBytes))); errorBytes += chunk.length;}
  });
  child.stdout?.on('error', (error) => source.destroy(error));
  const output = ownedTar(source, owners, rebase ? '' : prefix);
  output.once('close', () => {
    if (output.readableEnded) {return;}
    source.destroy();
    child.stdout?.destroy();
    if (child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
  });
  const finished = waitForChild(child).then((code) => {
    if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not archive container filesystem');}
  });
  return { source: output, finished };
}

async function runTar(args: readonly string[], failureMessage: string): Promise<void> {
  const child = spawn('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || failureMessage);}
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
