import { lstat, readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { inspectFilesystemDiff } from '../images/layer-diff.js';
import { type ImageStore } from '../images/store.js';
import { resolveImageRootfsSubpath } from './rootfs.js';
import { containerImage } from './image.js';
import { lstatOrUndefined, RUNTIME_PATHS } from './rootfs-path.js';
import { type StoredContainer } from './types.js';

/** Paths of a container that differ from its image, whose files are in `lower`, only because of the daemon. */
export async function containerDiffExclusions(container: Pick<StoredContainer, 'mounts' | 'rootfsPath'>, lower: string): Promise<string[]> {
  const paths = [...RUNTIME_PATHS, ...container.mounts.map((mount) => mount.destination)];
  // An image without /etc gets one for the files of the daemon.
  if (await lstatOrUndefined(join(lower, 'etc'))) {return paths;}
  const files = await readdir(join(container.rootfsPath, 'etc')).catch(() => ['unreadable']);
  return files.every((name) => RUNTIME_PATHS.includes('/etc/' + name)) ? ['/etc', ...paths] : paths;
}

export async function containerFilesystemChanges(images: ImageStore, container: StoredContainer): Promise<readonly Readonly<{ Path: string; Kind: 0 | 1 | 2 }>[]> {
  const image = await containerImage(images, container);
  const lower = await resolveImageRootfsSubpath(images, image, '.');
  const { changed, added, removed } = await inspectFilesystemDiff(lower, container.rootfsPath, await containerDiffExclusions(container, lower));
  const changes = new Map<string, 0 | 1 | 2>();
  for (const path of removed) {changes.set(path, 2);}
  for (const path of changed) {changes.set(path, added.has(path) ? 1 : 0);}
  for (const path of [...changes.keys()]) {
    let parent = posix.dirname(path);
    while (parent !== '.') {
      if (!changes.has(parent)) {changes.set(parent, 0);}
      parent = posix.dirname(parent);
    }
  }
  return [...changes].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([path, Kind]) => ({ Path: '/' + path, Kind }));
}

export async function containerFilesystemSizes(images: ImageStore, container: StoredContainer): Promise<Readonly<{ SizeRw: number; SizeRootFs: number }>> {
  const image = await containerImage(images, container);
  const lower = await resolveImageRootfsSubpath(images, image, '.');
  const excluded = (await containerDiffExclusions(container, lower)).map((path) => posix.normalize('/' + path).slice(1)).filter(Boolean);
  const { changed } = await inspectFilesystemDiff(lower, container.rootfsPath, excluded);
  const measure = async (paths?: ReadonlySet<string>): Promise<number> => {
    const inodes = new Set<string>();
    let size = 0;
    const visit = async (path: string): Promise<void> => {
      if (excluded.some((prefix) => path === prefix || path.startsWith(prefix + '/'))) {return;}
      const fullPath = join(container.rootfsPath, path);
      const info = await lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {return undefined;}
        throw error;
      });
      if (!info) {return;}
      if (info.isDirectory()) {
        if (!paths) {for (const name of await readdir(fullPath)) {await visit(posix.join(path, name));}}
        return;
      }
      const key = info.dev + ':' + info.ino;
      if (info.nlink > 1 && inodes.has(key)) {return;}
      if (info.nlink > 1) {inodes.add(key);}
      size += info.size;
    };
    if (paths) {for (const path of paths) {await visit(path);}}
    else {for (const name of await readdir(container.rootfsPath)) {await visit(name);}}
    return size;
  };
  return { SizeRw: await measure(changed), SizeRootFs: await measure() };
}
