import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ImageEngineError } from './errors.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { ImageStore } from './store.js';
import { type OciImageConfiguration, type OciManifest, type OciPlatform, type StoredImage } from './types.js';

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
  const tar = spawn('tar', ['--create', '--file=-', '--directory=' + options.rootfsPath, '--numeric-owner', '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const closed = waitForChild(tar);
  let layer: Readonly<{ digest: string; size: number }>;
  try {layer = await images.putBlobStream(tar.stdout!, options.signal);}
  catch (error) {tar.kill('SIGTERM'); await closed.catch(() => undefined); throw error;}
  const exitCode = await closed;
  if (exitCode !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not archive the image root filesystem');}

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
