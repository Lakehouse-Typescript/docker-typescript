import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, type Stats } from 'node:fs';
import { chmod, chown, lstat, mkdir, readlink, readdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { applyImageLayerContents } from '../containers/rootfs.js';
import { type OciDescriptor, type OciImageConfiguration } from '../images/types.js';
import { copyOwnership, readOwnership, removeOwnership, rootlessOwnership, setOwnership, writeOwnership,
  type Ownership } from '../images/root-ownership.js';

export type SnapshotLayer = Readonly<{ lower?: string; upper?: string; imageLayer?: string; descriptor?: OciDescriptor;
  diffId?: string; history?: NonNullable<OciImageConfiguration['history']> }>;
export type Snapshot = Readonly<{ root: string; layers: readonly SnapshotLayer[] }>;

export async function copyArchiveEntry(source: string, destination: string, signal: AbortSignal): Promise<void> {
  const child = spawn('cp', ['-a', '--reflink=auto', '--', source, destination], { stdio: ['ignore', 'ignore', 'pipe'], signal });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {stderr += chunk.toString();});
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('BuildKit filesystem copy failed: ' + stderr)));
  });
}

async function entry(path: string | undefined): Promise<Stats | undefined> {
  if (!path) {return undefined;}
  try {return await lstat(path);}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;} throw error;}
}

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {hash.update(chunk);}
  return hash.digest('hex');
}

function kind(info: Stats): string {
  if (info.isDirectory()) {return 'directory';}
  if (info.isFile()) {return 'file';}
  if (info.isSymbolicLink()) {return 'link';}
  if (info.isFIFO()) {return 'fifo';}
  if (info.isCharacterDevice()) {return 'character';}
  if (info.isBlockDevice()) {return 'block';}
  return 'other';
}

function sameMetadata(a: Stats, b: Stats): boolean {
  return a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && a.mtimeMs === b.mtimeMs && a.rdev === b.rdev;
}

async function setDirectoryMetadata(path: string, info: Stats): Promise<void> {
  const current = await lstat(path);
  if (current.uid !== info.uid || current.gid !== info.gid) {await chown(path, info.uid, info.gid);}
  await chmod(path, info.mode & 0o7777);
  await utimes(path, info.atime, info.mtime);
}

type Change = { kind: 'remove' } | { kind: 'copy'; source: string }
  | { kind: 'directory'; source: string; info: Stats; metadata: boolean; replace: boolean; children: Map<string, Change> };

function changeOwnership(change: Change, path: string, owners: Ownership, upper: Ownership): void {
  if (change.kind === 'remove') {removeOwnership(owners, path);}
  else if (change.kind === 'copy') {setOwnership(owners, path, upper.get(path) ?? { uid: 0, gid: 0 });}
  else {
    if (change.metadata || change.replace) {setOwnership(owners, path, upper.get(path) ?? { uid: 0, gid: 0 }, true);}
    for (const [name, child] of change.children) {changeOwnership(child, path ? path + '/' + name : name, owners, upper);}
  }
}

// Calculate changes before touching the destination so unchanged directories
// from an unrelated lower snapshot do not appear in the result.
async function planChange(lower: string | undefined, upper: string | undefined, signal: AbortSignal): Promise<Change | undefined> {
  signal.throwIfAborted();
  const [before, after] = await Promise.all([entry(lower), entry(upper)]);
  if (!after) {return before ? { kind: 'remove' } : undefined;}
  const sameType = !!before && kind(before) === kind(after);
  if (after.isDirectory()) {
    const children = new Map<string, Change>();
    const previousNames = sameType ? await readdir(lower!) : [];
    const nextNames = await readdir(upper!);
    for (const name of new Set([...previousNames, ...nextNames])) {
      const change = await planChange(sameType ? join(lower!, name) : undefined, join(upper!, name), signal);
      if (change) {children.set(name, change);}
    }
    const metadata = !sameType || !sameMetadata(before!, after);
    if (!metadata && !children.size) {return undefined;}
    return { kind: 'directory', source: upper!, info: after, metadata, replace: !!before && !sameType, children };
  }
  if (sameType && sameMetadata(before!, after)) {
    if (after.isSymbolicLink() && await readlink(lower!) === await readlink(upper!)) {return undefined;}
    if (after.isFile() && before!.size === after.size && await digest(lower!) === await digest(upper!)) {return undefined;}
    if (!after.isFile() && !after.isSymbolicLink() && before!.size === after.size) {return undefined;}
  }
  return { kind: 'copy', source: upper! };
}

async function applyChange(change: Change, target: string, signal: AbortSignal, root = false): Promise<void> {
  signal.throwIfAborted();
  if (change.kind === 'remove') {
    if (root) {throw new Error('BuildKit snapshot root must be a directory');}
    await rm(target, { recursive: true, force: true });
  } else if (change.kind === 'copy') {
    if (root) {throw new Error('BuildKit snapshot root must be a directory');}
    await rm(target, { recursive: true, force: true });
    await copyArchiveEntry(change.source, target, signal);
  } else {
    const existing = await entry(target);
    const create = !existing?.isDirectory() || change.replace;
    if (create) {
      if (root) {throw new Error('BuildKit snapshot root must be a directory');}
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { mode: change.info.mode & 0o7777 });
    }
    for (const [name, child] of change.children) {await applyChange(child, join(target, name), signal);}
    if (create || change.metadata) {await setDirectoryMetadata(target, change.info);}
  }
}

// Apply the filesystem changes from one snapshot to another. Deletions remain
// part of the layer even when the destination currently lacks the path.
export async function applySnapshotLayer(layer: SnapshotLayer, destination: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await mkdir(destination, { recursive: true });
  if (layer.imageLayer) {
    await applyImageLayerContents(layer.imageLayer, destination);
    return;
  }
  if (!layer.upper && layer.lower) {
    const owners = rootlessOwnership() ? await readOwnership(destination) : undefined;
    for (const name of await readdir(layer.lower)) {await rm(join(destination, name), { recursive: true, force: true });}
    if (owners) {for (const name of await readdir(layer.lower)) {removeOwnership(owners, name);} await writeOwnership(destination, owners);}
    return;
  }
  if (!layer.lower && layer.upper && (await readdir(destination)).length === 0) {
    await copyArchiveEntry(layer.upper + '/.', destination, signal);
    await copyOwnership(layer.upper, destination);
    return;
  }
  const change = await planChange(layer.lower, layer.upper, signal);
  if (change) {await applyChange(change, destination, signal, true);}
  if (rootlessOwnership() && layer.upper) {
    const [owners, lower, upper] = await Promise.all([readOwnership(destination),
      layer.lower ? readOwnership(layer.lower) : Promise.resolve(new Map()), readOwnership(layer.upper)]);
    if (change) {changeOwnership(change, '', owners, upper);}
    // Ownership can change without a physical change in a rootless snapshot.
    for (const path of new Set([...lower.keys(), ...upper.keys()])) {
      const before = lower.get(path);
      const after = upper.get(path);
      if (before?.uid === after?.uid && before?.gid === after?.gid) {continue;}
      const info = await entry(join(layer.upper, path));
      if (!info) {removeOwnership(owners, path);}
      else {setOwnership(owners, path, after ?? { uid: 0, gid: 0 }, info.isDirectory());}
    }
    await writeOwnership(destination, owners);
  }
}
