import { createHash, randomUUID } from 'node:crypto';
import { arch, platform as hostPlatform } from 'node:os';
import { parseImageReference } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { OciDescriptor, StoredImage } from '../images/types.js';
import type { SbomStatement } from './buildkit-sbom.js';

export class ProvenanceError extends Error {
  constructor(readonly status: number, message: string) {super(message);}
}

export type ProvenanceOptions = {
  version: 'v1' | 'v0.2'; mode: 'min' | 'max'; inlineOnly: boolean; builderId: string; reproducible: boolean; filename: string;
};
export type ProvenanceRecord = {
  options: ProvenanceOptions; invocation: string; started: string; finished: string;
  frontend: string; args: Record<string, string>;
  materials: Array<{ uri: string; digest: Record<string, string> }>;
  builderPlatform: string; dockerfile?: { filename: string; data: string; digest: string };
};
export type BuildAttestationRecord = { provenance?: ProvenanceRecord; sbom?: SbomStatement[] };

function boolean(value: string | undefined, fallback = false): boolean {
  if (value === undefined) {return fallback;}
  if (['true', '1', 't', 'TRUE', 'True', 'T'].includes(value)) {return true;}
  if (['false', '0', 'f', 'FALSE', 'False', 'F'].includes(value)) {return false;}
  throw new ProvenanceError(3, 'Invalid attestation boolean');
}

export function attestationAttributes(attrs: Record<string, string>): Record<string, string> {
  const result = { ...attrs };
  for (const [key, value] of Object.entries(attrs)) {
    const name = key.match(/^build-arg:BUILDKIT_ATTEST_(PROVENANCE|SBOM)$/)?.[1];
    if (name && !Object.hasOwn(result, 'attest:' + name.toLowerCase())) {result['attest:' + name.toLowerCase()] = value;}
  }
  return result;
}

export function provenanceOptions(attrs: Record<string, string>): ProvenanceOptions | undefined {
  let result: ProvenanceOptions | undefined;
  for (const [key, value] of Object.entries(attestationAttributes(attrs))) {
    if (!key.startsWith('attest:')) {continue;}
    if (key === 'attest:sbom') {continue;}
    if (key !== 'attest:provenance') {throw new ProvenanceError(12, 'Unsupported attestation type: ' + key.slice(7));}
    const fields = Object.fromEntries(value.split(',').filter(Boolean).map((field) => {
      const split = field.indexOf('=');
      return split < 0 ? [field, 'true'] : [field.slice(0, split), field.slice(split + 1)];
    }));
    if (boolean(fields.disabled)) {continue;}
    const allowed = new Set(['type', 'mode', 'version', 'inline-only', 'builder-id', 'reproducible', 'complete-materials', 'disabled', 'filename']);
    if (Object.keys(fields).some((field) => !allowed.has(field))) {throw new ProvenanceError(12, 'Unsupported provenance option');}
    const mode = fields.mode === 'full' ? 'max' : fields.mode ?? 'max';
    if (mode !== 'min' && mode !== 'max') {throw new ProvenanceError(3, 'Invalid provenance mode');}
    if (boolean(fields['complete-materials'])) {throw new ProvenanceError(12, 'Complete provenance materials are unavailable');}
    const version = fields.version ?? 'v1';
    if (version !== 'v1' && version !== 'v0.2') {throw new ProvenanceError(3, 'Invalid provenance version');}
    const filename = fields.filename ?? 'provenance.json';
    if (!filename || filename === '.' || filename === '..' || /[/\\\0]/.test(filename)) {throw new ProvenanceError(3, 'Invalid provenance filename');}
    result = { version, mode, inlineOnly: boolean(fields['inline-only']), builderId: fields['builder-id'] ?? '',
      reproducible: boolean(fields.reproducible), filename };
  }
  return result;
}

export function newProvenance(options: ProvenanceOptions, attrs: Record<string, string>, dockerfile: string): ProvenanceRecord {
  const args = Object.fromEntries(Object.entries(attrs).filter(([key]) => ['filename', 'target', 'platform'].includes(key)
    || (options.mode === 'max' && /^(?:build-arg|label):/.test(key))));
  const source = Buffer.from(dockerfile);
  return { options, invocation: randomUUID(), started: new Date().toISOString(), finished: '',
    frontend: 'dockerfile.v0', args, materials: [],
    builderPlatform: hostPlatform() + '/' + (arch() === 'x64' ? 'amd64' : arch()),
    ...(options.mode === 'max' ? { dockerfile: { filename: attrs.filename ?? 'Dockerfile', data: source.toString('base64'),
      digest: 'sha256:' + createHash('sha256').update(source).digest('hex') } } : {}) };
}

export function recordImageMaterial(record: ProvenanceRecord, reference: string, image: StoredImage): void {
  const uri = imagePurl(reference, image.platform);
  const [algorithm, value] = image.manifestDigest.split(':');
  if (!algorithm || !value || record.materials.some((item) => item.uri === uri && item.digest[algorithm] === value)) {return;}
  record.materials.push({ uri, digest: { [algorithm]: value } });
}

function imagePurl(reference: string, platform: StoredImage['platform']): string {
  const parsed = parseImageReference(reference);
  const name = parsed.familiarName;
  const version = parsed.digest ? (parsed.tag ? '@' + parsed.tag : '') : '@' + (parsed.tag ?? 'latest');
  const qualifiers = new URLSearchParams();
  if (parsed.digest) {qualifiers.set('digest', parsed.digest);}
  qualifiers.set('platform', [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/'));
  return 'pkg:docker/' + name + version + '?' + qualifiers.toString();
}

function digest(data: Buffer): string {return 'sha256:' + createHash('sha256').update(data).digest('hex');}

async function writeJson(images: ImageStore, value: unknown, mediaType: string): Promise<OciDescriptor> {
  const data = Buffer.from(JSON.stringify(value));
  const hash = digest(data);
  await images.putBlobBuffer(hash, data);
  return { mediaType, digest: hash, size: data.length };
}

function predicate(record: ProvenanceRecord, _platform: string): unknown {
  const { options, invocation, started, finished, frontend, args, materials, builderPlatform, dockerfile } = record;
  const request = { frontend, args };
  const buildType = 'urn:docker-typescript:build:v1';
  if (options.version === 'v0.2') {
    return { buildType, builder: { id: options.builderId }, invocation: {
      configSource: { entryPoint: args.filename ?? 'Dockerfile' }, parameters: request, environment: { platform: builderPlatform },
    }, ...(dockerfile ? { buildConfig: { dockerfile } } : {}), materials: materials.map(({ uri, digest }) => ({ uri, digest })), metadata: {
      buildInvocationId: invocation, buildStartedOn: started, buildFinishedOn: finished,
      completeness: { parameters: false, environment: true, materials: false }, reproducible: options.reproducible,
    } };
  }
  return { buildDefinition: { buildType, externalParameters: { configSource: { path: args.filename ?? 'Dockerfile' }, request },
    internalParameters: { builderPlatform, ...(dockerfile ? { buildConfig: { dockerfile } } : {}) }, resolvedDependencies: materials },
  runDetails: { builder: { id: options.builderId }, metadata: { invocationId: invocation, startedOn: started, finishedOn: finished,
    buildkit_completeness: { request: false, resolvedDependencies: false }, buildkit_reproducible: options.reproducible } } };
}

export function provenanceStatement(record: ProvenanceRecord, platform: string,
  subjects: Array<{ name: string; digest: Record<string, string> }>): object {
  return { _type: 'https://in-toto.io/Statement/v1', subject: subjects,
    predicateType: 'https://slsa.dev/provenance/' + record.options.version, predicate: predicate(record, platform) };
}

export function sbomStatement(sbom: SbomStatement, subjects: unknown[]): object {
  return { _type: 'https://in-toto.io/Statement/v1', subject: Array.isArray(sbom.subject) && sbom.subject.length ? sbom.subject : subjects,
    predicateType: sbom.predicateType, predicate: sbom.predicate };
}

export async function buildAttestationDescriptors(images: ImageStore, variants: readonly StoredImage[],
  records: readonly BuildAttestationRecord[], names: readonly string[]): Promise<{
    manifests: OciDescriptor[]; attestations: Array<{ manifest: OciDescriptor; blobs: OciDescriptor[] }>;
  }> {
  if (variants.length !== records.length) {throw new ProvenanceError(12, 'Provenance platform records are incomplete');}
  const manifests: OciDescriptor[] = [];
  const attestations: Array<{ manifest: OciDescriptor; blobs: OciDescriptor[] }> = [];
  for (const [index, variant] of variants.entries()) {
    const record = records[index]!;
    const platform = [variant.platform.os, variant.platform.architecture, variant.platform.variant].filter(Boolean).join('/');
    const bytes = await images.readBlob(variant.manifestDigest, 16 * 1024 * 1024);
    manifests.push({ mediaType: variant.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
      digest: variant.manifestDigest, size: bytes.length, platform: variant.platform });
    const subjects = (names.length ? names.map((name) => imagePurl(name, variant.platform)) : ['_']).map((name) => ({
      name, digest: { sha256: variant.manifestDigest.slice('sha256:'.length) },
    }));
    const statements: Array<{ value: object; predicateType: string }> = [];
    if (record.provenance) {
      statements.push({ value: provenanceStatement(record.provenance, platform, subjects),
        predicateType: 'https://slsa.dev/provenance/' + record.provenance.options.version });
    }
    for (const sbom of record.sbom ?? []) {statements.push({ value: sbomStatement(sbom, subjects), predicateType: sbom.predicateType });}
    if (!statements.length) {throw new ProvenanceError(3, 'Empty build attestation');}
    const layers: OciDescriptor[] = [];
    const blobs: OciDescriptor[] = [];
    for (const statement of statements) {
      const blob = await writeJson(images, statement.value, 'application/vnd.in-toto+json');
      blobs.push(blob);
      layers.push({ ...blob, annotations: { 'in-toto.io/predicate-type': statement.predicateType } });
    }
    const config = await writeJson(images, { architecture: 'unknown', os: 'unknown',
      rootfs: { type: 'layers', diff_ids: blobs.map((blob) => blob.digest) } }, 'application/vnd.oci.image.config.v1+json');
    const manifest = await writeJson(images, { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config, layers }, 'application/vnd.oci.image.manifest.v1+json');
    const descriptor: OciDescriptor = { ...manifest, platform: { os: 'unknown', architecture: 'unknown' },
      annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': variant.manifestDigest } };
    manifests.push(descriptor);
    attestations.push({ manifest: descriptor, blobs: [config, ...blobs] });
  }
  return { manifests, attestations };
}

export async function attachBuildAttestations(images: ImageStore, image: StoredImage, records: readonly BuildAttestationRecord[],
  names: readonly string[]): Promise<StoredImage> {
  return images.withBlobTransaction(async () => {
    const variants = image.indexDigest ? await images.indexVariants(image.indexDigest) : [image];
    if (variants.length !== records.length) {throw new ProvenanceError(12, 'Provenance platform records are incomplete');}
    const { manifests, attestations } = await buildAttestationDescriptors(images, variants, records, names);
    const index = await writeJson(images, { schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests },
      'application/vnd.oci.image.index.v1+json');
    const saved: StoredImage[] = [];
    for (const [position, variant] of variants.entries()) {
      const attestation = attestations[position]!;
      saved.push(await images.commit({ ...variant, repoTags: [], repoDigests: [], indexDigest: index.digest,
        indexBlobs: [index], attestationManifests: [attestation.manifest], attestationBlobs: attestation.blobs }));
    }
    return saved[0]!;
  });
}
