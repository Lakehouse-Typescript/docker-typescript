import type { Stats } from 'node:fs';
import { readdir, readlink } from 'node:fs/promises';
import { posix } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';
import { readOwnership, rootlessOwnership, type Ownership } from '../images/root-ownership.js';
import { tarMetadata } from '../images/tar-metadata.js';
import { childInfo, childPath, ContainerDirectories, type ContainerEntry } from './container-directories.js';
import type { StoredContainer } from './types.js';

export { containerFilesystemChanges, containerFilesystemSizes } from './diff.js';

export type ContainerPathArchive = Readonly<{ source: Readable; finished: Promise<void> }>;

/** Files below one open directory, which become a part of an archive. */
type ArchivePart = Readonly<{
  directory: string;
  paths: readonly string[];
  /** The name in the archive for the first component of each path. */
  rename?: string | undefined;
  /** Paths to leave out, named as in `paths`. */
  excluded?: readonly string[];
  recursive?: boolean;
  owners?: Ownership;
  /** Where the directory is in the root filesystem. The owners are listed by those paths. */
  prefix?: string;
}>;

export async function exportContainer(container: StoredContainer): Promise<ContainerPathArchive> {
  const entries = (await readdir(container.rootfsPath)).sort();
  return archiveParts([{ directory: container.rootfsPath, paths: entries.length ? entries : ['.'],
    owners: await readOwnership(container.rootfsPath) }]);
}

/** Archives a file or directory of a container with everything that the container sees there, mounts included. */
export async function getContainerPathArchive(container: StoredContainer, requestedPath: string): Promise<ContainerPathArchive & Readonly<{ stat: string }>> {
  const directories = new ContainerDirectories(container);
  const { entry, info } = await findEntry(directories, container, requestedPath);
  const open: ContainerEntry[] = [entry];
  const close = async (): Promise<void> => {await Promise.all(open.splice(0).map((item) => item.close()));};
  try {
    const stat = await encodeContainerPathStat(requestedPath, entry, info);
    const visibleName = contentsOnlyPath(requestedPath) ? '.' : posix.basename(normalizedContainerPath(requestedPath)) || '.';
    const owners = await readOwnership(container.rootfsPath);
    const below = info.isDirectory() ? directories.mountsBelow(entry.path) : [];
    const partOf = (item: ContainerEntry, name: string, recursive: boolean): ArchivePart => {
      const prefix = item.path === '/' ? '/' : item.path + '/';
      return { directory: childPath(item.directory, ''), paths: [item.name], recursive, ...(item.name === name ? {} : { rename: name }),
        excluded: below.filter((mount) => mount.destination.startsWith(prefix)).map((mount) => item.name + '/' + mount.destination.slice(prefix.length)),
        ...(item.directory.mount ? {} : { owners, prefix: item.directory.path.slice(1) }) };
    };
    const parts = [partOf(entry, visibleName, !info.isSymbolicLink())];
    for (const mount of below) {
      const item = await directories.openEntry(mount.destination);
      if (!item) {continue;}
      open.push(item);
      parts.push(partOf(item, visibleName + '/' + posix.relative(entry.path, mount.destination), true));
    }
    const archive = archiveParts(parts);
    const finished = archive.finished.finally(close);
    finished.catch(() => undefined);
    return { source: archive.source, finished, stat };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function containerPathStat(container: StoredContainer, requestedPath: string): Promise<string> {
  const { entry, info } = await findEntry(new ContainerDirectories(container), container, requestedPath);
  try {return await encodeContainerPathStat(requestedPath, entry, info);}
  finally {await entry.close();}
}

async function encodeContainerPathStat(requestedPath: string, entry: ContainerEntry, info: Stats): Promise<string> {
  const value = {
    name: posix.basename(normalizedContainerPath(requestedPath)) || '/',
    size: info.size,
    mode: dockerFileMode(info),
    mtime: info.mtime.toISOString(),
    linkTarget: info.isSymbolicLink() ? await readlink(childPath(entry.directory, entry.name)) : '',
  };
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

/** Finds what a client names. A path that ends in `/` or `/.` stands for a directory, also through a link. */
async function findEntry(directories: ContainerDirectories, container: StoredContainer, requestedPath: string):
  Promise<Readonly<{ entry: ContainerEntry; info: Stats }>> {
  if (!requestedPath || requestedPath.includes('\0')) {throw new ImageEngineError(400, 'path must name a resource in the container');}
  if (requestedPath.split('/').some((part) => part === '..')) {throw new ImageEngineError(400, 'path escapes the container root filesystem');}
  const needsDirectory = contentsOnlyPath(requestedPath) || requestedPath.endsWith('/');
  let path = normalizedContainerPath(requestedPath).replace(/(?<=.)\/$/, '');
  for (let links = 0; ; links += 1) {
    const entry = await directories.openEntry(path);
    const info = entry ? await childInfo(entry.directory, entry.name).catch(async (error: unknown) => {await entry.close(); throw error;}) : undefined;
    if (entry && info && !(needsDirectory && info.isSymbolicLink())) {
      if (!needsDirectory || info.isDirectory()) {return { entry, info };}
      await entry.close();
      throw new ImageEngineError(400, 'not a directory');
    }
    const target = entry && info ? await readlink(childPath(entry.directory, entry.name)).catch(() => undefined) : undefined;
    await entry?.close();
    if (target === undefined) {throw new ImageEngineError(404, 'Could not find the file ' + requestedPath + ' in container ' + container.name);}
    if (links >= 40) {throw new ImageEngineError(400, 'too many symbolic links in container path');}
    path = posix.join(target.startsWith('/') ? '/' : posix.dirname(path), target);
  }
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

/** Writes the parts one after another into one archive. */
function archiveParts(parts: readonly ArchivePart[]): ContainerPathArchive {
  let child: ReturnType<typeof startTar> | undefined;
  let stopped = false;
  const errors: Buffer[] = [];
  let settle = (_error?: Error): void => undefined;
  const finished = new Promise<void>((resolve, reject) => {settle = (error) => {if (error) {reject(error);} else {resolve();}};});
  async function* read(): AsyncGenerator<Buffer> {
    for (const [index, part] of parts.entries()) {
      if (stopped) {return;}
      const current = startTar(part, errors);
      child = current;
      const { owners, prefix = '' } = part;
      const last = index === parts.length - 1;
      // An archive in the middle ends without the two empty blocks that tell a reader to stop.
      yield* owners?.size || !last ? tarMetadata(current.output, ({ path }) => owners?.get(posix.join(prefix, originalPath(part, path))), false, last)
        : current.output;
      const code = await current.closed;
      // GNU tar returns 1 when a file changed while it was read, which is normal in a running container.
      if (code > 1) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not archive container filesystem');}
    }
  }
  const source = Readable.from(read(), { objectMode: false });
  finished.catch(() => undefined);
  source.once('close', () => {
    stopped = true;
    if (child && child.process.exitCode === null && child.process.signalCode === null) {child.process.kill('SIGTERM');}
    const error = source.errored ?? (source.readableEnded ? undefined : new ImageEngineError(500, 'Container archive transfer ended early'));
    void Promise.resolve(child?.closed).catch(() => undefined).then(() => settle(error));
  });
  return { source, finished };
}

/** Undoes the renaming of an entry, to look up its owner. */
function originalPath({ paths, rename }: ArchivePart, path: string): string {
  if (rename === undefined) {return path;}
  return posix.join(paths[0]!, rename === '.' ? path : path.slice(rename.length));
}

function startTar(part: ArchivePart, errors: Buffer[]): Readonly<{ process: ReturnType<typeof spawn>; output: Readable; closed: Promise<number> }> {
  const args = ['--create', '--file=-', '--directory=' + part.directory, '--numeric-owner', '--warning=no-file-changed', '--warning=no-file-removed'];
  if (rootlessOwnership()) {args.push('--owner=0', '--group=0');}
  if (part.recursive === false) {args.push('--no-recursion');}
  if (part.excluded?.length) {args.push('--anchored', '--no-wildcards', ...part.excluded.map((path) => '--exclude=' + path));}
  if (part.rename !== undefined) {
    const replacement = part.rename.replace(/[\\&|]/g, '\\$&');
    args.push('--transform=flags=rh;s|^[^/]*|' + replacement + '|');
  }
  args.push('--', ...part.paths);
  const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errorBytes = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    if (errorBytes < 8192) {errors.push(Buffer.from(chunk.subarray(0, 8192 - errorBytes))); errorBytes += chunk.length;}
  });
  const closed = waitForChild(child);
  closed.catch(() => undefined);
  return { process: child, output: child.stdout, closed };
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
}
