import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { matchesOciPlatform } from './platform.js';
import { completeImageIndex } from './archive.js';
import { getRegistryOrigin, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { RegistryClient } from './registry-client.js';
import { ImageStore } from './store.js';
import { type ImagePullProgress, type OciPlatform, type RegistryAuth, type StoredImage } from './types.js';

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export type PushImageOptions = Readonly<{
  tag?: string;
  pushByDigest?: boolean;
  platform?: string;
  insecureRegistries?: readonly string[];
  auth?: RegistryAuth;
  signal?: AbortSignal;
  onProgress?: (event: ImagePullProgress) => void | Promise<void>;
}>;

export async function pushImage(store: ImageStore, name: string, options: PushImageOptions = {}): Promise<void> {
  return store.withBlobTransaction(() => pushImageTransaction(store, name, options));
}

async function pushImageTransaction(store: ImageStore, name: string, options: PushImageOptions): Promise<void> {
  const reference = parseImageReference(name);
  const origin = getRegistryOrigin(reference, options.insecureRegistries ?? []);
  const platform = parsePlatform(options.platform);
  const images = await store.list();
  let targetTag: string | undefined;
  if (reference.digest) {throw new ImageEngineError(400, 'Push requires a repository or tag, not a digest');}
  if (options.tag && reference.tag && options.tag !== reference.tag) {
    throw new ImageEngineError(400, 'Conflicting image push tags');
  }
  const requestedTag = options.tag || reference.tag;
  if (requestedTag) {
    const parsedTag = parseImageReference(reference.familiarName, requestedTag);
    if (!parsedTag.tag || parsedTag.digest) {throw new ImageEngineError(400, 'tag must be a valid image tag');}
    targetTag = imageReferenceTag(reference, parsedTag.tag);
  }
  const targets: Array<Readonly<{ image: StoredImage; tag: string }>> = [];

  for (const image of images) {
    for (const tag of image.repoTags) {
      const taggedReference = parseImageReference(tag);
      if (taggedReference.registry !== reference.registry || taggedReference.repository !== reference.repository) {continue;}
      if (targetTag && tag !== targetTag) {continue;}
      if (platform && !matchesOciPlatform(image.platform, platform)) {continue;}
      targets.push({ image, tag: taggedReference.tag ? imageReferenceTag(taggedReference) : imageReferenceTag(taggedReference, 'latest') });
    }
  }
  targets.sort((left, right) => left.tag.localeCompare(right.tag));
  if (targets.length === 0) {throw new ImageNotFoundError(targetTag ?? reference.familiarName);}

  const client = new RegistryClient(origin, options.auth);
  const pushedBlobs = new Set<string>();
  const pushedTags = new Set<string>();
  for (const target of targets) {
    if (pushedTags.has(target.tag)) {continue;}
    pushedTags.add(target.tag);
    await report(options, { status: 'The push refers to repository [' + reference.familiarName + ']' });
    const targetImage = await store.find(target.tag, platform
      ? [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/') : undefined);
    const variants = !platform && targetImage.indexDigest ? await store.indexVariants(targetImage.indexDigest) : [targetImage];
    if (!platform && targetImage.indexDigest) {
      const index = await completeImageIndex(store, targetImage.indexDigest, new Set(variants.map((image) => image.manifestDigest)));
      if (index) {
        const imageManifests = new Map(variants.map((image) => [image.manifestDigest, image]));
        const manifestTypes = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
        for (const descriptor of index.blobs) {
          if (manifestTypes.has(descriptor.mediaType) || pushedBlobs.has(descriptor.digest)) {continue;}
          await client.pushBlob(reference.repository, descriptor.digest, store.blobPath(descriptor.digest), descriptor.size, options.signal);
          pushedBlobs.add(descriptor.digest);
        }
        for (const descriptor of [...index.blobs].reverse()) {
          if (!manifestTypes.has(descriptor.mediaType) || descriptor.digest === index.descriptor.digest) {continue;}
          const image = imageManifests.get(descriptor.digest);
          if (image) {await pushImageByDigest(store, reference.familiarName, image, options);}
          else {
            const bytes = await store.readBlob(descriptor.digest, MAX_MANIFEST_BYTES);
            await client.pushManifest(reference.repository, descriptor.digest, descriptor.mediaType, descriptor.digest, bytes, options.signal);
          }
        }
        const bytes = await store.readBlob(index.descriptor.digest, MAX_MANIFEST_BYTES);
        const tag = target.tag.slice(target.tag.lastIndexOf(':') + 1);
        const manifestTarget = options.pushByDigest ? index.descriptor.digest : tag;
        await client.pushManifest(reference.repository, manifestTarget, index.descriptor.mediaType, index.descriptor.digest, bytes, options.signal);
        await report(options, { status: 'Pushed', id: manifestTarget });
        continue;
      }
      if (variants.length > 1) {throw new ImageEngineError(400, 'The image index is incomplete and cannot be pushed');}
    }
    if (options.pushByDigest) {await pushImageByDigest(store, reference.familiarName, targetImage, options); continue;}
    const descriptors = [targetImage.manifest.config, ...targetImage.manifest.layers];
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

    const manifestDigest = normalizeDigest(targetImage.manifestDigest);
    if (!await store.hasBlob(manifestDigest)) {
      throw new ImageEngineError(500, 'Local image is missing its verified manifest ' + manifestDigest);
    }
    const manifestBytes = await store.readBlob(manifestDigest, MAX_MANIFEST_BYTES);
    const mediaType = targetImage.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json';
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
  return store.withBlobTransaction(() => pushImageByDigestTransaction(store, name, image, options));
}

async function pushImageByDigestTransaction(store: ImageStore, name: string, image: StoredImage, options: PushImageOptions): Promise<void> {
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
    architecture: platform.architecture.toLowerCase(),
    ...(typeof platform.variant === 'string' ? { variant: platform.variant } : {}),
  };
}

function shortDigest(value: string): string {
  return value.slice(value.indexOf(':') + 1, value.indexOf(':') + 13);
}

async function report(options: PushImageOptions, event: ImagePullProgress): Promise<void> {
  if (options.onProgress) {await options.onProgress(event);}
}
