import { createHash, type Hash } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { matchesOciPlatform } from './platform.js';
import { imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { ImageStore } from './store.js';
import { verifyLayerDiffId } from './pull.js';
import { type OciDescriptor, type OciImageConfiguration, type OciManifest, type OciPlatform, type StoredImage } from './types.js';

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_TAR_LIST_BYTES = 128 * 1024 * 1024;
const MAX_ATTESTATION_BYTES = 80 * 1024 * 1024;
const ATTESTATION_REFERENCE_TYPE = 'vnd.docker.reference.type';
const ATTESTATION_REFERENCE_DIGEST = 'vnd.docker.reference.digest';
const IMAGE_NAME = 'io.containerd.image.name';
const REFERENCE_NAME = 'org.opencontainers.image.ref.name';
const INDEX_MEDIA_TYPES = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];

/** `entries` are the top-level names. Tools look up `manifest.json`, so an archive must not name it `./manifest.json`. */
export type PreparedImageArchive = Readonly<{ directory: string; entries: readonly string[]; cleanup: () => Promise<void> }>;
export type LoadedImage = Readonly<{ id: string; indexDigest?: string; tags: readonly string[] }>;

export async function prepareImageArchive(
  store: ImageStore,
  names: readonly string[],
  platformValue?: string,
  requestedIndex?: string,
): Promise<PreparedImageArchive> {
  return store.withBlobTransaction(() => prepareImageArchiveTransaction(store, names, platformValue, requestedIndex));
}

async function prepareImageArchiveTransaction(
  store: ImageStore,
  names: readonly string[],
  platformValue?: string,
  requestedIndex?: string,
): Promise<PreparedImageArchive> {
  const platform = parsePlatform(platformValue);
  const images = await store.list();
  const selected = selectImages(images, names);
  const indexSelections = new Map<string, readonly StoredImage[]>();
  const tagIndexes = new Map<string, string | null>();
  const tagImages = new Map<string, StoredImage>();
  const expanded = new Map<string, { image: StoredImage; tags: string[] }>();
  const add = (image: StoredImage, tag?: string): void => {
    const entry = expanded.get(image.manifestDigest) ?? { image, tags: [] };
    if (tag && !entry.tags.includes(tag)) {entry.tags.push(tag);}
    expanded.set(image.manifestDigest, entry);
  };
  const indexImages = async (digest: string): Promise<readonly StoredImage[]> => {
    let variants = indexSelections.get(digest);
    if (!variants) {variants = await store.indexVariants(digest); indexSelections.set(digest, variants);}
    return variants;
  };
  for (const selection of selected) {
    if (!selection.tags.length) {
      const variant = requestedIndex ? (await indexImages(requestedIndex)).find((image) => image.id === selection.image.id) : undefined;
      add(variant ?? selection.image);
    }
    for (const tag of selection.tags) {
      if (!tagIndexes.has(tag)) {
        const resolved = await store.find(tag);
        tagIndexes.set(tag, resolved.indexDigest);
        tagImages.set(tag, resolved);
      }
      const digest = tagIndexes.get(tag);
      const variant = digest ? (await indexImages(digest)).find((image) => image.id === selection.image.id) : undefined;
      add(variant ?? (digest ? selection.image : tagImages.get(tag)) ?? selection.image, tag);
    }
  }
  const selections = [...expanded.values()];
  const filtered = platform ? selections.filter((selection) => matchesOciPlatform(selection.image.platform, platform)) : selections;
  if (filtered.length === 0) {throw new ImageNotFoundError(names.join(', ') || 'image');}

  const directory = await mkdtemp(join(store.dataRoot, '.image-export-'));
  try {
    const dockerManifest: Array<Record<string, unknown>> = [];
    let ociDescriptors: OciDescriptor[] = [];
    const repositories: Record<string, Record<string, string>> = {};
    for (const selection of filtered) {
      const image = selection.image;
      for (const layer of image.manifest.layers) {await linkBlobToPath(store, layer.digest, ociBlobPath(directory, layer.digest));}
      await linkBlobToPath(store, image.configDigest, ociBlobPath(directory, image.configDigest));
      await linkBlobToPath(store, image.manifestDigest, ociBlobPath(directory, image.manifestDigest));
      const manifestBytes = await store.readBlob(image.manifestDigest, MAX_MANIFEST_BYTES);
      const refNames = [...selection.tags].sort();
      dockerManifest.push({ Config: ociBlobMember(image.configDigest), RepoTags: refNames.length > 0 ? refNames : null,
        Layers: image.manifest.layers.map((layer) => ociBlobMember(layer.digest)) });
      const descriptor: OciDescriptor = {
        mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
        digest: image.manifestDigest,
        size: manifestBytes.byteLength,
        platform: image.platform,
      };
      if (refNames.length === 0) {ociDescriptors.push(descriptor);}
      for (const name of refNames) {ociDescriptors.push({ ...descriptor, annotations: archiveNameAnnotations(name) });}
      for (const attestation of image.attestationManifests ?? []) {
        await linkBlobToPath(store, attestation.digest, ociBlobPath(directory, attestation.digest));
        ociDescriptors.push(attestation);
      }
      for (const blob of image.attestationBlobs ?? []) {
        await linkBlobToPath(store, blob.digest, ociBlobPath(directory, blob.digest));
      }
      for (const refName of refNames) {
        const reference = parseImageReference(refName);
        if (reference.tag) {
          repositories[reference.familiarName] ??= {};
          repositories[reference.familiarName]![reference.tag] = image.id.replace(/^[^:]+:/, '');
        }
      }
    }
    const indexes = new Map<string, { selections: typeof filtered; tags: Set<string>; untagged: boolean }>();
    for (const selection of filtered) {
      const references: Array<{ digest: string | null; tag?: string }> = [];
      if (!selection.tags.length) {references.push({ digest: requestedIndex ?? selection.image.indexDigest });}
      for (const tag of selection.tags) {
        if (!tagIndexes.has(tag)) {tagIndexes.set(tag, (await store.find(tag)).indexDigest);}
        references.push({ digest: tagIndexes.get(tag) ?? null, tag });
      }
      for (const reference of references) {
        if (!reference.digest) {continue;}
        const group = indexes.get(reference.digest) ?? { selections: [], tags: new Set<string>(), untagged: false };
        if (!group.selections.includes(selection)) {group.selections.push(selection);}
        if (reference.tag) {group.tags.add(reference.tag);} else {group.untagged = true;}
        indexes.set(reference.digest, group);
      }
    }
    for (const [digest, { selections, tags, untagged }] of indexes) {
      const manifests = new Set(selections.map((selection) => selection.image.manifestDigest));
      const index = await completeImageIndex(store, digest, manifests) ?? (platform ? undefined : await partialImageIndex(store, digest));
      if (!index) {continue;}
      for (const descriptor of index.blobs) {
        await linkBlobToPath(store, descriptor.digest, ociBlobPath(directory, descriptor.digest));
      }
      ociDescriptors = ociDescriptors.filter((descriptor) => {
        if (!index.members.has(descriptor.digest)) {return true;}
        const tag = descriptor.annotations?.[IMAGE_NAME];
        return tag ? !tags.has(imageReferenceTag(parseImageReference(tag))) : !untagged && descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] !== 'attestation-manifest';
      });
      if (tags.size === 0) {ociDescriptors.push(index.descriptor);}
      else {
        for (const tag of [...tags].sort()) {
          ociDescriptors.push({ ...index.descriptor, annotations: archiveNameAnnotations(tag) });
        }
      }
    }
    await writeFile(join(directory, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }), { mode: 0o600 });
    await writeFile(join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: ociDescriptors }), { mode: 0o600 });
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(dockerManifest), { mode: 0o600 });
    await writeFile(join(directory, 'repositories'), JSON.stringify(repositories), { mode: 0o600 });
    return { directory, entries: (await readdir(directory)).sort(), cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** The annotations that containerd and BuildKit write, and that `docker load` reads. */
export function archiveNameAnnotations(tag: string): Record<string, string> {
  const reference = parseImageReference(tag);
  return { [IMAGE_NAME]: reference.registry + '/' + reference.repository + ':' + reference.tag, [REFERENCE_NAME]: reference.tag! };
}

type ImageIndexContent = Readonly<{ descriptor: OciDescriptor; blobs: readonly OciDescriptor[]; members: ReadonlySet<string> }>;

/** Describes an index whose other platforms were never downloaded. Docker exports such an index as it is. */
async function partialImageIndex(store: ImageStore, digest: string): Promise<ImageIndexContent | undefined> {
  if (!await store.hasBlob(digest)) {return undefined;}
  const blobs: OciDescriptor[] = [];
  const members = new Set<string>();
  const visit = async (item: OciDescriptor, depth: number): Promise<void> => {
    if (depth > 32 || members.has(item.digest)) {return;}
    members.add(item.digest);
    if (!INDEX_MEDIA_TYPES.includes(item.mediaType) || !await store.hasBlob(item.digest, item.size)) {return;}
    blobs.push(item);
    const index = parseArchiveJson(await store.readBlob(item.digest, MAX_MANIFEST_BYTES), 'stored image index');
    for (const child of Array.isArray(index.manifests) ? index.manifests.map(parseArchiveDescriptor) : []) {await visit(child, depth + 1);}
  };
  const bytes = await store.readBlob(digest, MAX_MANIFEST_BYTES);
  const { mediaType } = parseArchiveJson(bytes, 'stored image index');
  const descriptor = { mediaType: typeof mediaType === 'string' ? mediaType : INDEX_MEDIA_TYPES[0]!, digest, size: bytes.length };
  await visit(descriptor, 0);
  return { descriptor, blobs, members };
}

export async function completeImageIndex(
  store: ImageStore,
  digest: string,
  selected: ReadonlySet<string>,
): Promise<ImageIndexContent | undefined> {
  if (!await store.hasBlob(digest)) {return undefined;}
  const bytes = await store.readBlob(digest, MAX_MANIFEST_BYTES);
  const root = parseArchiveJson(bytes, 'stored image index');
  if (root.schemaVersion !== 2 || !Array.isArray(root.manifests)) {return undefined;}
  const descriptor: OciDescriptor = {
    mediaType: typeof root.mediaType === 'string' ? root.mediaType : 'application/vnd.oci.image.index.v1+json',
    digest, size: bytes.length,
  };
  const blobs: OciDescriptor[] = [];
  const members = new Set<string>();
  const visit = async (item: OciDescriptor, depth: number): Promise<boolean> => {
    if (depth > 32 || !await store.hasBlob(item.digest, item.size)) {return false;}
    if (members.has(item.digest)) {return true;}
    members.add(item.digest);
    blobs.push(item);
    if (selected.has(item.digest)) {return true;}
    if (INDEX_MEDIA_TYPES.includes(item.mediaType)) {
      const index = parseArchiveJson(await store.readBlob(item.digest, MAX_MANIFEST_BYTES), 'stored image index');
      if (!Array.isArray(index.manifests)) {return false;}
      for (const child of index.manifests.map(parseArchiveDescriptor)) {
        if (!await visit(child, depth + 1)) {return false;}
      }
      return true;
    }
    if (item.annotations?.[ATTESTATION_REFERENCE_TYPE] !== 'attestation-manifest'
      || !selected.has(item.annotations[ATTESTATION_REFERENCE_DIGEST] ?? '')) {return false;}
    const manifest = parseArchiveManifest(await store.readBlob(item.digest, MAX_MANIFEST_BYTES), 'stored attestation');
    for (const child of [manifest.config, ...manifest.layers]) {
      if (!await store.hasBlob(child.digest, child.size)) {return false;}
      blobs.push(child);
    }
    return true;
  };
  return await visit(descriptor, 0) ? { descriptor, blobs, members } : undefined;
}

export async function loadImageArchive(store: ImageStore, source: NodeJS.ReadableStream, platformValues: readonly string[] = []): Promise<readonly LoadedImage[]> {
  const platforms = platformValues.map((value) => {
    const platform = parsePlatform(value);
    if (!platform) {throw new ImageEngineError(400, 'platform requires os and architecture');}
    return platform;
  });
  return store.withBlobTransaction(() => loadImageArchiveTransaction(store, source, platforms));
}

async function loadImageArchiveTransaction(store: ImageStore, source: NodeJS.ReadableStream, platforms: readonly OciPlatform[]): Promise<readonly LoadedImage[]> {
  const transferDirectory = await mkdtemp(join(store.dataRoot, '.image-load-'));
  const archivePath = join(transferDirectory, 'images.tar');
  try {
    await pipeline(source, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }));
    const entries = await listTarEntries(archivePath);
    const manifestPath = 'manifest.json';
    if (entries.has('oci-layout') || !entries.has(manifestPath)) {
      return await loadOciArchive(store, transferDirectory, archivePath, entries, platforms);
    }
    const manifestBytes = await readTarEntry(archivePath, entries.get(manifestPath)!, MAX_MANIFEST_BYTES);
    let manifestValue: unknown;
    try {manifestValue = JSON.parse(manifestBytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(400, 'Image archive manifest.json is not valid JSON');}
    if (!Array.isArray(manifestValue)) {throw new ImageEngineError(400, 'Image archive manifest.json must contain an array');}
    const ociIndex = await readArchiveIndex(archivePath, entries);
    const archiveIndexDigest = ociIndex ? digestBuffer(ociIndex.bytes) : undefined;
    if (ociIndex && archiveIndexDigest) {await store.putBlobBuffer(archiveIndexDigest, ociIndex.bytes);}

    const pending: StoredImage[] = [];
    for (let index = 0; index < manifestValue.length; index += 1) {
      const value = manifestValue[index];
      if (!isRecord(value) || typeof value.Config !== 'string' || !Array.isArray(value.Layers)
        || !value.Layers.every((entry) => typeof entry === 'string')) {
        throw new ImageEngineError(400, 'Image archive contains an invalid image entry');
      }
      const configPath = archiveMember(value.Config);
      if (!entries.has(configPath)) {throw new ImageEngineError(400, 'Image archive is missing config ' + configPath);}
      const configBytes = await readTarEntry(archivePath, entries.get(configPath)!, MAX_CONFIG_BYTES);
      const config = parseImageConfiguration(configBytes);
      const platform = imageConfigPlatform(config);
      if (platforms.length > 0 && !platforms.some((requested) => matchesOciPlatform(platform, requested))) {continue;}
      const layerPaths = value.Layers.map((entry) => archiveMember(entry as string));
      for (const layerPath of layerPaths) {
        if (!entries.has(layerPath)) {throw new ImageEngineError(400, 'Image archive is missing layer ' + layerPath);}
      }
      if (config.rootfs && config.rootfs.diff_ids.length !== layerPaths.length) {
        throw new ImageEngineError(400, 'Image archive layer count does not match image configuration');
      }

      const configDigest = digestBuffer(configBytes);
      await store.putBlobBuffer(configDigest, configBytes);
      const layers: OciDescriptor[] = [];
      let totalSize = configBytes.byteLength;
      for (let layerIndex = 0; layerIndex < layerPaths.length; layerIndex += 1) {
        const layerPath = join(transferDirectory, 'layer-' + index + '-' + layerIndex);
        const layerDigestAndSize = await extractTarEntry(archivePath, entries.get(layerPaths[layerIndex]!)!, layerPath);
        const mediaType = await layerMediaType(layerPath);
        await store.putBlobResponse(layerDigestAndSize.digest, layerDigestAndSize.size, new Response(Readable.toWeb(createReadStream(layerPath)) as ReadableStream<Uint8Array>));
        layers.push({ mediaType, digest: layerDigestAndSize.digest, size: layerDigestAndSize.size });
        totalSize += layerDigestAndSize.size;
        await rm(layerPath, { force: true });
      }
      for (const [index, diffId] of (config.rootfs?.diff_ids ?? []).entries()) {
        await verifyLayerDiffId(store, layers[index]!, diffId);
      }
      const generatedManifest: OciManifest = {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.byteLength },
        layers,
      };
      const sourceImage = ociIndex ? await findArchiveImageManifest(archivePath, entries, ociIndex.descriptors, configDigest) : undefined;
      const manifest = sourceImage?.manifest ?? generatedManifest;
      if (sourceImage) {verifyArchiveManifestLayers(manifest, layers, configDigest, configBytes.byteLength);}
      const manifestBytes = sourceImage?.bytes ?? Buffer.from(JSON.stringify(manifest));
      const manifestDigest = sourceImage?.descriptor.digest ?? digestBuffer(manifestBytes);
      await store.putBlobBuffer(manifestDigest, manifestBytes);
      const attestationData = sourceImage && ociIndex
        ? await readArchiveAttestations(store, transferDirectory, archivePath, entries, ociIndex.descriptors, manifestDigest)
        : { manifests: [], blobs: [] };
      const tags = Array.isArray(value.RepoTags) ? value.RepoTags.filter((tag): tag is string => typeof tag === 'string') : [];
      const canonicalTags = [...new Set(tags.map((tag) => imageReferenceTag(parseImageReference(tag))))].sort();
      const firstReference = canonicalTags[0] ? parseImageReference(canonicalTags[0]) : undefined;
      const image: StoredImage = {
        id: configDigest,
        configDigest,
        manifestDigest,
        indexDigest: sourceImage ? archiveIndexDigest ?? null : null,
        ...(attestationData.manifests.length > 0 ? { attestationManifests: attestationData.manifests } : {}),
        ...(attestationData.blobs.length > 0 ? { attestationBlobs: attestationData.blobs } : {}),
        registry: firstReference?.registry ?? 'docker.io',
        repository: firstReference?.repository ?? 'library/untagged',
        platform,
        repoTags: canonicalTags,
        repoDigests: canonicalTags.map((tag) => imageReferenceDigest(parseImageReference(tag), manifestDigest)),
        manifest,
        config,
        size: totalSize,
        lastTagTime: canonicalTags.length ? new Date().toISOString() : null,
      };
      pending.push(image);
    }
    if (platforms.length > 0 && pending.length === 0) {throw new ImageEngineError(404, 'No matching image platform found in archive');}
    const loaded: LoadedImage[] = [];
    for (const image of pending) {
      const saved = await store.commit(image);
      loaded.push({ id: saved.id, ...(image.indexDigest ? { indexDigest: image.indexDigest } : {}), tags: image.repoTags });
    }
    return loaded;
  } finally {
    await rm(transferDirectory, { recursive: true, force: true });
  }
}

type ArchiveIndex = Readonly<{ bytes: Buffer; descriptors: readonly OciDescriptor[] }>;
type ArchiveImageManifest = Readonly<{ descriptor: OciDescriptor; bytes: Buffer; manifest: OciManifest }>;
type OciArchiveImage = Readonly<{
  descriptor: OciDescriptor;
  manifest: OciManifest;
  tags: readonly string[];
  indexes: readonly OciDescriptor[];
}>;

async function loadOciArchive(
  store: ImageStore,
  directory: string,
  archivePath: string,
  entries: ReadonlyMap<string, string>,
  platforms: readonly OciPlatform[],
): Promise<readonly LoadedImage[]> {
  const layoutMember = entries.get('oci-layout');
  if (!layoutMember) {throw new ImageEngineError(400, 'unrecognized image format: the archive has neither a manifest.json nor an OCI layout');}
  const layout = parseArchiveJson(await readTarEntry(archivePath, layoutMember, MAX_CONFIG_BYTES), 'oci-layout');
  if (layout.imageLayoutVersion !== '1.0.0') {throw new ImageEngineError(400, 'Unsupported OCI image layout version');}
  const root = await readArchiveIndex(archivePath, entries);
  if (!root) {throw new ImageEngineError(400, 'OCI image layout is missing index.json');}

  const images: OciArchiveImage[] = [];
  const descriptors: OciDescriptor[] = [];
  // An index lists every platform of an image, but `docker save` only stores the ones that were downloaded.
  let absent: OciDescriptor | undefined;
  const isAbsent = async (descriptor: OciDescriptor): Promise<boolean> => {
    if (descriptor.data !== undefined || entries.has(ociBlobMember(descriptor.digest)) || await store.hasBlob(descriptor.digest, descriptor.size)) {return false;}
    absent ??= descriptor;
    return true;
  };
  const visit = async (descriptor: OciDescriptor, tags: readonly string[], indexes: readonly OciDescriptor[]): Promise<void> => {
    descriptors.push(descriptor);
    if (indexes.length >= 32 || indexes.some((index) => index.digest === descriptor.digest)) {
      throw new ImageEngineError(400, 'OCI image indexes exceed the nesting limit or contain a cycle');
    }
    if (descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] === 'attestation-manifest'
      || descriptor.artifactType || descriptor.platform?.os === 'unknown') {return;}
    const name = descriptor.annotations?.[IMAGE_NAME] ?? descriptor.annotations?.[REFERENCE_NAME];
    const currentTags = name ? [archiveImageTag(name)] : tags;
    const isIndex = INDEX_MEDIA_TYPES.includes(descriptor.mediaType);
    const isManifest = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(descriptor.mediaType);
    if (!isIndex && !isManifest) {return;}
    if (indexes.length > 0 && descriptor.data === undefined && !entries.has(ociBlobMember(descriptor.digest))) {absent ??= descriptor; return;}
    const bytes = await readArchiveDescriptor(archivePath, entries, descriptor, MAX_MANIFEST_BYTES, isIndex ? 'image index' : 'image manifest');
    await store.putBlobBuffer(descriptor.digest, bytes);
    if (isIndex) {
      const index = parseArchiveJson(bytes, 'image index');
      if (index.schemaVersion !== 2 || !Array.isArray(index.manifests)) {throw new ImageEngineError(400, 'Invalid OCI image index');}
      for (const child of index.manifests.map(parseArchiveDescriptor)) {await visit(child, currentTags, [...indexes, descriptor]);}
    } else {
      const manifest = parseArchiveManifest(bytes, 'image manifest');
      if (!['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'].includes(manifest.config.mediaType)) {return;}
      if (indexes.length > 0) {
        for (const blob of [manifest.config, ...manifest.layers]) {if (await isAbsent(blob)) {return;}}
      }
      images.push({ descriptor, manifest, tags: currentTags, indexes });
    }
  };
  for (const descriptor of root.descriptors) {await visit(descriptor, [], []);}
  if (images.length === 0 && absent) {throw new ImageEngineError(400, 'Image archive is missing blob ' + absent.digest);}

  const groups = new Map<string, OciArchiveImage[]>();
  for (const image of images) {
    if (image.indexes.length > 0) {continue;}
    const key = JSON.stringify(image.tags);
    groups.set(key, [...(groups.get(key) ?? []), image]);
  }
  const generatedIndexes = new Map<string, OciDescriptor>();
  for (const [key, group] of groups) {
    if (new Set(group.map((image) => image.descriptor.digest)).size < 2) {continue;}
    const subjects = new Set(group.map((image) => image.descriptor.digest));
    const members = [...group.map((image) => image.descriptor), ...descriptors.filter((descriptor) =>
      descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] === 'attestation-manifest'
      && subjects.has(descriptor.annotations[ATTESTATION_REFERENCE_DIGEST] ?? ''))];
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: members }));
    const digest = digestBuffer(bytes);
    await store.putBlobBuffer(digest, bytes);
    generatedIndexes.set(key, { mediaType: 'application/vnd.oci.image.index.v1+json', digest, size: bytes.length });
  }

  const pending: StoredImage[] = [];
  let fileNumber = 0;
  for (const image of images) {
    const configBytes = await readArchiveDescriptor(archivePath, entries, image.manifest.config, MAX_CONFIG_BYTES, 'image config');
    const config = parseImageConfiguration(configBytes);
    const platform = imageConfigPlatform(config, image.descriptor.platform);
    if (platforms.length > 0 && !platforms.some((requested) => matchesOciPlatform(platform, requested))) {continue;}
    if (config.rootfs && config.rootfs.diff_ids.length !== image.manifest.layers.length) {
      throw new ImageEngineError(400, 'Image archive layer count does not match image configuration');
    }
    await store.putBlobBuffer(image.manifest.config.digest, configBytes);
    let size = configBytes.length;
    for (const [index, layer] of image.manifest.layers.entries()) {
      if (!await store.hasBlob(layer.digest, layer.size)) {
        await restoreArchiveBlob(store, directory, archivePath, entries, layer, fileNumber++);
      }
      const diffId = config.rootfs?.diff_ids[index];
      if (diffId) {await verifyLayerDiffId(store, layer, diffId);}
      size += layer.size;
    }
    const attestations = await readArchiveAttestations(store, directory, archivePath, entries, descriptors, image.descriptor.digest);
    const index = image.indexes[0] ?? generatedIndexes.get(JSON.stringify(image.tags));
    const indexBlobs = image.indexes.length > 0 ? image.indexes : index ? [index] : [];
    const reference = image.tags[0] ? parseImageReference(image.tags[0]) : undefined;
    const record: StoredImage = {
      id: image.manifest.config.digest,
      configDigest: image.manifest.config.digest,
      manifestDigest: image.descriptor.digest,
      indexDigest: index?.digest ?? null,
      ...(indexBlobs.length ? { indexBlobs } : {}),
      ...(attestations.manifests.length ? { attestationManifests: attestations.manifests } : {}),
      ...(attestations.blobs.length ? { attestationBlobs: attestations.blobs } : {}),
      registry: reference?.registry ?? 'docker.io',
      repository: reference?.repository ?? 'library/untagged',
      platform,
      repoTags: image.tags,
      repoDigests: image.tags.map((tag) => imageReferenceDigest(parseImageReference(tag), index?.digest ?? image.descriptor.digest)),
      manifest: image.manifest,
      config,
      size,
      lastTagTime: image.tags.length ? new Date().toISOString() : null,
    };
    pending.push(record);
  }
  if (pending.length === 0) {throw new ImageEngineError(404, 'No matching image platform found in archive');}
  const loaded: LoadedImage[] = [];
  for (const image of pending) {
    const saved = await store.commit(image);
    loaded.push({ id: saved.id, ...(image.indexDigest ? { indexDigest: image.indexDigest } : {}), tags: image.repoTags });
  }
  return loaded;
}

function archiveImageTag(name: string): string {
  try {
    const reference = parseImageReference(name);
    if (reference.digest) {throw new Error('A tag cannot contain a digest');}
    return imageReferenceTag(reference);
  } catch (error) {
    throw new ImageEngineError(400, 'Invalid OCI image reference: ' + name, { cause: error });
  }
}

function imageConfigPlatform(config: OciImageConfiguration, descriptor?: OciPlatform): OciPlatform {
  const variant = config.variant ?? descriptor?.variant;
  const platform = { os: config.os, architecture: config.architecture, ...(variant ? { variant } : {}),
    ...(config.osVersion ? { osVersion: config.osVersion } : {}) };
  if (descriptor && !matchesOciPlatform(platform, descriptor)) {
    throw new ImageEngineError(400, 'OCI image platform does not match its config');
  }
  return platform;
}

async function readArchiveIndex(archivePath: string, entries: ReadonlyMap<string, string>): Promise<ArchiveIndex | undefined> {
  const member = entries.get('index.json');
  if (!member) {return undefined;}
  const bytes = await readTarEntry(archivePath, member, MAX_MANIFEST_BYTES);
  const value = parseArchiveJson(bytes, 'index.json');
  if (value.schemaVersion !== 2 || !Array.isArray(value.manifests)) {
    throw new ImageEngineError(400, 'Image archive index.json must contain an OCI image index');
  }
  return { bytes, descriptors: value.manifests.map(parseArchiveDescriptor) };
}

async function findArchiveImageManifest(
  archivePath: string,
  entries: ReadonlyMap<string, string>,
  descriptors: readonly OciDescriptor[],
  configDigest: string,
): Promise<ArchiveImageManifest | undefined> {
  for (const descriptor of descriptors) {
    if (descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] === 'attestation-manifest') {continue;}
    if (descriptor.data === undefined && !entries.has(ociBlobMember(descriptor.digest))) {continue;}
    const bytes = await readArchiveDescriptor(archivePath, entries, descriptor, MAX_MANIFEST_BYTES, 'image manifest');
    const manifest = parseArchiveManifest(bytes, 'image manifest');
    if (manifest.config.digest === configDigest) {return { descriptor, bytes, manifest };}
  }
  return undefined;
}

function verifyArchiveManifestLayers(
  manifest: OciManifest,
  layers: readonly OciDescriptor[],
  configDigest: string,
  configSize: number,
): void {
  if (manifest.config.digest !== configDigest || manifest.config.size !== configSize || manifest.layers.length !== layers.length
    || manifest.layers.some((layer, index) => layer.digest !== layers[index]?.digest || layer.size !== layers[index]?.size)) {
    throw new ImageEngineError(400, 'Image archive OCI manifest does not match its Docker image layers');
  }
}

async function readArchiveAttestations(
  store: ImageStore,
  transferDirectory: string,
  archivePath: string,
  entries: ReadonlyMap<string, string>,
  descriptors: readonly OciDescriptor[],
  subjectDigest: string,
): Promise<Readonly<{ manifests: readonly OciDescriptor[]; blobs: readonly OciDescriptor[] }>> {
  const matching = descriptors.filter((descriptor) =>
    descriptor.annotations?.[ATTESTATION_REFERENCE_TYPE] === 'attestation-manifest'
    && descriptor.annotations[ATTESTATION_REFERENCE_DIGEST] === subjectDigest);
  const manifests: OciDescriptor[] = [];
  const blobs = new Map<string, OciDescriptor>();
  let nextFile = 0;
  for (const descriptor of matching) {
    const manifestBytes = await readArchiveDescriptor(archivePath, entries, descriptor, MAX_MANIFEST_BYTES, 'attestation manifest');
    await store.putBlobBuffer(descriptor.digest, manifestBytes);
    const manifest = parseArchiveManifest(manifestBytes, 'attestation manifest');
    manifests.push(descriptor);
    for (const blob of [manifest.config, ...manifest.layers]) {
      if (blob.mediaType === 'application/vnd.in-toto+json' && blob.size > MAX_ATTESTATION_BYTES) {
        throw new ImageEngineError(413, 'Attestation statement exceeds the 80 MiB size limit');
      }
      if (blobs.has(blob.digest)) {continue;}
      await restoreArchiveBlob(store, transferDirectory, archivePath, entries, blob, nextFile++);
      blobs.set(blob.digest, blob);
    }
  }
  return { manifests, blobs: [...blobs.values()] };
}

async function restoreArchiveBlob(
  store: ImageStore,
  transferDirectory: string,
  archivePath: string,
  entries: ReadonlyMap<string, string>,
  descriptor: OciDescriptor,
  fileNumber: number,
): Promise<void> {
  if (descriptor.data !== undefined) {
    const bytes = Buffer.from(descriptor.data, 'base64');
      verifyArchiveDescriptor(bytes, descriptor, 'inline image blob');
    await store.putBlobBuffer(descriptor.digest, bytes);
    return;
  }
  const member = entries.get(ociBlobMember(descriptor.digest));
  if (!member) {throw new ImageEngineError(400, 'Image archive is missing blob ' + descriptor.digest);}
  const temporaryPath = join(transferDirectory, 'attestation-' + fileNumber);
  try {
    const result = await extractTarEntry(archivePath, member, temporaryPath, descriptor.digest.slice(0, descriptor.digest.indexOf(':')));
    if (result.digest !== descriptor.digest || result.size !== descriptor.size) {
      throw new ImageEngineError(400, 'Image archive blob does not match its OCI descriptor');
    }
    await store.putBlobResponse(descriptor.digest, descriptor.size, new Response(Readable.toWeb(createReadStream(temporaryPath)) as ReadableStream<Uint8Array>));
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function readArchiveDescriptor(
  archivePath: string,
  entries: ReadonlyMap<string, string>,
  descriptor: OciDescriptor,
  maxBytes: number,
  kind: string,
): Promise<Buffer> {
  if (descriptor.size > maxBytes) {throw new ImageEngineError(413, 'Image archive ' + kind + ' exceeded its size limit');}
  if (descriptor.data !== undefined) {
    const bytes = Buffer.from(descriptor.data, 'base64');
    verifyArchiveDescriptor(bytes, descriptor, kind);
    return bytes;
  }
  const member = entries.get(ociBlobMember(descriptor.digest));
  if (!member) {throw new ImageEngineError(400, 'Image archive is missing ' + kind + ' ' + descriptor.digest);}
  const bytes = await readTarEntry(archivePath, member, maxBytes);
  verifyArchiveDescriptor(bytes, descriptor, kind);
  return bytes;
}

function parseArchiveManifest(bytes: Buffer, kind: string): OciManifest {
  const value = parseArchiveJson(bytes, kind);
  if (value.schemaVersion !== 2 || !isRecord(value.config) || !Array.isArray(value.layers)) {
    throw new ImageEngineError(400, 'Image archive contains an invalid ' + kind);
  }
  const config = parseArchiveDescriptor(value.config);
  const layers = value.layers.map(parseArchiveDescriptor);
  return {
    schemaVersion: 2,
    ...(typeof value.mediaType === 'string' ? { mediaType: value.mediaType } : {}),
    config,
    layers,
    ...(isStringRecord(value.annotations) ? { annotations: value.annotations } : {}),
  };
}

function parseArchiveDescriptor(value: unknown): OciDescriptor {
  if (!isRecord(value) || typeof value.mediaType !== 'string' || typeof value.digest !== 'string'
    || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new ImageEngineError(400, 'Image archive contains an invalid OCI descriptor');
  }
  const digest = normalizeDigest(value.digest);
  const annotations = isStringRecord(value.annotations) ? value.annotations : undefined;
  let platform: OciPlatform | undefined;
  if (isRecord(value.platform) && typeof value.platform.os === 'string' && typeof value.platform.architecture === 'string') {
    platform = {
      os: value.platform.os,
      architecture: value.platform.architecture,
      ...(typeof value.platform.variant === 'string' ? { variant: value.platform.variant } : {}),
      ...(typeof value.platform['os.version'] === 'string' ? { osVersion: value.platform['os.version'] } : {}),
      ...(Array.isArray(value.platform['os.features']) && value.platform['os.features'].every((item) => typeof item === 'string')
        ? { osFeatures: value.platform['os.features'] as string[] } : {}),
    };
  }
  return {
    mediaType: value.mediaType,
    digest,
    size: value.size,
    ...(Array.isArray(value.urls) && value.urls.every((url) => typeof url === 'string') ? { urls: value.urls as string[] } : {}),
    ...(typeof value.data === 'string' ? { data: value.data } : {}),
    ...(platform ? { platform } : {}),
    ...(typeof value.artifactType === 'string' ? { artifactType: value.artifactType } : {}),
    ...(annotations ? { annotations } : {}),
  };
}

function parseArchiveJson(bytes: Buffer, kind: string): Record<string, unknown> {
  let value: unknown;
  try {value = JSON.parse(bytes.toString('utf8')) as unknown;}
  catch {throw new ImageEngineError(400, 'Image archive ' + kind + ' is not valid JSON');}
  if (!isRecord(value)) {throw new ImageEngineError(400, 'Image archive ' + kind + ' must contain a JSON object');}
  return value;
}

function verifyArchiveDescriptor(bytes: Buffer, descriptor: OciDescriptor, kind: string): void {
  const separator = descriptor.digest.indexOf(':');
  const algorithm = descriptor.digest.slice(0, separator);
  const actualDigest = algorithm + ':' + createHash(algorithm).update(bytes).digest('hex');
  if (bytes.byteLength !== descriptor.size || actualDigest !== descriptor.digest) {
    throw new ImageEngineError(400, 'Image archive ' + kind + ' does not match its OCI descriptor');
  }
}

function ociBlobMember(digestValue: string): string {
  const digest = normalizeDigest(digestValue);
  const separator = digest.indexOf(':');
  return 'blobs/' + digest.slice(0, separator) + '/' + digest.slice(separator + 1);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function selectImages(images: readonly StoredImage[], names: readonly string[]): Array<Readonly<{ image: StoredImage; tags: readonly string[] }>> {
  if (names.length === 0) {return images.map((image) => ({ image, tags: image.repoTags }));}
  const selected = new Map<string, { image: StoredImage; tags: Set<string> }>();
  for (const name of names) {
    const normalized = name.trim();
    if (/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(normalized)) {
      const prefix = normalized.toLowerCase().replace(/^sha256:/, '');
      const matches = images.filter((image) => image.id.replace(/^sha256:/, '').startsWith(prefix));
      if (matches.length === 0) {throw new ImageNotFoundError(name);}
      if (matches.length > 1) {throw new ImageEngineError(409, 'Image ID prefix is ambiguous: ' + name);}
      const image = matches[0]!;
      selected.set(image.id, selected.get(image.id) ?? { image, tags: new Set() });
      continue;
    }
    const reference = parseImageReference(normalized);
    const matches: Array<Readonly<{ image: StoredImage; tag?: string }>> = [];
    if (reference.digest) {
      const wanted = imageReferenceDigest(reference, reference.digest);
      for (const image of images) {
        if (image.repoDigests.includes(wanted) || image.configDigest === reference.digest) {matches.push({ image });}
      }
    } else if (reference.tag) {
      const tag = imageReferenceTag(reference);
      for (const image of images) {if (image.repoTags.includes(tag)) {matches.push({ image, tag });}}
    } else {
      for (const image of images) {
        const tags = image.repoTags.filter((tag) => {
          const candidate = parseImageReference(tag);
          return candidate.registry === reference.registry && candidate.repository === reference.repository;
        });
        for (const tag of tags) {matches.push({ image, tag });}
      }
    }
    if (matches.length === 0) {throw new ImageNotFoundError(name);}
    for (const match of matches) {
      const previous = selected.get(match.image.id) ?? { image: match.image, tags: new Set<string>() };
      if (match.tag) {previous.tags.add(match.tag);}
      selected.set(match.image.id, previous);
    }
  }
  return [...selected.values()].map((selection) => ({ image: selection.image, tags: [...selection.tags] }));
}

export async function linkBlobToPath(store: ImageStore, digest: string, destination: string, copy = false): Promise<void> {
  const normalized = normalizeDigest(digest);
  const source = store.blobPath(normalized);
  if (!await store.hasBlob(normalized)) {throw new ImageEngineError(500, 'Local image is missing verified blob ' + normalized);}
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try {if ((await lstat(destination)).isFile()) {return;}}
  catch (error) {if (!isMissingFile(error)) {throw error;}}
  // Docker and OCI paths need distinct inodes in the resulting tar archive.
  if (copy) {await copyFile(source, destination, fsConstants.COPYFILE_FICLONE); return;}
  try {await link(source, destination);}
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && ['EXDEV', 'EPERM', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) {
      await copyFile(source, destination);
    } else {throw error;}
  }
}

export function ociBlobPath(directory: string, digest: string): string {
  const normalized = normalizeDigest(digest);
  const separator = normalized.indexOf(':');
  return join(directory, 'blobs', normalized.slice(0, separator), normalized.slice(separator + 1));
}

async function listTarEntries(archivePath: string): Promise<Map<string, string>> {
  const child = spawn('tar', ['--list', '--file=' + archivePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const entries: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_TAR_LIST_BYTES) {child.kill('SIGTERM'); return;}
    entries.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForProcess(child);
  if (size > MAX_TAR_LIST_BYTES) {throw new ImageEngineError(413, 'Image archive contains too many entries');}
  if (code !== 0) {throw new ImageEngineError(400, 'unrecognized image format: ' + (Buffer.concat(errors).toString('utf8').split('\n')[0] || 'not a tar archive'));}
  const result = new Map<string, string>();
  for (const line of Buffer.concat(entries, size).toString('utf8').split('\n')) {
    if (!line) {continue;}
    const name = archiveMember(line);
    if (name) {
      if (result.has(name)) {throw new ImageEngineError(400, 'Image archive contains duplicate path ' + name);}
      result.set(name, line);
    }
  }
  return result;
}

async function readTarEntry(archivePath: string, member: string, maxBytes: number): Promise<Buffer> {
  const child = spawn('tar', ['--extract', '--to-stdout', '--file=' + archivePath, '--', member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {child.kill('SIGTERM'); return;}
    chunks.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForProcess(child);
  if (size > maxBytes) {throw new ImageEngineError(413, 'Image archive entry exceeded its size limit: ' + member);}
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Could not read image archive entry ' + member);}
  return Buffer.concat(chunks, size);
}

async function extractTarEntry(archivePath: string, member: string, destination: string, algorithm = 'sha256'): Promise<Readonly<{ digest: string; size: number }>> {
  const child = spawn('tar', ['--extract', '--to-stdout', '--file=' + archivePath, '--', member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const closed = waitForProcess(child);
  const meter = new DigestMeter(algorithm);
  try {await pipeline(child.stdout!, meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));}
  catch (error) {child.kill('SIGTERM'); await closed.catch(() => 1); throw new ImageEngineError(400, 'Could not read image layer ' + member + ': ' + errorMessage(error), { cause: error });}
  const code = await closed;
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Could not read image layer ' + member);}
  return { digest: meter.digest(), size: meter.size };
}

async function layerMediaType(path: string): Promise<string> {
  const stream = createReadStream(path, { start: 0, end: 3 });
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {return 'application/vnd.oci.image.layer.v1.tar+gzip';}
    if (bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) {return 'application/vnd.oci.image.layer.v1.tar+zstd';}
    break;
  }
  return 'application/vnd.oci.image.layer.v1.tar';
}

function parseImageConfiguration(bytes: Buffer): OciImageConfiguration {
  let parsed: unknown;
  try {parsed = JSON.parse(bytes.toString('utf8')) as unknown;}
  catch {throw new ImageEngineError(400, 'Image archive config is not valid JSON');}
  if (!isRecord(parsed) || typeof parsed.architecture !== 'string' || typeof parsed.os !== 'string') {
    throw new ImageEngineError(400, 'Image archive config requires architecture and os');
  }
  let rootfs: OciImageConfiguration['rootfs'];
  if (isRecord(parsed.rootfs) && Array.isArray(parsed.rootfs.diff_ids)) {
    if (!parsed.rootfs.diff_ids.every((id) => typeof id === 'string')) {throw new ImageEngineError(400, 'Image archive config contains invalid layer diff IDs');}
    rootfs = { type: typeof parsed.rootfs.type === 'string' ? parsed.rootfs.type : 'layers', diff_ids: parsed.rootfs.diff_ids };
  }
  const history = Array.isArray(parsed.history) ? parsed.history.filter(isRecord).map((item) => ({
    ...(typeof item.created === 'string' ? { created: item.created } : {}),
    ...(typeof item.created_by === 'string' ? { created_by: item.created_by } : {}),
    ...(typeof item.author === 'string' ? { author: item.author } : {}),
    ...(typeof item.comment === 'string' ? { comment: item.comment } : {}),
    ...(typeof item.empty_layer === 'boolean' ? { empty_layer: item.empty_layer } : {}),
  })) : undefined;
  return {
    architecture: parsed.architecture.toLowerCase(),
    os: parsed.os.toLowerCase(),
    ...(typeof parsed.created === 'string' ? { created: parsed.created } : {}),
    ...(typeof parsed.author === 'string' ? { author: parsed.author } : {}),
    ...(typeof parsed.variant === 'string' ? { variant: parsed.variant } : {}),
    ...(typeof parsed['os.version'] === 'string' ? { osVersion: parsed['os.version'] } : {}),
    ...(isRecord(parsed.config) ? { config: parsed.config } : {}),
    ...(rootfs ? { rootfs } : {}),
    ...(history ? { history } : {}),
  };
}

function parsePlatform(value: string | undefined): OciPlatform | undefined {
  if (!value) {return undefined;}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'platform must be a JSON-encoded OCI platform');}
  if (!isRecord(parsed) || typeof parsed.os !== 'string' || typeof parsed.architecture !== 'string') {
    throw new ImageEngineError(400, 'platform requires os and architecture');
  }
  return { os: parsed.os, architecture: parsed.architecture, ...(typeof parsed.variant === 'string' ? { variant: parsed.variant } : {}) };
}

function archiveMember(value: string): string {
  const normalized = value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized || normalized === '.') {return '';}
  if (normalized.startsWith('/') || normalized.includes('\\') || normalized.split('/').some((part) => part === '..' || part === '')) {
    throw new ImageEngineError(400, 'Image archive contains an unsafe path: ' + value);
  }
  return normalized;
}

function digestBuffer(bytes: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

class DigestMeter extends Transform {
  private readonly hash: Hash;
  size = 0;

  constructor(private readonly algorithm = 'sha256') {
    super();
    this.hash = createHash(algorithm);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.hash.update(chunk);
    this.size += chunk.length;
    callback(null, chunk);
  }

  digest(): string {return this.algorithm + ':' + this.hash.digest('hex');}
}

function waitForProcess(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {return error instanceof Error ? error.message : String(error);}
