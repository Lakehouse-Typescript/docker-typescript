import { posix } from 'node:path';

export type FileOwner = Readonly<{ uid: number; gid: number }>;
export type TarEntry = Readonly<{
  path: string;
  type: string;
  link: string;
  owner: FileOwner;
  /** Whether the entry has extended attributes. */
  attributes?: true;
}>;

// Read tar records without buffering file contents. PAX records are bounded separately.
export class TarReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private chunk = Buffer.alloc(0);
  private offset = 0;

  constructor(source: AsyncIterable<Buffer>) {this.iterator = source[Symbol.asyncIterator]();}

  async *take(size: number): AsyncGenerator<Buffer> {
    while (size > 0) {
      if (this.offset === this.chunk.length) {
        const next = await this.iterator.next();
        if (next.done) {throw new Error('Truncated tar archive');}
        this.chunk = Buffer.from(next.value);
        this.offset = 0;
        if (!this.chunk.length) {continue;}
      }
      const count = Math.min(size, this.chunk.length - this.offset);
      yield this.chunk.subarray(this.offset, this.offset + count);
      this.offset += count;
      size -= count;
    }
  }

  async buffer(size: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.take(size)) {chunks.push(chunk);}
    return Buffer.concat(chunks, size);
  }

  async header(): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    try {for await (const chunk of this.take(512)) {chunks.push(chunk);}}
    catch (error) {
      if (!chunks.length && error instanceof Error && error.message === 'Truncated tar archive') {return undefined;}
      throw error;
    }
    return Buffer.concat(chunks, 512);
  }

  async *remaining(): AsyncGenerator<Buffer> {
    if (this.offset < this.chunk.length) {yield this.chunk.subarray(this.offset); this.offset = this.chunk.length;}
    for (;;) {
      const next = await this.iterator.next();
      if (next.done) {return;}
      yield Buffer.from(next.value);
    }
  }

  async drain(): Promise<void> {while (!(await this.iterator.next()).done) { /* consume archive padding */ }}
}

export function stringField(header: Buffer, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

export function numberField(header: Buffer, start: number, length: number): number {
  const field = header.subarray(start, start + length);
  let value: number;
  if (field[0]! & 0x80) {
    let number = BigInt(field[0]! & 0x7f);
    for (const byte of field.subarray(1)) {number = (number << 8n) | BigInt(byte);}
    value = Number(number);
  } else {
    const text = stringField(header, start, length).trim();
    value = text ? Number.parseInt(text, 8) : 0;
  }
  if (!Number.isSafeInteger(value) || value < 0) {throw new Error('Invalid tar number');}
  return value;
}

export function setNumber(header: Buffer, start: number, length: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xfffffffe) {throw new Error('Invalid file owner');}
  header.fill(0, start, start + length);
  const octal = value.toString(8);
  if (octal.length < length) {header.write(octal.padStart(length - 1, '0'), start, 'ascii'); return;}
  let number = BigInt(value);
  for (let index = start + length - 1; index >= start; index--) {
    header[index] = Number(number & 255n);
    number >>= 8n;
  }
  header[start] = header[start]! | 0x80;
}

export function checksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
}

export function parsePax(data: Buffer): Map<string, string> {
  const fields = new Map<string, string>();
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(0x20, offset);
    const size = space < 0 ? NaN : Number(data.subarray(offset, space).toString('ascii'));
    if (!Number.isSafeInteger(size) || size <= space - offset + 1 || offset + size > data.length || data[offset + size - 1] !== 10) {
      throw new Error('Invalid PAX record');
    }
    const record = data.subarray(space + 1, offset + size - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals < 1) {throw new Error('Invalid PAX field');}
    fields.set(record.slice(0, equals), record.slice(equals + 1));
    offset += size;
  }
  return fields;
}

export function encodePax(fields: Map<string, string>): Buffer {
  return Buffer.concat([...fields].map(([key, value]) => {
    const body = Buffer.from(' ' + key + '=' + value + '\n');
    let size = body.length + 1;
    while (String(size).length + body.length !== size) {size = String(size).length + body.length;}
    return Buffer.concat([Buffer.from(String(size)), body]);
  }));
}

function updatePax(data: Buffer, owner: FileOwner): Buffer {
  const records: Buffer[] = [];
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(0x20, offset);
    const size = Number(data.subarray(offset, space).toString('ascii'));
    const record = data.subarray(offset, offset + size);
    const key = record.subarray(space - offset + 1).toString('utf8').split('=', 1)[0];
    if (key === 'uid' || key === 'gid') {records.push(encodePax(new Map([[key, String(owner[key])]])));}
    else {records.push(record);}
    offset += size;
  }
  return Buffer.concat(records);
}

/** Names an entry below the directory that the archive is for. As in tar, a leading slash says nothing. */
export function tarPath(path: string): string {
  if (path.includes('\0') || path.split('/').includes('..')) {throw new Error('invalid entry name ' + JSON.stringify(path));}
  const normalized = posix.normalize(path).replace(/^\/+|\/$/g, '');
  return normalized === '.' ? '' : normalized;
}

// The callback may return an owner to write into the archive. Other metadata is preserved. Without `finish`, another
// archive can follow.
export async function* tarMetadata(source: AsyncIterable<Buffer>, visit: (entry: TarEntry) => FileOwner | void,
  concatenated = true, finish = true): AsyncGenerator<Buffer> {
  const reader = new TarReader(source);
  let local = new Map<string, string>();
  const global = new Map<string, string>();
  let longPath: string | undefined;
  let longLink: string | undefined;
  let pending: { header: Buffer; data: Buffer; owner?: FileOwner } | undefined;
  let ended = false;
  while (true) {
    const header = await reader.header();
    if (!header) {
      if (pending || (concatenated && !ended)) {throw new Error('Truncated tar archive');}
      if (!concatenated && finish) {yield Buffer.alloc(1024);}
      return;
    }
    if (header.every((byte) => byte === 0)) {
      if (pending) {throw new Error('Orphaned PAX header');}
      if (!concatenated) {
        await reader.drain();
        if (finish) {yield Buffer.alloc(1024);}
        return;
      }
      ended = true;
      yield header;
      continue;
    }
    if (ended) {global.clear(); ended = false;}
    const type = String.fromCharCode(header[156] || 48);
    const size = numberField(header, 124, 12);
    const padding = (512 - size % 512) % 512;
    if (['x', 'g', 'L', 'K'].includes(type)) {
      if (size > 16 * 1024 * 1024) {throw new Error('Tar metadata is too large');}
      const data = await reader.buffer(size);
      await reader.buffer(padding);
      if (type === 'x') {
        if (pending) {throw new Error('Repeated PAX header');}
        local = parsePax(data);
        pending = { header, data };
      } else {
        if (pending) {throw new Error('Unexpected tar metadata');}
        if (type === 'g') {for (const [key, value] of parsePax(data)) {global.set(key, value);}}
        if (type === 'L') {longPath = data.toString('utf8').replace(/\0.*$/s, '');}
        if (type === 'K') {longLink = data.toString('utf8').replace(/\0.*$/s, '');}
        yield header;
        yield data;
        if (padding) {yield Buffer.alloc(padding);}
      }
      continue;
    }
    const field = (key: string): string | undefined => local.get(key) ?? global.get(key);
    const prefix = header.subarray(257, 263).equals(Buffer.from('ustar\0')) ? stringField(header, 345, 155) : '';
    const name = stringField(header, 0, 100);
    const path = tarPath(field('path') ?? longPath ?? (prefix ? prefix + '/' + name : name));
    const link = field('linkpath') ?? longLink ?? stringField(header, 157, 100);
    const readId = (key: 'uid' | 'gid', offset: number): number => {
      const value = field(key);
      const id = value === undefined ? numberField(header, offset, 8) : Number(value);
      if (!Number.isSafeInteger(id) || id < 0 || id > 0xfffffffe) {throw new Error('Invalid tar owner');}
      return id;
    };
    const attributes = [...local.keys()].some((key) => key.startsWith('SCHILY.xattr.') || key.startsWith('LIBARCHIVE.xattr.'));
    const owner = visit({ path, type, link, owner: { uid: readId('uid', 108), gid: readId('gid', 116) }, ...(attributes ? { attributes } : {}) });
    if (owner) {
      setNumber(header, 108, 8, owner.uid);
      setNumber(header, 116, 8, owner.gid);
      header.fill(0, 265, 329);
      if (pending) {
        pending.owner = owner;
      }
      checksum(header);
    }
    if (pending) {
      const data = pending.owner ? updatePax(pending.data, pending.owner) : pending.data;
      setNumber(pending.header, 124, 12, data.length);
      checksum(pending.header);
      yield pending.header;
      yield data;
      if (data.length % 512) {yield Buffer.alloc(512 - data.length % 512);}
    }
    yield header;
    // PAX size overrides the ordinary header for large entries.
    const actualSize = field('size') === undefined ? size : Number(field('size'));
    if (!Number.isSafeInteger(actualSize) || actualSize < 0) {throw new Error('Invalid tar size');}
    for await (const chunk of reader.take(actualSize + (512 - actualSize % 512) % 512)) {yield chunk;}
    local = new Map();
    pending = undefined;
    longPath = undefined;
    longLink = undefined;
  }
}
