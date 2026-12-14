import { arch as hostArchitecture, platform as hostOperatingSystem } from 'node:os';
import { ImageEngineError } from './errors.js';
import { normalizeDigest } from './reference.js';
import { type ImageStore } from './store.js';
import { type OciDescriptor, type OciPlatform, type StoredImage } from './types.js';

const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_STATEMENT_BYTES = 80 * 1024 * 1024;
const ATTESTATION_REFERENCE_TYPE = 'vnd.docker.reference.type';
const ATTESTATION_REFERENCE_DIGEST = 'vnd.docker.reference.digest';

export type ImageAttestationOptions = Readonly<{
  platform?: string;
  types: readonly string[];
  includeStatement: boolean;
}>;

export async function getImageAttestations(
  store: ImageStore,
  reference: string,
  options: ImageAttestationOptions,
): Promise<readonly Record<string, unknown>[]> {
  const image = await store.find(reference);
  const target = options.platform === undefined ? defaultPlatform() : parsePlatform(options.platform);
  const images = await store.list();
  const variants = image.indexDigest
    ? images.filter((candidate) => candidate.indexDigest === image.indexDigest)
    : images.filter((candidate) => candidate.id === image.id);
  const selected = selectVariant(variants, target);
  if (!selected) {
    throw new ImageEngineError(404, 'No image manifest found for platform ' + formatPlatform(target));
  }

  const manifests = await attestationDescriptors(store, selected);
  const statements: Record<string, unknown>[] = [];
  for (const manifestDescriptor of manifests) {
    const referencedDigest = manifestDescriptor.annotations?.[ATTESTATION_REFERENCE_DIGEST];
    if (referencedDigest && referencedDigest !== selected.manifestDigest) {continue;}
    const manifestBytes = await store.readBlob(manifestDescriptor.digest, MAX_MANIFEST_BYTES);
    const manifestValue = parseJsonObject(manifestBytes, 'attestation manifest');
    if (!Array.isArray(manifestValue.layers)) {throw new ImageEngineError(500, 'Attestation manifest has no layers');}
    for (const rawDescriptor of manifestValue.layers) {
      const descriptor = parseDescriptor(rawDescriptor);
      if (descriptor.mediaType !== 'application/vnd.in-toto+json') {continue;}
      let predicateType = descriptor.annotations?.['in-toto.io/predicate-type'];
      if (!options.includeStatement) {
        if (!predicateType || (options.types.length > 0 && !options.types.includes(predicateType))) {continue;}
        statements.push({ Descriptor: apiDescriptor(descriptor), PredicateType: predicateType });
        continue;
      }
      const statementBytes = await store.readBlob(descriptor.digest, MAX_STATEMENT_BYTES);
      const statement = parseJsonObject(statementBytes, 'in-toto statement');
      predicateType = typeof statement.predicateType === 'string' ? statement.predicateType : undefined;
      if (!predicateType) {throw new ImageEngineError(500, 'In-toto statement has no predicateType');}
      if (options.types.length > 0 && !options.types.includes(predicateType)) {continue;}
      statements.push({
        Descriptor: apiDescriptor(descriptor),
        PredicateType: predicateType,
        Statement: statement,
      });
    }
  }
  return statements;
}

async function attestationDescriptors(store: ImageStore, image: StoredImage): Promise<readonly OciDescriptor[]> {
  if (image.attestationManifests) {return image.attestationManifests;}
  if (!image.indexDigest) {return [];}
  const indexBytes = await store.readBlob(image.indexDigest, MAX_INDEX_BYTES);
  const index = parseJsonObject(indexBytes, 'image index');
  if (!Array.isArray(index.manifests)) {return [];}
  const descriptors = index.manifests.map(parseDescriptor);
  return descriptors.filter((descriptor) =>
    descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] === 'attestation-manifest'
    && descriptor.annotations[ATTESTATION_REFERENCE_DIGEST] === image.manifestDigest);
}

function selectVariant(images: readonly StoredImage[], target: OciPlatform): StoredImage | undefined {
  return [...images].sort((left, right) => Number(Boolean(left.platform.variant)) - Number(Boolean(right.platform.variant)))
    .find((image) => image.platform.os === target.os
      && image.platform.architecture === target.architecture
      && (target.variant === undefined || image.platform.variant === target.variant));
}

function parsePlatform(value: string): OciPlatform {
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'platform must be a JSON-encoded OCI platform');}
  if (!isRecord(parsed) || typeof parsed.os !== 'string' || !parsed.os.trim()
    || typeof parsed.architecture !== 'string' || !parsed.architecture.trim()
    || (parsed.variant !== undefined && typeof parsed.variant !== 'string')) {
    throw new ImageEngineError(400, 'platform requires os and architecture');
  }
  return {
    os: parsed.os.toLowerCase(),
    architecture: normalizeArchitecture(parsed.architecture.toLowerCase()),
    ...(typeof parsed.variant === 'string' && parsed.variant ? { variant: parsed.variant } : {}),
  };
}

function defaultPlatform(): OciPlatform {
  return {
    os: hostOperatingSystem(),
    architecture: normalizeArchitecture(hostArchitecture()),
  };
}

function normalizeArchitecture(value: string): string {
  return ({ x64: 'amd64', x86_64: 'amd64', aarch64: 'arm64', i386: '386', i686: '386' } as Record<string, string>)[value] ?? value;
}

function formatPlatform(platform: OciPlatform): string {
  return platform.os + '/' + platform.architecture + (platform.variant ? '/' + platform.variant : '');
}

function parseDescriptor(value: unknown): OciDescriptor {
  if (!isRecord(value) || typeof value.mediaType !== 'string' || typeof value.digest !== 'string'
    || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new ImageEngineError(500, 'Attestation contains an invalid OCI descriptor');
  }
  const annotations = isRecord(value.annotations)
    ? Object.fromEntries(Object.entries(value.annotations).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  return {
    mediaType: value.mediaType,
    digest: normalizeDigest(value.digest),
    size: value.size,
    ...(Array.isArray(value.urls) && value.urls.every((url) => typeof url === 'string') ? { urls: value.urls as string[] } : {}),
    ...(typeof value.data === 'string' ? { data: value.data } : {}),
    ...(isRecord(value.platform) && typeof value.platform.os === 'string' && typeof value.platform.architecture === 'string'
      ? { platform: {
        os: value.platform.os,
        architecture: value.platform.architecture,
        ...(typeof value.platform.variant === 'string' ? { variant: value.platform.variant } : {}),
        ...(typeof value.platform['os.version'] === 'string' ? { osVersion: value.platform['os.version'] } : {}),
        ...(Array.isArray(value.platform['os.features']) && value.platform['os.features'].every((feature) => typeof feature === 'string')
          ? { osFeatures: value.platform['os.features'] as string[] } : {}),
      } } : {}),
    ...(typeof value.artifactType === 'string' ? { artifactType: value.artifactType } : {}),
    ...(annotations && Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

function apiDescriptor(descriptor: OciDescriptor): Record<string, unknown> {
  return {
    mediaType: descriptor.mediaType,
    digest: descriptor.digest,
    size: descriptor.size,
    ...(descriptor.urls ? { urls: descriptor.urls } : {}),
    ...(descriptor.data !== undefined ? { data: descriptor.data } : {}),
    ...(descriptor.platform ? { platform: apiPlatform(descriptor.platform) } : {}),
    ...(descriptor.artifactType ? { artifactType: descriptor.artifactType } : {}),
    ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
  };
}

function apiPlatform(platform: OciPlatform): Record<string, unknown> {
  return {
    os: platform.os,
    architecture: platform.architecture,
    ...(platform.variant ? { variant: platform.variant } : {}),
    ...(platform.osVersion ? { 'os.version': platform.osVersion } : {}),
    ...(platform.osFeatures ? { 'os.features': platform.osFeatures } : {}),
  };
}

function parseJsonObject(bytes: Buffer, kind: string): Record<string, unknown> {
  let value: unknown;
  try {value = JSON.parse(bytes.toString('utf8')) as unknown;}
  catch {throw new ImageEngineError(500, 'Stored ' + kind + ' is not valid JSON');}
  if (!isRecord(value)) {throw new ImageEngineError(500, 'Stored ' + kind + ' must be a JSON object');}
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
