import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { getRegistryOrigin, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { RegistryClient } from './registry-client.js';
import { ImageStore } from './store.js';
import { type ImagePullProgress, type OciPlatform, type RegistryAuth, type StoredImage } from './types.js';

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export type PushImageOptions = Readonly<{
  tag?: string;
  platform?: string;
  insecureRegistries?: readonly string[];
  auth?: RegistryAuth;
  signal?: AbortSignal;
  onProgress?: (event: ImagePullProgress) => void | Promise<void>;
}>;

export async function pushImage(store: ImageStore, name: string, options: PushImageOptions = {}): Promise<void> {
  const reference = parseImageReference(name);
  const origin = getRegistryOrigin(reference, options.insecureRegistries ?? []);
  const platform = parsePlatform(options.platform);
  const images = await store.list();
  let targetTag: string | undefined;
  if (options.tag !== undefined && options.tag !== '') {
    const parsedTag = parseImageReference(reference.familiarName, options.tag);
    if (!parsedTag.tag || parsedTag.digest) {throw new ImageEngineError(400, 'tag must be a valid image tag');}
    targetTag = imageReferenceTag(reference, parsedTag.tag);
  }
  const targets: Array<Readonly<{ image: StoredImage; tag: string }>> = [];

  for (const image of images) {
    for (const tag of image.repoTags) {
      const taggedReference = parseImageReference(tag);
      if (taggedReference.registry !== reference.registry || taggedReference.repository !== reference.repository) {continue;}
      if (targetTag && tag !== targetTag) {continue;}
      if (platform && !platformMatches(image.platform, platform)) {continue;}
      targets.push({ image, tag: taggedReference.tag ? imageReferenceTag(taggedReference) : imageReferenceTag(taggedReference, 'latest') });
    }
  }
  targets.sort((left, right) => left.tag.localeCompare(right.tag));
  if (targets.length === 0) {throw new ImageNotFoundError(targetTag ?? reference.familiarName);}

  const client = new RegistryClient(origin, options.auth);
  const pushedBlobs = new Set<string>();
  for (const target of targets) {
    await report(options, { status: 'The push refers to repository [' + reference.familiarName + ']' });
    const descriptors = [target.image.manifest.config, ...target.image.manifest.layers];
    for (const descriptor of descriptors) {
      if (pushedBlobs.has(descriptor.digest)) {continue;}
      if (!await store.hasBlob(descriptor.digest, descriptor.size)) {
        throw new ImageEngineError(500, 'Local image is missing verified blob ' + descriptor.digest);
      }
      const layerId = shortDigest(descriptor.digest);
      await report(options, { status: 'Preparing', id: layerId });
      const alreadyPresent = await client.pushBlob(
        reference.repository,
        descriptor.digest,
        store.blobPath(descriptor.digest),
        descriptor.size,
        options.signal,
      );
      await report(options, { status: alreadyPresent ? 'Layer already exists' : 'Pushed', id: layerId });
      pushedBlobs.add(descriptor.digest);
    }

    const manifestDigest = normalizeDigest(target.image.manifestDigest);
    if (!await store.hasBlob(manifestDigest)) {
      throw new ImageEngineError(500, 'Local image is missing its verified manifest ' + manifestDigest);
    }
    const manifestBytes = await store.readBlob(manifestDigest, MAX_MANIFEST_BYTES);
    const mediaType = target.image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json';
    const tag = target.tag.slice(target.tag.lastIndexOf(':') + 1);
    await client.pushManifest(reference.repository, tag, mediaType, manifestDigest, manifestBytes, options.signal);
    await report(options, { status: 'Pushed', id: tag });
  }
}

export async function pushImageByDigest(
  store: ImageStore,
  name: string,
  image: StoredImage,
  options: PushImageOptions = {},
): Promise<void> {
  const reference = parseImageReference(name);
  const origin = getRegistryOrigin(reference, options.insecureRegistries ?? []);
  const client = new RegistryClient(origin, options.auth);
  const pushedBlobs = new Set<string>();
  const descriptors = [image.manifest.config, ...image.manifest.layers];
  await report(options, { status: 'The push refers to repository [' + reference.familiarName + ']' });
  for (const descriptor of descriptors) {
    if (pushedBlobs.has(descriptor.digest)) {continue;}
    if (!await store.hasBlob(descriptor.digest, descriptor.size)) {
      throw new ImageEngineError(500, 'Local image is missing verified blob ' + descriptor.digest);
    }
    const layerId = shortDigest(descriptor.digest);
    await report(options, { status: 'Preparing', id: layerId });
    const alreadyPresent = await client.pushBlob(
      reference.repository,
      descriptor.digest,
      store.blobPath(descriptor.digest),
      descriptor.size,
      options.signal,
    );
    await report(options, { status: alreadyPresent ? 'Layer already exists' : 'Pushed', id: layerId });
    pushedBlobs.add(descriptor.digest);
  }
  const manifestDigest = normalizeDigest(image.manifestDigest);
  if (!await store.hasBlob(manifestDigest)) {
    throw new ImageEngineError(500, 'Local image is missing its verified manifest ' + manifestDigest);
  }
  const manifestBytes = await store.readBlob(manifestDigest, MAX_MANIFEST_BYTES);
  const mediaType = image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json';
  await client.pushManifest(reference.repository, manifestDigest, mediaType, manifestDigest, manifestBytes, options.signal);
  await report(options, { status: 'Pushed', id: manifestDigest });
}

function parsePlatform(value: string | undefined): OciPlatform | undefined {
  if (!value) {return undefined;}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'platform must be a JSON-encoded OCI platform');}
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ImageEngineError(400, 'platform must be a JSON-encoded OCI platform object');
  }
  const platform = parsed as Record<string, unknown>;
  if (typeof platform.os !== 'string' || typeof platform.architecture !== 'string') {
    throw new ImageEngineError(400, 'platform requires os and architecture');
  }
  if (platform.variant !== undefined && typeof platform.variant !== 'string') {
    throw new ImageEngineError(400, 'platform variant must be a string');
  }
  return {
    os: platform.os.toLowerCase(),
    architecture: normalizeArchitecture(platform.architecture.toLowerCase()),
    ...(typeof platform.variant === 'string' ? { variant: platform.variant } : {}),
  };
}

function platformMatches(actual: OciPlatform, requested: OciPlatform): boolean {
  return actual.os === requested.os && normalizeArchitecture(actual.architecture) === normalizeArchitecture(requested.architecture)
    && (requested.variant === undefined || actual.variant === requested.variant);
}

function normalizeArchitecture(value: string): string {
  return ({ x64: 'amd64', x86_64: 'amd64', aarch64: 'arm64', armv7l: 'arm' } as Record<string, string>)[value] ?? value;
}

function shortDigest(value: string): string {
  return value.slice(value.indexOf(':') + 1, value.indexOf(':') + 13);
}

async function report(options: PushImageOptions, event: ImagePullProgress): Promise<void> {
  if (options.onProgress) {await options.onProgress(event);}
}
