import { chmod, lstat, mkdir, rename, rm, rmdir, utimes } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { parentsOf, type FilesystemChanges } from '../images/filesystem-index.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative, RUNTIME_PATHS } from './rootfs-path.js';

export type ManagedPaths = Readonly<{
  /** The paths, relative to the root filesystem, that the daemon replaces while the command runs. */
  paths: readonly string[];
  /** Removes what the daemon put at these paths and puts the original entries back. */
  restore: () => Promise<void>;
  /** Gives a directory its old times back when only the daemon wrote to it. */
  restoreTimes: (changes: FilesystemChanges) => Promise<void>;
}>;

/**
 * Prepares a root filesystem for a build command that runs in it directly. The daemon puts mounts and its own
 * files into a container, and none of them belong to the image. The entries at these paths move to `storage`,
 * which must be on the same filesystem.
 */
export async function setAsideManagedPaths(root: string, storage: string, mountTargets: readonly string[]): Promise<ManagedPaths> {
  const located = new Set<string>();
  for (const path of RUNTIME_PATHS) {located.add(await locate(root, path, false));}
  for (const path of mountTargets) {located.add(await locate(root, path, true));}
  const paths: string[] = [];
  for (const path of [...located].sort((left, right) => left.length - right.length)) {
    if (!paths.some((parent) => path.startsWith(parent + '/'))) {paths.push(path);}
  }
  const times = new Map<string, Readonly<{ atime: Date; mtime: Date }>>();
  const missingParents = new Set<string>();
  for (const path of paths) {
    for (const parent of parentsOf(path)) {
      const info = await lstatOrUndefined(join(root, parent));
      if (info) {times.set(parent, info);} else {missingParents.add(parent);}
    }
  }
  await mkdir(storage, { mode: 0o700 });
  const stored = new Map<string, string>();
  for (const [index, path] of paths.entries()) {
    if (!await lstatOrUndefined(join(root, path))) {continue;}
    const target = join(storage, String(index));
    await moveEntry(join(root, path), target);
    stored.set(path, target);
  }
  return {
    paths,
    restore: async () => {
      for (const path of paths) {
        const original = stored.get(path);
        // The command may have replaced a parent directory by a link. Following it could leave the root filesystem.
        const parentsAreDirectories = await hasDirectoryParents(root, path);
        if (!parentsAreDirectories && !original) {continue;}
        if (!parentsAreDirectories) {throw new ImageEngineError(400, 'Build mount destination traverses a non-directory: /' + path);}
        await rm(join(root, path), { recursive: true, force: true });
        if (original) {
          await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o755 });
          await moveEntry(original, join(root, path));
          continue;
        }
        for (const parent of parentsOf(path)) {
          if (!missingParents.has(parent) || !await removeEmptyDirectory(join(root, parent))) {break;}
        }
      }
      await rm(storage, { recursive: true, force: true });
    },
    restoreTimes: async (changes) => {
      const written = new Set([...changes.changed, ...changes.removed].map((path) => posix.dirname(path)));
      for (const [path, { atime, mtime }] of times) {
        if (changes.changed.has(path) || written.has(path) || !await hasDirectoryParents(root, path)) {continue;}
        if ((await lstatOrUndefined(join(root, path)))?.isDirectory()) {await utimes(join(root, path), atime, mtime);}
      }
    },
  };
}

async function locate(root: string, path: string, followFinalLink: boolean): Promise<string> {
  if (!path.startsWith('/') || path.split('/').includes('..')) {throw new ImageEngineError(400, 'Invalid build mount destination: ' + path);}
  const relative = rootfsRelative(root, await resolveRootfsPath(root, path, followFinalLink));
  if (!relative) {throw new ImageEngineError(400, 'A build mount cannot replace the root filesystem');}
  return relative;
}

async function hasDirectoryParents(root: string, path: string): Promise<boolean> {
  for (const parent of parentsOf(path).reverse()) {
    const info = await lstatOrUndefined(join(root, parent));
    if (info && !info.isDirectory()) {return false;}
  }
  return true;
}

async function removeEmptyDirectory(path: string): Promise<boolean> {
  try {await rmdir(path); return true;}
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {return true;}
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {return false;}
    throw error;
  }
}

/** Renames an entry. Without privileges, a directory that its owner cannot write to does not move to another parent. */
export async function moveEntry(source: string, destination: string): Promise<void> {
  try {await rename(source, destination); return;}
  catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EACCES') {throw error;}}
  const info = await lstat(source);
  if (!info.isDirectory()) {await rename(source, destination); return;}
  const mode = info.mode & 0o7777;
  await chmod(source, mode | 0o700);
  try {await rename(source, destination);}
  catch (error) {await chmod(source, mode); throw error;}
  await chmod(destination, mode);
}
