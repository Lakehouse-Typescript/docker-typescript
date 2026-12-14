import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export type EngineState = Readonly<{
  id: string;
  dataRoot: string;
}>;

export async function openEngineState(dataRoot: string): Promise<EngineState> {
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const idPath = join(dataRoot, 'engine-id');

  try {
    const id = (await readFile(idPath, 'utf8')).trim();
    if (/^[a-f0-9]{64}$/.test(id)) {
      return { id, dataRoot };
    }
    await rm(idPath, { force: true });
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
  }

  const id = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const tempPath = join(dataRoot, '.engine-id-' + randomUUID());
  const file = await open(tempPath, 'wx', 0o600);
  try {
    await file.writeFile(id + '\n', 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }

  try {
    await rename(tempPath, idPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    if (!isAlreadyExists(error)) {
      throw error;
    }
  }

  const savedId = (await readFile(idPath, 'utf8')).trim();
  return { id: savedId, dataRoot };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}
