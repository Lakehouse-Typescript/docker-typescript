import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheEntries, ignoreCacheExportError } from '../dist/daemon/buildkit-cache.js';

test('BuildKit cache options validate local stores and manifest formats', () => {
  const local = { type: 'local', attrs: { src: './cache', digest: 'sha256:' + 'a'.repeat(64) } };
  const output = { type: 'local', attrs: { dest: './cache', 'oci-mediatypes': 'False', 'image-manifest': '0' } };
  assert.deepEqual(cacheEntries({ imports: [local], exports: [output] }), { imports: [local], exports: [output] });
  assert.throws(() => cacheEntries({ imports: [{ type: 'local', attrs: { src: './cache' } }] }), /src and digest/);
  assert.throws(() => cacheEntries({ exports: [{ type: 'local', attrs: { dest: './cache',
    'oci-mediatypes': 'false', 'image-manifest': 'true' } }] }), /requires OCI/);
  for (const value of ['true', 'True', 'TRUE', '1', 't', 'T']) {
    assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': value } }), true);
  }
  assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': 'false' } }), false);
  assert.equal(ignoreCacheExportError({ attrs: { 'ignore-error': 'invalid' } }), false);
});
