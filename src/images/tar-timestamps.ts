import { checksum, encodePax, numberField, parsePax, setNumber, TarReader } from './tar-metadata.js';

function tarTime(header: Buffer): number {
  const field = header.subarray(136, 148);
  if (!(field[0]! & 0x80)) {return numberField(header, 136, 12);}
  let value = BigInt(field[0]! & 0x7f);
  for (const byte of field.subarray(1)) {value = (value << 8n) | BigInt(byte);}
  if (field[0] === 0xff) {value = BigInt.asIntN(95, value);}
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {throw new Error('Invalid tar timestamp');}
  return result;
}

function setTarTime(header: Buffer, seconds: number): void {
  if (seconds >= 0 && seconds <= 0xfffffffe) {setNumber(header, 136, 12, seconds);}
  else {
    let value = BigInt.asUintN(96, BigInt(seconds));
    for (let i = 147; i >= 136; i--) {header[i] = Number(value & 255n); value >>= 8n;}
    header[136] = header[136]! | 0x80;
  }
  checksum(header);
}

// Preserve the tar stream and clamp only timestamps newer than the requested epoch.
export async function* rewriteTarTimestamps(source: AsyncIterable<Buffer>, epoch: number): AsyncGenerator<Buffer> {
  const reader = new TarReader(source);
  let local = new Map<string, string>();
  const global = new Map<string, string>();
  for (;;) {
    const header = await reader.header();
    if (!header) {throw new Error('Truncated tar archive');}
    if (header.every((byte) => byte === 0)) {
      yield header;
      yield* reader.remaining();
      return;
    }
    if (tarTime(header) > epoch) {setTarTime(header, epoch);}
    const type = String.fromCharCode(header[156] || 48);
    const size = numberField(header, 124, 12);
    if (type === 'x' || type === 'g') {
      if (size > 16 * 1024 * 1024) {throw new Error('Tar metadata is too large');}
      const data = await reader.buffer(size);
      const padding = await reader.buffer((512 - size % 512) % 512);
      const fields = parsePax(data);
      let changed = false;
      for (const key of ['mtime', 'atime', 'ctime']) {
        if (fields.has(key) && Number(fields.get(key)) > epoch) {fields.set(key, String(epoch)); changed = true;}
      }
      if (type === 'x') {local = fields;}
      else {for (const [key, value] of fields) {global.set(key, value);}}
      if (!changed) {yield header; yield data; yield padding;}
      else {
        const updated = encodePax(fields);
        setNumber(header, 124, 12, updated.length); checksum(header);
        yield header; yield updated; yield Buffer.alloc((512 - updated.length % 512) % 512);
      }
      continue;
    }
    yield header;
    const actualSize = ['L', 'K'].includes(type) ? size : Number(local.get('size') ?? global.get('size') ?? size);
    if (!Number.isSafeInteger(actualSize) || actualSize < 0) {throw new Error('Invalid tar size');}
    yield* reader.take(actualSize + (512 - actualSize % 512) % 512);
    if (!['L', 'K'].includes(type)) {local = new Map();}
  }
}
