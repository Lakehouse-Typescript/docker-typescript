import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { arch as hostArchitecture, platform as hostPlatform } from 'node:os';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { estimateLayerSize } from './layer-size.js';
import { readLayer } from './layer-stream.js';
import { matchesOciPlatform, parseOciPlatform } from './platform.js';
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

type BlobReferences = readonly string[] | (() => readonly string[]);
type BlobTransaction = {
  active: number;
  readonly startedAt: number;
  readonly retained: Set<string>;
  readonly ended: Promise<void>;
  readonly end: () => void;
};

// Collection lets short operations finish so that it can report what it removed. It never waits for long ones.
const COLLECTION_WAIT_MS = 1_000;
const SETTLED_FILE_MS = 50;

function selectPlatform(images: readonly StoredImage[], requested: string | undefined, name: string): StoredImage {
  if (!requested) {return images[0]!;}
  const target = parseOciPlatform(requested);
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
  private readonly blobTransactionContext = new AsyncLocalStorage<BlobTransaction>();
  private readonly blobTransactions = new Set<BlobTransaction>();
  // Orders transaction starts and collection scans.
  private blobClock = 0;
  // Blobs without a reference and the time of the scan that found them. Any use removes the entry.
  private readonly unreferencedBlobs = new Map<string, number>();
  private readonly blobRemovals = new Map<string, Promise<void>>();
  /** The state of each blob file when its content was last compared with its digest. */
  private readonly verifiedBlobs = new Map<string, string>();
  private readonly temporaryBlobs = new Set<string>();
  /** The size of each layer without compression, by its digest. */
  private readonly layerSizes = new Map<string, number>();
  private layerSizesRecalled = false;
  private blobsUsedDuringScan: Set<string> | undefined;
  private deferredCollection: Readonly<{ references: BlobReferences; scannedAt: number }> | undefined;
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

  /** Keeps every blob available that the operation uses or could have found when it started. */
  async withBlobTransaction<T>(operation: () => Promise<T>): Promise<T> {
    const parent = this.blobTransactionContext.getStore();
    const transaction = parent && parent.active > 0 ? parent : this.beginBlobTransaction();
    transaction.active += 1;
    try {return await this.blobTransactionContext.run(transaction, operation);}
    finally {
      transaction.active -= 1;
      if (transaction.active === 0) {this.endBlobTransaction(transaction);}
    }
  }

  private beginBlobTransaction(): BlobTransaction {
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => {end = resolve;});
    const transaction = { active: 0, startedAt: ++this.blobClock, retained: new Set<string>(), ended, end };
    this.blobTransactions.add(transaction);
    return transaction;
  }

  private endBlobTransaction(transaction: BlobTransaction): void {
    this.blobTransactions.delete(transaction);
    transaction.end();
    const deferred = this.deferredCollection;
    if (deferred && transaction.startedAt <= deferred.scannedAt) {
      void this.garbageCollectBlobs(deferred.references).catch(() => undefined);
    }
  }

  private useBlob(digest: string): void {
    this.unreferencedBlobs.delete(digest);
    this.blobsUsedDuringScan?.add(digest);
    this.blobTransactionContext.getStore()?.retained.add(digest);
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
    this.useBlob(digest);
    const separator = digest.indexOf(':');
    return join(this.blobsDirectory, digest.slice(0, separator), digest.slice(separator + 1));
  }

  async hasBlob(digestValue: string, expectedSize = -1): Promise<boolean> {
    const digest = normalizeDigest(digestValue);
    return this.hasVerifiedBlob(this.blobPath(digest), digest, expectedSize);
  }

  /** Checks only that a blob is there with the right size. Use `hasBlob` before its content is used. */
  async hasBlobFile(digestValue: string, expectedSize: number): Promise<boolean> {
    const digest = normalizeDigest(digestValue);
    await this.blobRemovals.get(digest);
    try {
      const file = await lstat(this.blobPath(digest));
      return file.isFile() && file.size === expectedSize;
    } catch (error) {
      if (isMissingFile(error)) {return false;}
      throw error;
    }
  }

  async readBlob(digestValue: string, maxBytes: number): Promise<Buffer> {
    const path = this.blobPath(digestValue);
    await this.blobRemovals.get(normalizeDigest(digestValue));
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

    const tempPath = this.temporaryBlobPath(targetPath);
    try {
      await writeFile(tempPath, content, { flag: 'wx', mode: 0o600 });
      await rename(tempPath, targetPath);
    } finally {await this.removeTemporaryBlob(tempPath);}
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

    const tempPath = this.temporaryBlobPath(targetPath);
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
    } finally {await this.removeTemporaryBlob(tempPath);}
  }

  private temporaryBlobPath(targetPath: string): string {
    const path = targetPath + '.tmp-' + process.pid + '-' + randomUUID();
    this.temporaryBlobs.add(path);
    return path;
  }

  private async removeTemporaryBlob(path: string): Promise<void> {
    try {await rm(path, { force: true });}
    finally {this.temporaryBlobs.delete(path);}
  }

  /** Shared snapshots are for read-only queries such as image ancestry. */
  async list({ shared = false }: Readonly<{ shared?: boolean }> = {}): Promise<readonly StoredImage[]> {
    const images = await this.storedImages();
    return shared ? images : structuredClone(images);
  }

  async listMetadata(options: Readonly<{ sharedSize?: boolean; includeManifests?: boolean }> = {}): Promise<Readonly<{
    summaries: readonly ImageSummary[];
    /** Unpacked bytes counted once per layer, or -1 when shared sizes were not requested. */
    layersSize: number;
    indexDigests: ReadonlyMap<string, string>;
    /** The image of each index that is for the platform of this computer. */
    defaultImages: ReadonlySet<string>;
    records: readonly StoredImage[];
  }>> {
    const images = await this.storedImages();
    const indexDigests = new Map<string, string>();
    const platforms = new Map<string, StoredImage[]>();
    for (const image of images) {
      if (!image.indexDigest) {continue;}
      indexDigests.set(image.id, image.indexDigest);
      const others = platforms.get(image.indexDigest);
      if (others) {others.push(image);} else {platforms.set(image.indexDigest, [image]);}
    }
    const sizes = await this.sizesFor(images);
    const usage = options.sharedSize ? layerUsage(images, sizes) : undefined;
    return {
      summaries: summarizeImages(images, sizes, usage?.shared),
      layersSize: usage?.total ?? -1,
      indexDigests,
      defaultImages: new Set([...platforms.values()].map((group) => defaultPlatformImage(group)!.id)),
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
      const matches = view.ids.matches(idPrefix, 2);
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
      this.recallLayerSizes(images);
      // The sizes of an image that this one was made from may not be those of its layers.
      const { layerSizes: _layerSizes, ...measured } = image;
      const updated: StoredImage = {
        ...image,
        layerSizes: await this.unpackedLayerSizes(measured),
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
    const images = await this.storedImages();
    const sizes = await this.sizesFor(images);
    return summarizeImages(images, sizes, options.sharedSize ? layerUsage(images, sizes).shared : undefined);
  }

  /** The size of all layers together. A layer that several images share counts once. */
  async layersSize(): Promise<number> {
    const images = await this.storedImages();
    return layerUsage(images, await this.sizesFor(images)).total;
  }

  private async sizesFor(images: readonly StoredImage[]): Promise<ReadonlyMap<StoredImage, readonly number[]>> {
    const sizes = new Map<StoredImage, readonly number[]>();
    const missing: StoredImage[] = [];
    for (const image of images) {
      if (image.layerSizes?.length === image.manifest.layers.length) {sizes.set(image, image.layerSizes);}
      else if (!image.manifest.layers.length) {sizes.set(image, []);}
      else {missing.push(image);}
    }
    // Only older records need filesystem reads. Limit the number of images opening layer files at once.
    for (let i = 0; i < missing.length; i += 8) {
      await Promise.all(missing.slice(i, i + 8).map(async (image) => {
        sizes.set(image, await this.unpackedLayerSizes(image));
      }));
    }
    return sizes;
  }

  /** Notes how large the content of a layer is, for the images that will be stored with it. */
  rememberLayerSize(digest: string, size: number): void {this.layerSizes.set(normalizeDigest(digest), size);}

  /** Takes the sizes over that an earlier run of the daemon measured. */
  private recallLayerSizes(images: readonly StoredImage[]): void {
    if (this.layerSizesRecalled) {return;}
    this.layerSizesRecalled = true;
    for (const image of images) {
      for (const [index, layer] of image.manifest.layers.entries()) {
        const digest = normalizeDigest(layer.digest);
        const size = image.layerSizes?.[index];
        if (size !== undefined && !this.layerSizes.has(digest)) {this.layerSizes.set(digest, size);}
      }
    }
  }

  /** The size of each layer without compression, in the order of the manifest. */
  async unpackedLayerSizes(image: StoredImage): Promise<readonly number[]> {
    const { layers } = image.manifest;
    if (image.layerSizes?.length === layers.length) {return image.layerSizes;}
    return Promise.all(layers.map(async (layer) => {
      const digest = normalizeDigest(layer.digest);
      const known = this.layerSizes.get(digest);
      if (known !== undefined) {return known;}
      const size = await estimateLayerSize(this.blobPath(digest), layer);
      if (await this.hasBlobFile(digest, layer.size)) {this.layerSizes.set(digest, size);}
      return size;
    }));
  }

  /**
   * Removes blobs that no image, container, plugin or lease refers to and returns their size. Blobs that a running
   * operation can still use are removed after it ends, so a long download does not hold up anything else.
   */
  async garbageCollectBlobs(externalReferences: BlobReferences = []): Promise<number> {
    const previousCollection = this.collectionQueue;
    let releaseCollection = (): void => undefined;
    this.collectionQueue = new Promise<void>((resolve) => {releaseCollection = resolve;});
    await previousCollection;
    this.deferredCollection = undefined;
    try {
      let { reclaimed, remaining } = await this.collectUnreferencedBlobs(externalReferences);
      if (remaining && await this.earlierTransactionsEnd()) {
        const second = await this.collectUnreferencedBlobs(externalReferences);
        reclaimed += second.reclaimed;
        remaining = second.remaining;
      }
      if (remaining && this.blobTransactions.size > 0) {
        this.deferredCollection = { references: externalReferences, scannedAt: this.blobClock };
      }
      return reclaimed;
    } finally {releaseCollection();}
  }

  private async earlierTransactionsEnd(): Promise<boolean> {
    const ended = Promise.all([...this.blobTransactions].map((transaction) => transaction.ended)).then(() => true);
    const timeout = new AbortController();
    try {return await Promise.race([ended, delay(COLLECTION_WAIT_MS, false, { signal: timeout.signal })]);}
    finally {timeout.abort();}
  }

  private async collectUnreferencedBlobs(externalReferences: BlobReferences): Promise<Readonly<{ reclaimed: number; remaining: boolean }>> {
    const runningTransactions = [...this.blobTransactions];
    const usedDuringScan = new Set<string>();
    this.blobsUsedDuringScan = usedDuringScan;
    const unreferenced: Array<Readonly<{ digest: string; path: string }>> = [];
    try {
      const referenced = await this.referencedBlobs(externalReferences);
      for (const algorithm of await readdir(this.blobsDirectory, { withFileTypes: true })) {
        if (!algorithm.isDirectory()) {continue;}
        const directory = join(this.blobsDirectory, algorithm.name);
        for (const blob of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, blob.name);
          const digest = algorithm.name + ':' + blob.name;
          if (blob.isFile() && !referenced.has(digest) && !this.temporaryBlobs.has(path)) {unreferenced.push({ digest, path });}
        }
      }
    } finally {this.blobsUsedDuringScan = undefined;}

    const scannedAt = ++this.blobClock;
    let remaining = false;
    let reclaimed = 0;
    const candidates = unreferenced.filter(({ digest }) => {
      if (usedDuringScan.has(digest) || runningTransactions.some((transaction) => transaction.retained.has(digest))) {
        remaining = true;
        return false;
      }
      if (!this.unreferencedBlobs.has(digest)) {this.unreferencedBlobs.set(digest, scannedAt);}
      return true;
    });
    for (const { digest, path } of candidates) {
      // An operation that started before the scan can know an image that has been removed since.
      const since = this.unreferencedBlobs.get(digest);
      if (since === undefined || [...this.blobTransactions].some((transaction) => transaction.startedAt <= since)) {
        remaining = true;
        continue;
      }
      const removal = stat(path).then(async (info) => {
        await rm(path, { force: true });
        reclaimed += info.size;
      });
      this.verifiedBlobs.delete(digest);
      this.blobRemovals.set(digest, removal.catch(() => undefined));
      try {await removal;}
      catch (error) {if (!isMissingFile(error)) {throw error;}}
      finally {this.blobRemovals.delete(digest); this.unreferencedBlobs.delete(digest);}
    }
    return { reclaimed, remaining };
  }

  /** The blobs of each image record. A record is replaced when an image changes, so they are looked up once. */
  private readonly recordDigests = new WeakMap<StoredImage, readonly string[]>();

  private async referencedBlobs(externalReferences: BlobReferences): Promise<ReadonlySet<string>> {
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
      let digests = this.recordDigests.get(image);
      if (!digests) {digests = imageDigests(image); this.recordDigests.set(image, digests);}
      for (const digest of digests) {referenced.add(digest);}
    }
    return referenced;
  }

  async inspect(name: string): Promise<Record<string, unknown>> {
    const image = await this.find(name);
    const config = image.config;
    const result: Record<string, unknown> = {
      Id: image.id,
      RepoTags: image.repoTags,
      RepoDigests: image.repoDigests,
      Parent: image.parentId ?? '',
      Comment: config.history?.at(-1)?.comment ?? '',
      Author: config.author ?? '',
      Config: config.config ?? {},
      Architecture: config.architecture,
      Os: config.os,
      Size: (await this.unpackedLayerSizes(image)).reduce((sum, size) => sum + size, 0),
      GraphDriver: { Name: 'none', Data: {} },
      RootFS: { Type: config.rootfs?.type ?? 'layers', ...(config.rootfs?.diff_ids?.length ? { Layers: config.rootfs.diff_ids } : {}) },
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
    const sizes = await this.unpackedLayerSizes(image);
    let layerIndex = 0;
    const entries: Record<string, unknown>[] = [];
    for (const item of history) {
      const emptyLayer = item.empty_layer === true;
      const size = emptyLayer ? 0 : sizes[layerIndex++] ?? 0;
      entries.push({
        Id: '<missing>',
        Created: item.created ? createdSeconds(item.created) : 0,
        CreatedBy: item.created_by ?? '',
        Tags: [],
        Size: size,
        Comment: item.comment ?? '',
      });
    }
    entries.reverse();
    // Only the newest entry identifies an image. A layer digest is not an image ID that clients can inspect.
    const newest = entries[0];
    if (newest) {newest.Id = image.id; newest.Tags = image.repoTags;}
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
    await this.blobRemovals.get(digest);
    let fileStat;
    try {
      fileStat = await lstat(path, { bigint: true });
    } catch (error) {
      if (isMissingFile(error)) {
        this.verifiedBlobs.delete(digest);
        return false;
      }
      throw error;
    }
    if (!fileStat.isFile()) {
      await rm(path, { force: true });
      return false;
    }
    const fileSize = Number(fileStat.size);
    const state = [fileStat.dev, fileStat.ino, fileStat.size, fileStat.mtimeNs, fileStat.ctimeNs].join(':');
    if (this.verifiedBlobs.get(digest) === state) {return expectedSize < 0 || fileSize === expectedSize;}
    this.verifiedBlobs.delete(digest);
    // A file that changes again within the resolution of its timestamps would look the same.
    const settled = Date.now() - Number(fileStat.ctimeMs) > SETTLED_FILE_MS;

    const [algorithm] = splitDigest(digest);
    const hash = createHash(algorithm);
    let size = 0;
    try {
      for await (const chunk of readLayer(path)) {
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
    if (size !== fileSize || algorithm + ':' + hash.digest('hex') !== digest) {
      await rm(path, { force: true });
      return false;
    }
    if (settled) {this.verifiedBlobs.set(digest, state);}
    // A descriptor with a wrong size must not remove content that other images use.
    return expectedSize < 0 || size === expectedSize;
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

function layerUsage(images: readonly StoredImage[], sizes: ReadonlyMap<StoredImage, readonly number[]>): {
  total: number; shared: ReadonlySet<string>;
} {
  const first = new Map<string, StoredImage>();
  const shared = new Set<string>();
  let total = 0;
  for (const image of images) {
    const bytes = sizes.get(image)!;
    for (const [index, layer] of image.manifest.layers.entries()) {
      const digest = normalizeDigest(layer.digest);
      const previous = first.get(digest);
      if (!previous) {
        first.set(digest, image);
        total += bytes[index]!;
      } else if (previous !== image) {
        shared.add(digest);
      }
    }
  }
  return { total, shared };
}

function summarizeImages(images: readonly StoredImage[], sizes: ReadonlyMap<StoredImage, readonly number[]>,
  shared: ReadonlySet<string> | undefined): readonly ImageSummary[] {
  return images.map((image) => ({
    Id: image.id,
    ParentId: image.parentId ?? '',
    RepoTags: [...image.repoTags],
    RepoDigests: [...image.repoDigests],
    Created: createdSeconds(image.config.created),
    Size: sizes.get(image)!.reduce((sum, size) => sum + size, 0),
    SharedSize: shared
      ? sizes.get(image)!.reduce((sum, size, index) => shared.has(normalizeDigest(image.manifest.layers[index]!.digest)) ? sum + size : sum, 0)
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

/** Lists the blobs that an image and the earlier images of its tags need. */
function imageDigests(image: StoredImage): readonly string[] {
  const snapshots = Object.values(image.tagImages ?? {});
  const descriptors = [image, ...snapshots].flatMap((item) =>
    [...item.manifest.layers, ...(item.attestationManifests ?? []), ...(item.attestationBlobs ?? [])]);
  return [...new Set([image.manifest.config, ...descriptors].map((descriptor) => descriptor.digest)
    .concat([image, ...snapshots].flatMap((item) => [item.configDigest, item.manifestDigest])).map((digest) => normalizeDigest(digest)))];
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
