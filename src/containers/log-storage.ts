import { open, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { readLogFormat, readLogIndex, type ContainerLogIndex } from './log-index.js';
import { readDriverLog } from './log-driver-reader.js';
import { type ContainerLogStream } from './log-writer.js';

const unzip = promisify(gunzip);
export type LogPaths = Readonly<{ stdoutPath: string; stderrPath: string }>;
export type LogSegment = LogPaths & Readonly<{ id: number }>;
export type LogChunk = Readonly<{ stream: ContainerLogStream; time?: number; sequence: number; content: Buffer }>;

export function containerLogEventsPath(stdoutPath: string): string {
  return join(dirname(stdoutPath), 'log-events.jsonl');
}

export async function logCursors(paths: LogPaths): Promise<Map<number, number>> {
  const cursors = new Map<number, number>();
  for (const segment of await listLogSegments(paths)) {
    const format = await readLogFormat(containerLogEventsPath(segment.stdoutPath));
    if (format) {
      cursors.set(segment.id, (await readDriverLog(segment, format, 0, [])).cursor);
      continue;
    }
    const cursor = (await readLogIndex(containerLogEventsPath(segment.stdoutPath))).cursor;
    cursors.set(segment.id, cursor);
    if (segment.id === 0 && cursor === 0) {await rememberLegacyOffsets(segment, cursors);}
  }
  return cursors;
}

export async function readLogBatch(
  paths: LogPaths, streams: readonly ContainerLogStream[], cursors?: Map<number, number>, includeLegacy = cursors === undefined,
): Promise<readonly LogChunk[]> {
  const chunks: LogChunk[] = [];
  const segments = await listLogSegments(paths);
  for (const segment of segments) {
    const format = await readLogFormat(containerLogEventsPath(segment.stdoutPath));
    if (format) {
      const result = await readDriverLog(segment, format, cursors?.get(segment.id) ?? 0, streams);
      for (const chunk of result.chunks) {chunks.push({ ...chunk, sequence: chunks.length });}
      cursors?.set(segment.id, result.cursor);
      continue;
    }
    const index = await readLogIndex(containerLogEventsPath(segment.stdoutPath), cursors?.get(segment.id) ?? 0);
    if (segment.id === 0 && index.cursor === 0 && cursors && !includeLegacy) {
      for (const chunk of await readLegacyChanges(segment, streams, cursors)) {
        chunks.push({ ...chunk, sequence: chunks.length });
      }
      cursors.set(segment.id, 0);
      continue;
    }
    const entries = !includeLegacy && !index.events.length ? [] : await readSegmentChunks(segment, index, streams, includeLegacy);
    for (const entry of entries) {chunks.push({ ...entry, sequence: chunks.length });}
    cursors?.set(segment.id, index.cursor);
    if (segment.id === 0 && index.cursor === 0 && cursors) {await rememberLegacyOffsets(segment, cursors);}
  }
  if (cursors) {
    const ids = new Set(segments.map((segment) => segment.id));
    for (const id of cursors.keys()) {if (id >= 0 && !ids.has(id)) {cursors.delete(id);}}
  }
  return chunks;
}

// Older containers can have stream files without a journal.
async function rememberLegacyOffsets(paths: LogPaths, cursors: Map<number, number>): Promise<void> {
  for (const stream of [1, 2] as const) {
    const path = stream === 1 ? paths.stdoutPath : paths.stderrPath;
    cursors.set(-stream, await stat(path).then((info) => info.size, (error: unknown) => {
      if (isMissingLogFile(error)) {return 0;} throw error;
    }));
  }
}

async function readLegacyChanges(paths: LogPaths, streams: readonly ContainerLogStream[], cursors: Map<number, number>): Promise<LogChunk[]> {
  const chunks: LogChunk[] = [];
  for (const stream of streams) {
    const path = stream === 1 ? paths.stdoutPath : paths.stderrPath;
    const start = cursors.get(-stream) ?? 0;
    const handle = await open(path, 'r').catch((error: unknown) => {
      if (isMissingLogFile(error)) {return undefined;} throw error;
    });
    if (!handle) {continue;}
    try {
      const end = (await handle.stat()).size;
      if (end > start) {
        const bytes = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
        if (bytesRead) {chunks.push({ stream, sequence: chunks.length, content: bytes.subarray(0, bytesRead) });}
        cursors.set(-stream, start + bytesRead);
      }
    } finally {await handle.close();}
  }
  return chunks;
}

export function logSegmentsDirectory(stdoutPath: string): string {
  return stdoutPath + '.segments';
}

export function logSegment(stdoutPath: string, id: number): LogSegment {
  const directory = join(logSegmentsDirectory(stdoutPath), String(id).padStart(16, '0'));
  return { id, stdoutPath: join(directory, 'stdout.log'), stderrPath: join(directory, 'stderr.log') };
}

export async function listLogSegments(paths: LogPaths): Promise<readonly LogSegment[]> {
  let entries;
  try {entries = await readdir(logSegmentsDirectory(paths.stdoutPath), { withFileTypes: true });}
  catch (error) {
    if (!isMissingLogFile(error)) {throw error;}
    return [{ ...paths, id: 0 }];
  }
  return entries.filter((entry) => entry.isDirectory() && /^\d{16}$/.test(entry.name))
    .map((entry) => logSegment(paths.stdoutPath, Number(entry.name))).sort((a, b) => a.id - b.id);
}

export async function readSegmentChunks(
  paths: LogPaths, index: ContainerLogIndex, streams: readonly ContainerLogStream[], includeLegacy = true,
): Promise<readonly LogChunk[]> {
  const readers = new Map<ContainerLogStream, { read: (start: number, end: number) => Promise<Buffer>; close: () => Promise<void>; size: number }>();
  try {
    for (const stream of streams) {
      const path = stream === 1 ? paths.stdoutPath : paths.stderrPath;
      try {
        const handle = await open(path, 'r');
        const size = (await handle.stat()).size;
        readers.set(stream, { size, close: () => handle.close(), read: async (start, end) => {
          const chunks: Buffer[] = [];
          const buffer = Buffer.allocUnsafe(32 * 1024);
          for (let offset = start; offset < end;) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
            if (!bytesRead) {break;}
            chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
            offset += bytesRead;
          }
          return Buffer.concat(chunks);
        } });
      } catch (error) {
        if (!isMissingLogFile(error)) {throw error;}
        // A rotated stream may have been compressed after the index was read.
        const compressed = await readFile(path + '.gz').catch((failure: unknown) => {
          if (isMissingLogFile(failure)) {return undefined;}
          throw failure;
        });
        if (compressed) {
          const bytes = await unzip(compressed);
          readers.set(stream, { size: bytes.length, close: async () => {}, read: async (start, end) => bytes.subarray(start, end) });
        }
      }
    }
    const chunks: LogChunk[] = [];
    if (includeLegacy) {
      for (const stream of streams) {
        const reader = readers.get(stream);
        if (!reader) {continue;}
        const first = index.events.find((event) => event.stream === stream);
        const end = index.base?.[stream === 1 ? 'stdout' : 'stderr'] ?? first?.offset ?? (index.events.length ? 0 : reader.size);
        if (end > 0) {
          const content = await reader.read(0, end);
          if (content.length) {chunks.push({ stream, sequence: chunks.length, content });}
        }
      }
    }
    for (const event of index.events) {
      const reader = readers.get(event.stream);
      if (!reader) {continue;}
      const content = await reader.read(event.offset, event.offset + event.length);
      if (content.length) {chunks.push({ stream: event.stream, time: event.time, sequence: chunks.length, content });}
    }
    return chunks;
  } finally {await Promise.all([...readers.values()].map((reader) => reader.close()));}
}

export function isMissingLogFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
