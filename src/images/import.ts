import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { arch as hostArchitecture, platform as hostOperatingSystem } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { ImageEngineError } from './errors.js';
import { applyImageChanges } from './commit.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { normalizeOciPlatform } from './platform.js';
import { ImageStore } from './store.js';
import { type OciImageConfiguration, type OciManifest, type OciPlatform, type StoredImage } from './types.js';

const MAX_TAR_INDEX_BYTES = 128 * 1024 * 1024;

export type ImportImageOptions = Readonly<{
  source: string | Readable;
  repository?: string;
  tag?: string;
  message?: string;
  changes?: readonly string[];
  platform?: string;
  signal?: AbortSignal;
}>;

export async function importImage(images: ImageStore, options: ImportImageOptions): Promise<StoredImage> {
  return images.withBlobTransaction(() => importImageTransaction(images, options));
}

async function importImageTransaction(images: ImageStore, options: ImportImageOptions): Promise<StoredImage> {
  const platform = parsePlatform(options.platform);
  const tags = parseTags(options.repository, options.tag);
  const config: Record<string, unknown> = {};
  applyImageChanges(config, options.changes?.join('\n') ?? '');

  const transfer = await mkdtemp(join(images.dataRoot, '.image-import-'));
  const sourceArchive = join(transfer, 'source.archive');
  const layerArchive = join(transfer, 'layer.tar');
  try {
    await receiveSource(options.source, sourceArchive, options.signal);
    await decompressArchive(sourceArchive, layerArchive, options.signal);
    await validateTarArchive(layerArchive, options.signal);
    const layer = await images.putBlobStream(createReadStream(layerArchive), options.signal);

    const created = new Date().toISOString();
    const imageConfig: OciImageConfiguration = {
      created,
      architecture: platform.architecture,
      os: platform.os,
      ...(platform.variant ? { variant: platform.variant } : {}),
      config,
      rootfs: { type: 'layers', diff_ids: [layer.digest] },
      history: [{ created, created_by: 'docker import', ...(options.message ? { comment: options.message } : {}) }],
    };
    const configBytes = Buffer.from(JSON.stringify(imageConfig));
    const configDigest = digest(configBytes);
    await images.putBlobBuffer(configDigest, configBytes);

    const manifest: OciManifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.byteLength },
      layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layer.digest, size: layer.size }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = digest(manifestBytes);
    await images.putBlobBuffer(manifestDigest, manifestBytes);

    return images.commit({
      id: configDigest,
      configDigest,
      manifestDigest,
      indexDigest: null,
      registry: tags[0]?.registry ?? '',
      repository: tags[0]?.repository ?? '',
      platform,
      repoTags: tags.map((reference) => imageReferenceTag(reference, reference.tag ?? 'latest')),
      repoDigests: [],
      manifest,
      config: imageConfig,
      size: configBytes.byteLength + manifestBytes.byteLength + layer.size,
      lastTagTime: tags.length > 0 ? created : null,
    });
  } finally {
    await rm(transfer, { recursive: true, force: true });
  }
}

function parseTags(repository: string | undefined, tag: string | undefined): ReturnType<typeof parseImageReference>[] {
  if (!repository) {
    if (tag) {throw new ImageEngineError(400, 'repo is required when tag is provided for an import');}
    return [];
  }
  const reference = parseImageReference(repository, tag);
  if (reference.digest) {throw new ImageEngineError(400, 'Imported images must be tagged with a repository tag, not a digest');}
  return [reference];
}

function parsePlatform(value: string | undefined): OciPlatform {
  if (!value) {
    return normalizeOciPlatform({ os: hostOperatingSystem(), architecture: hostArchitecture() });
  }
  const parts = value.split('/');
  if (parts.length < 1 || parts.length > 3 || !parts[0] || parts.some((part) => part === '')) {
    throw new ImageEngineError(400, 'platform must use os[/arch[/variant]] format');
  }
  return normalizeOciPlatform({ os: parts[0]!, architecture: parts[1] ?? hostArchitecture(),
    ...(parts[2] ? { variant: parts[2] } : {}) });
}

async function receiveSource(source: string | Readable, target: string, signal?: AbortSignal): Promise<void> {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)])
    : AbortSignal.timeout(30 * 60_000);
  if (typeof source !== 'string') {
    try {await pipeline(source, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal: requestSignal });}
    catch (error) {throw new ImageEngineError(400, 'Could not receive the image import archive: ' + errorMessage(error), { cause: error });}
    return;
  }

  let url: URL;
  try {url = new URL(source);}
  catch {throw new ImageEngineError(400, 'fromSrc must be a valid HTTP or HTTPS URL or -');}
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImageEngineError(400, 'fromSrc URLs must use HTTP or HTTPS');
  }
  let response: Response;
  try {response = await fetch(url, { redirect: 'follow', signal: requestSignal });}
  catch (error) {throw new ImageEngineError(500, 'Image import source request failed: ' + errorMessage(error), { cause: error });}
  if (!response.ok) {
    await response.body?.cancel();
    throw new ImageEngineError(response.status === 404 ? 404 : 500, 'Image import source returned HTTP ' + response.status);
  }
  if (!response.body) {throw new ImageEngineError(400, 'Image import source returned an empty response');}
  try {
    await pipeline(
      Readable.from(response.body as unknown as AsyncIterable<Uint8Array>),
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      { signal: requestSignal },
    );
  } catch (error) {
    throw new ImageEngineError(500, 'Could not receive the image import source: ' + errorMessage(error), { cause: error });
  }
}

async function decompressArchive(source: string, target: string, signal?: AbortSignal): Promise<void> {
  const magic = await readMagic(source);
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    try {await pipeline(createReadStream(source), createGunzip(), createWriteStream(target, { flags: 'wx', mode: 0o600 }), ...(signal ? [{ signal }] : []));}
    catch (error) {throw new ImageEngineError(400, 'Image import archive has invalid gzip data: ' + errorMessage(error), { cause: error });}
    return;
  }
  if (magic[0] === 0x42 && magic[1] === 0x5a && magic[2] === 0x68) {
    await runDecompressor('bzip2', ['-dc', source], target, signal);
    return;
  }
  if (magic[0] === 0xfd && magic[1] === 0x37 && magic[2] === 0x7a && magic[3] === 0x58 && magic[4] === 0x5a && magic[5] === 0x00) {
    await runDecompressor('xz', ['-dc', source], target, signal);
    return;
  }
  if (magic[0] === 0x28 && magic[1] === 0xb5 && magic[2] === 0x2f && magic[3] === 0xfd) {
    await runDecompressor('zstd', ['-dc', source], target, signal);
    return;
  }
  if (magic[0] === 0x1f && magic[1] === 0x9d) {
    await runDecompressor('uncompress', ['-c', source], target, signal);
    return;
  }
  try {await pipeline(createReadStream(source), createWriteStream(target, { flags: 'wx', mode: 0o600 }), ...(signal ? [{ signal }] : []));}
  catch (error) {throw new ImageEngineError(400, 'Could not read the image import archive: ' + errorMessage(error), { cause: error });}
}

async function runDecompressor(command: string, args: readonly string[], target: string, signal?: AbortSignal): Promise<void> {
  const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const closed = waitForChild(child);
  try {
    await pipeline(child.stdout!, createWriteStream(target, { flags: 'wx', mode: 0o600 }), ...(signal ? [{ signal }] : []));
  } catch (error) {
    child.kill('SIGTERM');
    await closed.catch(() => 1);
    if (signal?.aborted) {throw signal.reason ?? error;}
    throw new ImageEngineError(400, 'Could not decompress the image import archive: ' + errorMessage(error), { cause: error });
  }
  const code = await closed;
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Could not decompress the image import archive');}
}

async function validateTarArchive(archive: string, signal?: AbortSignal): Promise<void> {
  const child = spawn('tar', ['--list', '--file=' + archive, '--quoting-style=escape'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(signal ? { signal } : {}),
  });
  const entries: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_TAR_INDEX_BYTES) {child.kill('SIGTERM'); return;}
    entries.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (size > MAX_TAR_INDEX_BYTES) {throw new ImageEngineError(413, 'Image import archive contains too many entries');}
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Image import source is not a valid tar archive');}
  for (const rawPath of Buffer.concat(entries, size).toString('utf8').split('\n')) {
    if (!rawPath) {continue;}
    const path = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!path || path === '.') {continue;}
    if (path.startsWith('/') || path.split('/').some((part) => part === '..' || part === '')) {
      throw new ImageEngineError(400, 'Image import archive contains an unsafe path: ' + rawPath);
    }
  }
  if (signal?.aborted) {throw signal.reason ?? new Error('Image import was cancelled');}
}

async function readMagic(path: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(path, { start: 0, end: 5 })) {chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks);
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
