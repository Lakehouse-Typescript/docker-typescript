import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ImageEngineError } from './errors.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { ImageStore } from './store.js';
import { asOciLayerDescriptor, type OciDescriptor, type OciImageConfiguration, type OciManifest, type OciPlatform, type StoredImage } from './types.js';
import { saveFilesystemDiff } from './layer-diff.js';
import { withTarRootOwnership } from './tar-ownership.js';
import { ownedTar, readOwnership } from './root-ownership.js';

export type BuildImageLayer = Readonly<{
  createdBy: string;
  author?: string;
  comment?: string;
  rootfs?: string;
  lower?: string;
  descriptor?: OciDescriptor;
  diffId?: string;
  history?: NonNullable<OciImageConfiguration['history']>;
}>;

export async function createImageIndex(images: ImageStore, variants: readonly StoredImage[]): Promise<StoredImage> {
  if (variants.length < 2) {throw new ImageEngineError(400, 'An image index requires multiple platforms');}
  return images.withBlobTransaction(async () => {
    const platforms = new Set<string>();
    const manifests: OciDescriptor[] = [];
    for (const image of variants) {
      const platform = [image.platform.os, image.platform.architecture, image.platform.variant ?? ''].join('/');
      if (platforms.has(platform)) {throw new ImageEngineError(400, 'Duplicate image platform: ' + platform);}
      platforms.add(platform);
      const bytes = await images.readBlob(image.manifestDigest, 16 * 1024 * 1024);
      manifests.push({ mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
        digest: image.manifestDigest, size: bytes.length, platform: image.platform });
    }
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests }));
    const indexDigest = digest(bytes);
    await images.putBlobBuffer(indexDigest, bytes);
    const descriptor: OciDescriptor = { mediaType: 'application/vnd.oci.image.index.v1+json', digest: indexDigest, size: bytes.length };
    const saved: StoredImage[] = [];
    for (const image of variants) {
      saved.push(await images.commit({ ...image, repoTags: [], repoDigests: [], indexDigest, indexBlobs: [descriptor] }));
    }
    return saved[0]!;
  });
}

export async function saveLayeredBuildImage(images: ImageStore, options: Readonly<{
  base?: StoredImage;
  emptyRoot: string;
  layers: readonly BuildImageLayer[];
  platform: OciPlatform;
  config: Readonly<Record<string, unknown>>;
  tags: readonly string[];
  author?: string;
  annotations?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}>): Promise<StoredImage> {
  return images.withBlobTransaction(async () => {
    const base = options.base;
    const descriptors = [...(base?.manifest.layers ?? [])].map(asOciLayerDescriptor);
    const diffIds = [...(base?.config.rootfs?.diff_ids ?? [])];
    if (descriptors.length !== diffIds.length) {throw new ImageEngineError(500, 'Base image has inconsistent filesystem layers');}
    const history = [...(base?.config.history ?? [])];
    const historyLayers = history.filter((item) => !item.empty_layer).length;
    if (historyLayers > diffIds.length) {throw new ImageEngineError(500, 'Base image has inconsistent history');}
    for (let index = historyLayers; index < diffIds.length; index++) {history.push({ created_by: '' });}
    const created = new Date().toISOString();
    let previous = options.emptyRoot;
    for (const step of options.layers) {
      options.signal?.throwIfAborted();
      if (step.descriptor) {
        if (!step.diffId) {throw new ImageEngineError(500, 'Build layer is missing its uncompressed digest');}
        descriptors.push(asOciLayerDescriptor(step.descriptor));
        diffIds.push(step.diffId);
      } else if (step.rootfs) {
        const layer = await saveFilesystemDiff(images, step.lower ?? previous, step.rootfs, [], options.signal);
        descriptors.push({ mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer });
        diffIds.push(layer.digest);
        previous = step.rootfs;
      }
      if (step.history) {history.push(...step.history);}
      else {history.push({ created, created_by: step.createdBy, ...(step.author ? { author: step.author } : {}),
        ...(step.comment ? { comment: step.comment } : {}), ...(!step.rootfs && !step.descriptor ? { empty_layer: true } : {}) });}
    }
    const { variant: baseVariant, osVersion: baseOsVersion, ...baseConfig } = base?.config ?? {};
    const samePlatform = base?.platform.os === options.platform.os && base?.platform.architecture === options.platform.architecture;
    const variant = options.platform.variant ?? (samePlatform ? baseVariant : undefined);
    const osVersion = options.platform.osVersion ?? (samePlatform ? baseOsVersion : undefined);
    const imageConfig: OciImageConfiguration = { ...baseConfig, created, os: options.platform.os, architecture: options.platform.architecture,
      ...(options.author ? { author: options.author } : {}),
      ...(variant ? { variant } : {}),
      ...(osVersion ? { osVersion } : {}),
      config: options.config, rootfs: { type: 'layers', diff_ids: diffIds }, history };
    const configBytes = Buffer.from(JSON.stringify(imageConfig));
    const configDigest = digest(configBytes);
    const manifest: OciManifest = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length },
      layers: descriptors, ...(options.annotations ? { annotations: options.annotations } : {}) };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = digest(manifestBytes);
    await images.putBlobBuffer(configDigest, configBytes);
    await images.putBlobBuffer(manifestDigest, manifestBytes);
    const tags = options.tags.map((tag) => parseImageReference(tag));
    return images.commit({ id: configDigest, configDigest, manifestDigest, ...(base ? { parentId: base.id } : {}),
      indexDigest: null, registry: tags[0]?.registry ?? '', repository: tags[0]?.repository ?? '', platform: options.platform,
      repoTags: [...new Set(tags.map((tag) => imageReferenceTag(tag)))], repoDigests: [], manifest, config: imageConfig,
      size: configBytes.length + manifestBytes.length + descriptors.reduce((sum, layer) => sum + layer.size, 0),
      lastTagTime: tags.length ? created : null });
  });
}

export type ImageHistoryInput = Readonly<{ created_by: string; empty_layer?: boolean; comment?: string }>;
export type SaveFilesystemImageOptions = Readonly<{
  rootfsPath: string;
  platform: OciPlatform;
  config: Readonly<Record<string, unknown>>;
  tags: readonly string[];
  history: readonly ImageHistoryInput[];
  createdBy: string;
  parentId?: string;
  author?: string;
  comment?: string;
  manifestAnnotations?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}>;

export async function saveFilesystemImage(images: ImageStore, options: SaveFilesystemImageOptions): Promise<StoredImage> {
  return images.withBlobTransaction(() => saveFilesystemImageTransaction(images, options));
}

export async function withImageConfiguration(images: ImageStore, image: StoredImage, bytes: Buffer): Promise<StoredImage> {
  if (bytes.length > 16 * 1024 * 1024) {throw new ImageEngineError(400, 'Image configuration exceeds the size limit');}
  let supplied: OciImageConfiguration;
  try {supplied = JSON.parse(bytes.toString('utf8')) as OciImageConfiguration;}
  catch {throw new ImageEngineError(400, 'Invalid image configuration');}
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
    || !supplied.os || !supplied.architecture || typeof supplied.os !== 'string' || typeof supplied.architecture !== 'string') {
    throw new ImageEngineError(400, 'Image configuration requires an operating system and architecture');
  }
  return images.withBlobTransaction(async () => {
    const config: OciImageConfiguration = { ...supplied, ...(image.config.rootfs ? { rootfs: image.config.rootfs } : {}) };
    const configBytes = Buffer.from(JSON.stringify(config));
    const configDigest = digest(configBytes);
    if (configDigest === image.configDigest) {return image;}
    const manifest: OciManifest = { ...image.manifest,
      config: { ...image.manifest.config, digest: configDigest, size: configBytes.length } };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = digest(manifestBytes);
    await images.putBlobBuffer(configDigest, configBytes);
    await images.putBlobBuffer(manifestDigest, manifestBytes);
    return images.commit({
      id: configDigest, configDigest, manifestDigest, indexDigest: null, registry: '', repository: '',
      platform: { os: config.os, architecture: config.architecture, ...(config.variant ? { variant: config.variant } : {}) },
      repoTags: [], repoDigests: [], manifest, config,
      size: configBytes.length + manifestBytes.length + manifest.layers.reduce((sum, layer) => sum + layer.size, 0),
      lastTagTime: null,
    });
  });
}

async function saveFilesystemImageTransaction(images: ImageStore, options: SaveFilesystemImageOptions): Promise<StoredImage> {
  const layer = await withTarRootOwnership(images.dataRoot, async (ownership) => {
    const owners = await readOwnership(options.rootfsPath);
    const tar = spawn('tar', ['--create', '--file=-', '--format=pax', '--directory=' + options.rootfsPath, '--numeric-owner',
      ...ownership, '--xattrs', '--xattrs-include=*', '--acls', '--selinux', '--pax-option=delete=atime,delete=ctime', '.'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    const errors: Buffer[] = [];
    tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
    const closed = waitForChild(tar);
    let result: Readonly<{ digest: string; size: number }>;
    try {result = await images.putBlobStream(ownedTar(tar.stdout!, owners), options.signal);}
    catch (error) {tar.kill('SIGTERM'); await closed.catch(() => undefined); throw error;}
    const exitCode = await closed;
    if (exitCode !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not archive the image root filesystem');}
    return result;
  });

  const created = new Date().toISOString();
  const config: OciImageConfiguration = {
    created,
    architecture: options.platform.architecture,
    os: options.platform.os,
    ...(options.platform.variant ? { variant: options.platform.variant } : {}),
    ...(options.author ? { author: options.author } : {}),
    config: options.config,
    rootfs: { type: 'layers', diff_ids: [layer.digest] },
    history: [
      ...options.history.map((entry) => ({ created, ...entry })),
      { created, created_by: options.createdBy, ...(options.author ? { author: options.author } : {}), ...(options.comment ? { comment: options.comment } : {}) },
    ],
  };
  const configBytes = Buffer.from(JSON.stringify(config));
  const configDigest = digest(configBytes);
  await images.putBlobBuffer(configDigest, configBytes);
  const manifest: OciManifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.byteLength },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layer.digest, size: layer.size }],
    ...(options.manifestAnnotations ? { annotations: options.manifestAnnotations } : {}),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const manifestDigest = digest(manifestBytes);
  await images.putBlobBuffer(manifestDigest, manifestBytes);

  const parsedTags = options.tags.map((tag) => parseImageReference(tag));
  const firstTag = parsedTags[0];
  return images.commit({
    id: configDigest,
    configDigest,
    manifestDigest,
    ...(options.parentId ? { parentId: options.parentId } : {}),
    indexDigest: null,
    registry: firstTag?.registry ?? '',
    repository: firstTag?.repository ?? '',
    platform: options.platform,
    repoTags: [...new Set(parsedTags.map((tag) => imageReferenceTag(tag)))],
    repoDigests: [],
    manifest,
    config,
    size: configBytes.byteLength + manifestBytes.byteLength + layer.size,
    lastTagTime: options.tags.length > 0 ? created : null,
  });
}

function digest(bytes: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
}
