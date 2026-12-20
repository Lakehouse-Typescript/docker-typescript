import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { policyImageChain } from '../dist/daemon/buildkit-policy-image.js';
import { ImageStore } from '../dist/images/store.js';

test('Policy image chains include verified signatures and requested statements', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'policy-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(root);
  await store.initialize();
  const blobs = new Map();
  const make = (value, mediaType, extra = {}) => {
    const data = Buffer.from(JSON.stringify(value));
    const digest = 'sha256:' + createHash('sha256').update(data).digest('hex');
    blobs.set(digest, data);
    return { mediaType, digest, size: data.length, ...extra };
  };
  const manifestType = 'application/vnd.oci.image.manifest.v1+json';
  const indexType = 'application/vnd.oci.image.index.v1+json';
  const image = make({ image: true }, manifestType);
  const predicate = 'https://slsa.dev/provenance/v1';
  const statement = make({ predicateType: predicate }, 'application/vnd.in-toto+json',
    { annotations: { 'in-toto.io/predicate-type': predicate } });
  const other = make({ predicateType: 'other' }, 'application/vnd.in-toto+json',
    { annotations: { 'in-toto.io/predicate-type': 'other' } });
  const attestation = make({ schemaVersion: 2, mediaType: manifestType, layers: [statement, other] }, manifestType,
    { annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': image.digest } });
  const index = make({ schemaVersion: 2, mediaType: indexType, manifests: [image, attestation] }, indexType);
  await store.putBlobBuffer(index.digest, blobs.get(index.digest));
  const signatureLayer = make({ signature: 'signed' }, 'application/vnd.dev.sigstore.bundle.v0.3+json');
  const signature = make({ schemaVersion: 2, mediaType: manifestType, layers: [signatureLayer] }, manifestType,
    { artifactType: 'application/vnd.dev.sigstore.bundle.v0.3+json' });
  const cosign = make({ schemaVersion: 2, mediaType: manifestType, layers: [] }, manifestType,
    { artifactType: 'application/vnd.dev.cosign.artifact.sig.v1+json' });
  let fallback = false;
  let corrupt = false;
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    const digest = path.split('/').at(-1);
    if (path.includes('/referrers/')) {
      if (fallback) {res.writeHead(404).end(); return;}
      const refs = digest === attestation.digest ? [cosign, signature] : [];
      res.writeHead(200, { 'content-type': indexType }).end(JSON.stringify({ manifests: refs }));
      return;
    }
    if (path.includes('/manifests/sha256-')) {
      const subject = path.split('/').at(-1).replace('sha256-', 'sha256:');
      res.writeHead(200, { 'content-type': indexType }).end(JSON.stringify({ manifests: subject === attestation.digest ? [signature] : [] }));
      return;
    }
    const data = blobs.get(digest);
    if (!data) {res.writeHead(404).end(); return;}
    res.writeHead(200, { 'content-type': path.includes('/manifests/') ? manifestType : 'application/octet-stream' })
      .end(corrupt && digest === signatureLayer.digest ? Buffer.from('broken') : data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const registry = '127.0.0.1:' + server.address().port;
  const stored = { indexDigest: index.digest, manifestDigest: image.digest, registry, repository: 'example', repoDigests: ['present'] };
  const signal = new AbortController().signal;
  for (const useFallback of [false, true]) {
    fallback = useFallback;
    const chain = await policyImageChain(store, stored, [predicate], [registry], undefined, signal);
    assert.equal(chain.signatureManifests[0], signature.digest);
    assert.ok(chain.blobs[signatureLayer.digest]);
    assert.ok(chain.blobs[statement.digest]);
    assert.equal(chain.blobs[other.digest], undefined);
  }
  corrupt = true;
  await assert.rejects(policyImageChain(store, stored, [predicate], [registry], undefined, signal), /does not match/);
});

test('Policy image chains validate local indexes and enforce metadata limits', async () => {
  const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const signal = new AbortController().signal;
  let bytes = Buffer.alloc(0);
  const store = {
    async readBlob() {return bytes;},
    async hasBlob() {return false;},
  };
  const imageDigest = 'sha256:' + 'a'.repeat(64);
  const image = { indexDigest: undefined, manifestDigest: imageDigest, repoDigests: [] };
  assert.equal(await policyImageChain(store, image, [], [], undefined, signal), undefined);

  image.indexDigest = 'sha256:' + 'b'.repeat(64);
  bytes = Buffer.from(JSON.stringify({ mediaType: 'application/json', manifests: [] }));
  assert.equal(await policyImageChain(store, image, [], [], undefined, signal), undefined);

  bytes = Buffer.from(JSON.stringify({ manifests: {} }));
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), { statusCode: 502 });
  bytes = Buffer.from('[]');
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), { statusCode: 502 });
  bytes = Buffer.from(JSON.stringify({ manifests: [{}] }));
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), { statusCode: 502 });
  bytes = Buffer.from(JSON.stringify({ manifests: [{ mediaType: 'application/json', digest: 'sha256:' + 'd'.repeat(64), size: 1 }] }));
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), /absent from index/);

  const imageManifest = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: imageDigest, size: 1 };
  bytes = Buffer.from(JSON.stringify({ manifests: [imageManifest] }));
  image.indexDigest = digest(bytes);
  const chain = await policyImageChain(store, image, [], [], undefined, signal);
  assert.equal(chain.imageManifest, imageDigest);
  assert.deepEqual(Object.keys(chain.blobs), [image.indexDigest]);

  const attestationDigest = 'sha256:' + 'c'.repeat(64);
  bytes = Buffer.from(JSON.stringify({ manifests: [imageManifest,
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: attestationDigest, size: 1,
      annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': imageDigest } },
  ] }));
  image.indexDigest = digest(bytes);
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), { statusCode: 404 });

  bytes = Buffer.from(JSON.stringify({ manifests: [imageManifest,
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: attestationDigest, size: 4 * 1024 * 1024,
      annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': imageDigest } },
  ] }));
  image.indexDigest = digest(bytes);
  await assert.rejects(policyImageChain(store, image, [], [], undefined, signal), { statusCode: 413 });
});

test('DHI policy images fetch provenance and deduplicate requested statement blobs', async (t) => {
  const blobs = new Map();
  const make = (value, mediaType, extra = {}) => {
    const data = Buffer.from(JSON.stringify(value));
    const digest = 'sha256:' + createHash('sha256').update(data).digest('hex');
    blobs.set(digest, data);
    return { mediaType, digest, size: data.length, ...extra };
  };
  const manifestType = 'application/vnd.oci.image.manifest.v1+json';
  const indexType = 'application/vnd.oci.image.index.v1+json';
  const predicate = 'https://slsa.dev/provenance/v1';
  const imageManifest = make({ image: true }, manifestType, { annotations: { 'com.docker.dhi.build.id': 'build-1' } });
  const statement = make({ predicateType: predicate }, 'application/vnd.in-toto+json',
    { annotations: { 'in-toto.io/predicate-type': predicate } });
  const attestationManifest = make({ schemaVersion: 2, mediaType: manifestType, layers: [statement, statement] }, manifestType);
  const attestation = { mediaType: manifestType, digest: attestationManifest.digest, size: attestationManifest.size,
    artifactType: 'application/vnd.in-toto+json', annotations: { 'in-toto.io/predicate-type': predicate } };
  const index = make({ schemaVersion: 2, mediaType: indexType, manifests: [imageManifest],
    annotations: { 'org.opencontainers.image.title': 'dhi/example' } }, indexType);
  let includeAttestation = true;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://registry');
    const path = decodeURIComponent(url.pathname);
    const digest = path.split('/').at(-1);
    if (path.includes('/referrers/')) {
      res.writeHead(200, { 'content-type': indexType })
        .end(JSON.stringify({ manifests: includeAttestation && digest === imageManifest.digest ? [attestation] : [] }));
      return;
    }
    const data = blobs.get(digest);
    if (!data) {res.writeHead(404).end(); return;}
    res.writeHead(200, { 'content-type': path.includes('/manifests/') ? manifestType : 'application/octet-stream',
      'docker-content-digest': digest }).end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const registry = '127.0.0.1:' + server.address().port;
  const store = { async readBlob() {return blobs.get(index.digest);}, async hasBlob() {return false;} };
  const image = { indexDigest: index.digest, manifestDigest: imageManifest.digest, registry, repository: 'dhi/example', repoDigests: ['present'] };
  const signal = new AbortController().signal;
  const chain = await policyImageChain(store, image, [predicate], [registry], undefined, signal);
  assert.equal(chain.attestationManifest, attestation.digest);
  assert.equal(chain.blobs[statement.digest].data.toString(), blobs.get(statement.digest).toString());
  assert.equal(chain.signatureManifests, undefined);
  includeAttestation = false;
  await assert.rejects(policyImageChain(store, image, [predicate], [registry], undefined, signal), { statusCode: 404 });
});
