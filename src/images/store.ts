import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { arch as hostArchitecture, platform as hostPlatform } from 'node:os';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { matchesOciPlatform } from './platform.js';
import { imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { type ImageSummary, type OciDescriptor, type StoredImage, type StoredImageIndex } from './types.js';
import { type ContainerdSnapshotter } from '../containers/containerd-snapshotter.js';
import { MetadataDirectory, PrefixIndex } from '../storage/metadata-directory.js';

export type BlobWriteResult = Readonly<{
  cached: boolean;
  size: number;
}>;

export type ImageRemovalResult = readonly Readonly<{
  Untagged?: string;
  Deleted?: string;
}>[];

export type BlobProgress = (written: number) => void;

function selectPlatform(images: readonly StoredImage[], requested: string | undefined, name: string): StoredImage {
  if (!requested) {return images[0]!;}
  const parts = requested.toLowerCase().split('/');
  const [os, rawArchitecture, variant] = parts;
  if (!os || !rawArchitecture || parts.length > 3 || (parts.length === 3 && !variant)) {
    throw new ImageEngineError(400, 'Platform must use os/architecture[/variant] format');
  }
  const target = { os, architecture: rawArchitecture, ...(variant ? { variant } : {}) };
  const match = images.find((image) => matchesOciPlatform(image.platform, target));
  if (!match) {throw new ImageEngineError(404, 'Image ' + name + ' is not available for platform ' + requested);}
  return match;
}

function mergeDescriptors(left: readonly OciDescriptor[], right: readonly OciDescriptor[]): readonly OciDescriptor[] {
  return [...new Map([...left, ...right].map((descriptor) => [descriptor.digest, descriptor])).values()];
}

function defaultPlatformImage(images: readonly StoredImage[]): StoredImage | undefined {
  const architecture = ({ x64: 'amd64', ia32: '386', ppc64: 'ppc64le' } as Record<string, string>)[hostArchitecture()] ?? hostArchitecture();
  return images.find((image) => image.platform.os === hostPlatform() && image.platform.architecture === architecture) ?? images[0];
}

function withAvailableIndex(image: StoredImage, indexes: readonly StoredImageIndex[]): StoredImage {
  const available = indexes.filter((index) => index.members.includes(image.id));
  const index = available.find((item) => item.digest === image.indexDigest) ?? available[0];
  return { ...image, indexDigest: index?.digest ?? null, indexBlobs: index?.blobs ?? [] };
}

function indexImageSnapshot(image: StoredImage): StoredImage {
  const { tagImages: _tagImages, ...snapshot } = image;
  return { ...snapshot, indexDigest: null, indexBlobs: [], repoTags: [], repoDigests: [] };
}

function withImageTags(image: StoredImage, tags: readonly string[]): StoredImage {
  const tagImages = Object.fromEntries(Object.entries(image.tagImages ?? {}).filter(([tag]) => tags.includes(tag)));
  return { ...image, repoTags: tags, tagImages };
}

function referencesToRemove(name: string, tags: readonly string[], digests: readonly string[]): ReadonlySet<string> {
  const reference = parseImageReference(name);
  const requested = reference.digest ? imageReferenceDigest(reference, reference.digest) : imageReferenceTag(reference);
  if (!(reference.digest ? digests : tags).includes(requested)) {throw new ImageNotFoundError(name);}
  const removed = new Set([requested]);
  if (!reference.digest && !tags.some((tag) => tag !== requested && parseImageReference(tag).familiarName === reference.familiarName)) {
    for (const digest of digests) {
      if (parseImageReference(digest).familiarName === reference.familiarName) {removed.add(digest);}
    }
  }
  return removed;
}

export class ImageStore {
  private readonly imagesDirectory: string;
  private readonly recordsDirectory: string;
  private readonly indexesDirectory: string;
  private readonly blobsDirectory: string;
  private readonly records: MetadataDirectory<StoredImage>;
  private readonly indexes: MetadataDirectory<StoredImageIndex>;
  private imageView: Readonly<{
    source: ReadonlyMap<string, StoredImage>;
    sorted: readonly StoredImage[];
    byId: ReadonlyMap<string, StoredImage>;
    ids: PrefixIndex<StoredImage>;
    tags: ReadonlyMap<string, readonly StoredImage[]>;
    digests: ReadonlyMap<string, readonly StoredImage[]>;
  }> | undefined;
  private indexView: Readonly<{
    source: ReadonlyMap<string, StoredImageIndex>;
    all: readonly StoredImageIndex[];
    tags: ReadonlyMap<string, StoredImageIndex>;
    digests: ReadonlyMap<string, StoredImageIndex>;
  }> | undefined;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly blobTransactionContext = new AsyncLocalStorage<{ active: number }>();
  private blobTransactionCount = 0;
  private blobTransactionsDrained: (() => void) | undefined;
  private collectionBarrier: Promise<void> | undefined;
  private collectionQueue: Promise<void> = Promise.resolve();
  private readonly blobLeases = new Set<Set<string>>();
  private containerImages: (() => Promise<readonly StoredImage[]>) | undefined;

  constructor(readonly dataRoot: string, readonly snapshotter?: ContainerdSnapshotter) {
    this.imagesDirectory = join(dataRoot, 'images');
    this.recordsDirectory = join(this.imagesDirectory, 'records');
    this.indexesDirectory = join(this.imagesDirectory, 'indexes');
    this.blobsDirectory = join(this.imagesDirectory, 'blobs');
    this.records = new MetadataDirectory(this.recordsDirectory, (path) => this.readRecord(path));
    this.indexes = new MetadataDirectory(this.indexesDirectory, (path) => this.readIndexFile(path));
  }

  setContainerImages(images: () => Promise<readonly StoredImage[]>): void {
    this.containerImages = images;
  }

  async initialize(): Promise<void> {
    await mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.blobsDirectory, { recursive: true, mode: 0o700 });
    try {await lstat(this.indexesDirectory); return;}
    catch (error) {if (!isMissingFile(error)) {throw error;}}
    const legacy = new Map<string, StoredImageIndex>();
    for (const image of await this.storedImages()) {
      if (!image.indexDigest) {continue;}
      const previous = legacy.get(image.indexDigest);
      legacy.set(image.indexDigest, { digest: image.indexDigest, members: [...(previous?.members ?? []), image.id],
        tags: [...new Set([...(previous?.tags ?? []), ...image.repoTags])],
        repoDigests: [...new Set([...(previous?.repoDigests ?? []), ...image.repoDigests])],
        blobs: mergeDescriptors(mergeDescriptors(previous?.blobs ?? [], image.indexBlobs ?? []),
          [...(image.attestationManifests ?? []), ...(image.attestationBlobs ?? [])]),
        images: [...(previous?.images ?? []), indexImageSnapshot(image)] });
    }
    const migration = await mkdtemp(join(this.imagesDirectory, '.indexes-'));
    try {
      for (const index of legacy.values()) {
        await writeFile(join(migration, basename(this.indexPath(index.digest))), JSON.stringify(index), { flag: 'wx', mode: 0o600 });
      }
      try {await rename(migration, this.indexesDirectory);}
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(String((error as NodeJS.ErrnoException).code))) {throw error;}
      }
    } finally {await rm(migration, { recursive: true, force: true });}
  }

  async indexVariants(digest: string): Promise<readonly StoredImage[]> {
    const index = await this.readIndex(digest);
    if (!index) {return [];}
    return structuredClone(await this.variantsForIndex(index));
  }

  private async variantsForIndex(index: StoredImageIndex): Promise<readonly StoredImage[]> {
    const images = (await this.getImageView()).byId;
    return index.members.flatMap((id) => {
      const current = images.get(id);
      const image = index.images?.find((snapshot) => snapshot.id === id) ?? current;
      return image ? [{ ...image, repoTags: current?.repoTags ?? [], repoDigests: current?.repoDigests ?? [],
        indexDigest: index.digest, indexBlobs: index.blobs }] : [];
    });
  }

  async retainedManifestDigests(): Promise<ReadonlySet<string>> {
    const digests = new Set<string>();
    const add = (image: StoredImage): void => {
      digests.add(image.manifestDigest);
      for (const variant of Object.values(image.tagImages ?? {})) {digests.add(variant.manifestDigest);}
    };
    for (const image of [...await this.storedImages(), ...await this.containerImages?.() ?? []]) {add(image);}
    for (const index of await this.listIndexes()) {
      for (const image of index.images ?? []) {add(image);}
    }
    return digests;
  }

  private async listIndexes(): Promise<readonly StoredImageIndex[]> {
    return (await this.getIndexView()).all;
  }

  private async getIndexView(): Promise<NonNullable<ImageStore['indexView']>> {
    const source = await this.indexes.records();
    if (this.indexView?.source === source) {return this.indexView;}
    const all = [...source.values()];
    const tags = new Map<string, StoredImageIndex>(), digests = new Map<string, StoredImageIndex>();
    for (const index of all) {
      for (const tag of index.tags) {if (!tags.has(tag)) {tags.set(tag, index);}}
      for (const digest of index.repoDigests) {if (!digests.has(digest)) {digests.set(digest, index);}}
    }
    return this.indexView = { source, all, tags, digests };
  }

  private indexPath(digest: string): string {
    return join(this.indexesDirectory, normalizeDigest(digest).replace(':', '-') + '.json');
  }

  async readIndex(digest: string): Promise<StoredImageIndex | undefined> {
    try {return await this.readIndexFile(this.indexPath(digest));}
    catch (error) {if (isMissingFile(error)) {return undefined;} throw error;}
  }

  async discardUnreferencedIndex(digest: string): Promise<void> {
    await this.withWriteLock(async () => {
      const index = await this.readIndex(digest);
      if (!index || index.tags.length || index.repoDigests.length) {return;}
      await this.deleteIndex(digest);
      const indexes = await this.listIndexes();
      for (const image of await this.storedImages()) {
        if (image.indexDigest === digest) {await this.writeRecord(withAvailableIndex(image, indexes));}
      }
    });
  }

  private async readIndexFile(path: string): Promise<StoredImageIndex> {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parseImageIndex(value, path);
  }

  private async writeIndex(index: StoredImageIndex): Promise<void> {
    const target = this.indexPath(index.digest);
    const temp = target + '.tmp-' + randomUUID();
    const snapshot = await this.indexes.beginChange();
    try {
      let content: string;
      try {
        content = JSON.stringify(index);
        await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
        await rename(temp, target);
      } finally {await rm(temp, { force: true });}
      if (snapshot) {
        try {await this.indexes.finishChange(snapshot, basename(target), parseImageIndex(JSON.parse(content) as unknown, target));}
        catch {this.indexes.invalidate();}
      }
    } finally {if (snapshot) {this.indexes.endChange(snapshot);}}
  }

  private async deleteIndex(digest: string): Promise<void> {
    const path = this.indexPath(digest);
    const snapshot = await this.indexes.beginChange();
    try {
      await rm(path, { force: true });
      if (snapshot) {await this.indexes.finishChange(snapshot, basename(path));}
    } finally {if (snapshot) {this.indexes.endChange(snapshot);}}
  }

  private async updateIndexTag(tag: string, digest?: string): Promise<void> {
    for (const index of await this.listIndexes()) {
      const tags = index.tags.filter((item) => item !== tag);
      if (index.digest === digest) {tags.push(tag);}
      if (tags.length !== index.tags.length || !tags.every((item) => index.tags.includes(item))) {
        await this.writeIndex({ ...index, tags: [...new Set(tags)].sort() });
      }
    }
  }

  async withBlobTransaction<T>(operation: () => Promise<T>): Promise<T> {
    const parent = this.blobTransactionContext.getStore();
    const context = parent && parent.active > 0 ? parent : { active: 0 };
    if (context !== parent) {
      while (this.collectionBarrier) {await this.collectionBarrier;}
    }
    context.active += 1;
    this.blobTransactionCount += 1;
    try {return await this.blobTransactionContext.run(context, operation);}
    finally {
      context.active -= 1;
      this.blobTransactionCount -= 1;
      if (this.blobTransactionCount === 0) {
        this.blobTransactionsDrained?.();
        this.blobTransactionsDrained = undefined;
      }
    }
  }

  // Retain blobs written by a long-running operation between short transactions.
  async withBlobLease<T>(operation: (retain: (digest: string) => void) => Promise<T>): Promise<T> {
    const lease = new Set<string>();
    this.blobLeases.add(lease);
    try {return await operation((digest) => {lease.add(normalizeDigest(digest));});}
    finally {this.blobLeases.delete(lease);}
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
    return structuredClone(await this.storedImages());
  }

  async listMetadata(options: Readonly<{ sharedSize?: boolean; includeManifests?: boolean }> = {}): Promise<Readonly<{
    summaries: readonly ImageSummary[];
    indexDigests: ReadonlyMap<string, string>;
    records: readonly StoredImage[];
  }>> {
    const images = await this.storedImages();
    const indexDigests = new Map<string, string>();
    for (const image of images) {if (image.indexDigest) {indexDigests.set(image.id, image.indexDigest);}}
    return {
      summaries: summarizeImages(images, options),
      indexDigests,
      records: options.includeManifests ? structuredClone(images) : [],
    };
  }

  private async storedImages(): Promise<readonly StoredImage[]> {
    return (await this.getImageView()).sorted;
  }

  private async getImageView(): Promise<NonNullable<ImageStore['imageView']>> {
    const source = await this.records.records();
    if (this.imageView?.source === source) {return this.imageView;}
    const sorted = [...source.values()].sort((left, right) => left.id.localeCompare(right.id));
    const byId = new Map<string, StoredImage>();
    const tags = new Map<string, StoredImage[]>(), digests = new Map<string, StoredImage[]>();
    for (const image of sorted) {
      byId.set(image.id, image);
      for (const tag of image.repoTags) {
        const matches = tags.get(tag) ?? [];
        matches.push(image);
        tags.set(tag, matches);
      }
      for (const digest of image.repoDigests) {
        const matches = digests.get(digest) ?? [];
        matches.push(image);
        digests.set(digest, matches);
      }
    }
    return this.imageView = { source, sorted, byId, tags, digests,
      ids: new PrefixIndex(sorted, (image) => image.id.toLowerCase().replace(/^sha256:/, '')) };
  }

  async find(name: string, requestedPlatform?: string): Promise<StoredImage> {
    const view = await this.getImageView();
    const normalized = name.trim();
    if (/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(normalized)) {
      const idPrefix = normalized.toLowerCase().replace(/^sha256:/, '');
      const matches = view.ids.matches(idPrefix);
      if (matches.length === 1) {
        return structuredClone(selectPlatform(matches, requestedPlatform, normalized));
      }
      if (matches.length > 1) {
        throw new ImageEngineError(409, 'Image ID prefix is ambiguous: ' + normalized);
      }
    }

    const reference = parseImageReference(normalized);
    const tag = imageReferenceTag(reference);
    const digest = reference.digest ? imageReferenceDigest(reference, reference.digest) : undefined;
    const indexes = await this.getIndexView();
    const index = reference.digest ? indexes.digests.get(digest!) : indexes.tags.get(tag);
    if (index) {
      const variants = await this.variantsForIndex(index);
      const selected = requestedPlatform ? selectPlatform(variants, requestedPlatform, normalized) : defaultPlatformImage(variants);
      if (!selected) {throw new ImageNotFoundError(normalized);}
      return structuredClone(selected);
    }
    const matches = reference.digest ? view.digests.get(digest!) ?? [] : view.tags.get(tag) ?? [];
    if (matches.length > 0) {
      const selected = requestedPlatform ? selectPlatform(matches, requestedPlatform, normalized) : defaultPlatformImage(matches)!;
      const snapshot = reference.digest
        ? Object.values(selected.tagImages ?? {}).find((item) => item.manifestDigest === reference.digest)
        : selected.tagImages?.[tag];
      return structuredClone({ ...(snapshot ?? selected), repoTags: selected.repoTags, repoDigests: selected.repoDigests, indexDigest: null });
    }
    throw new ImageNotFoundError(normalized);
  }

  async findForBuild(name: string, requestedPlatform?: string, checksum?: string): Promise<StoredImage> {
    try {return await this.find(name, requestedPlatform);}
    catch (error) {
      if (!(error instanceof ImageEngineError) || error.statusCode !== 404 || !checksum) {throw error;}
      const reference = parseImageReference(name);
      if (reference.digest !== checksum) {throw error;}
      const index = await this.readIndex(checksum);
      if (index) {
        const variants = await this.indexVariants(index.digest);
        const selected = requestedPlatform ? selectPlatform(variants, requestedPlatform, name) : defaultPlatformImage(variants);
        if (selected) {return selected;}
      }
      const images = await this.storedImages();
      const snapshots = images.flatMap((image) => [image, ...Object.values(image.tagImages ?? {})]);
      for (const storedIndex of await this.listIndexes()) {snapshots.push(...storedIndex.images ?? []);}
      const matches = snapshots.filter((image) => image.manifestDigest === checksum)
        .map((image) => ({ ...image, indexDigest: null, indexBlobs: [] }));
      if (!matches.length) {throw error;}
      return structuredClone(requestedPlatform ? selectPlatform(matches, requestedPlatform, name) : defaultPlatformImage(matches)!);
    }
  }

  async commit(image: StoredImage): Promise<StoredImage> {
    return this.withWriteLock(async () => {
      const images = await this.storedImages();
      const existing = images.find((item) => item.id === image.id);
      const tags = new Set([...(existing?.repoTags ?? []), ...image.repoTags]);
      const digests = new Set([...(existing?.repoDigests ?? []), ...image.repoDigests]);
      const tagImages: Record<string, StoredImage> = { ...existing?.tagImages };
      if (existing) {
        for (const tag of existing.repoTags) {tagImages[tag] ??= indexImageSnapshot(existing);}
      }
      for (const tag of image.repoTags) {
        if (image.indexDigest) {delete tagImages[tag];} else {tagImages[tag] = indexImageSnapshot(image);}
      }
      const updated: StoredImage = {
        ...image,
        repoTags: [...tags].sort(),
        repoDigests: [...digests].sort(),
        tagImages,
        lastTagTime: image.repoTags.length > 0 ? new Date().toISOString() : existing?.lastTagTime ?? null,
      };

      const index = image.indexDigest ? await this.readIndex(image.indexDigest) : undefined;
      const incomingTags = new Set(image.repoTags);
      for (const other of images) {
        if (other.id === updated.id || (image.indexDigest && (index?.members.includes(other.id) || other.indexDigest === image.indexDigest))
          || !other.repoTags.some((tag) => incomingTags.has(tag))) {
          continue;
        }
        const remainingTags = other.repoTags.filter((tag) => !incomingTags.has(tag));
        await this.writeRecord(withImageTags(other, remainingTags));
      }
      await this.writeRecord(updated);
      if (image.indexDigest) {
        await this.writeIndex({ digest: image.indexDigest, members: [...new Set([...(index?.members ?? []), image.id])],
          tags: [...new Set([...(index?.tags ?? []), ...image.repoTags])].sort(),
          repoDigests: [...new Set([...(index?.repoDigests ?? []), ...image.repoDigests])].sort(),
          blobs: mergeDescriptors(mergeDescriptors(index?.blobs ?? [], image.indexBlobs ?? []),
            [...(image.attestationManifests ?? []), ...(image.attestationBlobs ?? [])]),
          images: [...(index?.images ?? []).filter((snapshot) => snapshot.id !== image.id), indexImageSnapshot(image)] });
      }
      for (const tag of incomingTags) {await this.updateIndexTag(tag, image.indexDigest ?? undefined);}
      return structuredClone(updated);
    });
  }

  async tag(source: string, targetRepository: string, targetTag?: string, allPlatforms = false): Promise<void> {
    await this.withWriteLock(async () => {
      const image = await this.find(source);
      const target = parseImageReference(targetRepository, targetTag);
      const tag = imageReferenceTag(target);
      const images = await this.storedImages();
      const indexDigest = image.indexDigest && (allPlatforms || !/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(source.trim()))
        ? image.indexDigest : undefined;
      const variants = indexDigest ? await this.indexVariants(indexDigest) : [image];
      const variantIds = new Set(variants.map((item) => item.id));
      for (const other of images) {
        if (!variantIds.has(other.id) && other.repoTags.includes(tag)) {
          await this.writeRecord(withImageTags(other, other.repoTags.filter((item) => item !== tag)));
        }
      }
      for (const variant of variants) {
        const repoTags = [...new Set([...variant.repoTags, tag])].sort();
        const current = images.find((item) => item.id === variant.id) ?? variant;
        const tagImages = { ...current.tagImages };
        if (indexDigest) {delete tagImages[tag];} else {tagImages[tag] = indexImageSnapshot(image);}
        await this.writeRecord({ ...current, repoTags, tagImages, lastTagTime: new Date().toISOString() });
      }
      await this.updateIndexTag(tag, indexDigest);
    });
  }

  async addRepoDigests(source: string, repoDigests: readonly string[]): Promise<void> {
    if (repoDigests.length === 0) {return;}
    await this.withWriteLock(async () => {
      const image = await this.find(source);
      const updated = [...new Set([...image.repoDigests, ...repoDigests])].sort();
      await this.writeRecord({ ...image, repoDigests: updated });
      if (image.indexDigest && repoDigests.some((digest) => digest.endsWith('@' + image.indexDigest))) {
        const index = await this.readIndex(image.indexDigest);
        if (index) {
          const matching = repoDigests.filter((digest) => digest.endsWith('@' + index.digest));
          await this.writeIndex({ ...index, repoDigests: [...new Set([...index.repoDigests, ...matching])].sort() });
          for (const member of await this.storedImages()) {
            if (member.id !== image.id && index.members.includes(member.id)) {
              await this.writeRecord({ ...member, repoDigests: [...new Set([...member.repoDigests, ...matching])].sort() });
            }
          }
        }
      }
    });
  }

  async removalCandidates(name: string, image: StoredImage): Promise<readonly string[]> {
    if (/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(name.trim())) {return [image.id];}
    const index = image.indexDigest ? await this.readIndex(image.indexDigest) : undefined;
    const tags = index?.tags ?? image.repoTags;
    const digests = index?.repoDigests ?? image.repoDigests;
    const removed = referencesToRemove(name, tags, digests);
    const variants = index ? await this.indexVariants(index.digest) : [image];
    const records = await this.storedImages();
    const indexes = (await this.listIndexes()).filter((item) => item.digest !== index?.digest
      || [...item.tags, ...item.repoDigests].some((reference) => !removed.has(reference)));
    return variants.filter((variant) => {
      const record = records.find((item) => item.id === variant.id) ?? variant;
      return ![...record.repoTags, ...record.repoDigests].some((reference) => !removed.has(reference))
        && !indexes.some((item) => item.members.includes(variant.id));
    }).map((variant) => variant.id);
  }

  async remove(name: string, force = false, retainUnreferenced = false): Promise<ImageRemovalResult> {
    const result = await this.removeRecord(name, force, retainUnreferenced);
    if (this.snapshotter) {
      await this.snapshotter.prune(this).catch((error: unknown) => {
        console.error('Containerd image cleanup failed:', error instanceof Error ? error.message : String(error));
      });
    }
    return result;
  }

  private async removeRecord(name: string, force: boolean, retainUnreferenced: boolean): Promise<ImageRemovalResult> {
    return this.withWriteLock(async () => {
      const image = await this.find(name);
      const byId = /^(?:sha256:)?[a-f0-9]{12,64}$/i.test(name.trim());
      const images = await this.storedImages();
      const hasChildren = (id: string): boolean => images.some((item) => item.parentId === id && item.id !== id);
      if (byId && hasChildren(image.id)) {
        throw new ImageEngineError(409, 'Image has dependent child images: ' + image.id);
      }
      if (byId && !force) {
        const repositories = new Set([...image.repoTags, ...image.repoDigests].map((ref) => parseImageReference(ref).familiarName));
        if (image.repoTags.length > 1 || repositories.size > 1) {
          throw new ImageEngineError(409, 'Image has multiple repository references: ' + image.id);
        }
      }
      if (!byId) {
        const index = image.indexDigest ? await this.readIndex(image.indexDigest) : undefined;
        const tags = index?.tags ?? image.repoTags;
        const digests = index?.repoDigests ?? image.repoDigests;
        const removed = referencesToRemove(name, tags, digests);
        const variants = index ? await this.indexVariants(index.digest) : [image];
        if (index) {
          const updated = { ...index, tags: index.tags.filter((tag) => !removed.has(tag)),
            repoDigests: index.repoDigests.filter((digest) => !removed.has(digest)) };
          if (updated.tags.length || updated.repoDigests.length) {await this.writeIndex(updated);}
          else {await this.deleteIndex(index.digest);}
        }
        const indexes = await this.listIndexes();
        const records = new Map(images.map((record) => [record.id, record]));
        const result: Array<{ Untagged?: string; Deleted?: string }> = [...removed].map((tag) => ({ Untagged: tag }));
        for (const variant of variants) {
          const record = records.get(variant.id) ?? variant;
          const repoTags = record.repoTags.filter((item) => !removed.has(item));
          const repoDigests = record.repoDigests.filter((item) => !removed.has(item));
          if (retainUnreferenced || repoTags.length > 0 || repoDigests.length > 0 || hasChildren(variant.id)
            || indexes.some((index) => index.members.includes(variant.id))) {
            await this.writeRecord(withAvailableIndex({ ...withImageTags(record, repoTags), repoDigests }, indexes));
          }
          else {
            await this.deleteRecord(variant.id);
            result.push({ Deleted: variant.id });
          }
        }
        return result;
      }

      const affectedIndexes = (await this.listIndexes()).filter((index) => index.members.includes(image.id));
      for (const index of affectedIndexes) {
        if (!index.members.includes(image.id)) {continue;}
        await this.deleteIndex(index.digest);
        for (const member of await this.storedImages()) {
          if (member.id === image.id || !index.members.includes(member.id)) {continue;}
          await this.writeRecord({ ...withImageTags(member, member.repoTags.filter((tag) => !index.tags.includes(tag))),
            repoDigests: member.repoDigests.filter((digest) => !index.repoDigests.includes(digest)),
            ...(member.indexDigest === index.digest ? { indexDigest: null, indexBlobs: [] } : {}) });
        }
      }
      const remainingIndexes = await this.listIndexes();
      for (const member of await this.storedImages()) {
        if (affectedIndexes.some((index) => index.members.includes(member.id))) {
          await this.writeRecord(withAvailableIndex(member, remainingIndexes));
        }
      }
      await this.deleteRecord(image.id);
      return [...[...image.repoTags, ...image.repoDigests].map((tag) => ({ Untagged: tag })), { Deleted: image.id }];
    });
  }

  async summary(options: Readonly<{ sharedSize?: boolean }> = {}): Promise<readonly ImageSummary[]> {
    return summarizeImages(await this.storedImages(), options);
  }

  async garbageCollectBlobs(externalReferences: readonly string[] | (() => readonly string[]) = []): Promise<number> {
    const previousCollection = this.collectionQueue;
    let releaseCollection = (): void => undefined;
    this.collectionQueue = new Promise<void>((resolve) => {releaseCollection = resolve;});
    await previousCollection;
    let releaseBarrier = (): void => undefined;
    this.collectionBarrier = new Promise<void>((resolve) => {releaseBarrier = resolve;});
    try {
      if (this.blobTransactionCount > 0) {
        await new Promise<void>((resolve) => {this.blobTransactionsDrained = resolve;});
      }
      return await this.collectUnreferencedBlobs(externalReferences);
    } finally {
      this.collectionBarrier = undefined;
      releaseBarrier();
      releaseCollection();
    }
  }

  private async collectUnreferencedBlobs(externalReferences: readonly string[] | (() => readonly string[])): Promise<number> {
    const referenced = new Set<string>();
    for (const lease of this.blobLeases) {for (const digest of lease) {referenced.add(digest);}}
    const activeExternalReferences = typeof externalReferences === 'function' ? externalReferences() : externalReferences;
    for (const digest of activeExternalReferences) {referenced.add(normalizeDigest(digest));}
    for (const index of await this.listIndexes()) {
      referenced.add(normalizeDigest(index.digest));
      for (const descriptor of index.blobs) {referenced.add(normalizeDigest(descriptor.digest));}
      for (const image of index.images ?? []) {
        referenced.add(normalizeDigest(image.configDigest));
        referenced.add(normalizeDigest(image.manifestDigest));
        for (const layer of image.manifest.layers) {referenced.add(normalizeDigest(layer.digest));}
        for (const descriptor of [...(image.attestationManifests ?? []), ...(image.attestationBlobs ?? [])]) {referenced.add(normalizeDigest(descriptor.digest));}
      }
    }
    for (const image of [...await this.storedImages(), ...await this.containerImages?.() ?? []]) {
      referenced.add(normalizeDigest(image.configDigest));
      referenced.add(normalizeDigest(image.manifestDigest));
      referenced.add(normalizeDigest(image.manifest.config.digest));
      for (const layer of image.manifest.layers) {referenced.add(normalizeDigest(layer.digest));}
      for (const snapshot of Object.values(image.tagImages ?? {})) {
        referenced.add(normalizeDigest(snapshot.configDigest));
        referenced.add(normalizeDigest(snapshot.manifestDigest));
        for (const layer of snapshot.manifest.layers) {referenced.add(normalizeDigest(layer.digest));}
        for (const descriptor of [...(snapshot.attestationManifests ?? []), ...(snapshot.attestationBlobs ?? [])]) {referenced.add(normalizeDigest(descriptor.digest));}
      }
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
    const snapshot = await this.records.beginChange();
    try {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      let content: string;
      try {
        content = JSON.stringify(record);
        await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
        await rename(temp, target);
      } finally {await rm(temp, { force: true });}
      if (snapshot) {
        try {await this.records.finishChange(snapshot, basename(target), parseImageRecord(JSON.parse(content) as unknown, target));}
        catch {this.records.invalidate();}
      }
    } finally {if (snapshot) {this.records.endChange(snapshot);}}
  }

  private async deleteRecord(id: string): Promise<void> {
    const path = this.recordPath(id);
    const snapshot = await this.records.beginChange();
    try {
      await rm(path, { force: true });
      if (snapshot) {await this.records.finishChange(snapshot, basename(path));}
    } finally {if (snapshot) {this.records.endChange(snapshot);}}
  }

  private async readRecord(path: string): Promise<StoredImage> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    } catch (error) {
      throw new ImageEngineError(500, 'Could not read image metadata ' + path + ': ' + errorMessage(error), { cause: error });
    }
    return parseImageRecord(parsed, path);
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

function summarizeImages(images: readonly StoredImage[], options: Readonly<{ sharedSize?: boolean }> = {}): readonly ImageSummary[] {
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
    RepoTags: [...image.repoTags],
    RepoDigests: [...image.repoDigests],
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

function parseImageRecord(value: unknown, path: string): StoredImage {
  if (!isStoredImage(value)) {throw new ImageEngineError(500, 'Image metadata has an invalid shape: ' + path);}
  return value;
}

function parseImageIndex(value: unknown, path: string): StoredImageIndex {
  if (!value || typeof value !== 'object' || !('digest' in value) || typeof value.digest !== 'string'
    || !('members' in value) || !Array.isArray(value.members) || !value.members.every((id) => typeof id === 'string')
    || !('tags' in value) || !Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === 'string')
    || !('repoDigests' in value) || !Array.isArray(value.repoDigests) || !('blobs' in value) || !Array.isArray(value.blobs)) {
    throw new ImageEngineError(500, 'Invalid image index metadata: ' + path);
  }
  return value as StoredImageIndex;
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
