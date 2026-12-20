import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, encodePax, numberField, parsePax, setNumber, stringField, tarMetadata, tarPath } from '../dist/images/tar-metadata.js';

function header(name, type, size = 0) {
  const value = Buffer.alloc(512);
  value.write(name);
  value[156] = type.charCodeAt(0);
  setNumber(value, 124, 12, size);
  checksum(value);
  return value;
}

function record(name, type, data) {
  return Buffer.concat([header(name, type, data.length), data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

async function rewrite(bytes, visit = () => undefined, concatenated = true) {
  const chunks = [];
  for await (const chunk of tarMetadata((async function* () {yield bytes;})(), visit, concatenated)) {chunks.push(chunk);}
  return Buffer.concat(chunks);
}

test('Tar metadata helpers reject malformed numeric, PAX and path values', () => {
  const invalidNumber = Buffer.alloc(8);
  invalidNumber.write('not-octal');
  assert.throws(() => numberField(invalidNumber, 0, 8), /Invalid tar number/);
  assert.throws(() => setNumber(Buffer.alloc(8), 0, 8, -1), /Invalid file owner/);
  assert.throws(() => parsePax(Buffer.from('3 xy\n')), /Invalid PAX record/);
  assert.throws(() => parsePax(Buffer.from('4 x\n')), /Invalid PAX field/);
  assert.throws(() => tarPath('../outside'), /Invalid tar path/);
  assert.throws(() => tarPath('/outside'), /Invalid tar path/);
  assert.equal(stringField(Buffer.from('name'), 0, 4), 'name');
});

test('Tar metadata updates owner PAX fields and rejects orphaned or invalid metadata', async () => {
  const pax = encodePax(new Map([['uid', '1'], ['gid', '2'], ['path', 'file']]));
  const file = header('short', '0');
  setNumber(file, 108, 8, 1);
  setNumber(file, 116, 8, 2);
  const archive = Buffer.concat([record('metadata', 'x', pax), file, Buffer.alloc(1024)]);
  const rewritten = await rewrite(archive, ({ path }) => path === 'file' ? { uid: 123, gid: 456 } : undefined);
  const rewrittenSize = numberField(rewritten, 124, 12);
  const fields = parsePax(rewritten.subarray(512, 512 + rewrittenSize));
  assert.deepEqual(Object.fromEntries(fields), { uid: '123', gid: '456', path: 'file' });

  const invalidOwner = encodePax(new Map([['uid', '4294967295']]));
  await assert.rejects(rewrite(Buffer.concat([record('metadata', 'x', invalidOwner), header('file', '0'), Buffer.alloc(1024)])),
    /Invalid tar owner/);
  await assert.rejects(rewrite(Buffer.concat([
    record('metadata', 'x', encodePax(new Map([['path', 'file']]))), Buffer.alloc(1024),
  ])),
    /Orphaned PAX header/);
  const invalidSize = encodePax(new Map([['size', 'bad']]));
  await assert.rejects(rewrite(Buffer.concat([record('metadata', 'x', invalidSize), header('file', '0'), Buffer.alloc(1024)])),
    /Invalid tar size/);
});

test('Tar metadata handles large owner IDs, GNU metadata and concatenated archives', async () => {
  const large = Buffer.alloc(8);
  setNumber(large, 0, 8, 0xfffffffe);
  assert.equal(numberField(large, 0, 8), 0xfffffffe);

  const observed = [];
  const global = record('global', 'g', encodePax(new Map([['uid', '7']])));
  const longPath = record('long-path', 'L', Buffer.from('gnu-name\0'));
  const longLink = record('long-link', 'K', Buffer.from('gnu-link\0'));
  const firstFile = header('ignored', '2');
  const nextArchive = header('second-name', '0');
  await rewrite(Buffer.concat([global, firstFile, longPath, longLink, header('ignored-again', '2'),
    Buffer.alloc(1024), nextArchive, Buffer.alloc(1024)]), (entry) => {observed.push([entry.path, entry.link, entry.owner.uid]);});
  assert.deepEqual(observed, [
    ['ignored', '', 7], ['gnu-name', 'gnu-link', 7], ['second-name', '', 0],
  ]);

  const ordinary = Buffer.concat([header('file', '0'), Buffer.alloc(1024)]);
  const output = await rewrite(ordinary, () => undefined, false);
  assert.equal(output.length, 1536);
  assert.deepEqual(output.subarray(512), Buffer.alloc(1024));
  await assert.rejects(rewrite(Buffer.alloc(0)), /Truncated tar archive/);
  await assert.rejects(rewrite(Buffer.alloc(17)), /Truncated tar archive/);
  await assert.rejects(rewrite(header('metadata', 'x', 16 * 1024 * 1024 + 1)), /Tar metadata is too large/);

  const pax = encodePax(new Map([['path', 'first']]));
  await assert.rejects(rewrite(Buffer.concat([record('metadata', 'x', pax), record('metadata', 'x', pax), header('file', '0')])),
    /Repeated PAX header/);
});
