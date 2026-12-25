import { type Stats } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { ImageEngineError } from '../images/errors.js';

/** Paths that the daemon adds to every container. They are not part of a new image. */
export const RUNTIME_PATHS: readonly string[] = ['/proc', '/dev', '/sys', '/.dockerenv', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/etc/mtab'];

const MAX_LINKS = 40;

/**
 * Resolves a path as the container sees it. Absolute links restart at `root`, `..` stops at `root`, and
 * missing components are kept, so the returned host path has no links left that could lead outside `root`.
 */
export async function resolveRootfsPath(root: string, path: string, followFinalLink = true): Promise<string> {
  const pending = path.split('/').filter(Boolean);
  const resolved: string[] = [];
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === '.') {continue;}
    if (part === '..') {resolved.pop(); continue;}
    resolved.push(part);
    if (pending.length === 0 && !followFinalLink) {break;}
    const candidate = join(root, ...resolved);
    if (!(await lstatOrUndefined(candidate))?.isSymbolicLink()) {continue;}
    links += 1;
    if (links > MAX_LINKS) {throw new ImageEngineError(400, 'Container path contains too many symbolic links: ' + path);}
    const target = await readlink(candidate);
    resolved.pop();
    if (target.startsWith('/')) {resolved.length = 0;}
    pending.unshift(...target.split('/').filter(Boolean));
  }
  return join(root, ...resolved);
}

/** Returns a host path below `root` as a relative path with forward slashes. The root itself is ''. */
export function rootfsRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

export async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {return await lstat(path);}
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {return undefined;}
    throw error;
  }
}
