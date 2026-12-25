import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export type EngineState = Readonly<{
  id: string;
  dataRoot: string;
}>;

export async function openEngineState(dataRoot: string): Promise<EngineState> {
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const idPath = join(dataRoot, 'engine-id');
  const existing = await readEngineId(idPath);
  if (existing) {return { id: existing, dataRoot };}

  const id = randomUUID();
  const tempPath = join(dataRoot, '.engine-id-' + randomUUID());
  const repairPath = join(dataRoot, '.engine-id-repair');
  const repairLink = join(dataRoot, '.engine-id-link-' + randomUUID());
  try {
    const file = await open(tempPath, 'wx', 0o600);
    try {
      await file.writeFile(id + '\n', 'utf8');
      await file.sync();
    } finally {await file.close();}

    while (true) {
      try {
        await link(tempPath, idPath);
        return { id, dataRoot };
      } catch (error) {if (!isAlreadyExists(error)) {throw error;}}

      const current = await readEngineId(idPath);
      if (current) {return { id: current, dataRoot };}
      if (current === undefined) {continue;}

      // Concurrent repairs share one replacement identity.
      try {await link(tempPath, repairPath);}
      catch (error) {if (!isAlreadyExists(error)) {throw error;}}
      try {
        await link(repairPath, repairLink);
        const replacement = await readEngineId(repairLink);
        const latest = await readEngineId(idPath);
        if (latest) {
          await rm(repairPath, { force: true });
          return { id: latest, dataRoot };
        }
        if (!replacement) {
          await rm(repairPath, { force: true });
          continue;
        }
        if (latest === undefined) {continue;}
        await rename(repairLink, idPath);
        await rm(repairPath, { force: true });
        return { id: replacement, dataRoot };
      } catch (error) {if (!isMissingFile(error)) {throw error;}}
      finally {await rm(repairLink, { force: true });}
    }
  } finally {await rm(tempPath, { force: true });}
}

async function readEngineId(path: string): Promise<string | null | undefined> {
  try {
    const id = (await readFile(path, 'utf8')).trim();
    // Earlier versions used 64 digits.
    return /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(id) ? id : null;
  } catch (error) {
    if (isMissingFile(error)) {return undefined;}
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}
