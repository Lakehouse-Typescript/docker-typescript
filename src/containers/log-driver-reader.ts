import { type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { MAX_LOG_ENTRY } from './log-format.js';
import { type LogChunk } from './log-storage.js';
import { logTimeFromNanoseconds, parseLogTime } from './log-time.js';
import { type ContainerLogStream } from './log-writer.js';

type LogDriver = 'json-file' | 'local';
type JsonLogTime = { text: string; value: number | undefined };
/** A log file and how far it has been read. A compressed one is only read as a whole. */
export type DriverLogFile = { readonly format: LogDriver; readonly handle: FileHandle; readonly compressed: boolean; position: number; limit: number; records?: number };

const MAX_RECORD = 64 * 1024 * 1024;

const READ_SIZE = 64 * 1024;

/** Reads the records of a log file from its position up to a limit, in batches, and moves the position on. */
export async function* readDriverLog(file: DriverLogFile, streams: readonly ContainerLogStream[], limit: number): AsyncGenerator<LogChunk[], void, void> {
  if (file.position >= limit) {return;}
  const decode = recordDecoder(file.format, streams);
  if (file.compressed) {
    for await (const bytes of unzip(file.handle)) {yield decode(bytes).chunks;}
    file.position = limit;
    return;
  }
  for await (const bytes of readPieces(file.handle, file.position, limit)) {
    const { chunks, length } = decode(bytes);
    file.position += length;
    yield chunks;
  }
}

async function* readPieces(handle: FileHandle, start = 0, limit = Infinity): AsyncGenerator<Buffer, void, void> {
  for (let offset = start; offset < limit;) {
    const buffer = Buffer.allocUnsafe(Math.min(READ_SIZE, limit - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) {return;}
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function* unzip(handle: FileHandle): AsyncGenerator<Buffer, void, void> {
  // A stream of the handle itself would close it.
  const source = Readable.from(readPieces(handle));
  const content = createGunzip({ chunkSize: READ_SIZE });
  source.once('error', (error) => content.destroy(error));
  try {for await (const bytes of source.pipe(content)) {yield bytes as Buffer;}}
  finally {
    source.destroy();
    content.destroy();
  }
}

/** Counts records without decoding them. */
async function countRecords(file: DriverLogFile): Promise<number> {
  let records = 0;
  // Of a frame: how much of its length has been read, and how much of the rest is to come.
  let digits = 0, length = 0, remaining = 0;
  for await (const bytes of unzip(file.handle)) {
    if (file.format === 'json-file') {
      for (let index = bytes.indexOf(0x0a); index >= 0; index = bytes.indexOf(0x0a, index + 1)) {records++;}
      continue;
    }
    for (let offset = 0; offset < bytes.length;) {
      if (remaining) {
        const skipped = Math.min(remaining, bytes.length - offset);
        offset += skipped;
        remaining -= skipped;
        continue;
      }
      length = length * 256 + bytes[offset++]!;
      if (++digits === 4) {
        records++;
        remaining = length + 4;
        digits = length = 0;
      }
    }
  }
  return records;
}

/** Decodes the records that are complete with each piece of a log file, and tells how long they are. */
function recordDecoder(driver: LogDriver, streams: readonly ContainerLogStream[]) {
  const parts: Buffer[] = [];
  const jsonTime: JsonLogTime = { text: '', value: undefined };
  let pending = 0;
  let size = 0;
  return (bytes: Buffer): Readonly<{ chunks: LogChunk[]; length: number }> => {
    const chunks: LogChunk[] = [];
    let offset = 0;
    // A completed record also consumes the bytes held back from previous reads.
    const carried = pending;
    while (offset < bytes.length) {
      let end: number;
      if (driver === 'json-file') {
        const newline = bytes.indexOf(0x0a, offset);
        if (newline < 0) {break;}
        end = newline + 1;
      } else {
        if (!pending && bytes.length - offset >= 4) {size = bytes.readUInt32BE(offset);}
        else if (pending < 4) {
          // The four length bytes can themselves span several reads.
          if (!pending) {size = 0;}
          for (let i = 0; i < Math.min(4 - pending, bytes.length - offset); i++) {size = size * 256 + bytes[offset + i]!;}
          if (pending + bytes.length - offset < 4) {break;}
        }
        if (size > MAX_RECORD) {throw new Error('Invalid local log record size');}
        end = offset + size + 8 - pending;
        if (end > bytes.length) {break;}
      }
      let record = bytes, start = offset, stop = end;
      if (pending) {
        parts.push(bytes.subarray(offset, end));
        record = Buffer.concat(parts, pending + end - offset);
        parts.length = pending = 0;
        start = 0;
        stop = record.length;
      }
      if (driver === 'local' && record.readUInt32BE(stop - 4) !== size) {throw new Error('Invalid local log record boundary');}
      const entry = driver === 'json-file' ? decodeJson(record.subarray(start, stop - 1), streams, jsonTime)
        : decodeLocal(record.subarray(start + 4, stop - 4), streams);
      if (entry) {chunks.push(entry);}
      offset = end;
    }
    if (offset < bytes.length) {
      parts.push(bytes.subarray(offset));
      pending += bytes.length - offset;
    }
    return { chunks, length: offset ? carried + offset : 0 };
  };
}

/**
 * Finds the last records of a log file without reading what is before them. A compressed file is only read as a whole.
 * The result is undefined if the end of the file is not the end of a record.
 */
export async function findLastRecords(file: DriverLogFile, count: number): Promise<Readonly<{ start: number; found: number }> | undefined> {
  if (file.compressed) {
    file.records ??= await countRecords(file);
    return { start: 0, found: file.records };
  }
  return (file.format === 'json-file' ? findLastLines : findLastFrames)(file.handle, file.limit, count);
}

/**
 * Finds where the last complete record of a log file ends. What follows was cut off, because the disk was full or the
 * daemon was stopped. A record has to start at `start`.
 */
export async function findLogFileEnd(handle: FileHandle, driver: LogDriver, start = 0): Promise<number> {
  const { size } = await handle.stat();
  if (driver === 'json-file') {return (await findLastLines(handle, size, 0)).start;}

  // A partial payload can itself end in matching length words. Walk from a known
  // boundary and commit each frame independently, without decoding its payload.
  let base = start;
  let bytes: Buffer = Buffer.alloc(0);
  const refill = async (position: number): Promise<void> => {
    base = position;
    bytes = await readExactly(handle, position, Math.min(READ_SIZE, size - position));
  };
  let offset = start;
  while (offset + 8 <= size) {
    if (offset + 4 > base + bytes.length) {await refill(offset);}
    const length = bytes.readUInt32BE(offset - base);
    const end = offset + length + 8;
    if (!length || length > MAX_RECORD || end > size) {break;}
    if (end > base + bytes.length) {await refill(end - 4);}
    if (bytes.readUInt32BE(end - 4 - base) !== length) {break;}
    offset = end;
  }
  // Only a single damaged final record can be discarded. A valid later
  // record means this is internal corruption, even if the very end is torn too.
  const remaining = size - offset;
  if (remaining > MAX_RECORD + 8 || (remaining > 8 && hasLaterLocalRecord(await readExactly(handle, offset, remaining)))) {
    throw new Error('Invalid local log record at offset ' + offset + ', refusing to truncate subsequent data');
  }
  return offset;
}

function hasLaterLocalRecord(bytes: Buffer): boolean {
  for (let start = 1; start + 8 < bytes.length; start++) {
    const length = bytes.readUInt32BE(start);
    const trailer = start + 4 + length;
    if (length && trailer + 4 <= bytes.length && bytes.readUInt32BE(trailer) === length
      && decodeLocal(bytes.subarray(start + 4, trailer))) {return true;}
  }
  return false;
}

async function findLastLines(handle: FileHandle, size: number, count: number): Promise<Readonly<{ start: number; found: number }>> {
  let found = 0;
  for (let end = size; end > 0;) {
    const begin = Math.max(0, end - READ_SIZE);
    const bytes = await readExactly(handle, begin, end - begin);
    for (let index = bytes.lastIndexOf(0x0a); index >= 0; index = index ? bytes.lastIndexOf(0x0a, index - 1) : -1) {
      if (found === count) {return { start: begin + index + 1, found };}
      found++;
    }
    end = begin;
  }
  return { start: 0, found };
}

/** The size of a frame is also at its end. */
async function findLastFrames(handle: FileHandle, size: number, count: number): Promise<Readonly<{ start: number; found: number }> | undefined> {
  let begin = size;
  let bytes: Buffer = Buffer.alloc(0);
  const sizeAt = async (position: number): Promise<number> => {
    if (position < begin) {
      const end = position + 4;
      begin = Math.max(0, end - READ_SIZE);
      bytes = await readExactly(handle, begin, end - begin);
    }
    return bytes.readUInt32BE(position - begin);
  };
  let start = size;
  let found = 0;
  // The last frame is looked at in any case, because it may not be complete.
  for (let end = size; end > 0 && found < Math.max(1, count); found++) {
    if (end < 8) {return undefined;}
    const length = await sizeAt(end - 4);
    if (!length || length > MAX_RECORD) {return undefined;}
    end -= length + 8;
    if (end < 0 || await sizeAt(end) !== length) {return undefined;}
    if (found < count) {start = end;}
  }
  return { start, found: Math.min(found, count) };
}

async function readExactly(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) {throw new Error('The log file became shorter');}
    offset += bytesRead;
  }
  return buffer;
}

/** Tells how the content of a record belongs to a line. The writer splits long lines into full entries. */
function logChunk(stream: ContainerLogStream, content: Buffer, time: number | undefined, continues: boolean): LogChunk {
  const ends = content.length < MAX_LOG_ENTRY && content.at(-1) !== 0x0a;
  return { stream, content, continues, ...(time !== undefined ? { time } : {}), ...(ends ? { ends } : {}) };
}

function decodeJson(bytes: Buffer, streams: readonly ContainerLogStream[], time: JsonLogTime): LogChunk | undefined {
  try {
    const value = JSON.parse(bytes.toString('utf8')) as { stream?: unknown; log?: unknown; time?: unknown; logBytes?: unknown; continues?: unknown };
    if ((value.stream !== 'stdout' && value.stream !== 'stderr') || typeof value.log !== 'string' || typeof value.time !== 'string') {return undefined;}
    const stream = value.stream === 'stdout' ? 1 : 2;
    if (!streams.includes(stream)) {return undefined;}
    // A write batch uses the same timestamp for every line.
    if (time.text !== value.time) {
      time.text = value.time;
      time.value = parseLogTime(value.time);
    }
    return logChunk(stream, typeof value.logBytes === 'string' ? Buffer.from(value.logBytes, 'base64') : Buffer.from(value.log),
      time.value, value.continues === true);
  } catch {return undefined;}
}

/** Reads the fields of a protobuf message, or undefined if it has a type of field that a log does not have. */
function decodeFields(bytes: Buffer): (bigint | Buffer | undefined)[] | undefined {
  const fields: (bigint | Buffer | undefined)[] = [];
  let offset = 0;
  const readVarint = (): bigint => {
    // Seven groups of seven bits fit losslessly in a number. Only combine
    // the two halves as bigints for large values such as nanosecond times.
    let low = 0;
    for (let scale = 1; scale < 2 ** 49 && offset < bytes.length; scale *= 128) {
      const byte = bytes[offset++]!;
      low += (byte & 127) * scale;
      if (!(byte & 128)) {return BigInt(low);}
    }
    let high = 0;
    for (let shift = 0; shift < 21 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++]!;
      high |= (byte & 127) << shift;
      if (!(byte & 128)) {return (BigInt(high) << 49n) | BigInt(low);}
    }
    throw new Error('Invalid local log record');
  };
  const readNumber = (): number => bytes[offset]! < 128 ? bytes[offset++]! : Number(readVarint());
  while (offset < bytes.length) {
    const tag = readNumber();
    const field = tag >>> 3;
    const wire = tag & 7;
    // The log and its partial metadata use fields 1 through 5. Skip
    // attributes and unknown fields without allocating views of their data.
    if (wire === 0) {
      const value = readVarint();
      if (field <= 5) {fields[field] = value;}
    } else if (wire === 2) {
      const size = readNumber();
      if (!Number.isSafeInteger(size) || offset + size > bytes.length) {return undefined;}
      if (field <= 5) {fields[field] = bytes.subarray(offset, offset + size);}
      offset += size;
    } else {return undefined;}
  }
  return fields;
}

const STDOUT = Buffer.from('stdout');
const STDERR = Buffer.from('stderr');

function decodeLocal(bytes: Buffer, streams?: readonly ContainerLogStream[]): LogChunk | undefined {
  try {
    const fields = decodeFields(bytes);
    if (!fields) {return undefined;}
    const [, source, time, line, partial, metadata] = fields;
    if (!Buffer.isBuffer(source) || !Buffer.isBuffer(line)) {return undefined;}
    let stream: ContainerLogStream;
    if (source.equals(STDOUT)) {stream = 1;}
    else if (source.equals(STDERR)) {stream = 2;}
    else {return undefined;}
    if (streams && !streams.includes(stream)) {return undefined;}
    const part = Buffer.isBuffer(metadata) ? decodeFields(metadata) : undefined;
    const newline = !partial || part?.[1] === 1n;
    const content = Buffer.allocUnsafe(line.length + Number(newline));
    line.copy(content);
    if (newline) {content[line.length] = 0x0a;}
    return logChunk(stream, content, typeof time === 'bigint' ? logTimeFromNanoseconds(time) : undefined, Number(part?.[3] ?? 0) > 1);
  } catch {return undefined;}
}
