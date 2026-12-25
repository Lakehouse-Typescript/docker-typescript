import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, createReadStream, createWriteStream, type Stats } from 'node:fs';
import { chmod, lchown, link, lstat, lutimes, mkdir, mkdtemp, open, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { canChangeOwners } from '../engine/privileges.js';
import { feedProcess } from '../engine/process-input.js';
import { ImageEngineError } from '../images/errors.js';
import { readOwnership, removeOwnership, rootlessOwnership, setOwnership, withArchive, writeOwnership, type Ownership } from '../images/root-ownership.js';
import { tarMetadata, type FileOwner, type TarEntry } from '../images/tar-metadata.js';
import { ContainerDirectories, childInfo, childPath, type ContainerDirectory } from './container-directories.js';
import { linuxDeviceNumbers } from './device-numbers.js';
import type { StoredContainer } from './types.js';
import { resolveContainerUser } from './user.js';

const MAX_ARCHIVE_INDEX_BYTES = 128 * 1024 * 1024;

export type UploadOptions = Readonly<{
  /** Gives the files to the user of the container instead of keeping the owners in the archive. */
  copyUidGid?: boolean;
  /** Refuses to replace a directory with something else and the reverse. */
  noOverwriteDirNonDir?: boolean;
}>;

/** Unpacks an archive into a directory of a container, as the container sees it: through its links and mounts. */
export async function putContainerArchive(container: StoredContainer, requestedPath: string, source: NodeJS.ReadableStream,
  dataRoot: string, options: UploadOptions = {}): Promise<void> {
  const directories = new ContainerDirectories(container);
  const found = await directories.use(requestedPath, async (target) => {assertWritable(container, target); return true;});
  if (!found) {throw new ImageEngineError(404, 'Could not find the file ' + requestedPath + ' in container ' + container.name);}
  const temporary = await mkdtemp(join(dataRoot, '.container-archive-'));
  try {
    const archive = join(temporary, 'upload.tar');
    await pipeline(Readable.from(source), createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    const user = options.copyUidGid && container.config.User
      ? await resolveContainerUser(String(container.config.User), container.rootfsPath) : undefined;
    const staging = join(temporary, 'files');
    await mkdir(staging, { mode: 0o700 });
    const entries = await unpack(archive, staging, user);
    const owners = rootlessOwnership() ? await readOwnership(container.rootfsPath) : undefined;
    const upload = new Upload(container, directories, requestedPath, new Map(entries.map((entry) => [entry.path, entry])), options, owners);
    await directories.use(requestedPath, (target) => upload.merge(staging, target, ''));
    if (owners) {
      upload.recordOwners(entries, owners);
      await writeOwnership(container.rootfsPath, owners);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Unpacks the archive where no container can reach it, and returns its entries. */
async function unpack(archive: string, staging: string, user: FileOwner | undefined): Promise<readonly TarEntry[]> {
  const entries: TarEntry[] = [];
  let indexSize = 0;
  const visit = (entry: TarEntry): FileOwner | undefined => {
    indexSize += entry.path.length + entry.link.length + 64;
    if (indexSize > MAX_ARCHIVE_INDEX_BYTES) {throw new ImageEngineError(413, 'Container archive contains too many entries');}
    entries.push(user ? { ...entry, owner: user } : entry);
    return user;
  };
  const preserving = canChangeOwners();
  const child = spawn('tar', ['--extract', '--file=-', '--directory=' + staging, '--numeric-owner', '--same-permissions',
    '--delay-directory-restore', '--warning=no-unknown-keyword', '--warning=no-timestamp',
    ...preserving ? ['--same-owner', '--xattrs', '--xattrs-include=*'] : ['--no-same-owner']], { stdio: ['pipe', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
  const closed = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
  try {
    await withArchive(archive, (stream) => feedProcess(child.stdin, tarMetadata(stream, visit, false)));
  } catch (error) {
    child.kill();
    await closed.catch(() => undefined);
    if (error instanceof ImageEngineError) {throw error;}
    throw new ImageEngineError(400, error instanceof Error ? error.message : String(error), { cause: error });
  }
  if (await closed !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Could not extract container archive');}
  // Directories that the archive only implies get the usual mode, whatever the umask of the daemon is.
  const listed = new Set(entries.map((entry) => entry.path));
  const implied = new Set<string>();
  for (const { path } of entries) {
    for (let parent = posix.dirname(path); parent !== '.' && !implied.has(parent); parent = posix.dirname(parent)) {
      if (!listed.has(parent)) {implied.add(parent);}
    }
  }
  for (const path of implied) {
    if ((await lstat(join(staging, path))).isDirectory()) {await chmod(join(staging, path), 0o755);}
  }
  return entries;
}

class Upload {
  /** Where the directories of the archive went. Those that did not exist moved as a whole and are not in here. */
  private readonly merged = new Map<string, Readonly<{ path: string; mounted: boolean }>>();
  /** Where files with several names went that had to be copied. */
  private readonly copied = new Map<number, string>();

  constructor(private readonly container: StoredContainer, private readonly directories: ContainerDirectories,
    private readonly requestedPath: string, private readonly entries: ReadonlyMap<string, TarEntry>,
    private readonly options: UploadOptions, private readonly owners: Ownership | undefined) {}

  async merge(staging: string, target: ContainerDirectory, prefix: string): Promise<void> {
    assertWritable(this.container, target);
    this.merged.set(prefix, { path: target.path, mounted: target.mount !== undefined });
    for (const name of await readdir(staging)) {
      const source = join(staging, name);
      const entry = posix.join(prefix, name);
      const info = await lstat(source);
      const existing = await childInfo(target, name);
      const mount = this.directories.mountAt(posix.join(target.path, name));
      if (info.isDirectory() ? await this.mergeDirectory(source, info, target, name, entry, existing)
        : await this.clearForFile(target, name, existing, mount !== undefined)) {continue;}
      try {await rename(source, childPath(target, name));}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {throw error;}
        // A volume can be on another disk.
        if (info.isDirectory()) {
          await mkdir(childPath(target, name), { mode: 0o700 });
          await this.mergeInto(posix.join(target.path, name), source, info, entry, true);
        } else {await this.copy(source, info, target, name, entry);}
      }
    }
  }

  /** Returns whether the directory went into one that exists. Otherwise its place is free now. */
  private async mergeDirectory(source: string, info: Stats, target: ContainerDirectory, name: string, entry: string,
    existing: Awaited<ReturnType<typeof childInfo>>): Promise<boolean> {
    const path = posix.join(target.path, name);
    if (!existing && !this.directories.mountAt(path)) {return false;}
    const listed = this.entries.has(entry);
    if (existing && !existing.isDirectory() && listed && !this.directories.mountAt(path)) {
      if (this.options.noOverwriteDirNonDir) {
        throw new ImageEngineError(400, 'cannot overwrite non-directory "' + entry + '" with directory "' + this.requestedPath + '"');
      }
      await rm(childPath(target, name));
      return false;
    }
    // A link stands for its target when the archive only names files below it.
    await this.mergeInto(path, source, info, entry, listed);
    return true;
  }

  private async mergeInto(path: string, source: string, info: Stats, entry: string, withAttributes: boolean): Promise<void> {
    await this.directories.use(path, async (child) => {
      if (withAttributes) {
        assertWritable(this.container, child);
        if (canChangeOwners()) {await child.handle.chown(info.uid, info.gid);}
        await child.handle.chmod(info.mode & 0o7777);
      }
      await this.merge(source, child, entry);
      if (withAttributes) {await child.handle.utimes(info.atime, info.mtime);}
    }, true);
  }

  /**
   * Copies a file to another file system. It gets a new name first and is written through one open file, so that nothing
   * that the container puts in its place meanwhile is written to.
   */
  private async copy(source: string, info: Stats, target: ContainerDirectory, name: string, entry: string): Promise<void> {
    const temporary = childPath(target, '.docker-upload-' + randomUUID());
    try {
      if (!await this.linkCopy(info, temporary)) {await this.copyTo(source, info, temporary, this.entries.get(entry)?.attributes === true);}
      await rename(temporary, childPath(target, name));
      if (info.nlink > 1 && !this.copied.has(info.ino)) {this.copied.set(info.ino, posix.join(target.path, name));}
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async linkCopy(info: Stats, target: string): Promise<boolean> {
    const first = this.copied.get(info.ino);
    if (!first) {return false;}
    return await this.directories.use(posix.dirname(first), (directory) =>
      link(childPath(directory, posix.basename(first)), target).then(() => true, () => false)) ?? false;
  }

  private async copyTo(source: string, info: Stats, target: string, withAttributes: boolean): Promise<void> {
    if (info.isFile()) {
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(createReadStream(source));
        if (canChangeOwners()) {await file.chown(info.uid, info.gid);}
        await file.chmod(info.mode & 0o7777);
        if (withAttributes) {
          await run('cp', ['--attributes-only', '--preserve=xattr', '--', source, '/proc/' + process.pid + '/fd/' + file.fd]);
        }
        await file.utimes(info.atime, info.mtime);
      } finally {await file.close();}
      return;
    }
    if (info.isSymbolicLink()) {await symlink(await readlink(source), target);}
    else {
      const { major, minor } = linuxDeviceNumbers(info.rdev);
      await run('mknod', ['--mode=' + (info.mode & 0o666).toString(8), '--', target,
        ...info.isFIFO() ? ['p'] : [info.isBlockDevice() ? 'b' : 'c', String(major), String(minor)]]);
    }
    if (canChangeOwners()) {await lchown(target, info.uid, info.gid);}
    await lutimes(target, info.atime, info.mtime);
  }

  private async clearForFile(target: ContainerDirectory, name: string, existing: Awaited<ReturnType<typeof childInfo>>, mounted: boolean): Promise<false> {
    if (mounted) {throw new ImageEngineError(409, posix.join(target.path, name) + ' is a mount and cannot be replaced');}
    if (existing?.isDirectory()) {
      if (this.options.noOverwriteDirNonDir) {
        throw new ImageEngineError(400, 'cannot overwrite directory "' + name + '" with non-directory "' + this.requestedPath + '"');
      }
      await rm(childPath(target, name), { recursive: true });
      if (this.owners && !target.mount) {removeOwnership(this.owners, posix.join(target.path, name).slice(1));}
    }
    return false;
  }

  /** Notes the owners that the daemon cannot give to the files themselves. */
  recordOwners(entries: readonly TarEntry[], owners: Ownership): void {
    const place = (path: string): string | undefined => {
      let parent = path;
      while (!this.merged.has(parent)) {parent = posix.dirname(parent) === '.' ? '' : posix.dirname(parent);}
      const { path: directory, mounted } = this.merged.get(parent)!;
      return mounted ? undefined : posix.join(directory, path.slice(parent.length)).slice(1);
    };
    for (const entry of entries) {
      const path = entry.path ? place(entry.path) : undefined;
      if (!path) {continue;}
      const linked = entry.type === '1' ? this.entries.get(entry.link.replace(/^(?:\.?\/)+/, ''))?.owner : undefined;
      setOwnership(owners, path, linked ?? entry.owner, entry.type === '5');
    }
  }
}

function assertWritable(container: StoredContainer, directory: ContainerDirectory): void {
  if (directory.mount ? !directory.mount.readWrite : container.hostConfig.ReadonlyRootfs === true) {
    throw new ImageEngineError(403, directory.mount ? 'mounted volume is marked read-only' : 'container rootfs is marked read-only');
  }
}

async function run(command: string, args: readonly string[]): Promise<void> {
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (value) => resolve(value ?? 1));
  });
  if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not copy files into a volume');}
}
