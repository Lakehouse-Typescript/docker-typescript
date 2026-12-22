import { open, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { driverLogPath } from './log-format.js';
import { type LogChunk, type LogPaths } from './log-storage.js';
import { type ContainerLogStream } from './log-writer.js';

const unzip = promisify(gunzip);

export async function readDriverLog(paths: LogPaths, driver: 'json-file' | 'local', start: number,
  streams: readonly ContainerLogStream[]): Promise<Readonly<{ chunks: LogChunk[]; cursor: number }>> {
  const path = driverLogPath(paths, driver);
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {return undefined;} throw error;
  });
  let compressed: Buffer | undefined;
  if (!handle) {
    const bytes = await readFile(path + '.gz').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {return undefined;} throw error;
    });
    if (!bytes) {return { chunks: [], cursor: start };}
    compressed = await unzip(bytes);
  }
  const chunks: LogChunk[] = [];
  let cursor = start;
  let pending: Buffer = Buffer.alloc(0);
  const consume = (bytes: Buffer): void => {
    pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    let offset = 0;
    for (;;) {
      let end: number;
      let entry: Omit<LogChunk, 'sequence'> | undefined;
      if (driver === 'json-file') {
        const newline = pending.indexOf(0x0a, offset);
        if (newline < 0) {break;}
        end = newline + 1;
        if (streams.length) {entry = decodeJson(pending.subarray(offset, newline));}
      } else {
        if (pending.length - offset < 4) {break;}
        const size = pending.readUInt32BE(offset);
        if (size > 64 * 1024 * 1024) {throw new Error('Invalid local log record size');}
        end = offset + size + 8;
        if (end > pending.length) {break;}
        if (pending.readUInt32BE(end - 4) !== size) {throw new Error('Invalid local log record boundary');}
        if (streams.length) {entry = decodeLocal(pending.subarray(offset + 4, end - 4));}
      }
      if (entry && streams.includes(entry.stream)) {chunks.push({ ...entry, sequence: chunks.length });}
      cursor += end - offset;
      offset = end;
    }
    pending = pending.subarray(offset);
  };
  if (compressed) {consume(compressed.subarray(start));}
  if (handle) {
    try {
      const size = (await handle.stat()).size;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (let offset = start; offset < size;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!bytesRead) {break;}
        consume(Buffer.from(buffer.subarray(0, bytesRead)));
        offset += bytesRead;
      }
    } finally {await handle.close();}
  }
  return { chunks, cursor };
}

function decodeJson(bytes: Buffer): Omit<LogChunk, 'sequence'> | undefined {
  try {
    const value = JSON.parse(bytes.toString('utf8')) as { stream?: unknown; log?: unknown; time?: unknown; logBytes?: unknown };
    if ((value.stream !== 'stdout' && value.stream !== 'stderr') || typeof value.log !== 'string' || typeof value.time !== 'string') {return undefined;}
    const time = Date.parse(value.time);
    return { stream: value.stream === 'stdout' ? 1 : 2,
      content: typeof value.logBytes === 'string' ? Buffer.from(value.logBytes, 'base64') : Buffer.from(value.log),
      ...(Number.isFinite(time) ? { time } : {}) };
  } catch {return undefined;}
}

function decodeLocal(bytes: Buffer): Omit<LogChunk, 'sequence'> | undefined {
  let offset = 0, stream: ContainerLogStream | undefined, time: number | undefined, content: Buffer | undefined;
  let partial = false, last = false;
  const readVarint = (): bigint => {
    let result = 0n;
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++]!;
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) {return result;}
    }
    throw new Error('Invalid local log record');
  };
  try {
    while (offset < bytes.length) {
      const tag = Number(readVarint()), field = tag >>> 3, wire = tag & 7;
      if (wire === 0) {
        const value = readVarint();
        if (field === 2) {time = Number(value / 1_000_000n);}
        if (field === 4) {partial = value !== 0n;}
      } else if (wire === 2) {
        const size = Number(readVarint());
        if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length) {return undefined;}
        const value = bytes.subarray(offset, offset + size);
        offset += size;
        if (field === 1) {stream = value.toString() === 'stdout' ? 1 : value.toString() === 'stderr' ? 2 : undefined;}
        if (field === 3) {content = value;}
        if (field === 5) {last = value[0] === 0x08 && value[1] === 1;}
      } else {return undefined;}
    }
    if (!stream || !content) {return undefined;}
    return { stream, content: !partial || last ? Buffer.concat([content, Buffer.from('\n')]) : Buffer.from(content),
      ...(time !== undefined ? { time } : {}) };
  } catch {return undefined;}
}
