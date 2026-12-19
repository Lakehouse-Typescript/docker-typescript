import { open } from 'node:fs/promises';
import { type ContainerLogEvent } from './log-writer.js';

export type ContainerLogIndex = Readonly<{
  base?: Readonly<{ stdout: number; stderr: number }>;
  events: readonly ContainerLogEvent[];
  cursor: number;
}>;

export async function readLogIndex(path: string, start = 0): Promise<ContainerLogIndex> {
  let handle;
  try {handle = await open(path, 'r');}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return { events: [], cursor: start };}
    throw error;
  }
  let content: Buffer;
  try {
    const end = (await handle.stat()).size;
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(32 * 1024);
    let offset = start;
    while (offset < end) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (!bytesRead) {break;}
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      offset += bytesRead;
    }
    content = Buffer.concat(chunks);
  } finally {await handle.close();}
  const completeLength = content.lastIndexOf(0x0a) + 1;
  let base: Readonly<{ stdout: number; stderr: number }> | undefined;
  const events: ContainerLogEvent[] = [];
  for (const line of content.subarray(0, completeLength).toString('utf8').split('\n')) {
    if (!line) {continue;}
    let value: unknown;
    try {value = JSON.parse(line) as unknown;}
    catch {continue;}
    if (!value || typeof value !== 'object' || Array.isArray(value)) {continue;}
    const record = value as Record<string, unknown>;
    if (record.version === 1 && record.base && typeof record.base === 'object') {
      const { stdout, stderr } = record.base as Record<string, unknown>;
      if (Number.isSafeInteger(stdout) && Number(stdout) >= 0 && Number.isSafeInteger(stderr) && Number(stderr) >= 0) {
        base = { stdout: Number(stdout), stderr: Number(stderr) };
      }
      continue;
    }
    const { stream, time, offset, length } = record;
    if ((stream === 1 || stream === 2) && typeof time === 'number' && Number.isFinite(time)
      && Number.isSafeInteger(offset) && Number(offset) >= 0 && Number.isSafeInteger(length) && Number(length) > 0) {
      events.push({ stream, time, offset: Number(offset), length: Number(length) });
    }
  }
  return { ...(base ? { base } : {}), events, cursor: start + completeLength };
}
