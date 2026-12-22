import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { removeOwnershipFile } from '../images/root-ownership.js';
import { type ContainerStore } from './store.js';

export async function cleanupOrphanedContainerFiles(store: ContainerStore, nativeSnapshots: boolean): Promise<void> {
  const retained = await store.retainedIds();
  const runtimeFiles = join(store.dataRoot, 'containers', 'runtime-files');
  for (const directory of [store.rootfsDirectory, store.bundlesDirectory, runtimeFiles]) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {return [];} throw error;
    });
    for (const entry of entries) {
      const id = entry.name.replace(/\.ownership\.json$/, '');
      if (!/^[a-f0-9]{64}$/.test(id) || retained.has(id)) {continue;}
      if (directory === store.rootfsDirectory && entry.name !== id) {
        const root = await lstat(join(directory, id)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {return undefined;} throw error;
        });
        if (root) {continue;}
      }
      // A rootfs symlink can point into containerd. Leave it until that
      // snapshotter is available to reclaim its backing snapshot.
      if (directory === store.rootfsDirectory && entry.isSymbolicLink() && !nativeSnapshots) {continue;}
      const path = join(directory, entry.name);
      await rm(path, { recursive: true, force: true });
      if (directory === store.rootfsDirectory) {await removeOwnershipFile(join(directory, id));}
    }
  }
}
