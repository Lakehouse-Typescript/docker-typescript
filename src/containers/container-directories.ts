import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, posix } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import type { ContainerMount, StoredContainer } from './types.js';

export type ContainerDirectory = Readonly<{
  /** The path in the container, without links. */
  path: string;
  /** The mount that holds the directory, if any. */
  mount: ContainerMount | undefined;
  handle: FileHandle;
}>;

/** An entry of a container: `name` in an open directory, or the directory itself when `name` is '.'. */
export type ContainerEntry = Readonly<{
  directory: ContainerDirectory;
  name: string;
  /** The path in the container. Only its last part can be a link. */
  path: string;
  close: () => Promise<void>;
}>;

/** The part of a container that says where its files are. */
export type ContainerFiles = Readonly<{
  rootfsPath: string;
  mounts: readonly ContainerMount[];
  state: Pick<StoredContainer['state'], 'running' | 'pid'>;
}>;

const MAX_LINKS = 40;
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Opens directories of a container from outside of it. Each step starts from an open directory and follows no link by
 * itself, so that a running container cannot lead the daemon out of its files by exchanging a directory for a link.
 */
export class ContainerDirectories {
  private readonly mounts: ReadonlyMap<string, ContainerMount>;

  constructor(private readonly container: ContainerFiles) {
    this.mounts = new Map(container.mounts.map((mount) => [mount.destination, mount]));
  }

  mountAt(path: string): ContainerMount | undefined {return this.mounts.get(path);}

  /** The mounts that lie below a directory, those of parent directories first. */
  mountsBelow(path: string): readonly ContainerMount[] {
    const prefix = path === '/' ? '/' : path + '/';
    return [...this.mounts.values()].filter((mount) => mount.destination.startsWith(prefix) && this.isMounted(mount))
      .sort((left, right) => left.destination.length - right.destination.length);
  }

  /** Opens a directory for `use`. Returns nothing when it does not exist and is not to be created. */
  async use<T>(path: string, use: (directory: ContainerDirectory) => Promise<T>, create = false): Promise<T | undefined> {
    const opened = await this.open(path, create);
    if (!opened) {return undefined;}
    try {return await use(opened.directory);}
    finally {await opened.close();}
  }

  /** Finds an entry without following it when it is a link. The caller closes it. */
  async openEntry(path: string): Promise<ContainerEntry | undefined> {
    const name = posix.basename(path);
    const parent = await this.open(posix.dirname(path));
    if (!parent) {return undefined;}
    const at = name ? posix.join(parent.directory.path, name) : parent.directory.path;
    const mount = name ? this.mounts.get(at) : undefined;
    if (!mount || !this.isMounted(mount)) {return { ...parent, name: name || '.', path: at };}
    await parent.close();
    if (mount.type !== 'tmpfs') {
      const source = await realpath(mount.source).catch(missingAsUndefined);
      if (source === undefined) {return undefined;}
      // A single file can be a mount as well.
      if (!(await lstat(source)).isDirectory()) {
        const handle = await openDirectory(dirname(source));
        return { directory: { path: posix.dirname(at), mount, handle }, name: basename(source), path: at, close: () => handle.close() };
      }
    }
    const directory = await this.openRoot(at, mount).catch(missingAsUndefined);
    return directory && { directory, name: '.', path: at, close: () => directory.handle.close() };
  }

  private isMounted(mount: ContainerMount): boolean {return mount.type !== 'tmpfs' || this.container.state.running;}

  private async open(path: string, create = false): Promise<Readonly<{ directory: ContainerDirectory; close: () => Promise<void> }> | undefined> {
    const opened = [await this.openRoot('/', undefined)];
    const close = async (): Promise<void> => {await Promise.all(opened.splice(0).map((directory) => directory.handle.close()));};
    try {
      const pending = path.split('/');
      for (let links = 0; pending.length;) {
        const name = pending.shift()!;
        if (!name || name === '.') {continue;}
        if (name === '..') {
          if (opened.length > 1) {await opened.pop()!.handle.close();}
          continue;
        }
        const next = await this.openChild(opened.at(-1)!, name, create);
        if (next === undefined) {await close(); return undefined;}
        if (typeof next !== 'string') {opened.push(next); continue;}
        links += 1;
        if (links > MAX_LINKS) {throw new ImageEngineError(400, 'too many symbolic links in container path');}
        if (next.startsWith('/')) {
          for (const directory of opened.splice(1)) {await directory.handle.close();}
        }
        pending.unshift(...next.split('/'));
      }
      return { directory: opened.at(-1)!, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  /** Returns the opened child, the target of a link, or nothing. */
  private async openChild(parent: ContainerDirectory, name: string, create: boolean): Promise<ContainerDirectory | string | undefined> {
    const path = posix.join(parent.path, name);
    const mount = this.mounts.get(path);
    if (mount && this.isMounted(mount)) {return this.openRoot(path, mount).catch(missingAsUndefined);}
    const child = childPath(parent, name);
    for (let attempt = 0; ; attempt += 1) {
      try {return { path, mount: parent.mount, handle: await openDirectory(child) };}
      catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === 'ENOENT') {
          if (!create || attempt) {return undefined;}
          await mkdir(child, { mode: 0o755 });
          continue;
        }
        if (code !== 'ENOTDIR' && code !== 'ELOOP') {throw error;}
        const target = await readlink(child).catch(() => undefined);
        if (target === undefined) {throw new ImageEngineError(400, path.slice(1) + ': not a directory');}
        return target;
      }
    }
  }

  private async openRoot(path: string, mount: ContainerMount | undefined): Promise<ContainerDirectory> {
    try {
      const handle = mount?.type === 'tmpfs' ? await openInside('/proc/' + this.container.state.pid + '/root', path)
        : await openDirectory(mount ? await realpath(mount.source) : this.container.rootfsPath);
      return { path, mount, handle };
    } catch (error) {
      if (!['ENOTDIR', 'ELOOP'].includes(String((error as NodeJS.ErrnoException).code))) {throw error;}
      throw new ImageEngineError(400, path.slice(1) + ': not a directory', { cause: error });
    }
  }
}

/** Opens a directory of a running container, which only the container itself can see. No part of the path may be a link. */
async function openInside(root: string, path: string): Promise<FileHandle> {
  let handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  for (const name of path.split('/').filter(Boolean)) {
    const parent = handle;
    try {handle = await openDirectory(handlePath(parent, name));}
    finally {await parent.close();}
  }
  return handle;
}

/**
 * Reads a text file of a root filesystem, such as /etc/passwd. Links lead to other files of the container only. Anything
 * but a regular file counts as missing, because a pipe that a container puts there would never end.
 */
export async function readRootfsFile(rootfs: string, path: string): Promise<string | undefined> {
  const directories = new ContainerDirectories({ rootfsPath: rootfs, mounts: [], state: { running: false, pid: 0 } });
  let current = path;
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    const found = await directories.use(posix.dirname(current), async (directory) => {
      const child = childPath(directory, posix.basename(current));
      const target = await readlink(child).catch(() => undefined);
      if (target !== undefined) {return { target: posix.resolve(directory.path, target) };}
      const handle = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_TEXT_FILE_BYTES) {return undefined;}
        const content = Buffer.alloc(info.size);
        const { bytesRead } = await handle.read(content, 0, info.size, 0);
        return { content: content.subarray(0, bytesRead).toString('utf8') };
      } finally {await handle.close();}
    }).catch(() => undefined);
    if (!found) {return undefined;}
    if ('content' in found) {return found.content;}
    current = found.target;
  }
  return undefined;
}

/** Names an entry of an open directory for calls that take a path. */
export function childPath(directory: ContainerDirectory, name: string): string {
  return handlePath(directory.handle, name);
}

function handlePath(handle: FileHandle, name: string): string {
  return '/proc/' + process.pid + '/fd/' + handle.fd + '/' + name;
}

export async function childInfo(directory: ContainerDirectory, name: string): Promise<Stats | undefined> {
  return lstat(childPath(directory, name)).catch(missingAsUndefined);
}

function missingAsUndefined(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
  return undefined;
}

function openDirectory(path: string): Promise<FileHandle> {
  return open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}
