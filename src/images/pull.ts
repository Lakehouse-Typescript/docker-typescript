import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError, RegistryRequestError } from './errors.js';
import { gunzipLayer, readLayer } from './layer-stream.js';
import { hostOciPlatform, matchesOciPlatform, normalizeOciPlatform, parseOciPlatform } from './platform.js';
import { getRegistryOrigin, imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference, type ParsedImageReference } from './reference.js';
import { RegistryClient } from './registry-client.js';
import { ImageStore } from './store.js';
import {
  type ImagePullProgress,
  type OciDescriptor,
  type OciImageConfiguration,
  type OciImageIndex,
  type OciManifest,
  type OciPlatform,
  type RegistryAuth,
  type StoredImage,
} from './types.js';

/** Docker downloads this many layers at the same time, too. */
const CONCURRENT_LAYERS = 3;
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_ATTESTATION_BYTES = 80 * 1024 * 1024;

export type PullImageOptions = Readonly<{
  tag?: string;
  platform?: string;
  insecureRegistries?: readonly string[];
  auth?: RegistryAuth;
  signal?: AbortSignal;
  onProgress?: (event: ImagePullProgress) => void | Promise<void>;
  /** Gets the digest that the registry has for the reference, before the layers are downloaded. */
  onResolved?: (digest: string) => void;
  /** Answers of registries that are used again, because a registry may count every request for a manifest as a pull. */
  manifests?: RegistryManifests;
}>;
export type RegistryManifests = Map<string, Promise<RegistryManifest>>;

export async function pullImage(
  store: ImageStore,
  fromImage: string,
  options: PullImageOptions = {},
): Promise<readonly StoredImage[]> {
  return store.withBlobTransaction(() => pullImageTransaction(store, fromImage, options));
}

async function pullImageTransaction(
  store: ImageStore,
  fromImage: string,
  options: PullImageOptions,
): Promise<readonly StoredImage[]> {
  const reference = parseImageReference(fromImage, options.tag);
  const origin = getRegistryOrigin(reference, options.insecureRegistries ?? []);
  const client = new RegistryClient(origin, options.auth);
  const targetPlatform = parsePlatform(options.platform);

  if (reference.digest !== undefined || reference.tag !== undefined) {
    try {return [await pullSingle(store, client, reference, targetPlatform, options)];}
    catch (error) {throw pullFailure(error, reference);}
  }

  await report(options, { status: 'Pulling all tags from ' + reference.familiarName });
  const tags = await client.listTags(reference.repository, options.signal)
    .catch((error: unknown) => {throw pullFailure(error, reference);});
  if (tags.length === 0) {
    throw new ImageEngineError(404, 'No tags found for repository ' + reference.familiarName);
  }

  const results: StoredImage[] = [];
  for (const tag of tags) {
    const taggedReference: ParsedImageReference = { ...reference, tag };
    results.push(await pullSingle(store, client, taggedReference, targetPlatform, options));
  }
  return results;
}

/** Reads the configuration of an image in a registry, without its layers. */
export async function fetchImageConfiguration(name: string, options: PullImageOptions = {}):
  Promise<Readonly<{ config: OciImageConfiguration; platform: OciPlatform }>> {
  const reference = parseImageReference(name, options.tag);
  const client = new RegistryClient(getRegistryOrigin(reference, options.insecureRegistries ?? []), options.auth);
  try {
    const { manifest } = await resolveManifest(client, reference, parsePlatform(options.platform), options, async () => undefined);
    const response = await client.fetchBlob(reference.repository, manifest.config.digest, options.signal);
    if (manifest.config.size > MAX_CONFIG_BYTES) {throw new ImageEngineError(502, 'Registry image configuration is too large');}
    const bytes = Buffer.from(await response.arrayBuffer());
    if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== manifest.config.digest) {
      throw new ImageEngineError(502, 'Registry returned an image configuration with another digest');
    }
    const config = parseImageConfiguration(bytes);
    return { config, platform: { os: config.os, architecture: config.architecture, ...(config.variant ? { variant: config.variant } : {}) } };
  } catch (error) {throw pullFailure(error, reference);}
}

/** Words the common registry refusals like Docker. Registries answer 401 for repositories that do not exist. */
function pullFailure(error: unknown, reference: ParsedImageReference): unknown {
  if (!(error instanceof RegistryRequestError)) {return error;}
  if (error.registryStatus === 401 || error.registryStatus === 403) {
    return new ImageEngineError(404, 'pull access denied for ' + reference.familiarName
      + ", repository does not exist or may require 'docker login'", { cause: error });
  }
  if (error.registryStatus !== 404) {return error;}
  const name = reference.registry + '/' + reference.repository + (reference.digest ? '@' + reference.digest : ':' + (reference.tag ?? 'latest'));
  return new ImageEngineError(404, 'failed to resolve reference ' + JSON.stringify(name) + ': ' + name + ': not found', { cause: error });
}

type RegistryManifest = Awaited<ReturnType<RegistryClient['fetchManifest']>>;
type ResolvedManifest = Readonly<{
  manifest: OciManifest;
  /** The document that the reference names: the manifest itself or an index. */
  topResponse: RegistryManifest;
  response: RegistryManifest;
  platform: OciPlatform | undefined;
  indexDigest: string | null;
  sourceIndexes: readonly OciImageIndex[];
  indexBlobs: readonly OciDescriptor[];
}>;

/** Follows the indexes of an image to the manifest for one platform. `onManifest` gets every document on the way. */
async function resolveManifest(client: RegistryClient, reference: ParsedImageReference, targetPlatform: OciPlatform, options: PullImageOptions,
  onManifest: (response: RegistryManifest, reference: string) => Promise<void>): Promise<ResolvedManifest> {
  const manifestReference = reference.digest ?? reference.tag ?? 'latest';
  const fetchManifest = (name: string): Promise<RegistryManifest> => {
    const key = reference.registry + '/' + reference.repository + '@' + name;
    let response = options.manifests?.get(key);
    if (!response) {
      response = client.fetchManifest(reference.repository, name, options.signal);
      options.manifests?.set(key, response);
      response.catch(() => options.manifests?.delete(key));
    }
    return response;
  };
  const topResponse = await fetchManifest(manifestReference);
  await onManifest(topResponse, manifestReference);
  let selectedResponse = topResponse;
  let selectedPlatform: OciPlatform | undefined;
  let indexDigest: string | null = null;
  const sourceIndexes: OciImageIndex[] = [];
  const indexBlobs: OciDescriptor[] = [];
  let imageDocument: OciManifest | OciImageIndex = parseManifestOrIndex(topResponse.body, topResponse.mediaType);

  if (isImageIndex(imageDocument)) {
    indexDigest = topResponse.digest;
    const visited = new Set<string>();
    for (let depth = 0; isImageIndex(imageDocument); depth += 1) {
      if (depth >= 32) {throw new ImageEngineError(502, 'Registry image indexes exceeded the maximum nesting depth');}
      sourceIndexes.push(imageDocument);
      indexBlobs.push({ mediaType: imageDocument.mediaType ?? selectedResponse.mediaType,
        digest: selectedResponse.digest, size: selectedResponse.bytes.byteLength });
      const selected = selectPlatformManifest(imageDocument, targetPlatform, reference.familiarName);
      if (visited.has(selected.digest)) {throw new ImageEngineError(502, 'Registry image indexes contain a reference cycle');}
      visited.add(selected.digest);
      if (selected.platform) {selectedPlatform = selected.platform;}
      selectedResponse = await fetchManifest(selected.digest);
      if (selectedResponse.bytes.byteLength !== selected.size) {
        throw new ImageEngineError(502, 'Registry returned a platform manifest with an unexpected size');
      }
      await onManifest(selectedResponse, selected.digest);
      imageDocument = parseManifestOrIndex(selectedResponse.body, selectedResponse.mediaType);
    }
  }

  if (isImageIndex(imageDocument)) {
    throw new ImageEngineError(502, 'Registry returned an index where an image manifest was expected');
  }

  return { manifest: imageDocument, topResponse, response: selectedResponse, platform: selectedPlatform, indexDigest, sourceIndexes, indexBlobs };
}

async function pullSingle(
  store: ImageStore,
  client: RegistryClient,
  reference: ParsedImageReference,
  targetPlatform: OciPlatform,
  options: PullImageOptions,
): Promise<StoredImage> {
  const tagName = reference.tag === undefined ? undefined : imageReferenceTag(reference, reference.tag);
  let resolved = false;
  const { manifest, topResponse, response: selectedResponse, platform: selectedPlatform, indexDigest, sourceIndexes, indexBlobs } = await resolveManifest(
    client, reference, targetPlatform, options, async (response, manifestReference) => {
      if (!resolved) {
        resolved = true;
        options.onResolved?.(response.digest);
        // A failure up to here is reported with its own HTTP status, because no output was sent yet.
        await report(options, { status: 'Pulling from ' + (reference.registry === 'docker.io' ? reference.repository : reference.familiarName), id: manifestReference });
      }
      await store.putBlobBuffer(response.digest, response.bytes);
    });
  const configBytes = await getBlobBytes(store, client, reference.repository, manifest.config, options);
  const imageConfig = parseImageConfiguration(configBytes);
  const configPlatform: OciPlatform = {
    os: imageConfig.os,
    architecture: imageConfig.architecture,
    ...(imageConfig.variant ? { variant: imageConfig.variant } : {}),
    ...(imageConfig.osVersion ? { osVersion: imageConfig.osVersion } : {}),
  };
  assertPlatformMatches(configPlatform, targetPlatform, reference.familiarName);
  const imagePlatform = selectedPlatform ?? configPlatform;
  const diffIds = imageConfig.rootfs?.diff_ids ?? [];
  if (imageConfig.rootfs && diffIds.length !== manifest.layers.length) {
    throw new ImageEngineError(502, 'Image config rootfs does not match the layer count in its manifest');
  }

  const attestations = sourceIndexes.length > 0
    ? await pullAttestations(store, client, reference.repository, sourceIndexes, selectedResponse.digest, options)
    : { manifests: [], blobs: [] };

  const current = await store.find(tagName ?? imageReferenceDigest(reference, topResponse.digest), [imagePlatform.os, imagePlatform.architecture, imagePlatform.variant].filter(Boolean).join('/')).catch(() => undefined);
  const upToDate = current?.manifestDigest === selectedResponse.digest;
  let totalSize = manifest.config.size;
  for (const layer of manifest.layers) {
    totalSize += layer.size;
    if (!upToDate) {await report(options, { status: 'Pulling fs layer', id: layerId(layer) });}
  }
  // An image can list the same layer more than once.
  const waiting = [...new Map(manifest.layers.map((layer) => [layer.digest, layer])).values()];
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const downloads = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENT_LAYERS, waiting.length) }, async () => {
    try {
      for (let layer = waiting.shift(); layer; layer = waiting.shift()) {
        await pullLayer(store, client, reference.repository, layer, { ...options, signal }, upToDate);
        // A stored image was checked when it was pulled.
        const { digest } = layer;
        const expected = upToDate ? [] : new Set(diffIds.filter((_diffId, index) => manifest.layers[index]!.digest === digest));
        for (const diffId of expected) {await verifyLayerDiffId(store, layer, diffId, signal);}
      }
    } catch (error) {
      waiting.length = 0;
      if (!abort.signal.aborted) {abort.abort(error);}
      throw abort.signal.reason;
    }
  }));
  const failed = downloads.find((download) => download.status === 'rejected');
  if (failed) {throw failed.reason;}

  const repoTags = tagName === undefined ? [] : [tagName];
  const repoDigests = [imageReferenceDigest(reference, topResponse.digest)];
  const record: StoredImage = {
    id: manifest.config.digest,
    configDigest: manifest.config.digest,
    manifestDigest: selectedResponse.digest,
    indexDigest,
    ...(indexBlobs.length > 0 ? { indexBlobs } : {}),
    ...(attestations.manifests.length > 0 ? { attestationManifests: attestations.manifests } : {}),
    ...(attestations.blobs.length > 0 ? { attestationBlobs: attestations.blobs } : {}),
    registry: reference.registry,
    repository: reference.repository,
    platform: imagePlatform,
    repoTags,
    repoDigests,
    manifest,
    config: imageConfig,
    size: totalSize,
    lastTagTime: repoTags.length > 0 ? new Date().toISOString() : null,
  };
  const saved = await store.commit(record);
  await report(options, { status: 'Digest: ' + topResponse.digest });
  await report(options, { status: 'Status: ' + (upToDate ? 'Image is up to date for ' : 'Downloaded newer image for ') + (repoTags[0] ?? imageReferenceDigest(reference, topResponse.digest)) });
  return saved;
}

export async function verifyLayerDiffId(
  store: ImageStore,
  layer: OciDescriptor,
  expectedValue: string,
  signal?: AbortSignal,
): Promise<void> {
  let expected: string;
  try {expected = normalizeDigest(expectedValue);}
  catch (error) {throw new ImageEngineError(502, 'Image config contains an invalid layer diff ID', { cause: error });}
  const actual = await layerDiffId(store, layer, expected.slice(0, expected.indexOf(':')), signal);
  if (actual !== expected) {
    throw new ImageEngineError(502, 'Image layer content does not match its config diff ID: ' + layer.digest);
  }
}

export async function layerDiffId(store: ImageStore, layer: OciDescriptor, algorithm = 'sha256', signal?: AbortSignal): Promise<string> {
  const hash = createHash(algorithm);
  let size = 0;
  const meter = new Writable({ write: (chunk: Buffer, _encoding, done) => {hash.update(chunk); size += chunk.length; done();} });
  const path = store.blobPath(layer.digest);
  const mediaType = layer.mediaType.toLowerCase();
  try {
    if (mediaType.includes('zstd')) {
      const decoder = spawn('zstd', ['-d', '-c', '--quiet', path], { stdio: ['ignore', 'pipe', 'pipe'] });
      const errors: Buffer[] = [];
      decoder.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
      const decoderClosed = waitForChild(decoder);
      // A spawn failure can precede the end of the stdout pipeline.
      decoderClosed.catch(() => undefined);
      try {
        await pipeline(decoder.stdout!, meter, signal ? { signal } : {});
      } catch (error) {
        decoder.kill('SIGTERM');
        await decoderClosed.catch(() => undefined);
        throw error;
      }
      const exitCode = await decoderClosed;
      if (exitCode !== 0) {throw new Error(Buffer.concat(errors).toString('utf8').trim() || 'zstd could not decode the image layer');}
    } else if (mediaType.includes('gzip')) {
      await pipeline(readLayer(path), gunzipLayer(), meter, signal ? { signal } : {});
    } else {
      await pipeline(readLayer(path), meter, signal ? { signal } : {});
    }
  } catch (error) {
    throw new ImageEngineError(502, 'Could not verify image layer diff ID for ' + layer.digest, { cause: error });
  }
  store.rememberLayerSize(layer.digest, size);
  return algorithm + ':' + hash.digest('hex');
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
}

async function getBlobBytes(
  store: ImageStore,
  client: RegistryClient,
  repository: string,
  descriptor: OciDescriptor,
  options: PullImageOptions,
): Promise<Buffer> {
  if (!await store.hasBlob(descriptor.digest, descriptor.size)) {
    const response = await client.fetchBlob(repository, descriptor.digest, options.signal);
    await store.putBlobResponse(descriptor.digest, descriptor.size, response, options.signal ? { signal: options.signal } : {});
  }
  return store.readBlob(descriptor.digest, MAX_CONFIG_BYTES);
}

async function pullAttestations(
  store: ImageStore,
  client: RegistryClient,
  repository: string,
  indexes: readonly OciImageIndex[],
  subjectDigest: string,
  options: PullImageOptions,
): Promise<Readonly<{ manifests: readonly OciDescriptor[]; blobs: readonly OciDescriptor[] }>> {
  const descriptors = [...new Map(indexes.flatMap((index) => index.manifests).filter((descriptor) =>
    descriptor.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
    && descriptor.annotations['vnd.docker.reference.digest'] === subjectDigest)
    .map((descriptor) => [descriptor.digest, descriptor])).values()];
  const manifests: OciDescriptor[] = [];
  const blobs: OciDescriptor[] = [];
  for (const descriptor of descriptors) {
    const response = await client.fetchManifest(repository, descriptor.digest, options.signal);
    if (response.bytes.byteLength !== descriptor.size) {
      throw new ImageEngineError(502, 'Registry returned an attestation manifest with an unexpected size');
    }
    const parsed = parseManifestOrIndex(response.body, response.mediaType);
    if (isImageIndex(parsed)) {throw new ImageEngineError(502, 'Attestation descriptor must reference an image manifest');}
    await store.putBlobBuffer(response.digest, response.bytes);
    manifests.push(descriptor);
    await ensureBlobAvailable(store, client, repository, parsed.config, options);
    blobs.push(parsed.config);
    for (const layer of parsed.layers) {
      if (layer.mediaType === 'application/vnd.in-toto+json' && layer.size > MAX_ATTESTATION_BYTES) {
        throw new ImageEngineError(502, 'Attestation statement exceeds the 80 MiB size limit');
      }
      await ensureBlobAvailable(store, client, repository, layer, options);
      blobs.push(layer);
    }
  }
  return { manifests, blobs };
}

async function ensureBlobAvailable(
  store: ImageStore,
  client: RegistryClient,
  repository: string,
  descriptor: OciDescriptor,
  options: PullImageOptions,
): Promise<void> {
  if (await store.hasBlob(descriptor.digest, descriptor.size)) {return;}
  if (descriptor.data !== undefined) {
    const content = Buffer.from(descriptor.data, 'base64');
    if (content.byteLength !== descriptor.size) {
      throw new ImageEngineError(502, 'Inline image descriptor data does not match its declared size');
    }
    await store.putBlobBuffer(descriptor.digest, content);
    return;
  }
  const response = await client.fetchBlob(repository, descriptor.digest, options.signal);
  await store.putBlobResponse(descriptor.digest, descriptor.size, response, options.signal ? { signal: options.signal } : {});
}

export function parseManifestOrIndex(value: unknown, responseMediaType: string): OciManifest | OciImageIndex {
  if (!isRecord(value)) {
    throw new ImageEngineError(502, 'Registry returned a manifest that is not a JSON object');
  }
  if (value.schemaVersion !== 2) {
    throw new ImageEngineError(502, 'Registry returned an unsupported image schema version');
  }
  const mediaType = stringValue(value.mediaType) ?? responseMediaType;
  if (![
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].includes(mediaType)) {
    throw new ImageEngineError(502, 'Registry returned an unsupported image media type: ' + mediaType);
  }
  if (Array.isArray(value.manifests)) {
    const descriptors = value.manifests.map((descriptor) => parseDescriptor(descriptor));
    return {
      schemaVersion: 2,
      mediaType,
      manifests: descriptors,
      ...(isStringRecord(value.annotations) ? { annotations: value.annotations } : {}),
    };
  }
  if (!isRecord(value.config) || !Array.isArray(value.layers)) {
    throw new ImageEngineError(502, 'Registry returned an invalid image manifest');
  }
  return {
    schemaVersion: 2,
    mediaType,
    config: parseDescriptor(value.config),
    layers: value.layers.map((descriptor) => parseDescriptor(descriptor)),
    ...(isStringRecord(value.annotations) ? { annotations: value.annotations } : {}),
  };
}

function parseDescriptor(value: unknown): OciDescriptor {
  if (!isRecord(value)) {
    throw new ImageEngineError(502, 'Image manifest contains an invalid descriptor');
  }
  const mediaType = stringValue(value.mediaType);
  const digestValue = stringValue(value.digest);
  const digest = digestValue ? normalizeDigest(digestValue, 'image descriptor digest') : undefined;
  const size = value.size;
  if (!mediaType || !digest || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new ImageEngineError(502, 'Image manifest descriptor is missing mediaType, digest, or size');
  }

  let platform: OciPlatform | undefined;
  if (isRecord(value.platform)) {
    const os = stringValue(value.platform.os);
    const architecture = stringValue(value.platform.architecture);
    if (os && architecture) {
      const variant = platformVariant(architecture, stringValue(value.platform.variant));
      platform = {
        os: os.toLowerCase(),
        architecture: normalizeArchitecture(architecture.toLowerCase()),
        ...(variant ? { variant } : {}),
        ...(stringValue(value.platform['os.version']) ? { osVersion: stringValue(value.platform['os.version'])! } : {}),
        ...(stringArray(value.platform['os.features']) ? { osFeatures: stringArray(value.platform['os.features'])! } : {}),
      };
    }
  }

  return {
    mediaType,
    digest,
    size,
    ...(stringArray(value.urls) ? { urls: stringArray(value.urls)! } : {}),
    ...(stringValue(value.data) ? { data: stringValue(value.data)! } : {}),
    ...(platform ? { platform } : {}),
    ...(stringValue(value.artifactType) ? { artifactType: stringValue(value.artifactType)! } : {}),
    ...(isStringRecord(value.annotations) ? { annotations: value.annotations } : {}),
  };
}

export function parseImageConfiguration(bytes: Buffer): OciImageConfiguration {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new ImageEngineError(502, 'Registry returned invalid JSON for image config: ' + errorMessage(error));
  }
  if (!isRecord(value)) {
    throw new ImageEngineError(502, 'Image config must be a JSON object');
  }
  const architecture = stringValue(value.architecture);
  const os = stringValue(value.os);
  if (!architecture || !os) {
    throw new ImageEngineError(502, 'Image config is missing its operating system or architecture');
  }
  let rootfs: OciImageConfiguration['rootfs'];
  if (isRecord(value.rootfs) && Array.isArray(value.rootfs.diff_ids)) {
    if (!value.rootfs.diff_ids.every((item) => typeof item === 'string')) {
      throw new ImageEngineError(502, 'Image config rootfs contains an invalid layer digest');
    }
    rootfs = { type: stringValue(value.rootfs.type) ?? 'layers', diff_ids: value.rootfs.diff_ids };
  }
  const history = Array.isArray(value.history)
    ? value.history.filter(isRecord).map((entry) => ({
      ...(stringValue(entry.created) ? { created: stringValue(entry.created)! } : {}),
      ...(stringValue(entry.created_by) ? { created_by: stringValue(entry.created_by)! } : {}),
      ...(stringValue(entry.author) ? { author: stringValue(entry.author)! } : {}),
      ...(stringValue(entry.comment) ? { comment: stringValue(entry.comment)! } : {}),
      ...(typeof entry.empty_layer === 'boolean' ? { empty_layer: entry.empty_layer } : {}),
    }))
    : undefined;
  const variant = platformVariant(architecture, stringValue(value.variant));

  return {
    architecture: normalizeArchitecture(architecture.toLowerCase()),
    os: os.toLowerCase(),
    ...(stringValue(value.created) ? { created: stringValue(value.created)! } : {}),
    ...(stringValue(value.author) ? { author: stringValue(value.author)! } : {}),
    ...(variant ? { variant } : {}),
    ...(stringValue(value['os.version']) ? { osVersion: stringValue(value['os.version'])! } : {}),
    ...(isRecord(value.config) ? { config: value.config } : {}),
    ...(rootfs ? { rootfs } : {}),
    ...(history ? { history } : {}),
  };
}

export function selectPlatformManifest(index: OciImageIndex, target: OciPlatform, imageName: string): OciDescriptor {
  const candidates = index.manifests.filter((descriptor) => descriptor.platform && matchesOciPlatform(descriptor.platform, target));
  const selected = target.variant
    ? candidates[0]
    : candidates.find((item) => !item.platform?.variant) ?? candidates[0];
  if (selected) {return selected;}
  const nested = index.manifests.filter((descriptor) => !descriptor.platform && isImageIndexMediaType(descriptor.mediaType));
  if (nested.length === 1) {return nested[0]!;}
  if (!selected) {
    throw new ImageEngineError(404, 'No matching manifest for ' + target.os + '/' + target.architecture + (target.variant ? '/' + target.variant : '') + ' in the manifest list entries for ' + imageName);
  }
  return selected;
}

function isImageIndexMediaType(mediaType: string): boolean {
  return mediaType === 'application/vnd.oci.image.index.v1+json'
    || mediaType === 'application/vnd.docker.distribution.manifest.list.v2+json';
}

export function parsePlatform(value: string | undefined): OciPlatform {
  return value ? parseOciPlatform(value) : hostOciPlatform();
}

export function assertPlatformMatches(actual: OciPlatform, expected: OciPlatform, imageName: string): void {
  if (!matchesOciPlatform(actual, expected)) {
    throw new ImageEngineError(404, 'Image ' + imageName + ' does not provide platform ' + expected.os + '/' + expected.architecture + (expected.variant ? '/' + expected.variant : ''));
  }
}

function createAsyncProgress(
  options: PullImageOptions,
  id: string,
  total: number,
): Readonly<{ onProgress: (written: number) => void; flush: () => Promise<void> }> {
  let chain = Promise.resolve();
  const onProgress = (written: number): void => {
    chain = chain.then(() => report(options, {
      status: 'Downloading',
      id,
      progressDetail: { current: written, total },
    }));
    void chain.catch(() => undefined);
  };
  return { onProgress, flush: () => chain };
}

function isImageIndex(value: OciManifest | OciImageIndex): value is OciImageIndex {
  return 'manifests' in value;
}

function normalizeArchitecture(value: string): string {
  const architecture = normalizeOciPlatform({ os: '', architecture: value }).architecture;
  return architecture === 'ppc64' ? 'ppc64le' : architecture;
}

function platformVariant(architecture: string, variant: string | undefined): string | undefined {
  const input = architecture.toLowerCase();
  if (input === 'armhf' || input === 'armel' || input === 'armv7l') {
    return normalizeOciPlatform({ os: '', architecture: input }).variant;
  }
  return variant;
}

async function pullLayer(store: ImageStore, client: RegistryClient, repository: string, layer: OciDescriptor,
  options: PullImageOptions, quiet: boolean): Promise<void> {
  const id = layerId(layer);
  if (await store.hasBlob(layer.digest, layer.size)) {
    if (!quiet) {await report(options, { status: 'Already exists', id });}
    return;
  }
  const response = await client.fetchBlob(repository, layer.digest, options.signal);
  await report(options, { status: 'Downloading', id });
  const progress = createAsyncProgress(options, id, layer.size);
  await store.putBlobResponse(layer.digest, layer.size, response, {
    ...(options.signal ? { signal: options.signal } : {}),
    onProgress: progress.onProgress,
  });
  await progress.flush();
  await report(options, { status: 'Pull complete', id });
}

function layerId(layer: OciDescriptor): string {
  return layer.digest.slice(layer.digest.indexOf(':') + 1, layer.digest.indexOf(':') + 13);
}

async function report(options: PullImageOptions, event: ImagePullProgress): Promise<void> {
  await options.onProgress?.(event);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
