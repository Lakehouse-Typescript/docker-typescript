import { createHash, type Hash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileOwner } from './tar-metadata.js';
import { includedPaths } from './file-copy.js';

export type FingerprintOptions = Readonly<{
  /** Leaves entries out as a copy does. Paths are relative to the root of the tree. */
  includes?: ((path: string) => boolean) | undefined;
  /** The owner of an entry. Without it, owners do not count. */
  owner?: ((path: string, info: Stats) => FileOwner) | undefined;
  signal?: AbortSignal | undefined;
}>;

const CONCURRENT_FILES = 16;
const LARGE_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Adds a file or a directory tree to a hash: names, types, modes, owners and content. Times do not count, because
 * the same build writes other times when it runs again.
 */
export async function fingerprintTree(hash: Hash, root: string, options: FingerprintOptions = {}): Promise<void> {
  const info = await lstat(root);
  const paths = ['', ...info.isDirectory() ? (await includedPaths(root, options.includes ?? (() => true))) : []].sort();
  for (let index = 0; index < paths.length; index += CONCURRENT_FILES) {
    options.signal?.throwIfAborted();
    const entries = await Promise.all(paths.slice(index, index + CONCURRENT_FILES).map((path) => describe(root, path, options)));
    for (const entry of entries) {hash.update(entry);}
  }
}

async function describe(root: string, path: string, { owner }: FingerprintOptions): Promise<string> {
  const file = join(root, path);
  const info = await lstat(file);
  const { uid, gid } = owner?.(path, info) ?? { uid: 0, gid: 0 };
  const content = info.isSymbolicLink() ? await readlink(file)
    : info.isFile() ? await digestFile(file, info.size)
    : info.isDirectory() ? 0 : info.rdev;
  return JSON.stringify([path, info.mode, uid, gid, content]);
}

export async function digestFile(path: string, size: number): Promise<string> {
  const hash = createHash('sha256');
  if (size <= LARGE_FILE_BYTES) {hash.update(await readFile(path));}
  else {for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {hash.update(chunk as Buffer);}}
  return hash.digest('hex');
}

// At most 1 MiB of small file contents per batch. Stream larger files one at a time.
const SMALL_FILE_BYTES = 64 * 1024;

/** Whole-image keys include times and raw file bytes in depth-first order, unlike step fingerprints. */
export async function fingerprintBuildContext(root: string): Promise<string> {
  const hash = createHash('sha256');
  const batch: string[] = [];
  const flush = async (): Promise<void> => {
    const entries = await Promise.all(batch.map(async (relativePath) => {
      const path = join(root, relativePath);
      const info = await lstat(path);
      const kind = info.isDirectory() ? 'directory' : info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : 'special';
      const metadata = JSON.stringify([relativePath, kind, info.mode & 0o7777, info.size, info.mtimeMs]);
      const content = kind === 'symlink' ? await readlink(path) : kind === 'special' ? String(info.rdev)
        : kind === 'file' && info.size <= SMALL_FILE_BYTES ? await readFile(path) : undefined;
      return { path, kind, metadata, content };
    }));
    batch.length = 0;
    for (const { path, kind, metadata, content } of entries) {
      hash.update(metadata);
      if (content !== undefined) {hash.update(content);}
      else if (kind === 'file') {
        for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {hash.update(chunk);}
      }
    }
  };
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = directory ? directory + '/' + entry.name : entry.name;
      batch.push(path);
      if (batch.length === CONCURRENT_FILES) {await flush();}
      if (entry.isDirectory()) {await visit(path);}
    }
  };
  await visit('');
  if (batch.length) {await flush();}
  return hash.digest('hex');
}
