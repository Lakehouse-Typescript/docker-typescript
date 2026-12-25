import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readlink, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { ImageStore } from './store.js';
import { changedExtendedAttributes } from '../containers/xattrs.js';
import { type FilesystemChanges } from './filesystem-index.js';
import { withTarRootOwnership } from './tar-ownership.js';
import { ownedTar, readOwnership, removeOwnershipFile, setOwnership, writeOwnership } from './root-ownership.js';

type Layer = Readonly<{ digest: string; size: number }>;

async function entry(path: string): Promise<Stats | undefined> {
  try {return await lstat(path);}
  catch (error) {if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {return undefined;} throw error;}
}

function kind(info: Stats): string {
  if (info.isDirectory()) {return 'directory';}
  if (info.isFile()) {return 'file';}
  if (info.isSymbolicLink()) {return 'symlink';}
  if (info.isFIFO()) {return 'fifo';}
  if (info.isCharacterDevice()) {return 'character';}
  if (info.isBlockDevice()) {return 'block';}
  return 'other';
}

/** Node.js cannot set a time to the nanosecond. */
function sameTime(a: number, b: number): boolean {return Math.abs(a - b) < 0.001;}

function sameMetadata(a: Stats, b: Stats): boolean {
  return a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && sameTime(a.mtimeMs, b.mtimeMs) && a.rdev === b.rdev;
}

async function fileDigest(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, signal ? { signal } : {})) {hash.update(chunk);}
  return hash.digest('hex');
}

async function copyEntry(source: string, target: string, signal?: AbortSignal): Promise<void> {
  const child = spawn('cp', ['-a', '--reflink=auto', '--', source, target], { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}) });
  let error = '';
  child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Filesystem copy failed: ' + error.trim())));
  });
}

type FilesystemDiff = Readonly<{
  changed: Set<string>;
  added: Set<string>;
  removed: Set<string>;
  replacedDirectories: string[];
}>;

export async function inspectFilesystemDiff(lower: string, upper: string, excluded: readonly string[],
  signal?: AbortSignal): Promise<FilesystemDiff> {
  const [lowerOwners, upperOwners] = await Promise.all([readOwnership(lower), readOwnership(upper)]);
  const ignored = new Set(excluded.map((path) => posix.normalize('/' + path).slice(1)).filter(Boolean));
  const changed = new Set<string>();
  const added = new Set<string>();
  const removed = new Set<string>();
  const attributeCandidates: string[] = [];
  const lowerLinks = new Map<string, string[]>();
  const upperLinks = new Map<string, string[]>();
  const lowerGroups = new Map<string, string>();
  const upperGroups = new Map<string, string>();
  const track = (path: string, info: Stats | undefined, groups: Map<string, string>, links: Map<string, string[]>): void => {
    if (!info || info.isDirectory() || info.nlink < 2) {return;}
    const key = info.dev + ':' + info.ino;
    const paths = links.get(key) ?? [];
    paths.push(path);
    links.set(key, paths);
    groups.set(path, key);
  };
  const visit = async (path: string, lowerAvailable = true): Promise<void> => {
    signal?.throwIfAborted();
    if ([...ignored].some((prefix) => path === prefix || path.startsWith(prefix + '/'))) {return;}
    const before = lowerAvailable ? await entry(join(lower, path)) : undefined;
    const after = await entry(join(upper, path));
    if (!after) {if (before) {removed.add(path);} return;}
    if (before && kind(before) === kind(after)) {attributeCandidates.push(path);}
    track(path, before, lowerGroups, lowerLinks);
    track(path, after, upperGroups, upperLinks);
    if (!before || kind(before) !== kind(after)) {
      changed.add(path);
      if (!before) {added.add(path);}
      if (before) {removed.add(path);}
    } else if (!sameMetadata(before, after)
      || (lowerOwners.get(path)?.uid ?? 0) !== (upperOwners.get(path)?.uid ?? 0)
      || (lowerOwners.get(path)?.gid ?? 0) !== (upperOwners.get(path)?.gid ?? 0)) {changed.add(path);}
    else if (after.isSymbolicLink()) {
      if (await readlink(join(lower, path)) !== await readlink(join(upper, path))) {changed.add(path);}
    } else {
      if (after.isFile() && (before.size !== after.size
        || await fileDigest(join(lower, path), signal) !== await fileDigest(join(upper, path), signal))) {changed.add(path);}
    }
    if (after.isDirectory()) {
      const oldNames = before?.isDirectory() ? await readdir(join(lower, path)) : [];
      const newNames = await readdir(join(upper, path));
      for (const name of [...new Set([...oldNames, ...newNames])].sort()) {await visit(posix.join(path, name), !!before?.isDirectory());}
    }
  };
  const names = [...new Set([...(await readdir(lower)), ...(await readdir(upper))])].sort();
  for (const name of names) {await visit(name);}
  const attributeChanges = await changedExtendedAttributes(lower, upper, attributeCandidates, signal);
  const replacedDirectories: string[] = [];
  for (const change of attributeChanges) {
    changed.add(change.path);
    if (change.removed && (await entry(join(upper, change.path)))?.isDirectory()) {replacedDirectories.push(change.path);}
  }
  const members = (path: string, groups: Map<string, string>, links: Map<string, string[]>): string => {
    const key = groups.get(path);
    return key ? [...(links.get(key) ?? [])].sort().join('\0') : path;
  };
  for (const path of new Set([...lowerGroups.keys(), ...upperGroups.keys()])) {
    if (members(path, lowerGroups, lowerLinks) !== members(path, upperGroups, upperLinks) && await entry(join(upper, path))) {
      changed.add(path);
      const key = upperGroups.get(path);
      if (key) {for (const member of upperLinks.get(key) ?? []) {changed.add(member);}}
    }
  }
  for (const path of [...changed]) {
    const key = upperGroups.get(path);
    if (key) {for (const member of upperLinks.get(key) ?? []) {changed.add(member);}}
  }
  return { changed, added, removed, replacedDirectories };
}

// Write an OCI changeset from two materialized root filesystems.
export async function saveFilesystemDiff(images: ImageStore, lower: string, upper: string, excluded: readonly string[],
  signal?: AbortSignal): Promise<Layer> {
  const ignored = new Set(excluded.map((path) => posix.normalize('/' + path).slice(1)).filter(Boolean));
  const { changed, removed, replacedDirectories } = await inspectFilesystemDiff(lower, upper, excluded, signal);
  if (replacedDirectories.some((path) => [...ignored].some((excludedPath) => excludedPath.startsWith(path + '/')))) {
    const directory = await mkdtemp(join(images.dataRoot, '.layer-root-'));
    try {
      const effective = join(directory, 'root');
      await mkdir(effective);
      await copyEntry(upper + '/.', effective, signal);
      for (const path of [...ignored].sort((a, b) => a.length - b.length)) {
        const target = join(effective, path);
        await rm(target, { recursive: true, force: true });
        if (await entry(join(lower, path))) {
          await mkdir(dirname(target), { recursive: true });
          await copyEntry(join(lower, path), target, signal);
        }
      }
      const [owners, previous] = await Promise.all([readOwnership(upper), readOwnership(lower)]);
      for (const path of ignored) {
        setOwnership(owners, path, { uid: 0, gid: 0 });
        for (const [name, owner] of previous) {if (name === path || name.startsWith(path + '/')) {setOwnership(owners, name, owner, true);}}
      }
      await writeOwnership(effective, owners);
      try {return await saveFilesystemDiff(images, lower, effective, [], signal);}
      finally {await removeOwnershipFile(effective);}
    } finally {await rm(directory, { recursive: true, force: true });}
  }
  const includeTree = async (path: string): Promise<void> => {
    if ([...ignored].some((prefix) => path === prefix || path.startsWith(prefix + '/'))) {return;}
    changed.add(path);
    if ((await entry(join(upper, path)))?.isDirectory()) {
      for (const name of await readdir(join(upper, path))) {await includeTree(posix.join(path, name));}
    }
  };
  for (const path of replacedDirectories) {
    removed.add(path);
    await includeTree(path);
  }
  return saveFilesystemChanges(images, upper, { changed, removed }, signal);
}

/** Writes an OCI changeset from the paths that changed in a root filesystem and those that are gone. */
export async function saveFilesystemChanges(images: ImageStore, upper: string, changes: FilesystemChanges, signal?: AbortSignal): Promise<Layer> {
  const changed = new Set(changes.changed);
  const removed = new Set(changes.removed);
  for (const path of [...removed]) {
    let parent = posix.dirname(path);
    while (parent !== '.') {
      if (removed.has(parent)) {removed.delete(path); break;}
      parent = posix.dirname(parent);
    }
  }
  // Explicit directory entries preserve their attributes when the layer is applied.
  for (const path of [...changed, ...removed]) {
    let parent = posix.dirname(path);
    while (parent !== '.') {changed.add(parent); parent = posix.dirname(parent);}
  }
  for (const path of [...changed, ...removed]) {
    if (path.split('/').some((part) => part.startsWith('.wh.'))) {throw new Error('OCI layers cannot represent paths beginning with .wh.: ' + path);}
  }
  const directory = await mkdtemp(join(images.dataRoot, '.layer-diff-'));
  try {
    const whiteouts = join(directory, 'whiteouts');
    await mkdir(whiteouts);
    const markers: string[] = [];
    for (const path of [...removed].sort()) {
      const marker = posix.join(posix.dirname(path), '.wh.' + posix.basename(path));
      const target = join(whiteouts, marker);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, '');
      await utimes(target, 0, 0);
      markers.push('./' + marker);
    }
    const files = [...changed].sort().map((path) => './' + path);
    const list = async (name: string, paths: string[]): Promise<string> => {
      const path = join(directory, name);
      await writeFile(path, paths.length ? paths.join('\0') + '\0' : '');
      return path;
    };
    return await withTarRootOwnership(directory, async (ownership) => {
      const args = ['--create', '--file=-', '--format=pax', '--numeric-owner', ...ownership, '--xattrs', '--xattrs-include=*', '--acls', '--selinux',
        '--pax-option=delete=atime,delete=ctime',
        '--no-recursion', '--null', '--directory=' + upper, '--files-from=' + await list('files', files),
        '--directory=' + whiteouts, '--files-from=' + await list('markers', markers)];
      const owners = await readOwnership(upper);
      const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
      let stderr = '';
      tar.stderr.on('data', (chunk: Buffer) => {if (stderr.length < 8192) {stderr += chunk.toString();}});
      const closed = new Promise<number | null>((resolve, reject) => {tar.once('error', reject); tar.once('close', resolve);});
      try {
        const [layer, code] = await Promise.all([images.putBlobStream(ownedTar(tar.stdout, owners), signal), closed]);
        if (code !== 0) {throw new Error('Could not archive filesystem changes: ' + stderr.trim());}
        return layer;
      } catch (error) {tar.kill(); await closed.catch(() => undefined); throw error;}
    });
  } finally {await rm(directory, { recursive: true, force: true });}
}
