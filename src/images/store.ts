import { Buffer } from 'node:buffer';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { type ImageSummary, type StoredImage } from './types.js';

export type BlobWriteResult = Readonly<{
  cached: boolean;
  size: number;
}>;

export type ImageRemovalResult = readonly Readonly<{
  Untagged?: string;
  Deleted?: string;
}>[];

export type BlobProgress = (written: number) => void;

export class ImageStore {
  private readonly imagesDirectory: string;
  private readonly recordsDirectory: string;
  private readonly blobsDirectory: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(readonly dataRoot: string) {
    this.imagesDirectory = join(dataRoot, 'images');
    this.recordsDirectory = join(this.imagesDirectory, 'records');
    this.blobsDirectory = join(this.imagesDirectory, 'blobs');
  }

  async initialize(): Promise<void> {
    await mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.blobsDirectory, { recursive: true, mode: 0o700 });
  }

  blobPath(digestValue: string): string {
    const digest = normalizeDigest(digestValue);
    const separator = digest.indexOf(':');
    return join(this.blobsDirectory, digest.slice(0, separator), digest.slice(separator + 1));
  }

  async hasBlob(digestValue: string, expectedSize = -1): Promise<boolean> {
    const digest = normalizeDigest(digestValue);
    return this.hasVerifiedBlob(this.blobPath(digest), digest, expectedSize);
  }

  async readBlob(digestValue: string, maxBytes: number): Promise<Buffer> {
    const path = this.blobPath(digestValue);
    const fileStat = await stat(path);
    if (fileStat.size > maxBytes) {
      throw new ImageEngineError(502, 'Image metadata blob exceeded the configured size limit');
    }
    return readFile(path);
  }

  async putBlobBuffer(digestValue: string, content: Uint8Array): Promise<void> {
    const digest = normalizeDigest(digestValue);
    const targetPath = this.blobPath(digest);
    const [algorithm] = splitDigest(digest);
    const actualDigest = algorithm + ':' + createHash(algorithm).update(content).digest('hex');
    if (actualDigest !== digest) {
      throw new ImageEngineError(502, 'Image content did not match its declared digest');
    }
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });

    if (await this.hasVerifiedBlob(targetPath, digest, content.byteLength)) {
      return;
    }

    const tempPath = targetPath + '.tmp-' + process.pid + '-' + randomUUID();
    try {
      await writeFile(tempPath, content, { flag: 'wx', mode: 0o600 });
      await rename(tempPath, targetPath);
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  async putBlobStream(source: Readable, signal?: AbortSignal): Promise<Readonly<{ digest: string; size: number }>> {
    const tempPath = join(this.dataRoot, '.blob-tmp-' + process.pid + '-' + randomUUID());
    const meter = new DigestMeter('sha256');
    try {
      await pipeline(source, meter, createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
      const digest = meter.digest();
      const targetPath = this.blobPath(digest);
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      if (await this.hasVerifiedBlob(targetPath, digest, meter.size)) {
        return { digest, size: meter.size };
      }
      await rename(tempPath, targetPath);
      return { digest, size: meter.size };
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  async putBlobResponse(
    digestValue: string,
    expectedSize: number,
    response: Response,
    options: Readonly<{ signal?: AbortSignal; onProgress?: BlobProgress }> = {},
  ): Promise<BlobWriteResult> {
    const digest = normalizeDigest(digestValue);
    const targetPath = this.blobPath(digest);
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    if (await this.hasVerifiedBlob(targetPath, digest, expectedSize)) {
      await response.body?.cancel();
      return { cached: true, size: expectedSize };
    }

    if (!response.body) {
      throw new ImageEngineError(502, 'Registry returned an empty image layer');
    }

    const tempPath = targetPath + '.tmp-' + process.pid + '-' + randomUUID();
    const [algorithm] = splitDigest(digest);
    const meter = new DigestMeter(algorithm, options.onProgress);
    const source = Readable.from(readWebStream(response.body));
    const destination = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
    const pipelineOptions = options.signal ? { signal: options.signal } : undefined;

    try {
      if (pipelineOptions) {
        await pipeline(source, meter, destination, pipelineOptions);
      } else {
        await pipeline(source, meter, destination);
      }
      const actualDigest = meter.digest();
      if (actualDigest !== digest) {
        throw new ImageEngineError(502, 'Downloaded image content did not match its declared digest');
      }
      if (expectedSize >= 0 && meter.size !== expectedSize) {
        throw new ImageEngineError(502, 'Downloaded image content did not match its declared size');
      }
      await rename(tempPath, targetPath);
      return { cached: false, size: meter.size };
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  async list(): Promise<readonly StoredImage[]> {
    const entries = await readdir(this.recordsDirectory, { withFileTypes: true });
    const records: StoredImage[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const record = await this.readRecord(join(this.recordsDirectory, entry.name));
      records.push(record);
    }
    records.sort((left, right) => left.id.localeCompare(right.id));
    return records;
  }

  async find(name: string): Promise<StoredImage> {
    const images = await this.list();
    const normalized = name.trim();
    if (/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(normalized)) {
      const idPrefix = normalized.toLowerCase().replace(/^sha256:/, '');
      const matches = images.filter((image) => image.id.toLowerCase().replace(/^sha256:/, '').startsWith(idPrefix));
      if (matches.length === 1) {
        return matches[0]!;
      }
      if (matches.length > 1) {
        throw new ImageEngineError(409, 'Image ID prefix is ambiguous: ' + normalized);
      }
    }

    const reference = parseImageReference(normalized);
    const tag = imageReferenceTag(reference);
    const digest = reference.digest ? imageReferenceDigest(reference, reference.digest) : undefined;
    const matches = images.filter((image) => image.repoTags.includes(tag)
      || (digest !== undefined && image.repoDigests.includes(digest))
      || (reference.digest !== undefined && image.configDigest === reference.digest));
    if (matches.length > 0) {
      return matches[0]!;
    }
    throw new ImageNotFoundError(normalized);
  }

  async commit(image: StoredImage): Promise<StoredImage> {
    return this.withWriteLock(async () => {
      const images = await this.list();
      const existing = images.find((item) => item.id === image.id);
      const tags = new Set([...(existing?.repoTags ?? []), ...image.repoTags]);
      const digests = new Set([...(existing?.repoDigests ?? []), ...image.repoDigests]);
      const updated: StoredImage = {
        ...image,
        repoTags: [...tags].sort(),
        repoDigests: [...digests].sort(),
        lastTagTime: image.repoTags.length > 0 ? new Date().toISOString() : existing?.lastTagTime ?? null,
      };

      for (const other of images) {
        if (other.id === updated.id || !other.repoTags.some((tag) => tags.has(tag))) {
          continue;
        }
        const remainingTags = other.repoTags.filter((tag) => !tags.has(tag));
        await this.writeRecord({ ...other, repoTags: remainingTags });
      }
      await this.writeRecord(updated);
      return updated;
    });
  }

  async tag(source: string, targetRepository: string, targetTag?: string): Promise<void> {
    await this.withWriteLock(async () => {
      const image = await this.find(source);
      const target = parseImageReference(targetRepository, targetTag);
      const tag = imageReferenceTag(target);
      const images = await this.list();
      for (const other of images) {
        if (other.id !== image.id && other.repoTags.includes(tag)) {
          await this.writeRecord({ ...other, repoTags: other.repoTags.filter((item) => item !== tag) });
        }
      }
      const repoTags = [...new Set([...image.repoTags, tag])].sort();
      await this.writeRecord({ ...image, repoTags, lastTagTime: new Date().toISOString() });
    });
  }

  async addRepoDigests(source: string, repoDigests: readonly string[]): Promise<void> {
    if (repoDigests.length === 0) {return;}
    await this.withWriteLock(async () => {
      const image = await this.find(source);
      const updated = [...new Set([...image.repoDigests, ...repoDigests])].sort();
      await this.writeRecord({ ...image, repoDigests: updated });
    });
  }

  async remove(name: string, force = false): Promise<ImageRemovalResult> {
    return this.withWriteLock(async () => {
      const image = await this.find(name);
      let requestedTag: string | undefined;
      if (image.repoTags.includes(name)) {
        requestedTag = name;
      } else {
        try {
          const reference = parseImageReference(name);
          if (reference.digest === undefined) {
            const canonicalTag = imageReferenceTag(reference);
            if (image.repoTags.includes(canonicalTag)) {
              requestedTag = canonicalTag;
            }
          }
        } catch {
          requestedTag = undefined;
        }
      }
      if (requestedTag && !force && image.repoTags.length > 1) {
        const tag = requestedTag;
        await this.writeRecord({ ...image, repoTags: image.repoTags.filter((item) => item !== tag) });
        return [{ Untagged: tag }];
      }

      await rm(this.recordPath(image.id), { force: true });
      return [...image.repoTags.map((tag) => ({ Untagged: tag })), { Deleted: image.id }];
    });
  }

  async summary(options: Readonly<{ sharedSize?: boolean }> = {}): Promise<readonly ImageSummary[]> {
    const images = await this.list();
    const layerReferences = new Map<string, number>();
    if (options.sharedSize) {
      for (const image of images) {
        for (const digest of new Set(image.manifest.layers.map((layer) => normalizeDigest(layer.digest)))) {
          layerReferences.set(digest, (layerReferences.get(digest) ?? 0) + 1);
        }
      }
    }
    return images.map((image) => ({
      Id: image.id,
      ParentId: image.parentId ?? '',
      RepoTags: image.repoTags,
      RepoDigests: image.repoDigests,
      Created: createdSeconds(image.config.created),
      Size: image.size,
      SharedSize: options.sharedSize
        ? image.manifest.layers.filter((layer) => (layerReferences.get(normalizeDigest(layer.digest)) ?? 0) > 1)
          .reduce((size, layer) => size + layer.size, 0)
        : -1,
      Labels: stringRecord(image.config.config?.['Labels']),
      Containers: 0,
    }));
  }

  async garbageCollectBlobs(externalReferences: readonly string[] = []): Promise<number> {
    const referenced = new Set<string>();
    for (const digest of externalReferences) {referenced.add(normalizeDigest(digest));}
    for (const image of await this.list()) {
      referenced.add(normalizeDigest(image.configDigest));
      referenced.add(normalizeDigest(image.manifestDigest));
      if (image.indexDigest) {referenced.add(normalizeDigest(image.indexDigest));}
      referenced.add(normalizeDigest(image.manifest.config.digest));
      for (const layer of image.manifest.layers) {referenced.add(normalizeDigest(layer.digest));}
      for (const descriptor of image.attestationManifests ?? []) {referenced.add(normalizeDigest(descriptor.digest));}
      for (const descriptor of image.attestationBlobs ?? []) {referenced.add(normalizeDigest(descriptor.digest));}
    }
    let reclaimed = 0;
    for (const algorithmEntry of await readdir(this.blobsDirectory, { withFileTypes: true })) {
      if (!algorithmEntry.isDirectory()) {continue;}
      const algorithmDirectory = join(this.blobsDirectory, algorithmEntry.name);
      for (const blob of await readdir(algorithmDirectory, { withFileTypes: true })) {
        if (!blob.isFile()) {continue;}
        const digest = algorithmEntry.name + ':' + blob.name;
        if (referenced.has(digest)) {continue;}
        const path = join(algorithmDirectory, blob.name);
        const info = await stat(path);
        await rm(path, { force: true });
        reclaimed += info.size;
      }
    }
    return reclaimed;
  }

  async inspect(name: string): Promise<Record<string, unknown>> {
    const image = await this.find(name);
    const config = image.config;
    const result: Record<string, unknown> = {
      Id: image.id,
      RepoTags: image.repoTags,
      RepoDigests: image.repoDigests,
      Parent: image.parentId ?? '',
      Comment: '',
      Author: config.author ?? '',
      Config: config.config ?? {},
      Architecture: config.architecture,
      Os: config.os,
      Size: image.size,
      GraphDriver: { Name: 'none', Data: {} },
      RootFS: { Type: config.rootfs?.type ?? 'layers', Layers: config.rootfs?.diff_ids ?? [] },
      Metadata: { LastTagTime: image.lastTagTime },
    };
    if (config.created) {result.Created = config.created;}
    if (config.variant) {result.Variant = config.variant;}
    if (config.osVersion) {result.OsVersion = config.osVersion;}
    return result;
  }

  async history(name: string): Promise<readonly Record<string, unknown>[]> {
    const image = await this.find(name);
    const history = image.config.history ?? [];
    const diffIds = image.config.rootfs?.diff_ids ?? [];
    let layerIndex = 0;
    const entries: Record<string, unknown>[] = [];
    for (const item of history) {
      const emptyLayer = item.empty_layer === true;
      const id = emptyLayer ? '<missing>' : diffIds[layerIndex++] ?? '<missing>';
      const layer = emptyLayer ? undefined : image.manifest.layers[layerIndex - 1];
      entries.push({
        Id: id,
        Created: item.created ? createdSeconds(item.created) : 0,
        CreatedBy: item.created_by ?? '',
        Tags: [],
        Size: layer?.size ?? 0,
        Comment: item.comment ?? '',
      });
    }
    entries.reverse();
    const oldest = entries.at(-1);
    if (oldest) {oldest.Tags = image.repoTags;}
    return entries;
  }

  private recordPath(idValue: string): string {
    const id = normalizeDigest(idValue);
    return join(this.recordsDirectory, id.replace(':', '-') + '.json');
  }

  private async writeRecord(record: StoredImage): Promise<void> {
    const target = this.recordPath(record.id);
    const temp = target + '.tmp-' + process.pid + '-' + randomUUID();
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async readRecord(path: string): Promise<StoredImage> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    } catch (error) {
      throw new ImageEngineError(500, 'Could not read image metadata ' + path + ': ' + errorMessage(error), { cause: error });
    }
    if (!isStoredImage(parsed)) {
      throw new ImageEngineError(500, 'Image metadata has an invalid shape: ' + path);
    }
    return parsed;
  }

  private async hasVerifiedBlob(path: string, digest: string, expectedSize: number): Promise<boolean> {
    let fileStat;
    try {
      fileStat = await lstat(path);
    } catch (error) {
      if (isMissingFile(error)) {
        return false;
      }
      throw error;
    }
    if (!fileStat.isFile() || (expectedSize >= 0 && fileStat.size !== expectedSize)) {
      await rm(path, { force: true });
      return false;
    }

    const [algorithm] = splitDigest(digest);
    const hash = createHash(algorithm);
    let size = 0;
    try {
      for await (const chunk of createReadStream(path)) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        hash.update(bytes);
      }
    } catch (error) {
      if (isMissingFile(error)) {
        return false;
      }
      throw error;
    }
    if (size !== fileStat.size || algorithm + ':' + hash.digest('hex') !== digest) {
      await rm(path, { force: true });
      return false;
    }
    return true;
  }

  private async withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }
}

async function* readWebStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<Buffer> {
  const reader = stream.getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {return;}
      yield Buffer.from(result.value);
    }
  } finally {
    reader.releaseLock();
  }
}

class DigestMeter extends Transform {
  private readonly hash: Hash;
  private readonly algorithm: string;
  size = 0;

  constructor(algorithm: string, private readonly progress?: BlobProgress) {
    super();
    this.algorithm = algorithm;
    this.hash = createHash(algorithm);
  }

  override _transform(chunk: Buffer | string, encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      this.hash.update(bytes);
      this.size += bytes.length;
      this.progress?.(this.size);
      callback(null, bytes);
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  digest(): string {
    return this.algorithm + ':' + this.hash.copy().digest('hex');
  }
}

function splitDigest(digest: string): readonly [string, string] {
  const separator = digest.indexOf(':');
  return [digest.slice(0, separator), digest.slice(separator + 1)];
}

function createdSeconds(value: string | undefined): number {
  if (!value) {
    return 0;
  }
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : 0;
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      result[key] = item;
    }
  }
  return result;
}

function isStoredImage(value: unknown): value is StoredImage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string'
    && typeof record.configDigest === 'string'
    && typeof record.manifestDigest === 'string'
    && typeof record.registry === 'string'
    && typeof record.repository === 'string'
    && typeof record.size === 'number'
    && Array.isArray(record.repoTags)
    && Array.isArray(record.repoDigests)
    && typeof record.config === 'object'
    && record.config !== null
    && typeof record.manifest === 'object'
    && record.manifest !== null;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
