import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { buildkitBlobSource, fetchBuildkitBlob } from '../dist/daemon/buildkit-blob.js';
import { RegistryClient } from '../dist/images/registry-client.js';

test('BuildKit blob sources preserve file attributes and verify streamed content', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-blob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = Buffer.from('build context contents');
  const digest = 'sha256:' + createHash('sha256').update(data).digest('hex');
  const calls = [];
  let size = data.length;
  let contents = data;
  let exists = true;
  const context = {
    session: 'session', signal: new AbortController().signal, config: { insecureRegistries: [] },
    sessions: {
      contentStore(session, store) {
        calls.push([session, store]);
        return { async info() {return exists ? { digest, size } : undefined;},
          async *read() {yield contents.subarray(0, 5); yield contents.subarray(5);} };
      },
      async registryAuth(session, registry) {calls.push([session, registry]); return undefined;},
    },
  };
  const identifier = 'oci-layout+blob://example@' + digest;
  const directory = join(root, 'output');
  await buildkitBlobSource(context, identifier, { 'oci.session': 'other', 'oci.store': 'layout',
    'http.filename': 'contents', 'http.perm': '0640' }, directory);
  assert.deepEqual(calls[0], ['other', 'oci:layout']);
  assert.deepEqual(await readFile(join(directory, 'contents')), data);
  const info = await stat(join(directory, 'contents'));
  assert.equal(info.mode & 0o777, 0o640);
  assert.equal(info.mtimeMs, 0);

  const sanitizedDirectory = join(root, 'sanitized');
  await buildkitBlobSource(context, identifier, { 'http.filename': '..' }, sanitizedDirectory);
  assert.deepEqual(await readFile(join(sanitizedDirectory, 'download')), data);
  await assert.rejects(buildkitBlobSource(context, identifier, { 'http.uid': '4294967296' }, join(root, 'invalid-owner')),
    { statusCode: 400 });
  const ownedDirectory = join(root, 'owned');
  await buildkitBlobSource(context, identifier, { 'http.uid': String(process.getuid()), 'http.gid': String(process.getgid()) }, ownedDirectory);
  assert.deepEqual(await readFile(join(ownedDirectory, digest.slice('sha256:'.length))), data);

  exists = false;
  await assert.rejects(fetchBuildkitBlob(context, identifier, join(root, 'missing')), { statusCode: 404 });
  exists = true;
  size = data.length - 1;
  await assert.rejects(fetchBuildkitBlob(context, identifier, join(root, 'too-long')), { statusCode: 502 });
  size = data.length + 1;
  await assert.rejects(fetchBuildkitBlob(context, identifier, join(root, 'too-short')), { statusCode: 502 });
  size = data.length;
  contents = Buffer.alloc(data.length, 0x61);
  await assert.rejects(fetchBuildkitBlob(context, identifier, join(root, 'mismatch')), { statusCode: 502 });
  await assert.rejects(fetchBuildkitBlob(context, 'invalid', join(root, 'invalid')), { statusCode: 400 });
  for (const attrs of [{ unexpected: 'value' }, { 'http.perm': 'invalid' }, { 'http.perm': '010000' }]) {
    await assert.rejects(buildkitBlobSource(context, identifier, attrs, join(root, 'invalid-attrs')), { statusCode: 400 });
  }

  const fetch = t.mock.method(RegistryClient.prototype, 'fetchBlob', async (repository, requested) => {
    assert.equal(repository, 'team/example');
    assert.equal(requested, digest);
    return new Response(Readable.toWeb(Readable.from([data])));
  });
  await fetchBuildkitBlob(context, 'docker-image+blob://registry.example.test/team/example@' + digest, join(root, 'registry'));
  assert.deepEqual(await readFile(join(root, 'registry')), data);
  assert.deepEqual(calls.at(-1), ['session', 'registry.example.test']);
  fetch.mock.restore();
});
