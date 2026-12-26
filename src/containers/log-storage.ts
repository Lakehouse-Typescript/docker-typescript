import { open, readFile, readdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { readLogFormat, readLogIndex, type ContainerLogIndex } from './log-index.js';
import { findLastRecords, readDriverLog, type DriverLogFile } from './log-driver-reader.js';
import { driverLogPath } from './log-format.js';
import { type ContainerLogStream } from './log-writer.js';

const unzip = promisify(gunzip);
export type LogPaths = Readonly<{ stdoutPath: string; stderrPath: string }>;
export type LogSegment = LogPaths & Readonly<{ id: number }>;
export type LogChunk = Readonly<{
  stream: ContainerLogStream; time?: number; content: Buffer;
  /** False starts a new driver line. Legacy byte streams have no such marker. */
  continues?: boolean;
  /** The record is the end of a line, although it does not end with a newline. The container stopped there. */
  ends?: boolean;
}>;

export function containerLogEventsPath(stdoutPath: string): string {
  return join(dirname(stdoutPath), 'log-events.jsonl');
}

/** A file in the format of a log driver. It is open, so it can be read even after a rotation has removed it. */
type StoredFile = DriverLogFile & { readonly id: number; readTo?: number };
/** The files of a container from an old version: one for each stream and an index with times. */
type IndexedFile = { readonly id: number; readonly format?: undefined; readonly segment: LogSegment; position: number; limit: number; readTo?: number;
  offsets?: Map<ContainerLogStream, number> };
type LogFile = StoredFile | IndexedFile;

/** How many files a follower that is slow to read may keep from being removed. */
const MAX_WAITING_FILES = 16;

const followers = new Map<string, Set<LogFiles>>();

/** Lets everyone who follows a log open the files that are about to be removed. */
export async function announceLogRemoval(path: string): Promise<void> {
  await Promise.all([...followers.get(path) ?? []].map((log) => log.update(MAX_WAITING_FILES).catch(() => undefined)));
}

/** The files of a log. They stay open, so that a rotation cannot take one away before it is read. */
export class LogFiles {
  private files: LogFile[] = [];
  private newest = -1;
  /** Files are opened and closed one step after the other. */
  private changed: Promise<void> = Promise.resolve();

  private constructor(private readonly paths: LogPaths) {}

  /** Opens what a log has now. A follower can go on with what comes later. */
  static async open(paths: LogPaths, follow = false): Promise<LogFiles> {
    const log = new LogFiles(paths);
    if (follow) {followers.set(paths.stdoutPath, (followers.get(paths.stdoutPath) ?? new Set()).add(log));}
    try {await log.update();}
    catch (error) {
      await log.close();
      throw error;
    }
    return log;
  }

  /** Lets the next `batches` go up to what the log has now. */
  update(maximum = Infinity): Promise<void> {return this.change(() => this.openNew(maximum));}

  private change(step: () => Promise<void>): Promise<void> {
    const changed = this.changed.then(step);
    this.changed = changed.catch(() => undefined);
    return changed;
  }

  private async openNew(maximum: number): Promise<void> {
    const added: LogFile[] = [];
    try {
      for (const segment of await listLogSegments(this.paths)) {
        if (segment.id <= this.newest || this.files.length + added.length >= maximum) {continue;}
        const file = await openLogFile(segment);
        if (file) {added.push(file);}
      }
      const files = [...this.files, ...added];
      const sizes = await Promise.all(files.map(logFileSize));
      for (const [index, file] of files.entries()) {file.limit = sizes[index]!;}
      this.files = files;
      this.newest = files.at(-1)?.id ?? -1;
    } catch (error) {
      await Promise.all(added.map(closeLogFile));
      throw error;
    }
  }

  /** Reads on from where the last call stopped to where the log ended at the last update. */
  async* batches(streams: readonly ContainerLogStream[]): AsyncGenerator<readonly LogChunk[], void, void> {
    for (const file of [...this.files]) {
      const { limit } = file;
      if (file.format) {
        for await (const chunks of readDriverLog(file, streams, limit)) {if (chunks.length) {yield chunks;}}
      } else {
        const chunks = await readIndexedFile(file, streams, limit);
        if (chunks.length) {yield chunks;}
      }
      file.readTo = limit;
    }
  }

  /**
   * Makes `batches` start with the last records, and tells whether there are others before them. If that is not possible,
   * `batches` starts at the beginning.
   */
  async startAtTail(records: number): Promise<boolean> {
    let wanted = records;
    let earlier = false;
    for (const file of [...this.files].reverse()) {
      if (file !== this.files.at(-1) && wanted <= 0) {
        file.position = file.limit;
        earlier = true;
        continue;
      }
      let tail = file.format && await findLastRecords(file, wanted);
      if (!tail && file.format === 'local') {
        // Perhaps the last record was just being written.
        await this.update();
        tail = await findLastRecords(file, wanted);
      }
      if (!tail) {
        this.rewind();
        return false;
      }
      file.position = tail.start;
      wanted -= tail.found;
      earlier = tail.start > 0;
    }
    return earlier;
  }

  private rewind(positions?: ReadonlyMap<LogFile, number>): void {
    for (const file of this.files) {
      file.position = positions?.get(file) ?? 0;
      delete file.readTo;
      if (!file.format) {delete file.offsets;}
    }
  }

  /** Replay the same tail even if rotation has added files during the first pass. */
  savePosition(): () => void {
    const positions = new Map(this.files.map((file) => [file, file.position]));
    return () => this.rewind(positions);
  }

  /** Closes the files that have been read and that get nothing more. */
  closeFinished(): Promise<void> {
    return this.change(async () => {
      const finished = this.files.filter((file) => file.id !== this.newest && file.readTo === file.limit);
      this.files = this.files.filter((file) => !finished.includes(file));
      await Promise.all(finished.map(closeLogFile));
    });
  }

  async close(): Promise<void> {
    const following = followers.get(this.paths.stdoutPath);
    if (following?.delete(this) && !following.size) {followers.delete(this.paths.stdoutPath);}
    await this.change(async () => {
      const { files } = this;
      this.files = [];
      await Promise.all(files.map(closeLogFile));
    });
  }
}

const fileSize = (path: string): Promise<number | undefined> => stat(path).then((info) => info.size, (error: unknown) => {
  if (!isMissingLogFile(error)) {throw error;}
  return undefined;
});

const openExisting = (path: string): Promise<FileHandle | undefined> => open(path, 'r').catch((error: unknown) => {
  if (!isMissingLogFile(error)) {throw error;}
  return undefined;
});

/** Opens a file of a log. The result is undefined if it has nothing yet, or if it has just been removed. */
async function openLogFile(segment: LogSegment): Promise<LogFile | undefined> {
  const { id, stdoutPath, stderrPath } = segment;
  const index = containerLogEventsPath(stdoutPath);
  const sizes = await Promise.all([index, stdoutPath, stderrPath, stdoutPath + '.gz', stderrPath + '.gz'].map(fileSize));
  const format = await readLogFormat(index);
  if (!format) {return sizes.some(Boolean) ? { id, segment, position: 0, limit: 0 } : undefined;}
  const path = driverLogPath(segment, format);
  const plain = await openExisting(path);
  const handle = plain ?? await openExisting(path + '.gz');
  return handle && { id, format, handle, compressed: !plain, position: 0, limit: 0 };
}

async function logFileSize(file: LogFile): Promise<number> {
  return file.format ? (await file.handle.stat()).size : await fileSize(containerLogEventsPath(file.segment.stdoutPath)) ?? 0;
}

async function closeLogFile(file: LogFile): Promise<void> {
  if (file.format) {await file.handle.close();}
}

async function readIndexedFile(file: IndexedFile, streams: readonly ContainerLogStream[], limit: number): Promise<readonly LogChunk[]> {
  if (file.position >= limit && file.readTo !== undefined && !file.offsets) {return [];}
  const index = await readLogIndex(containerLogEventsPath(file.segment.stdoutPath), file.position, limit);
  const first = file.readTo === undefined;
  if (!first && !index.cursor) {return readLegacyChanges(file.segment, streams, file.offsets!);}
  file.position = index.cursor;
  const chunks = first || index.events.length ? await readSegmentChunks(file.segment, index, streams, first) : [];
  // Older containers can have stream files without an index.
  if (index.cursor) {delete file.offsets;} else {file.offsets = await legacyOffsets(file.segment);}
  return chunks;
}

async function legacyOffsets(paths: LogPaths): Promise<Map<ContainerLogStream, number>> {
  const [stdout, stderr] = await Promise.all([fileSize(paths.stdoutPath), fileSize(paths.stderrPath)]);
  return new Map([[1, stdout ?? 0], [2, stderr ?? 0]]);
}

async function readLegacyChanges(paths: LogPaths, streams: readonly ContainerLogStream[],
  offsets: Map<ContainerLogStream, number>): Promise<LogChunk[]> {
  const chunks: LogChunk[] = [];
  for (const stream of streams) {
    const path = stream === 1 ? paths.stdoutPath : paths.stderrPath;
    const start = offsets.get(stream) ?? 0;
    const handle = await openExisting(path);
    if (!handle) {continue;}
    try {
      const end = (await handle.stat()).size;
      if (end > start) {
        const bytes = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
        if (bytesRead) {chunks.push({ stream, content: bytes.subarray(0, bytesRead) });}
        offsets.set(stream, start + bytesRead);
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
          if (content.length) {chunks.push({ stream, content });}
        }
      }
    }
    for (const event of index.events) {
      const reader = readers.get(event.stream);
      if (!reader) {continue;}
      const content = await reader.read(event.offset, event.offset + event.length);
      if (content.length) {chunks.push({ stream: event.stream, time: event.time, content });}
    }
    return chunks;
  } finally {await Promise.all([...readers.values()].map((reader) => reader.close()));}
}

export function isMissingLogFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
