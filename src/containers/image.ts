import { type ImageStore } from '../images/store.js';
import { type OciPlatform, type StoredImage } from '../images/types.js';
import { type StoredContainer } from './types.js';

export function containerImageSnapshot(image: StoredImage): StoredImage {
  const { id, configDigest, manifestDigest, parentId, registry, repository, platform, manifest, config, size, lastTagTime } = image;
  return { id, configDigest, manifestDigest, ...(parentId ? { parentId } : {}), registry, repository, platform,
    manifest, config, size, lastTagTime, indexDigest: null, indexBlobs: [], repoTags: [], repoDigests: [] };
}

export function containerImage(images: ImageStore, container: StoredContainer): Promise<StoredImage> {
  return container.imageSnapshot ? Promise.resolve(container.imageSnapshot) : images.find(container.imageId);
}

/**
 * Describes a root filesystem that is not stored as an image. With a base image, the result keeps its layers,
 * so changes to the container are measured against that image.
 */
export function rootfsImage(platform: OciPlatform, config: Readonly<Record<string, unknown>>, base?: StoredImage): StoredImage {
  const none = 'sha256:' + '0'.repeat(64);
  const manifest = base?.manifest ?? { schemaVersion: 2,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: none, size: 0 }, layers: [] };
  return {
    id: base?.id ?? none,
    configDigest: base?.configDigest ?? none,
    manifestDigest: base?.manifestDigest ?? none,
    indexDigest: null,
    registry: '',
    repository: '',
    platform,
    repoTags: [],
    repoDigests: [],
    manifest,
    config: { ...base?.config, os: platform.os, architecture: platform.architecture,
      rootfs: base?.config.rootfs ?? { type: 'layers', diff_ids: [] }, config },
    size: base?.size ?? 0,
    lastTagTime: null,
  };
}
