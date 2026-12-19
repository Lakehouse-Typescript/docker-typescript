import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const imageType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function get(socketPath, path) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/v1.57' + path }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.once('error', reject);
    req.end();
  });
}

test('Image inspection reports platform, attestation and missing manifest availability', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-manifest-api-'));
  const dataRoot = join(root, 'data');
  const socket = join(root, 'engine.sock');
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const store = new ImageStore(dataRoot);
  await store.initialize();
  const put = async (value, mediaType, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const id = digest(bytes);
    await store.putBlobBuffer(id, bytes);
    return { mediaType, digest: id, size: bytes.length, ...extra };
  };
  const variants = [];
  for (const architecture of ['amd64', 'arm64']) {
    variants.push(await saveLayeredBuildImage(store, {
      emptyRoot: root, layers: [], platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [],
    }));
  }
  const manifests = [];
  for (const image of variants) {
    const bytes = await store.readBlob(image.manifestDigest, 1024 * 1024);
    manifests.push({ mediaType: imageType, digest: image.manifestDigest, size: bytes.length, platform: image.platform });
  }
  const config = await put({}, 'application/vnd.oci.image.config.v1+json');
  const statement = await put({ predicateType: 'example' }, 'application/vnd.in-toto+json');
  const attestation = await put({ schemaVersion: 2, mediaType: imageType, config, layers: [statement] }, imageType, {
    annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
    platform: { os: 'unknown', architecture: 'unknown', 'os.features': ['fixture'] },
  });
  const unknown = await put({ content: 'opaque' }, 'application/example');
  const missing = { mediaType: imageType, digest: digest('missing manifest'), size: 16 };
  const incomplete = await put({ schemaVersion: 2, mediaType: imageType, config,
    layers: [{ mediaType: 'application/example', digest: digest('missing layer'), size: 13 }] }, imageType);
  const index = await put({ schemaVersion: 2, mediaType: indexType,
    manifests: [...manifests, attestation, unknown, missing, incomplete] }, indexType);
  for (const image of variants) {
    await store.commit({ ...image, indexDigest: index.digest, indexBlobs: [index], repoTags: ['example:multi'] });
  }
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  const inspect = (query) => get(socket, '/images/example%3Amulti/json' + query);
  const result = await inspect('?manifests=1');
  assert.equal(result.status, 200);
  assert.equal(result.body.Descriptor.digest, index.digest);
  assert.deepEqual(result.body.Manifests.map(({ Kind, Available }) => [Kind, Available]), [
    ['image', true], ['image', true], ['attestation', true], ['unknown', true], ['image', false], ['image', false],
  ]);
  assert.deepEqual(result.body.Manifests[2].Descriptor.platform['os.features'], ['fixture']);
  assert.equal(result.body.Manifests[4].Size.Content, 0);
  const listed = await get(socket, '/images/json?manifests=true&identity=true');
  assert.equal(listed.status, 200);
  assert.equal(listed.body[0].Manifests.length, 6);
  assert.equal((await get(socket, '/images/json?identity=1')).status, 400);
  assert.equal((await inspect('?manifests=1&platform={}')).status, 400);
  assert.equal((await inspect('?platform=invalid')).status, 400);
  assert.equal((await inspect('?platform=' + encodeURIComponent('{"os":"linux"}'))).status, 400);
  const arm = await inspect('?platform=' + encodeURIComponent('{"os":"linux","architecture":"aarch64"}'));
  assert.equal(arm.status, 200);
  assert.equal(arm.body.Id, variants[1].id);
  assert.equal((await inspect('?platform=' + encodeURIComponent('{"os":"linux","architecture":"s390x"}'))).status, 404);

  const indexPath = store.blobPath(index.digest);
  const original = await readFile(indexPath);
  try {
    await writeFile(indexPath, '{');
    assert.equal((await inspect('?manifests=1')).status, 500);
    await writeFile(indexPath, JSON.stringify({ mediaType: indexType }));
    assert.equal((await inspect('?manifests=1')).status, 500);
    await writeFile(indexPath, JSON.stringify({ mediaType: indexType, manifests: [{ digest: missing.digest }] }));
    assert.equal((await inspect('?manifests=1')).status, 500);
  } finally {await writeFile(indexPath, original);}
});
