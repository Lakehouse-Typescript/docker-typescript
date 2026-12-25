import { spawn } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { chmod, chown, copyFile, lchown, lstat, lutimes, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink, utimes } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { lstatOrUndefined, rootfsRelative } from '../containers/rootfs-path.js';
import { canChangeOwners } from '../engine/privileges.js';
import { feedProcess } from '../engine/process-input.js';
import { applyCopyMode, type CopyMode } from './copy-mode.js';
import { ImageEngineError } from './errors.js';
import { readOwnership, setOwnership, type Ownership } from './root-ownership.js';

export type CopyOwner = Readonly<{ uid: number; gid: number }>;

/** What copied entries look like. Entries keep the attributes that are not given. */
export type CopyAttributes = Readonly<{
  owner?: CopyOwner | undefined;
  /** Does not apply to links. */
  mode?: CopyMode | undefined;
  /** Seconds since the epoch. */
  time?: number | undefined;
}>;

export type CopyTarget = Readonly<{
  root: string;
  /** The host path of the new entry. Links on the way to it must have been resolved already. */
  path: string;
  /** The recorded owners, for a daemon that cannot change the real ones. */
  owners?: Ownership | undefined;
}>;

export type FileCopy = CopyAttributes & Readonly<{
  /** The entry to copy and the root filesystem that it belongs to. Its content is copied when it is a directory. */
  source: string;
  sourceRoot: string;
  target: CopyTarget;
  /** A directory on the filesystem of the target, for files on their way to it. */
  workDirectory: string;
  /** Leaves entries out. Paths are relative to the source. A directory appears if an entry below it is copied. */
  includes?: ((path: string) => boolean) | undefined;
  /** The source was sent by a client. Such files have no extended attributes and lose their set-user-ID bits. */
  received?: boolean | undefined;
  /** Puts a file in the place of a directory and the other way round. Without it, that is an error. */
  replace?: boolean | undefined;
  /** Works like the classic builder: a new owner costs a file its capabilities, and entries always replace others. */
  classic?: boolean | undefined;
  /** Works like `COPY --link`: the directories on the way to the target are new too, whatever the image has there. */
  link?: boolean | undefined;
  signal?: AbortSignal | undefined;
}>;

const ROOT: CopyOwner = { uid: 0, gid: 0 };
const ATTRIBUTES = ['--numeric-owner', '--xattrs', '--xattrs-include=*'];

/**
 * Copies files into an image with their owners, modes, times, extended attributes and hard links.
 * They are first copied next to the image and then moved into place. That needs few steps for each file, never
 * follows a link inside the image, and leaves the image as it was if the source cannot be read.
 */
export async function copyFiles(copy: FileCopy): Promise<void> {
  const info = await lstat(copy.source);
  const staging = await mkdtemp(join(copy.workDirectory, '.copy-'));
  try {
    const staged = join(staging, 'copied');
    if (info.isDirectory()) {await stageDirectory(copy, staged);} else {await stageFile(copy, info, staged);}
    if (copy.mode !== undefined || copy.time !== undefined || changesOwners(copy)) {
      const seen = new Set<number>();
      if (info.isDirectory()) {
        for (const name of await readdir(staged)) {await setAttributes(copy, join(staged, name), seen);}
      } else {await setAttributes(copy, staged, seen);}
    }
    if (copy.target.owners) {await recordOwners(copy, staged, info.isDirectory());}
    if (info.isDirectory()) {await mergeRoot(copy, staged, info);}
    else {
      await createDirectories(copy, dirname(copy.target.path));
      await moveEntry(copy, staged, copy.target.path);
    }
  } finally {await removeStaging(staging);}
}

/** Creates a directory for new files with its missing parents. They belong to the new owner, and an octal mode applies to all. */
export async function createCopyDirectory(target: CopyTarget, attributes: CopyAttributes = {}): Promise<void> {
  await createDirectories({ ...attributes, target }, target.path);
}

/** Tells whether files get their owner with `chown`, which also drops set-user-ID bits and capabilities. */
function changesOwners(copy: FileCopy): boolean {
  return copy.received === true || (copy.classic === true && copy.owner !== undefined);
}

async function stageDirectory(copy: FileCopy, staged: string): Promise<void> {
  await mkdir(staged);
  const names = copy.includes ? await includedPaths(copy.source, copy.includes) : undefined;
  if (names?.length === 0) {return;}
  if (names || (copy.owner && canChangeOwners() && !changesOwners(copy))) {await transfer(copy, copy.source, staged, names ?? ['.'], !names);}
  else {await run('cp', ['-a', '--reflink=auto', '--', copy.source + '/.', staged], copy.signal);}
  await chmod(staged, 0o700);
}

/** Lists what has to be copied. Directories come before their content, and only if they are needed. */
export async function includedPaths(root: string, includes: (path: string) => boolean): Promise<readonly string[]> {
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = directory ? directory + '/' + entry.name : entry.name;
      const position = paths.length;
      if (entry.isDirectory()) {await visit(path);}
      if (paths.length > position || includes(path)) {paths.splice(position, 0, path);}
    }
  };
  await visit('');
  return paths;
}

async function stageFile(copy: FileCopy, info: Stats, staged: string): Promise<void> {
  if (copy.received && info.isFile()) {
    await copyFile(copy.source, staged, constants.COPYFILE_FICLONE);
    await chmod(staged, info.mode & 0o7777);
    await utimes(staged, info.atimeMs / 1000, info.mtimeMs / 1000);
  } else if (info.isSymbolicLink()) {
    await symlink(await readlink(copy.source), staged);
    if (canChangeOwners()) {await lchown(staged, copy.owner?.uid ?? info.uid, copy.owner?.gid ?? info.gid);}
    await lutimes(staged, info.atimeMs / 1000, info.mtimeMs / 1000);
  } else if (copy.owner && canChangeOwners() && !changesOwners(copy)) {
    const directory = staged + '-file';
    await mkdir(directory);
    await transfer(copy, dirname(copy.source), directory, ['./' + basename(copy.source)], false);
    await rename(join(directory, basename(copy.source)), staged);
  } else {await run('cp', ['-a', '--reflink=auto', '--no-target-directory', '--', copy.source, staged], copy.signal);}
}

/** Copies the named entries. Unlike `chown`, tar can set an owner without losing capabilities. */
async function transfer(copy: FileCopy, source: string, target: string, names: readonly string[], recursive: boolean): Promise<void> {
  const owner = copy.owner && canChangeOwners() ? ['--owner=:' + copy.owner.uid, '--group=:' + copy.owner.gid] : [];
  const options = copy.signal ? { signal: copy.signal } : {};
  const reader = spawn('tar', ['--create', '--file=-', '--format=posix', '--directory=' + source, ...ATTRIBUTES, ...owner,
    ...(recursive ? [] : ['--no-recursion']), '--null', '--verbatim-files-from', '--files-from=-'], { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  const writer = spawn('tar', ['--extract', '--file=-', '--directory=' + target, ...ATTRIBUTES, '--same-permissions', '--delay-directory-restore',
    canChangeOwners() ? '--same-owner' : '--no-same-owner'], { stdio: ['pipe', 'ignore', 'pipe'], ...options });
  reader.stdin.on('error', () => undefined);
  reader.stdin.end(names.join('\0') + '\0');
  const results = await Promise.allSettled([finished(reader), finished(writer), feedProcess(writer.stdin, reader.stdout)]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {throw failure.reason;}
}

async function run(command: string, args: readonly string[], signal: AbortSignal | undefined): Promise<void> {
  await finished(spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}) }));
}

async function finished(child: ReturnType<typeof spawn>): Promise<void> {
  let details = '';
  child.stderr?.on('data', (chunk: Buffer) => {if (details.length < 8192) {details += chunk.toString();}});
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    // When the reader of the output stops first, only that one knows whether something is wrong.
    child.once('close', (code, stoppedBy) => code === 0 || stoppedBy === 'SIGPIPE' ? resolve()
      : reject(new ImageEngineError(500, 'Could not copy files: ' + (details.trim() || child.spawnfile + ' failed'))));
  });
}

async function setAttributes(copy: FileCopy, path: string, seen: Set<number>): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) {await setAttributes(copy, join(path, name), seen);}
  } else if (info.nlink > 1) {
    if (seen.has(info.ino)) {return;}
    seen.add(info.ino);
  }
  const chowns = changesOwners(copy);
  if (chowns && copy.owner && canChangeOwners()) {await lchown(path, copy.owner.uid, copy.owner.gid);}
  if (!info.isSymbolicLink()) {
    const kept = !chowns || !info.isFile() ? info.mode : info.mode & (info.mode & 0o010 ? ~0o6000 : ~0o4000);
    const mode = applyCopyMode(copy.mode, kept, info.isDirectory());
    if (mode !== (info.mode & 0o7777) || (chowns && mode > 0o777)) {await chmod(path, mode);}
  }
  if (copy.time === undefined) {return;}
  if (info.isSymbolicLink()) {await lutimes(path, copy.time, copy.time);} else {await utimes(path, copy.time, copy.time);}
}

async function recordOwners(copy: FileCopy, staged: string, isDirectory: boolean): Promise<void> {
  const owners = copy.target.owners!;
  const sourceOwners = copy.owner ? undefined : await readOwnership(copy.sourceRoot);
  const source = rootfsRelative(copy.sourceRoot, copy.source);
  const target = rootfsRelative(copy.target.root, copy.target.path);
  const child = (parent: string, path: string): string => [parent, path].filter(Boolean).join('/');
  const visit = async (path: string, directory: boolean): Promise<void> => {
    if (path || !directory) {setOwnership(owners, child(target, path), copy.owner ?? sourceOwners?.get(child(source, path)) ?? ROOT, directory);}
    if (!directory) {return;}
    for (const entry of await readdir(join(staged, path), { withFileTypes: true })) {await visit(child(path, entry.name), entry.isDirectory());}
  };
  await visit('', isDirectory);
}

/** Moves the content of a copied directory. A directory that the image has already keeps its own owner and mode. */
async function mergeRoot(copy: FileCopy, staged: string, info: Stats): Promise<void> {
  const { path, root } = copy.target;
  if (copy.classic && (await lstatOrUndefined(path))?.isDirectory() === false) {
    throw new ImageEngineError(400, 'failed to copy files: failed to create new directory: mkdir /' + rootfsRelative(root, path) + ': not a directory');
  }
  await createDirectories(copy, path);
  for (const name of await readdir(staged)) {await moveEntry(copy, join(staged, name), join(path, name));}
  if (copy.classic) {return;}
  const time = copy.time ?? info.mtimeMs / 1000;
  await utimes(path, time, time);
}

async function moveEntry(copy: FileCopy, source: string, target: string): Promise<void> {
  const existing = await lstatOrUndefined(target);
  const info = await lstat(source);
  if (existing && info.isDirectory() && existing.isDirectory()) {
    for (const name of await readdir(source)) {await moveEntry(copy, join(source, name), join(target, name));}
    if (canChangeOwners()) {await chown(target, info.uid, info.gid);}
    await chmod(target, info.mode & 0o7777);
    await utimes(target, info.atimeMs / 1000, info.mtimeMs / 1000);
    return;
  }
  if (existing && existing.isDirectory() !== info.isDirectory()) {await makeWay(copy, target, existing);}
  await rename(source, target).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EACCES' || !info.isDirectory()) {throw error;}
    // Without root's rights, only a writable directory can get another parent.
    await chmod(source, info.mode | 0o200);
    await rename(source, target);
    await chmod(target, info.mode & 0o7777);
  });
}

/** Removes an entry that has another type than the one that takes its place. */
async function makeWay(copy: Pick<FileCopy, 'target' | 'replace' | 'classic' | 'link'>, path: string, existing: Stats): Promise<void> {
  const name = '/' + rootfsRelative(copy.target.root, path);
  if (name === '/' || !(copy.replace || copy.classic || copy.link)) {
    throw new ImageEngineError(400, existing.isDirectory() ? 'cannot replace to directory ' + name + ' with file' : 'cannot copy to non-directory: ' + name);
  }
  await rm(path, { recursive: true, force: true });
}

/** The error for a target below a file. */
function notDirectory({ target, classic }: Pick<FileCopy, 'target' | 'classic'>, file: string): ImageEngineError {
  return new ImageEngineError(400, (classic ? 'failed to copy files: lstat /' + rootfsRelative(target.root, target.path)
    : 'mkdir /' + rootfsRelative(target.root, file)) + ': not a directory');
}

async function createDirectories(copy: Pick<FileCopy, 'target' | 'owner' | 'mode' | 'time' | 'replace' | 'classic' | 'link' | 'includes'>, path: string): Promise<void> {
  const { root, owners } = copy.target;
  const created: string[] = [];
  let current = path;
  while (current !== root) {
    const info = await lstatOrUndefined(current);
    if (info?.isDirectory() && !copy.link) {break;}
    if (info && !info.isDirectory()) {
      if (!copy.link && (copy.classic || current !== path || path !== copy.target.path)) {throw notDirectory(copy, current);}
      await makeWay(copy, current, info);
    }
    created.unshift(current);
    current = dirname(current);
  }
  for (const directory of created) {
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => {if (error.code !== 'EEXIST') {throw error;}});
    // The classic builder gives only the last one to the new owner when it copies a directory.
    const owner = copy.classic && copy.target.path === path && directory !== path ? ROOT : copy.owner ?? ROOT;
    if (canChangeOwners()) {await chown(directory, owner.uid, owner.gid);}
    if (owners) {setOwnership(owners, rootfsRelative(root, directory), owner, true);}
    await chmod(directory, typeof copy.mode === 'number' ? copy.mode & 0o777 : 0o755);
  }
  if (copy.time !== undefined) {
    for (const directory of created.reverse()) {await utimes(directory, copy.time, copy.time);}
  }
}

/** Removes what is left. Copied directories can be read-only, which stops a daemon without root's rights. */
async function removeStaging(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch(async () => {
    await run('chmod', ['-R', 'u+rwx', '--', path], undefined).catch(() => undefined);
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  });
}
