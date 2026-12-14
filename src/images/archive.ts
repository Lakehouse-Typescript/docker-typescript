import { createHash, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError, ImageNotFoundError } from './errors.js';
import { imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference } from './reference.js';
import { ImageStore } from './store.js';
import { type OciDescriptor, type OciImageConfiguration, type OciManifest, type OciPlatform, type StoredImage } from './types.js';

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_TAR_LIST_BYTES = 128 * 1024 * 1024;
const MAX_ATTESTATION_BYTES = 80 * 1024 * 1024;
const ATTESTATION_REFERENCE_TYPE = 'vnd.docker.reference.type';
const ATTESTATION_REFERENCE_DIGEST = 'vnd.docker.reference.digest';

export type PreparedImageArchive = Readonly<{ directory: string; cleanup: () => Promise<void> }>;
export type LoadedImage = Readonly<{ id: string; tags: readonly string[] }>;

export async function prepareImageArchive(
  store: ImageStore,
  names: readonly string[],
  platformValue?: string,
): Promise<PreparedImageArchive> {
  const platform = parsePlatform(platformValue);
  const images = await store.list();
  const selected = selectImages(images, names);
  const filtered = platform ? selected.filter((selection) => platformMatches(selection.image.platform, platform)) : selected;
  if (filtered.length === 0) {throw new ImageNotFoundError(names.join(', ') || 'image');}

  const directory = await mkdtemp(join(store.dataRoot, '.image-export-'));
  try {
    const dockerManifest: Array<Record<string, unknown>> = [];
    const ociDescriptors: OciDescriptor[] = [];
    const repositories: Record<string, Record<string, string>> = {};
    for (const selection of filtered) {
      const image = selection.image;
      const configName = image.configDigest.replace(/^[^:]+:/, '') + '.json';
      await linkBlobToPath(store, image.configDigest, join(directory, configName));
      const layerNames: string[] = [];
      for (const layer of image.manifest.layers) {
        const layerName = layer.digest.replace(/^[^:]+:/, '') + '/layer.tar';
        await linkBlobToPath(store, layer.digest, join(directory, layerName));
        await linkBlobToPath(store, layer.digest, ociBlobPath(directory, layer.digest));
        layerNames.push(layerName);
      }
      await linkBlobToPath(store, image.configDigest, ociBlobPath(directory, image.configDigest));
      await linkBlobToPath(store, image.manifestDigest, ociBlobPath(directory, image.manifestDigest));
      const manifestBytes = await store.readBlob(image.manifestDigest, MAX_MANIFEST_BYTES);
      const refNames = [...selection.tags].sort();
      dockerManifest.push({ Config: configName, RepoTags: refNames.length > 0 ? refNames : null, Layers: layerNames });
      const descriptor: OciDescriptor = {
        mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
        digest: image.manifestDigest,
        size: manifestBytes.byteLength,
        platform: image.platform,
        ...(refNames.length === 1 ? { annotations: { 'org.opencontainers.image.ref.name': refNames[0]! } } : {}),
      };
      ociDescriptors.push(descriptor);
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
    await writeFile(join(directory, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }), { mode: 0o600 });
    await writeFile(join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: ociDescriptors }), { mode: 0o600 });
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(dockerManifest), { mode: 0o600 });
    await writeFile(join(directory, 'repositories'), JSON.stringify(repositories), { mode: 0o600 });
    return { directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function loadImageArchive(store: ImageStore, source: NodeJS.ReadableStream): Promise<readonly LoadedImage[]> {
  const transferDirectory = await mkdtemp(join(store.dataRoot, '.image-load-'));
  const archivePath = join(transferDirectory, 'images.tar');
  try {
    await pipeline(source, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }));
    const entries = await listTarEntries(archivePath);
    const manifestPath = 'manifest.json';
    if (!entries.has(manifestPath)) {throw new ImageEngineError(400, 'Image archive does not contain manifest.json');}
    const manifestBytes = await readTarEntry(archivePath, entries.get(manifestPath)!, MAX_MANIFEST_BYTES);
    let manifestValue: unknown;
    try {manifestValue = JSON.parse(manifestBytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(400, 'Image archive manifest.json is not valid JSON');}
    if (!Array.isArray(manifestValue)) {throw new ImageEngineError(400, 'Image archive manifest.json must contain an array');}
    const ociIndex = await readArchiveIndex(archivePath, entries);
    const archiveIndexDigest = ociIndex ? digestBuffer(ociIndex.bytes) : undefined;
    if (ociIndex && archiveIndexDigest) {await store.putBlobBuffer(archiveIndexDigest, ociIndex.bytes);}

    const loaded: LoadedImage[] = [];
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
        platform: { os: config.os, architecture: config.architecture, ...(config.variant ? { variant: config.variant } : {}) },
        repoTags: canonicalTags,
        repoDigests: canonicalTags.map((tag) => imageReferenceDigest(parseImageReference(tag), manifestDigest)),
        manifest,
        config,
        size: totalSize,
        lastTagTime: canonicalTags.length ? new Date().toISOString() : null,
      };
      const saved = await store.commit(image);
      loaded.push({ id: saved.id, tags: canonicalTags });
    }
    return loaded;
  } finally {
    await rm(transferDirectory, { recursive: true, force: true });
  }
}

type ArchiveIndex = Readonly<{ bytes: Buffer; descriptors: readonly OciDescriptor[] }>;
type ArchiveImageManifest = Readonly<{ descriptor: OciDescriptor; bytes: Buffer; manifest: OciManifest }>;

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
    verifyArchiveDescriptor(bytes, descriptor, 'inline attestation blob');
    await store.putBlobBuffer(descriptor.digest, bytes);
    return;
  }
  const member = entries.get(ociBlobMember(descriptor.digest));
  if (!member) {throw new ImageEngineError(400, 'Image archive is missing attestation blob ' + descriptor.digest);}
  const temporaryPath = join(transferDirectory, 'attestation-' + fileNumber);
  try {
    const result = await extractTarEntry(archivePath, member, temporaryPath, descriptor.digest.slice(0, descriptor.digest.indexOf(':')));
    if (result.digest !== descriptor.digest || result.size !== descriptor.size) {
      throw new ImageEngineError(400, 'Image archive attestation blob does not match its OCI descriptor');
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

async function linkBlobToPath(store: ImageStore, digest: string, destination: string): Promise<void> {
  const normalized = normalizeDigest(digest);
  const source = store.blobPath(normalized);
  if (!await store.hasBlob(normalized)) {throw new ImageEngineError(500, 'Local image is missing verified blob ' + normalized);}
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try {if ((await lstat(destination)).isFile()) {return;}}
  catch (error) {if (!isMissingFile(error)) {throw error;}}
  try {await link(source, destination);}
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && ['EXDEV', 'EPERM', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) {
      await copyFile(source, destination);
    } else {throw error;}
  }
}

function ociBlobPath(directory: string, digest: string): string {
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
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Image archive is not a valid tar file');}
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

function platformMatches(actual: OciPlatform, requested: OciPlatform): boolean {
  return actual.os === requested.os && actual.architecture === requested.architecture
    && (requested.variant === undefined || actual.variant === requested.variant);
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
