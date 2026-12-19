import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getImageAttestations } from '../dist/images/attestations.js';
import { saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const statementType = 'application/vnd.in-toto+json';
const referenceType = 'vnd.docker.reference.type';
const referenceDigest = 'vnd.docker.reference.digest';
const predicateAnnotation = 'in-toto.io/predicate-type';

test('Attestations follow the selected platform and filter statement types', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-attestations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ImageStore(root);
  await store.initialize();
  const put = async (value, mediaType, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    await store.putBlobBuffer(digest, bytes);
    return { mediaType, digest, size: bytes.length, ...extra };
  };
  const images = [];
  for (const architecture of ['amd64', 'arm64']) {
    images.push(await saveLayeredBuildImage(store, { emptyRoot: root, layers: [],
      platform: { os: 'linux', architecture }, config: { Cmd: [architecture] }, tags: [] }));
  }
  const config = await put({}, 'application/vnd.oci.image.config.v1+json');
  const provenance = await put({ predicateType: 'provenance', predicate: { builder: 'fixture' } }, statementType, {
    annotations: { [predicateAnnotation]: 'provenance' }, urls: ['https://example.test/statement'], data: 'e30=',
    platform: { os: 'unknown', architecture: 'unknown', variant: 'v1', 'os.version': '1', 'os.features': ['feature'] },
    artifactType: 'application/example',
  });
  const sbom = await put({ predicateType: 'sbom' }, statementType);
  const opaque = await put({}, 'application/example');
  const attestation = await put({ schemaVersion: 2, config, layers: [provenance, sbom, opaque] }, manifestType,
    { annotations: { [referenceType]: 'attestation-manifest', [referenceDigest]: images[0].manifestDigest } });
  const armAttestation = await put({ schemaVersion: 2, config, layers: [sbom] }, manifestType,
    { annotations: { [referenceType]: 'attestation-manifest', [referenceDigest]: images[1].manifestDigest } });
  const descriptors = [];
  for (const image of images) {
    descriptors.push({ mediaType: manifestType, digest: image.manifestDigest,
      size: (await store.readBlob(image.manifestDigest, 1024 * 1024)).length, platform: image.platform });
  }
  const index = await put({ schemaVersion: 2, manifests: [...descriptors, attestation, armAttestation] }, indexType);
  for (const image of images) {
    await store.commit({ ...image, indexDigest: index.digest, indexBlobs: [index], repoTags: ['example:multi'] });
  }
  const options = { platform: '{"os":"Linux","architecture":"x86_64"}', types: [], includeStatement: false };
  const listed = await getImageAttestations(store, 'example:multi', options);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].PredicateType, 'provenance');
  assert.deepEqual(listed[0].Descriptor.platform['os.features'], ['feature']);
  assert.equal(listed[0].Descriptor.platform['os.version'], '1');
  assert.deepEqual(listed[0].Descriptor.urls, ['https://example.test/statement']);
  assert.equal(listed[0].Descriptor.artifactType, 'application/example');
  assert.deepEqual(await getImageAttestations(store, 'example:multi', { ...options, types: ['sbom'] }), []);
  const statements = await getImageAttestations(store, 'example:multi', { ...options, includeStatement: true });
  assert.deepEqual(statements.map((item) => item.PredicateType), ['provenance', 'sbom']);
  assert.equal(statements[0].Statement.predicate.builder, 'fixture');
  const arm = await getImageAttestations(store, 'example:multi', { ...options,
    platform: '{"os":"linux","architecture":"aarch64","variant":"v8"}', includeStatement: true, types: ['sbom'] });
  assert.deepEqual(arm.map((item) => item.PredicateType), ['sbom']);
  for (const platform of ['{', '{}', '{"os":"linux","architecture":"amd64","variant":2}']) {
    await assert.rejects(getImageAttestations(store, 'example:multi', { ...options, platform }), { statusCode: 400 });
  }
  await assert.rejects(getImageAttestations(store, 'example:multi', { ...options,
    platform: '{"os":"linux","architecture":"s390x","variant":"v2"}' }), /linux\/s390x\/v2/);
});

test('Malformed stored attestation metadata reports a useful error', async () => {
  const descriptor = { mediaType: manifestType, digest: 'sha256:' + '1'.repeat(64), size: 1 };
  const image = { platform: { os: 'linux', architecture: 'amd64' }, manifestDigest: 'sha256:' + '2'.repeat(64),
    indexDigest: null, attestationManifests: [descriptor] };
  const options = { platform: '{"os":"linux","architecture":"amd64"}', types: [], includeStatement: true };
  const statement = { ...descriptor, mediaType: statementType };
  for (const [manifest, payload, error] of [
    ['{', '{}', /not valid JSON/], ['[]', '{}', /must be a JSON object/],
    ['{}', '{}', /no layers/], ['{"layers":[{}]}', '{}', /invalid OCI descriptor/],
    [JSON.stringify({ layers: [statement] }), '{}', /no predicateType/],
    [JSON.stringify({ layers: [statement] }), '{', /not valid JSON/],
  ]) {
    let read = 0;
    const store = { find: async () => image, readBlob: async () => Buffer.from(read++ ? payload : manifest) };
    await assert.rejects(getImageAttestations(store, 'example', options), error);
  }
  const indexed = { ...image, indexDigest: descriptor.digest };
  const store = { find: async () => indexed, indexVariants: async () => [indexed], readBlob: async () => Buffer.from('{}') };
  assert.deepEqual(await getImageAttestations(store, 'example', options), []);
  store.readBlob = async () => Buffer.from('{"manifests":[{}]}');
  await assert.rejects(getImageAttestations(store, 'example', options), /invalid OCI descriptor/);
});
