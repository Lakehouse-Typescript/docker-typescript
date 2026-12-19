import { createHash, type Hash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { checksum, numberField, parsePax, stringField, TarReader, tarPath } from './tar-metadata.js';

const CHUNK_SIZE = 4 * 1024 * 1024;
type TocEntry = {
  name: string; type: string; size?: number; modtime?: string; linkName?: string;
  mode?: number; uid?: number; gid?: number; userName?: string; groupName?: string;
  offset?: number; devMajor?: number; devMinor?: number; xattrs?: Record<string, string>;
  digest?: string; chunkOffset?: number; chunkSize?: number; chunkDigest?: string;
};

export type EStargzInfo = { diffId?: string; uncompressedSize?: number; tocDigest?: string };

function digest(hash: Hash): string {return 'sha256:' + hash.digest('hex');}
function hashBytes(bytes: Buffer): string {return digest(createHash('sha256').update(bytes));}

function tocHeader(size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write('stargz.index.json', 0, 'ascii');
  const octal = (value: number, offset: number, length: number) => {
    const field = value.toString(8).padStart(length - 1, '0');
    if (field.length >= length) {throw new Error('eStargz TOC is too large');}
    header.write(field, offset, 'ascii');
  };
  octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  octal(size, 124, 12); octal(0, 136, 12);
  header[156] = 48;
  header.write('ustar\0', 257, 'ascii'); header.write('00', 263, 'ascii');
  checksum(header);
  return header;
}

function footer(offset: number): Buffer {
  const extra = Buffer.from('SG\x16\0' + offset.toString(16).padStart(16, '0') + 'STARGZ', 'binary');
  return Buffer.concat([Buffer.from([31, 139, 8, 4, 0, 0, 0, 0, 0, 255, extra.length, 0]),
    extra, Buffer.from([1, 0, 0, 255, 255]), Buffer.alloc(8)]);
}

// Each file chunk starts at a gzip boundary, allowing range reads through the TOC.
export async function* encodeEStargz(source: AsyncIterable<Buffer>, info: EStargzInfo, level?: number): AsyncGenerator<Buffer> {
  const reader = new TarReader(source);
  const diff = createHash('sha256');
  const entries: TocEntry[] = [];
  let raw: Buffer[] = [], rawSize = 0, totalSize = 0, compressedSize = 0;
  let local = new Map<string, string>(), global = new Map<string, string>();
  let longPath: string | undefined, longLink: string | undefined;
  const add = (bytes: Buffer) => {
    if (!bytes.length) {return;}
    diff.update(bytes); totalSize += bytes.length; raw.push(bytes); rawSize += bytes.length;
  };
  const flush = (): Buffer | undefined => {
    if (!rawSize) {return undefined;}
    const bytes = gzipSync(Buffer.concat(raw, rawSize), level === undefined ? {} : { level });
    raw = []; rawSize = 0; compressedSize += bytes.length;
    return bytes;
  };
  for (;;) {
    const header = await reader.header();
    if (!header) {throw new Error('Truncated tar archive');}
    if (header.every((byte) => byte === 0)) {
      add(header);
      for await (const rest of reader.remaining()) {
        add(rest);
        if (rawSize >= CHUNK_SIZE) {const bytes = flush(); if (bytes) {yield bytes;}}
      }
      break;
    }
    const type = String.fromCharCode(header[156] || 48);
    const size = numberField(header, 124, 12);
    add(header);
    if (['x', 'g', 'L', 'K'].includes(type)) {
      if (size > 16 * 1024 * 1024) {throw new Error('Tar metadata is too large');}
      const data = await reader.buffer(size);
      add(data);
      const padding = await reader.buffer((512 - size % 512) % 512); add(padding);
      if (type === 'x') {local = parsePax(data);}
      if (type === 'g') {for (const [key, value] of parsePax(data)) {global.set(key, value);}}
      if (type === 'L') {longPath = data.toString('utf8').replace(/\0.*$/s, '');}
      if (type === 'K') {longLink = data.toString('utf8').replace(/\0.*$/s, '');}
      if (rawSize >= CHUNK_SIZE) {const bytes = flush(); if (bytes) {yield bytes;}}
      continue;
    }
    const field = (key: string) => local.get(key) ?? global.get(key);
    const prefix = header.subarray(257, 263).equals(Buffer.from('ustar\0')) ? stringField(header, 345, 155) : '';
    const name = field('path') ?? longPath ?? (prefix ? prefix + '/' : '') + stringField(header, 0, 100);
    if (tarPath(name) === 'stargz.index.json') {throw new Error('Existing eStargz TOC cannot be converted losslessly');}
    const link = field('linkpath') ?? longLink ?? stringField(header, 157, 100);
    const types: Record<string, string> = { '0': 'reg', '1': 'hardlink', '2': 'symlink', '3': 'char', '4': 'block', '5': 'dir', '6': 'fifo' };
    const kind = types[type];
    if (!kind) {throw new Error('Unsupported eStargz tar entry type ' + type);}
    const actualSize = field('size') === undefined ? size : Number(field('size'));
    if (!Number.isSafeInteger(actualSize) || actualSize < 0) {throw new Error('Invalid tar size');}
    const id = (key: string, offset: number) => {
      const value = field(key) === undefined ? numberField(header, offset, 8) : Number(field(key));
      if (!Number.isSafeInteger(value) || value < 0) {throw new Error('Invalid tar owner');}
      return value;
    };
    const entry: TocEntry = { name, type: kind, mode: numberField(header, 100, 8), uid: id('uid', 108), gid: id('gid', 116) };
    const userName = field('uname') ?? stringField(header, 265, 32);
    const groupName = field('gname') ?? stringField(header, 297, 32);
    if (userName) {entry.userName = userName;}
    if (groupName) {entry.groupName = groupName;}
    const mtime = field('mtime') === undefined ? numberField(header, 136, 12) : Number(field('mtime'));
    if (Number.isFinite(mtime) && mtime !== 0) {entry.modtime = new Date(mtime * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');}
    if (kind === 'hardlink' || kind === 'symlink') {entry.linkName = link;}
    if (kind === 'char' || kind === 'block') {
      entry.devMajor = numberField(header, 329, 8); entry.devMinor = numberField(header, 337, 8);
    }
    const xattrs: Record<string, string> = {};
    for (const [key, value] of new Map([...global, ...local])) {
      if (key.startsWith('SCHILY.xattr.')) {xattrs[key.slice(13)] = Buffer.from(value).toString('base64');}
    }
    if (Object.keys(xattrs).length) {entry.xattrs = xattrs;}
    if (kind === 'reg') {
      entry.size = actualSize;
      const fileHash = createHash('sha256');
      let written = 0;
      if (!actualSize) {entry.digest = hashBytes(Buffer.alloc(0)); entries.push(entry);}
      while (written < actualSize) {
        const prior = flush(); if (prior) {yield prior;}
        const count = Math.min(CHUNK_SIZE, actualSize - written);
        const chunk = await reader.buffer(count);
        const current: TocEntry = written === 0 ? entry : { name, type: 'chunk', chunkOffset: written };
        current.offset = compressedSize;
        if (actualSize - written > CHUNK_SIZE) {current.chunkSize = count;}
        current.chunkDigest = hashBytes(chunk);
        fileHash.update(chunk); add(chunk);
        entries.push(current);
        const member = flush(); if (member) {yield member;}
        written += count;
      }
      entry.digest = digest(fileHash);
    } else {
      entries.push(entry);
      if (actualSize) {for await (const bytes of reader.take(actualSize)) {add(bytes);}}
    }
    const padding = await reader.buffer((512 - actualSize % 512) % 512); add(padding);
    local = new Map(); longPath = undefined; longLink = undefined;
    if (rawSize >= CHUNK_SIZE) {const bytes = flush(); if (bytes) {yield bytes;}}
  }
  const beforeToc = flush(); if (beforeToc) {yield beforeToc;}
  const tocOffset = compressedSize;
  const toc = Buffer.from(JSON.stringify({ version: 1, entries }, null, '\t'));
  const tocTar = Buffer.concat([tocHeader(toc.length), toc, Buffer.alloc((512 - toc.length % 512) % 512 + 1024)]);
  add(tocTar);
  const tocMember = flush(); if (tocMember) {yield tocMember;}
  yield footer(tocOffset);
  info.diffId = digest(diff); info.uncompressedSize = totalSize; info.tocDigest = hashBytes(toc);
}
