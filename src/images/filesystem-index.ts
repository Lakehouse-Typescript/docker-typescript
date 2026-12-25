import { lstatSync, readdirSync, type BigIntStats } from 'node:fs';
import { posix } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { setOwnership, type Ownership } from './root-ownership.js';

/** `identity` stays the same when a file is renamed, and differs when another file takes its place. */
type IndexEntry = Readonly<{ directory: boolean; identity: string; attributes: string; changeTime: string }>;

/** What the kernel knows about each file of a tree. A later index shows which files were changed, without reading them. */
export type FilesystemIndex = ReadonlyMap<string, IndexEntry>;

export type FilesystemChanges = Readonly<{ changed: Set<string>; removed: Set<string> }>;

const SLICE_MILLISECONDS = 8;
// The kernel updates file times only at each timer tick, which is at most 10 ms long.
const CLOCK_TICK_MILLISECONDS = 10;

/**
 * Lists a tree with synchronous calls, which are many times faster than one asynchronous call per file.
 * Other work of the daemon gets its turn after each short slice.
 */
export async function indexFilesystem(root: string, signal?: AbortSignal): Promise<FilesystemIndex> {
  const index = new Map<string, IndexEntry>();
  const pending = [''];
  let newest = 0n;
  let sliceEnd = performance.now() + SLICE_MILLISECONDS;
  while (pending.length) {
    const directory = pending.pop()!;
    for (const name of readdirSync(root + '/' + directory)) {
      const path = directory ? directory + '/' + name : name;
      const info = lstatSync(root + '/' + path, { bigint: true });
      if (info.ctimeNs > newest) {newest = info.ctimeNs;}
      index.set(path, describe(info));
      if (info.isDirectory()) {pending.push(path);}
      if (performance.now() < sliceEnd) {continue;}
      await nextTurn();
      signal?.throwIfAborted();
      sliceEnd = performance.now() + SLICE_MILLISECONDS;
    }
  }
  // A file that is changed again within the same tick would look unchanged.
  const age = Date.now() - Number(newest / 1_000_000n);
  if (age >= 0 && age < CLOCK_TICK_MILLISECONDS) {await delay(CLOCK_TICK_MILLISECONDS - age);}
  return index;
}

function describe(info: BigIntStats): IndexEntry {
  const directory = info.isDirectory();
  const identity = info.ino + ':' + info.birthtimeNs;
  const attributes = [identity, info.mode, info.uid, info.gid, info.rdev, directory ? 0 : info.size].join(':');
  return { directory, identity, attributes, changeTime: String(info.ctimeNs) };
}

/**
 * Compares two indexes of the same tree. The daemon owns the `managed` paths: they never count as changed,
 * and neither do the directories above them when nothing else in them changed.
 */
export function filesystemChanges(before: FilesystemIndex, after: FilesystemIndex, managed: readonly string[] = []): FilesystemChanges {
  const ignored = managed.map((path) => posix.normalize('/' + path).slice(1)).filter(Boolean);
  const isIgnored = (path: string): boolean => ignored.some((prefix) => path === prefix || path.startsWith(prefix + '/'));
  const parents = new Set(ignored.flatMap(parentsOf));
  const changed = new Set<string>();
  const removed = new Set<string>();
  for (const [path, entry] of after) {
    const previous = before.get(path);
    if (previous && previous.attributes === entry.attributes
      && (previous.changeTime === entry.changeTime || parents.has(path))) {continue;}
    if (isIgnored(path)) {continue;}
    changed.add(path);
    if (previous && previous.directory !== entry.directory) {removed.add(path);}
  }
  for (const path of before.keys()) {if (!after.has(path) && !isIgnored(path)) {removed.add(path);}}
  return { changed, removed };
}

/** Lists the directories above a path, from the nearest one up. */
export function parentsOf(path: string): string[] {
  const parents: string[] = [];
  for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {parents.push(parent);}
  return parents;
}

/**
 * Updates the stored owners after a command ran. Such a command has only one user, so each file that it made
 * belongs to root. The files that were there before keep their owners, also under a new name.
 */
export function carryOwnership(before: FilesystemIndex, owners: Ownership, after: FilesystemIndex): Ownership {
  const known = new Map<string, Readonly<{ uid: number; gid: number }>>();
  for (const [path, owner] of owners) {
    const entry = before.get(path);
    if (entry) {known.set(entry.identity, owner);}
  }
  const result: Ownership = new Map();
  if (known.size === 0) {return result;}
  for (const [path, entry] of after) {
    const owner = known.get(entry.identity);
    if (owner) {setOwnership(result, path, owner, true);}
  }
  return result;
}

/** Adds the files of which only the stored owner changed. */
export function addOwnershipChanges(changes: FilesystemChanges, before: Ownership, after: Ownership, index: FilesystemIndex): void {
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const [previous, current] = [before.get(path), after.get(path)];
    if ((previous?.uid ?? 0) === (current?.uid ?? 0) && (previous?.gid ?? 0) === (current?.gid ?? 0)) {continue;}
    if (index.has(path)) {changes.changed.add(path);}
  }
}
