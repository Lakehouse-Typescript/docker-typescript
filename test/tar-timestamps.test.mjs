import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, encodePax, parsePax, setNumber, TarReader } from '../dist/images/tar-metadata.js';
import { rewriteTarTimestamps } from '../dist/images/tar-timestamps.js';

function header(name, type, size = 0, time = 0) {
  const bytes = Buffer.alloc(512);
  bytes.write(name);
  bytes[156] = type.charCodeAt(0);
  setNumber(bytes, 100, 8, 0o644);
  setNumber(bytes, 124, 12, size);
  if (time >= 0) {
    bytes.write(time.toString(8).padStart(11, '0'), 136);
  } else {
    let value = BigInt.asUintN(96, BigInt(time));
    for (let index = 147; index >= 136; index--) {bytes[index] = Number(value & 255n); value >>= 8n;}
  }
  checksum(bytes);
  return bytes;
}

function record(name, type, data, time = 0) {
  return Buffer.concat([header(name, type, data.length, time), data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

async function rewrite(archive, epoch) {
  async function* chunks() {
    for (let offset = 0; offset < archive.length; offset += 137) {yield archive.subarray(offset, offset + 137);}
  }
  const parts = [];
  for await (const part of rewriteTarTimestamps(chunks(), epoch)) {parts.push(part);}
  return Buffer.concat(parts);
}

test('Tar timestamp rewriting clamps PAX dates and retains global fields across headers', async () => {
  const globalSize = encodePax(new Map([['size', '513'], ['mtime', '2500.75'], ['atime', '500']]));
  const globalDates = encodePax(new Map([['ctime', '2400']]));
  const local = encodePax(new Map([['mtime', '1200.5'], ['atime', '999']]));
  const archive = Buffer.concat([
    record('global-size', 'g', globalSize), record('global-dates', 'g', globalDates),
    record('local', 'x', local), header('file', '0', 0, 2000), Buffer.alloc(513, 0x61), Buffer.alloc(511),
    Buffer.alloc(1024),
  ]);
  const rewritten = await rewrite(archive, 1000);
  const reader = new TarReader((async function* () {yield rewritten;})());
  const fields = [];
  for (let index = 0; index < 3; index++) {
    const block = await reader.header();
    const size = Number.parseInt(block.subarray(124, 136).toString().replace(/\0.*$/s, ''), 8);
    fields.push(parsePax(await reader.buffer(size)));
    await reader.buffer((512 - size % 512) % 512);
  }
  assert.deepEqual(Object.fromEntries(fields[0]), { size: '513', mtime: '1000', atime: '500' });
  assert.deepEqual(Object.fromEntries(fields[1]), { ctime: '1000' });
  assert.deepEqual(Object.fromEntries(fields[2]), { mtime: '1000', atime: '999' });
  const file = await reader.header();
  assert.equal(Number.parseInt(file.subarray(136, 148).toString(), 8), 1000);
  assert.deepEqual(await reader.buffer(513), Buffer.alloc(513, 0x61));
  await reader.buffer(511);
  assert.ok((await reader.header()).every((byte) => byte === 0));
});

test('Tar timestamp rewriting supports dates beyond the owner field range and before the epoch', async () => {
  const future = Buffer.concat([record('future', '0', Buffer.from('f'), 6_000_000_000), Buffer.alloc(1024)]);
  const result = await rewrite(future, 5_000_000_000);
  const time = result.subarray(136, 148);
  const value = time[0] & 0x80
    ? Number(time.subarray(1).reduce((n, byte) => (n << 8n) | BigInt(byte), BigInt(time[0] & 0x7f)))
    : Number.parseInt(time.toString(), 8);
  assert.equal(value, 5_000_000_000);

  const negative = await rewrite(Buffer.concat([record('old', '0', Buffer.alloc(0), -50), Buffer.alloc(1024)]), -100);
  assert.deepEqual(negative.subarray(136, 148), header('old', '0', 0, -100).subarray(136, 148));
  const unchanged = await rewrite(Buffer.concat([record('old', '0', Buffer.alloc(0), -150), Buffer.alloc(1024)]), -100);
  assert.deepEqual(unchanged.subarray(136, 148), header('old', '0', 0, -150).subarray(136, 148));
});

test('Tar timestamp rewriting reports truncated records and invalid sizes', async () => {
  await assert.rejects(rewrite(Buffer.alloc(17), 1), /Truncated tar archive/);
  await assert.rejects(rewrite(header('unterminated', '0'), 1), /Truncated tar archive/);
  const unsafeTimestamp = header('unsafe-time', '0');
  unsafeTimestamp[136] = 0xa0;
  checksum(unsafeTimestamp);
  await assert.rejects(rewrite(Buffer.concat([unsafeTimestamp, Buffer.alloc(1024)]), 1), /Invalid tar timestamp/);
  await assert.rejects(rewrite(header('metadata', 'x', 16 * 1024 * 1024 + 1), 1), /Tar metadata is too large/);
  const fields = encodePax(new Map([['size', '-1']]));
  await assert.rejects(rewrite(Buffer.concat([record('local', 'x', fields), header('file', '0')]), 1), /Invalid tar size/);
});
