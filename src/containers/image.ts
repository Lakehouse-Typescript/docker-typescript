import { type ImageStore } from '../images/store.js';
import { type StoredImage } from '../images/types.js';
import { type StoredContainer } from './types.js';

export function containerImageSnapshot(image: StoredImage): StoredImage {
  const { id, configDigest, manifestDigest, parentId, registry, repository, platform, manifest, config, size, lastTagTime } = image;
  return { id, configDigest, manifestDigest, ...(parentId ? { parentId } : {}), registry, repository, platform,
    manifest, config, size, lastTagTime, indexDigest: null, indexBlobs: [], repoTags: [], repoDigests: [] };
}

export function containerImage(images: ImageStore, container: StoredContainer): Promise<StoredImage> {
  return container.imageSnapshot ? Promise.resolve(container.imageSnapshot) : images.find(container.imageId);
}
