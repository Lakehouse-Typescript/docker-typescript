import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { encodeEStargz } from '../dist/images/estargz.js';
import { checksum, encodePax, setNumber } from '../dist/images/tar-metadata.js';

const sha256 = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');

async function* chunks(bytes, size = 7777) {
  yield Buffer.alloc(0);
  for (let offset = 0; offset < bytes.length; offset += size) {
    yield bytes.subarray(offset, offset + size);
  }
}

async function encode(bytes, level) {
  const info = {};
  const parts = [];
  for await (const part of encodeEStargz(chunks(bytes), info, level)) {parts.push(part);}
  return { compressed: Buffer.concat(parts), info };
}

function entryHeader(name, type, size = 0) {
  const header = Buffer.alloc(512);
  header.write(name);
  header[156] = type.charCodeAt(0);
  setNumber(header, 100, 8, 0o644);
  setNumber(header, 108, 8, 0);
  setNumber(header, 116, 8, 0);
  setNumber(header, 124, 12, size);
  checksum(header);
  return header;
}

test('eStargz preserves GNU and PAX paths, links, attributes, and chunk boundaries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-estargz-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'files');
  await mkdir(directory);
  const longName = 'long-' + 'n'.repeat(125);
  const longTarget = 'target-' + 't'.repeat(130);
  const large = Buffer.alloc(4 * 1024 * 1024 + 123, 0x61);
  large.fill(0x62, 4 * 1024 * 1024);
  await writeFile(join(directory, longName), 'long file');
  await writeFile(join(directory, 'empty'), '');
  await writeFile(join(directory, 'large'), large);
  await link(join(directory, 'large'), join(directory, 'hardlink'));
  await symlink(longTarget, join(directory, 'symlink'));
  execFileSync('mkfifo', [join(directory, 'pipe')]);
  execFileSync('python3', ['-c', 'import os,sys; os.setxattr(sys.argv[1], "user.example", b"value")', join(directory, longName)]);

  for (const format of ['pax', 'gnu']) {
    const flags = ['--format=' + format, ...(format === 'pax' ? ['--xattrs'] : []), '-cf', '-', '-C', directory, '.'];
    const archive = execFileSync('tar', flags, { maxBuffer: 12 * 1024 * 1024 });
    const { compressed, info } = await encode(archive, 1);
    const unpacked = gunzipSync(compressed);
    assert.deepEqual(unpacked.subarray(0, archive.length), archive);
    assert.equal(info.diffId, sha256(unpacked));
    assert.equal(info.uncompressedSize, unpacked.length);
    const marker = compressed.lastIndexOf(Buffer.from('SG\x16\0', 'binary'));
    assert.ok(marker > 0);
    assert.equal(compressed.subarray(marker + 20, marker + 26).toString(), 'STARGZ');
    const tocOffset = Number.parseInt(compressed.subarray(marker + 4, marker + 20).toString(), 16);
    const tocTar = gunzipSync(compressed.subarray(tocOffset));
    assert.equal(tocTar.subarray(0, 17).toString(), 'stargz.index.json');
    const tocSize = Number.parseInt(tocTar.subarray(124, 136).toString().replace(/\0.*$/s, ''), 8);
    const tocBytes = tocTar.subarray(512, 512 + tocSize);
    assert.equal(info.tocDigest, sha256(tocBytes));
    const entries = JSON.parse(tocBytes).entries;
    const byName = (name) => entries.find((entry) => entry.name.replace(/^\.\//, '') === name && entry.type !== 'chunk');
    assert.equal(byName(longName).digest, sha256(Buffer.from('long file')));
    assert.equal(byName('symlink').linkName, longTarget);
    assert.equal(byName('pipe').type, 'fifo');
    assert.equal(byName('empty').digest, sha256(Buffer.alloc(0)));
    assert.equal([byName('large'), byName('hardlink')].filter((entry) => entry.type === 'hardlink').length, 1);
    const file = [byName('large'), byName('hardlink')].find((entry) => entry.type === 'reg');
    assert.equal(file.digest, sha256(large));
    assert.equal(file.chunkSize, 4 * 1024 * 1024);
    const chunk = entries.find((entry) => entry.type === 'chunk');
    assert.equal(chunk.chunkOffset, 4 * 1024 * 1024);
    assert.equal(chunk.chunkDigest, sha256(large.subarray(chunk.chunkOffset)));
    assert.deepEqual(compressed.subarray(chunk.offset, chunk.offset + 2), Buffer.from([31, 139]));
    if (format === 'pax') {assert.equal(byName(longName).xattrs['user.example'], Buffer.from('value').toString('base64'));}
  }
});

test('eStargz rejects incomplete archives and invalid metadata', async () => {
  await assert.rejects(encode(Buffer.alloc(0)), /Truncated tar archive/);
  await assert.rejects(encode(Buffer.alloc(30)), /Truncated tar archive/);
  await assert.rejects(encode(entryHeader('file', '0', 10)), /Truncated tar archive/);
  await assert.rejects(encode(entryHeader('file', 'Z')), /Unsupported eStargz tar entry type/);
  await assert.rejects(encode(entryHeader('stargz.index.json', '0')), /Existing eStargz TOC/);
  await assert.rejects(encode(entryHeader('metadata', 'x', 16 * 1024 * 1024 + 1)), /Tar metadata is too large/);
  const pax = encodePax(new Map([['uid', '-1']]));
  const archive = Buffer.concat([entryHeader('metadata', 'x', pax.length), pax,
    Buffer.alloc((512 - pax.length % 512) % 512), entryHeader('file', '0'), Buffer.alloc(1024)]);
  await assert.rejects(encode(archive), /Invalid tar owner/);
  const badSize = encodePax(new Map([['size', '-1']]));
  await assert.rejects(encode(Buffer.concat([entryHeader('metadata', 'x', badSize.length), badSize,
    Buffer.alloc((512 - badSize.length % 512) % 512), entryHeader('file', '0'), Buffer.alloc(1024)])), /Invalid tar size/);
});

test('eStargz carries global PAX fields and device metadata across entries', async () => {
  const metadata = (type, fields) => {
    const data = encodePax(new Map(fields));
    return Buffer.concat([entryHeader('metadata', type, data.length), data, Buffer.alloc((512 - data.length % 512) % 512)]);
  };
  const device = (name, type, major, minor) => {
    const header = entryHeader(name, type);
    setNumber(header, 329, 8, major);
    setNumber(header, 337, 8, minor);
    checksum(header);
    return header;
  };
  const archive = Buffer.concat([
    metadata('g', [['uid', '123'], ['gid', '456'], ['mtime', '1234'], ['SCHILY.xattr.user.shared', 'global']]),
    metadata('g', [['uname', 'owner']]),
    metadata('x', [['uid', '789'], ['SCHILY.xattr.user.shared', 'local']]),
    device('character', '3', 1, 3), device('block', '4', 8, 1), Buffer.alloc(4 * 1024 * 1024 + 1024),
  ]);
  const { compressed, info } = await encode(archive, 1);
  const unpacked = gunzipSync(compressed);
  assert.deepEqual(unpacked.subarray(0, archive.length), archive);
  assert.equal(info.diffId, sha256(unpacked));
  const marker = compressed.lastIndexOf(Buffer.from('SG\x16\0', 'binary'));
  const offset = Number.parseInt(compressed.subarray(marker + 4, marker + 20).toString(), 16);
  const toc = gunzipSync(compressed.subarray(offset));
  const size = Number.parseInt(toc.subarray(124, 136).toString(), 8);
  const entries = JSON.parse(toc.subarray(512, 512 + size)).entries;
  assert.deepEqual(entries.map(({ name, type, uid, gid, userName, devMajor, devMinor }) =>
    [name, type, uid, gid, userName, devMajor, devMinor]), [
    ['character', 'char', 789, 456, 'owner', 1, 3], ['block', 'block', 123, 456, 'owner', 8, 1],
  ]);
  assert.equal(entries[0].xattrs['user.shared'], Buffer.from('local').toString('base64'));
  assert.equal(entries[1].xattrs['user.shared'], Buffer.from('global').toString('base64'));
  assert.equal(entries[1].modtime, new Date(1234 * 1000).toISOString().replace('.000Z', 'Z'));
});

test('eStargz flushes large metadata before processing the next entry', async () => {
  const metadata = encodePax(new Map([['SCHILY.xattr.user.large', 'x'.repeat(4 * 1024 * 1024)]]));
  const archive = Buffer.concat([entryHeader('metadata', 'x', metadata.length), metadata,
    Buffer.alloc((512 - metadata.length % 512) % 512), entryHeader('file', '0'), Buffer.alloc(1024)]);
  const { compressed } = await encode(archive, 1);
  assert.deepEqual(gunzipSync(compressed).subarray(0, archive.length), archive);
});

test('eStargz preserves payload bytes attached to a non-regular tar entry', async () => {
  const payload = Buffer.alloc(4 * 1024 * 1024, 0x6a);
  const archive = Buffer.concat([entryHeader('device-payload', '3', payload.length), payload, Buffer.alloc(1024)]);
  const { compressed } = await encode(archive, 1);
  assert.deepEqual(gunzipSync(compressed).subarray(0, archive.length), archive);
});
