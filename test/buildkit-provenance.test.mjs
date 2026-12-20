import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { attachBuildAttestations, attestationAttributes, buildAttestationDescriptors, newProvenance, provenanceOptions, provenanceStatement,
  recordImageMaterial, sbomStatement } from '../dist/daemon/buildkit-provenance.js';

test('Provenance options accept build arguments and validate supported settings', () => {
  assert.deepEqual(attestationAttributes({ 'build-arg:BUILDKIT_ATTEST_PROVENANCE': 'mode=min',
    'build-arg:BUILDKIT_ATTEST_SBOM': 'true', 'attest:sbom': 'false' }), {
    'build-arg:BUILDKIT_ATTEST_PROVENANCE': 'mode=min', 'build-arg:BUILDKIT_ATTEST_SBOM': 'true',
    'attest:provenance': 'mode=min', 'attest:sbom': 'false',
  });
  assert.equal(provenanceOptions({ 'attest:provenance': 'disabled=true' }), undefined);
  assert.equal(provenanceOptions({ 'attest:sbom': 'true' }), undefined);
  assert.deepEqual(provenanceOptions({ 'attest:provenance': 'inline-only=false,reproducible=0' }), {
    version: 'v1', mode: 'max', inlineOnly: false, builderId: '', reproducible: false, filename: 'provenance.json',
  });
  const options = provenanceOptions({ 'attest:provenance': 'mode=full,version=v0.2,inline-only=1,builder-id=builder,reproducible=true,filename=build.json' });
  assert.deepEqual(options, { mode: 'max', version: 'v0.2', inlineOnly: true, builderId: 'builder',
    reproducible: true, filename: 'build.json' });
  for (const [attrs, status] of [
    [{ 'attest:unknown': 'true' }, 12], [{ 'attest:provenance': 'mode=other' }, 3],
    [{ 'attest:provenance': 'version=v2' }, 3], [{ 'attest:provenance': 'filename=../file' }, 3],
    [{ 'attest:provenance': 'inline-only=maybe' }, 3], [{ 'attest:provenance': 'complete-materials=true' }, 12],
    [{ 'attest:provenance': 'extra=true' }, 12],
  ]) {assert.throws(() => provenanceOptions(attrs), { status });}
});

test('Provenance records distinct image materials and emits both statement versions', () => {
  const imageDigest = 'sha256:' + 'a'.repeat(64);
  const image = { manifestDigest: imageDigest, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } };
  const subjects = [{ name: 'example', digest: { sha256: 'b'.repeat(64) } }];
  const dockerfile = 'FROM scratch\n';
  for (const version of ['v1', 'v0.2']) {
    const options = provenanceOptions({ 'attest:provenance': 'mode=max,version=' + version + ',builder-id=builder' });
    const record = newProvenance(options, { filename: 'Dockerfile', target: 'release', 'build-arg:VERSION': '1' }, dockerfile);
    record.finished = '2026-01-01T00:00:00Z';
    recordImageMaterial(record, 'example@' + imageDigest, image);
    recordImageMaterial(record, 'example@' + imageDigest, image);
    assert.equal(record.materials.length, 1);
    assert.equal(record.materials[0].digest.sha256, 'a'.repeat(64));
    assert.match(record.materials[0].uri, /digest=sha256%3A/);
    assert.equal(record.dockerfile.digest, 'sha256:' + createHash('sha256').update(dockerfile).digest('hex'));
    const statement = provenanceStatement(record, 'linux/arm64/v8', subjects);
    assert.equal(statement.predicateType, 'https://slsa.dev/provenance/' + version);
    assert.deepEqual(statement.subject, subjects);
    assert.equal(version === 'v1' ? statement.predicate.runDetails.builder.id : statement.predicate.builder.id, 'builder');
  }
  const minimal = newProvenance(provenanceOptions({ 'attest:provenance': 'mode=min' }),
    { filename: 'Dockerfile', 'build-arg:VERSION': '1' }, dockerfile);
  assert.equal(minimal.dockerfile, undefined);
  assert.deepEqual(minimal.args, { filename: 'Dockerfile' });
  assert.deepEqual(sbomStatement({ predicateType: 'example', predicate: {} }, subjects).subject, subjects);
  assert.deepEqual(sbomStatement({ subject: [{ name: 'custom' }], predicateType: 'example', predicate: {} }, subjects).subject,
    [{ name: 'custom' }]);
});

test('Attestation descriptor creation rejects missing platform records and empty statements', async () => {
  const digest = 'sha256:' + 'c'.repeat(64);
  const variant = { manifestDigest: digest, manifest: {}, platform: { os: 'linux', architecture: 'amd64' } };
  const images = { async readBlob() {return Buffer.from('{}');} };
  await assert.rejects(buildAttestationDescriptors(images, [variant], [], []), { status: 12 });
  await assert.rejects(buildAttestationDescriptors(images, [variant], [{}], []), { status: 3 });
});

test('Attestation attachment rejects incomplete index platform records', async () => {
  const image = { indexDigest: 'sha256:' + 'a'.repeat(64) };
  const images = { async withBlobTransaction(action) {return await action();}, async indexVariants() {return [{}, {}];} };
  await assert.rejects(attachBuildAttestations(images, image, [{}], []), { status: 12 });
});
