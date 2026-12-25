import { chmod, lchown, lstat, open, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hasSubordinateIds } from '../engine/privileges.js';
import { parseOwnership, removeOwnershipFile } from '../images/root-ownership.js';
import { ROOTFS_CACHE_DIRECTORY } from '../containers/rootfs.js';

type IdMapping = Readonly<{ uid: string; gid: string }>;
const mappingName = 'id-mapping.json';

/** Returns the ID mapping that the files of a data directory were written with. */
export async function readIdMapping(dataRoot: string): Promise<IdMapping | undefined> {
  let content: string;
  try {content = await readFile(join(dataRoot, mappingName), 'utf8');}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;} throw error;}
  const value: unknown = JSON.parse(content);
  const { uid, gid } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof uid !== 'string' || typeof gid !== 'string') {throw new Error('Invalid ID mapping in ' + join(dataRoot, mappingName));}
  return { uid, gid };
}

/**
 * Checks that the daemon sees file owners as the daemon that wrote them. A data directory that was used without
 * subordinate IDs keeps the owners in separate files. Applies them once to the real files.
 */
export async function prepareIdMapping(dataRoot: string): Promise<void> {
  const stored = await readIdMapping(dataRoot);
  if (!hasSubordinateIds()) {
    if (stored) {
      throw new Error('The data directory contains files that belong to subordinate user IDs: ' + dataRoot
        + '. Start dockerd-ts as the same user, without --no-subordinate-ids, or use another data directory');
    }
    return;
  }
  const [uid, gid] = await Promise.all(['uid_map', 'gid_map'].map(async (name) => normalizeMap(await readFile('/proc/self/' + name, 'utf8'))));
  if (stored) {
    if (!uid!.startsWith(stored.uid) || !gid!.startsWith(stored.gid)) {
      throw new Error('The subordinate IDs of the user changed after the data directory was created: ' + dataRoot
        + '. Restore the ranges in /etc/subuid and /etc/subgid, or use another data directory');
    }
    return;
  }
  for (const directory of [join(dataRoot, ROOTFS_CACHE_DIRECTORY), join(dataRoot, 'containers', 'rootfs')]) {
    await applyRecordedOwners(directory);
  }
  const path = join(dataRoot, mappingName);
  const file = await open(path + '.tmp', 'w', 0o600);
  try {
    await file.writeFile(JSON.stringify({ uid, gid }));
    await file.sync();
  } finally {await file.close();}
  await rename(path + '.tmp', path);
}

const normalizeMap = (map: string): string => map.trim().split('\n').map((line) => line.trim().split(/\s+/).join(' ')).join('\n');

async function applyRecordedOwners(directory: string): Promise<void> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {return [];} throw error;
  });
  for (const name of names) {
    if (!name.endsWith('.ownership.json')) {continue;}
    const root = join(directory, name.slice(0, -'.ownership.json'.length));
    // A container may have replaced a directory with a link that leads out of its root filesystem.
    const realRoot = await realpath(root).catch(() => root);
    const parents = new Map<string, boolean>();
    const isInside = async (parent: string): Promise<boolean> => {
      let inside = parents.get(parent);
      if (inside === undefined) {
        inside = await realpath(join(root, parent)).then((real) => real === join(realRoot, parent), () => false);
        parents.set(parent, inside);
      }
      return inside;
    };
    for (const [path, owner] of parseOwnership(await readFile(join(directory, name), 'utf8'))) {
      if (!await isInside(dirname(path))) {continue;}
      const target = join(root, path);
      const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {return undefined;} throw error;
      });
      if (!info) {continue;}
      await lchown(target, owner.uid, owner.gid);
      // A new owner clears the set-user-ID and set-group-ID bits.
      if (!info.isSymbolicLink() && info.mode & 0o6000) {await chmod(target, info.mode & 0o7777);}
    }
    await removeOwnershipFile(root);
  }
}
