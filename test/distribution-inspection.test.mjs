import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectDistribution } from '../dist/images/distribution.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';

test('Distribution inspection reports platforms from indexes and image configs', async (t) => {
  const blobs = new Map();
  let manifest;
  let mediaType;
  const setManifest = (value, type = manifestType) => {
    manifest = Buffer.from(JSON.stringify(value));
    mediaType = type;
  };
  const config = (value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    const descriptor = { mediaType: 'application/vnd.oci.image.config.v1+json', digest: digest(bytes), size: bytes.length };
    blobs.set(descriptor.digest, bytes);
    return descriptor;
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v2/team/app/manifests/latest') {
      return new Response(manifest, { headers: { 'content-type': mediaType, 'docker-content-digest': digest(manifest) } });
    }
    const key = decodeURIComponent(path.replace('/v2/team/app/blobs/', ''));
    const bytes = blobs.get(key);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  });
  const inspect = () => inspectDistribution('registry.example.test/team/app:latest');
  const platform = { os: 'Linux', architecture: 'ARM64', variant: 'v8', 'os.version': '1', 'os.features': ['feature'] };
  setManifest({ schemaVersion: 2, manifests: [{ platform }, { platform: { os: 'unknown', architecture: 'unknown' } },
    {}, { platform: { os: 'windows', architecture: 'amd64' } }] }, indexType);
  const index = await inspect();
  assert.deepEqual(index.Descriptor, { mediaType: indexType, digest: digest(manifest), size: manifest.length });
  assert.deepEqual(index.Platforms, [{ ...platform, os: 'linux', architecture: 'arm64' }, { os: 'windows', architecture: 'amd64' }]);

  const descriptor = config(platform);
  setManifest({ schemaVersion: 2, config: descriptor, layers: [] });
  assert.deepEqual((await inspect()).Platforms, [{ ...platform, os: 'linux', architecture: 'arm64' }]);

  for (const [value, statusCode, message] of [
    [{ schemaVersion: 1 }, 500, /unsupported image manifest/],
    [{ schemaVersion: 2, config: {} }, 500, /valid config descriptor/],
    [{ schemaVersion: 2, config: { ...descriptor, digest: 'invalid' } }, 502, /invalid image config digest/],
    [{ schemaVersion: 2, config: { ...descriptor, size: descriptor.size + 1 } }, 502, /unexpected size/],
    [{ schemaVersion: 2, config: config(Buffer.from('{')) }, 502, /invalid JSON/],
    [{ schemaVersion: 2, config: config({ os: 'unknown', architecture: 'unknown' }) }, 502, /valid platform/],
  ]) {
    setManifest(value);
    await assert.rejects(inspect(), (error) => error.statusCode === statusCode && message.test(error.message));
  }
  blobs.set(descriptor.digest, Buffer.alloc(descriptor.size, 0x20));
  setManifest({ schemaVersion: 2, config: descriptor });
  await assert.rejects(inspect(), /mismatched content digest/);
});
