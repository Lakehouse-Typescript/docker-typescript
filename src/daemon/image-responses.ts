import { isJsonObject } from '../containers/store.js';
import { compareApiVersions } from '../engine/api-version.js';
import { ImageEngineError } from '../images/errors.js';
import { hostOciPlatform } from '../images/platform.js';
import { normalizeDigest, parseImageReference } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { ImageSummary, OciDescriptor, OciPlatform, StoredImage } from '../images/types.js';

const MAX_IMAGE_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_MANIFEST_BYTES = 64 * 1024 * 1024;

/** Describes the index that an image was pulled or built with. */
export async function imageIndexDescriptor(images: ImageStore, digest: string): Promise<Record<string, unknown>> {
  const bytes = await images.readBlob(digest, MAX_IMAGE_INDEX_BYTES);
  let value: unknown;
  try {value = JSON.parse(bytes.toString('utf8')) as unknown;}
  catch {throw new ImageEngineError(500, 'Stored image index is not valid JSON');}
  const mediaType = isJsonObject(value) && typeof value.mediaType === 'string'
    ? value.mediaType
    : 'application/vnd.oci.image.index.v1+json';
  return { mediaType, digest, size: bytes.byteLength };
}

/** Makes one entry of the platforms that share a tag. It stands for the platform of this computer, as in Docker. */
export function mergePlatforms(summaries: readonly ImageSummary[], metadata: Readonly<{
  indexDigests: ReadonlyMap<string, string>; defaultImages: ReadonlySet<string>;
}>): readonly ImageSummary[] {
  const groups = new Map<string, ImageSummary[]>();
  for (const summary of summaries) {
    const index = metadata.indexDigests.get(summary.Id);
    const key = index ? JSON.stringify([index, summary.RepoTags, summary.RepoDigests]) : summary.Id;
    const group = groups.get(key);
    if (group) {group.push(summary);} else {groups.set(key, [summary]);}
  }
  return [...groups.values()].map((group) => {
    const shown = group.find((summary) => metadata.defaultImages.has(summary.Id)) ?? group[0]!;
    const sum = (field: 'Size' | 'SharedSize' | 'Containers'): number => group.reduce((total, summary) => total + summary[field], 0);
    return { ...shown, Size: sum('Size'), SharedSize: shown.SharedSize < 0 ? -1 : sum('SharedSize'), Containers: sum('Containers') };
  });
}

/** Leaves the fields out of a list entry that the API version of the client does not have. */
export function listedImage(image: Readonly<Record<string, unknown>>, apiVersion: string): Record<string, unknown> {
  const { Descriptor, Containers, ...rest } = image;
  const before = (version: string): boolean => compareApiVersions(apiVersion, version) < 0;
  return {
    ...rest,
    // The number was not known before.
    Containers: before('1.51') ? -1 : Containers,
    ...(before('1.44') ? { VirtualSize: image.Size } : {}),
    ...(Descriptor && !before('1.48') ? { Descriptor } : {}),
  };
}

/** Older clients expect fields in the details of an image that Docker no longer has. */
export function inspectedImage(image: Readonly<Record<string, unknown>>, apiVersion: string): Record<string, unknown> {
  // Only images that a registry holds have such a digest.
  const sources = [...new Set((image.RepoDigests as readonly string[] | undefined ?? []).map((digest) => {
    const { registry, repository } = parseImageReference(digest);
    return registry + '/' + repository;
  }))];
  const { Author, GraphDriver, Parent, Descriptor, ...rest } = image;
  const before = (version: string): boolean => compareApiVersions(apiVersion, version) < 0;
  return {
    ...rest,
    ...(Author || before('1.52') ? { Author } : {}),
    ...(sources.length && !before('1.53') ? { Identity: { Pull: sources.map((Repository) => ({ Repository })) } } : {}),
    ...(before('1.52') ? { Parent, GraphDriver, DockerVersion: '' } : {}),
    ...(before('1.44') ? { VirtualSize: image.Size, Container: '', ContainerConfig: null } : {}),
    ...(Descriptor && !before('1.48') ? { Descriptor } : {}),
  };
}

export function selectImageInspectVariant(variants: readonly StoredImage[], platformValue: string | null): StoredImage {
  let target: OciPlatform;
  if (platformValue === null) {
    target = hostOciPlatform();
  } else {
    let value: unknown;
    try {value = JSON.parse(platformValue) as unknown;}
    catch {throw new ImageEngineError(400, 'platform must be a JSON-encoded OCI platform');}
    if (!isJsonObject(value) || typeof value.os !== 'string' || !value.os.trim()
      || typeof value.architecture !== 'string' || !value.architecture.trim()
      || (value.variant !== undefined && typeof value.variant !== 'string')) {
      throw new ImageEngineError(400, 'platform requires os and architecture');
    }
    target = {
      os: value.os.toLowerCase(),
      architecture: normalizeImageArchitecture(value.architecture.toLowerCase()),
      ...(typeof value.variant === 'string' && value.variant ? { variant: value.variant } : {}),
    };
  }
  const matches = variants.filter((image) => image.platform.os === target.os
    && image.platform.architecture === target.architecture
    && (target.variant === undefined || image.platform.variant === target.variant));
  const selected = matches.find((image) => !image.platform.variant) ?? matches[0];
  if (selected) {return selected;}
  if (platformValue === null && variants.length > 0) {return variants[0]!;}
  throw new ImageEngineError(404, 'No image manifest found for platform ' + target.os + '/' + target.architecture + (target.variant ? '/' + target.variant : ''));
}

function normalizeImageArchitecture(value: string): string {
  return ({ x64: 'amd64', x86_64: 'amd64', aarch64: 'arm64', i386: '386', i686: '386' } as Record<string, string>)[value] ?? value;
}

/** Describes each platform and attestation of an image, and what of them is stored here. */
export async function imageManifestSummaries(images: ImageStore, image: StoredImage,
  containersByImage: ReadonlyMap<string, readonly string[]>): Promise<readonly Record<string, unknown>[]> {
  let descriptors: OciDescriptor[];
  if (image.indexDigest) {
    const bytes = await images.readBlob(image.indexDigest, MAX_IMAGE_INDEX_BYTES);
    let index: unknown;
    try {index = JSON.parse(bytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(500, 'Stored image index is not valid JSON');}
    if (!isJsonObject(index) || !Array.isArray(index.manifests)) {throw new ImageEngineError(500, 'Stored image index has no manifest list');}
    descriptors = index.manifests.map(parseImageSummaryDescriptor);
    if (!descriptors.some((descriptor) => descriptor.digest === image.manifestDigest)) {
      const manifestBytes = await images.readBlob(image.manifestDigest, MAX_IMAGE_MANIFEST_BYTES);
      descriptors.unshift({
        mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
        digest: image.manifestDigest,
        size: manifestBytes.byteLength,
        platform: image.platform,
      });
    }
  } else {
    const manifestBytes = await images.readBlob(image.manifestDigest, MAX_IMAGE_MANIFEST_BYTES);
    descriptors = [{
      mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
      digest: image.manifestDigest,
      size: manifestBytes.byteLength,
      platform: image.platform,
    }];
  }
  const stored = [image, ...image.indexDigest ? await images.indexVariants(image.indexDigest) : []];
  return Promise.all(descriptors.map(async (descriptor) => {
    const variant = stored.find((item) => item.manifestDigest === descriptor.digest);
    const unpacked = variant ? (await images.unpackedLayerSizes(variant)).reduce((sum, size) => sum + size, 0) : 0;
    return imageManifestSummary(images, descriptor, image.platform, unpacked, variant ? containersByImage.get(variant.id) ?? [] : []);
  }));
}

async function imageManifestSummary(
  images: ImageStore,
  descriptor: OciDescriptor,
  fallbackPlatform: StoredImage['platform'],
  unpacked: number,
  containerIds: readonly string[],
): Promise<Record<string, unknown>> {
  const kind = descriptor.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
    || descriptor.artifactType === 'application/vnd.in-toto+json'
    ? 'attestation'
    : ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(descriptor.mediaType)
      ? 'image' : 'unknown';
  let available = await images.hasBlobFile(descriptor.digest, descriptor.size);
  let content = available ? descriptor.size : 0;
  if (available && kind !== 'unknown') {
    const bytes = await images.readBlob(descriptor.digest, MAX_IMAGE_MANIFEST_BYTES);
    let manifest: unknown;
    try {manifest = JSON.parse(bytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(500, 'Stored image manifest is not valid JSON');}
    if (!isJsonObject(manifest) || !isJsonObject(manifest.config) || !Array.isArray(manifest.layers)) {
      throw new ImageEngineError(500, 'Stored image manifest has an invalid shape');
    }
    const children = [parseImageSummaryDescriptor(manifest.config), ...manifest.layers.map(parseImageSummaryDescriptor)];
    for (const child of children) {
      if (child.data !== undefined) {continue;}
      if (await images.hasBlobFile(child.digest, child.size)) {content += child.size;}
      else {available = false;}
    }
  }
  return {
    ID: descriptor.digest,
    Descriptor: apiImageDescriptor(descriptor),
    Available: available,
    Size: { Content: content, Total: content + (kind === 'image' ? unpacked : 0) },
    Kind: kind,
    ...(kind === 'attestation' ? { AttestationData: { For: descriptor.annotations?.['vnd.docker.reference.digest'] ?? '' } } : {}),
    ...(kind === 'image' ? {
      ImageData: {
        Platform: apiImagePlatform(descriptor.platform ?? fallbackPlatform),
        Containers: containerIds,
        Size: { Unpacked: unpacked },
      },
    } : {}),
  };
}

function apiImagePlatform(platform: StoredImage['platform']): Record<string, unknown> {
  return {
    os: platform.os,
    architecture: platform.architecture,
    ...(platform.variant ? { variant: platform.variant } : {}),
    ...(platform.osVersion ? { 'os.version': platform.osVersion } : {}),
    ...(platform.osFeatures ? { 'os.features': platform.osFeatures } : {}),
  };
}

function parseImageSummaryDescriptor(value: unknown): OciDescriptor {
  if (!isJsonObject(value) || typeof value.mediaType !== 'string' || typeof value.digest !== 'string'
    || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new ImageEngineError(500, 'Stored image index contains an invalid OCI descriptor');
  }
  const annotations = isJsonObject(value.annotations)
    ? Object.fromEntries(Object.entries(value.annotations).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  const platform = isJsonObject(value.platform) && typeof value.platform.os === 'string' && typeof value.platform.architecture === 'string'
    ? {
      os: value.platform.os,
      architecture: value.platform.architecture,
      ...(typeof value.platform.variant === 'string' ? { variant: value.platform.variant } : {}),
      ...(typeof value.platform['os.version'] === 'string' ? { osVersion: value.platform['os.version'] } : {}),
      ...(Array.isArray(value.platform['os.features']) && value.platform['os.features'].every((feature) => typeof feature === 'string')
        ? { osFeatures: value.platform['os.features'] as string[] } : {}),
    }
    : undefined;
  return {
    mediaType: value.mediaType,
    digest: normalizeDigest(value.digest),
    size: value.size,
    ...(Array.isArray(value.urls) && value.urls.every((url) => typeof url === 'string') ? { urls: value.urls as string[] } : {}),
    ...(typeof value.data === 'string' ? { data: value.data } : {}),
    ...(platform ? { platform } : {}),
    ...(typeof value.artifactType === 'string' ? { artifactType: value.artifactType } : {}),
    ...(annotations && Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

function apiImageDescriptor(descriptor: OciDescriptor): Record<string, unknown> {
  return {
    mediaType: descriptor.mediaType,
    digest: descriptor.digest,
    size: descriptor.size,
    ...(descriptor.urls ? { urls: descriptor.urls } : {}),
    ...(descriptor.data !== undefined ? { data: descriptor.data } : {}),
    ...(descriptor.platform ? { platform: apiImagePlatform(descriptor.platform) } : {}),
    ...(descriptor.artifactType ? { artifactType: descriptor.artifactType } : {}),
    ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
  };
}
