import { createHash } from 'node:crypto';
import { applyImageChanges } from './image-changes.js';
import { ImageEngineError } from './errors.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { saveFilesystemDiff } from './layer-diff.js';
import { resolveImageRootfsSubpath } from '../containers/rootfs.js';
import { containerDiffExclusions } from '../containers/diff.js';
import { containerImage } from '../containers/image.js';
import { ImageStore } from './store.js';
import { type StoredContainer } from '../containers/types.js';
import { asOciLayerDescriptor, type OciImageConfiguration, type OciManifest, type StoredImage } from './types.js';

export type CommitImageOptions = Readonly<{
  repository?: string;
  tag?: string;
  author?: string;
  comment?: string;
  changes?: string;
  config?: Readonly<Record<string, unknown>>;
}>;

export async function commitContainerImage(images: ImageStore, container: StoredContainer, options: CommitImageOptions): Promise<StoredImage> {
  const imageConfig = container.imageConfig.config ?? {};
  const config: Record<string, unknown> = { ...imageConfig, ...container.config, ...(options.config ?? {}) };
  for (const key of ['AttachStdin', 'AttachStdout', 'AttachStderr', 'Tty', 'OpenStdin', 'StdinOnce', 'NetworkDisabled', 'Hostname', 'Image']) {
    delete config[key];
  }
  const { Cmd: command, Entrypoint: entrypoint } = config;
  applyImageChanges(config, options.changes ?? '');
  // Changes cannot take the command away, except with an entrypoint of their own.
  if (!isFilled(config.Entrypoint)) {
    if (!isFilled(config.Cmd) && isFilled(command)) {config.Cmd = command;}
    if (isFilled(entrypoint)) {config.Entrypoint = entrypoint;}
  }
  const tags = options.repository
    ? [imageReferenceTag(parseImageReference(options.repository, options.tag))]
    : [];
  const parent = await containerImage(images, container);
  const diffIds = parent.config.rootfs?.diff_ids;
  if (!diffIds || diffIds.length !== parent.manifest.layers.length) {
    throw new ImageEngineError(500, 'Parent image has inconsistent filesystem layers');
  }
  const lower = await resolveImageRootfsSubpath(images, parent, '.');
  return images.withBlobTransaction(async () => {
    const layer = await saveFilesystemDiff(images, lower, container.rootfsPath, await containerDiffExclusions(container, lower));
    const created = new Date().toISOString();
    const history = [...(parent.config.history ?? [])];
    const historicalLayers = history.filter((item) => !item.empty_layer).length;
    if (historicalLayers > diffIds.length) {throw new ImageEngineError(500, 'Parent image has inconsistent history');}
    for (let index = historicalLayers; index < diffIds.length; index++) {history.push({ created_by: '' });}
    history.push({ created, created_by: 'docker commit', ...(options.author ? { author: options.author } : {}),
      ...(options.comment ? { comment: options.comment } : {}) });
    const { author: _parentAuthor, ...baseConfig } = parent.config;
    const imageConfig: OciImageConfiguration = { ...baseConfig, created, config,
      ...(options.author ? { author: options.author } : {}), rootfs: { type: 'layers', diff_ids: [...diffIds, layer.digest] }, history };
    const configBytes = Buffer.from(JSON.stringify(imageConfig));
    const configDigest = 'sha256:' + createHash('sha256').update(configBytes).digest('hex');
    const manifest: OciManifest = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length },
      layers: [...parent.manifest.layers.map(asOciLayerDescriptor), { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }] };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = 'sha256:' + createHash('sha256').update(manifestBytes).digest('hex');
    await images.putBlobBuffer(configDigest, configBytes);
    await images.putBlobBuffer(manifestDigest, manifestBytes);
    const firstTag = options.repository ? parseImageReference(options.repository, options.tag) : undefined;
    return images.commit({ id: configDigest, configDigest, manifestDigest, parentId: parent.id, indexDigest: null,
      registry: firstTag?.registry ?? '', repository: firstTag?.repository ?? '', platform: parent.platform,
      repoTags: tags, repoDigests: [], manifest, config: imageConfig,
      size: configBytes.length + manifestBytes.length + manifest.layers.reduce((sum, item) => sum + item.size, 0),
      lastTagTime: tags.length ? created : null });
  });
}

function isFilled(value: unknown): boolean {return Array.isArray(value) && value.length > 0;}
