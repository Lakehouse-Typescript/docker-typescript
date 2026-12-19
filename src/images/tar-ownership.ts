import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Files owned by the rootless engine user represent root inside its containers.
export async function withTarRootOwnership<T>(directory: string, use: (args: string[]) => Promise<T>): Promise<T> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined || (uid === 0 && gid === 0)) {return use([]);}
  const temporary = await mkdtemp(join(directory, '.tar-ownership-'));
  try {
    const args: string[] = [];
    for (const [kind, id] of [['owner', uid], ['group', gid]] as const) {
      if (id === 0) {continue;}
      const path = join(temporary, kind);
      await writeFile(path, '+' + id + ' +0\n');
      args.push('--' + kind + '-map=' + path);
    }
    return await use(args);
  } finally {await rm(temporary, { recursive: true, force: true });}
}
