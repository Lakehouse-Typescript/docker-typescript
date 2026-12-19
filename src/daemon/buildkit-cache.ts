import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { withImageConfiguration } from '../images/create.js';
import { BUILD_CACHE_ANNOTATION, getBuildInstructionCache, installBuildInstructionCache,
  type BuildInstructionCacheMetadata } from '../images/build.js';
import { ImageEngineError } from '../images/errors.js';
import { imageForExport, layerForExport, parseImageExportOptions, type ImageExportOptions } from '../images/export-compression.js';
import { layerDiffId, parseImageConfiguration, parseManifestOrIndex, verifyLayerDiffId } from '../images/pull.js';
import { getRegistryOrigin, normalizeDigest, parseImageReference } from '../images/reference.js';
import { RegistryClient } from '../images/registry-client.js';
import type { RegistryManifestResponse } from '../images/registry-client.js';
import type { ImageStore } from '../images/store.js';
import type { OciDescriptor, RegistryAuth, StoredImage } from '../images/types.js';
import { ProvenanceError } from './buildkit-provenance.js';
import type { SessionContentStore } from './buildkit-content-store.js';
import { NativeCacheGraph, marshalNativeCache, nativeCacheDescriptors, type NativeCacheBlob, type NativeCacheConfig,
  type NativeCacheNode } from './buildkit-native-cache.js';

export type CacheEntry = { type?: string; attrs?: Record<string, string> };
export type CacheOptions = { exportRefDeprecated?: string; importRefsDeprecated?: string[];
  exportAttrsDeprecated?: Record<string, string>; exports?: CacheEntry[]; imports?: CacheEntry[] };
type CacheContext = { images: ImageStore; insecureRegistries: readonly string[]; signal: AbortSignal;
  auth: (reference: string) => Promise<RegistryAuth | undefined>; local: (storeId: string) => SessionContentStore };
type CacheClient = Pick<RegistryClient, 'fetchManifest' | 'fetchBlob' | 'pushBlob' | 'pushManifest'>;
type CacheRecord = { key: string; manifest: string; config: string };
type RegistryCache = { dockerTypescript?: { version: number; records: CacheRecord[];
  instructions?: BuildInstructionCacheMetadata[]; instructionBlobs?: Record<string, string> } };

const cacheType = 'application/vnd.buildkit.cacheconfig.v0';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const dockerListType = 'application/vnd.docker.distribution.manifest.list.v2+json';
const hash = (data: Buffer): string => 'sha256:' + createHash('sha256').update(data).digest('hex');

function booleanAttribute(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {return fallback;}
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value)) {return true;}
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value)) {return false;}
  throw new ProvenanceError(3, 'Invalid registry cache boolean');
}

export function ignoreCacheExportError(entry: CacheEntry): boolean {
  try {return booleanAttribute(entry.attrs?.['ignore-error'], false);} catch {return false;}
}

export function cacheEntries(options: CacheOptions | undefined): { imports: CacheEntry[]; exports: CacheEntry[] } {
  const imports: CacheEntry[] = options?.imports?.length ? options.imports : (options?.importRefsDeprecated ?? []).map((ref) => ({ type: 'registry', attrs: { ref } }));
  const exports: CacheEntry[] = options?.exports?.length ? options.exports : options?.exportRefDeprecated
    ? [{ type: 'registry', attrs: { ...(options.exportAttrsDeprecated ?? {}), ref: options.exportRefDeprecated } }] : [];
  for (const entry of [...imports, ...exports]) {
    if (entry.type !== 'registry' && entry.type !== 'local' && entry.type !== 'inline') {throw new ProvenanceError(12, 'Unsupported build cache type');}
    const attrs = entry.attrs ?? {};
    if (entry.type === 'inline') {
      if (imports.includes(entry) || Object.keys(attrs).some((key) => !['mode', 'ignore-error'].includes(key))
        || (attrs.mode && attrs.mode !== 'min')) {throw new ProvenanceError(3, 'Inline cache supports export in min mode only');}
      continue;
    }
    if (entry.type === 'registry') {
      if (!attrs.ref) {throw new ProvenanceError(3, 'Registry cache requires a ref');}
      parseImageReference(attrs.ref);
      booleanAttribute(attrs['registry.insecure'], false);
    } else if (!attrs.src && !attrs.dest) {throw new ProvenanceError(3, 'Local cache requires a source or destination');}
    const allowed = new Set(['ref', 'src', 'dest', 'digest', 'tag', 'reset', 'mode', 'oci-mediatypes', 'image-manifest',
      'registry.insecure', 'ignore-error', 'compression', 'compression-level', 'force-compression']);
    if (Object.keys(attrs).some((key) => !allowed.has(key))) {throw new ProvenanceError(12, 'Unsupported build cache option');}
  }
  for (const entry of imports) {
    if (entry.type === 'local' && (!entry.attrs?.src || !entry.attrs.digest)) {throw new ProvenanceError(3, 'Local cache import requires src and digest');}
    if (entry.type === 'local') {normalizeDigest(entry.attrs!.digest!);}
  }
  for (const entry of exports) {
    const attrs = entry.attrs ?? {};
    if (entry.type === 'inline') {continue;}
    if (entry.type === 'local' && !attrs.dest) {throw new ProvenanceError(3, 'Local cache export requires dest');}
    cacheCompression(entry);
    if (attrs.mode && !['min', 'max'].includes(attrs.mode)) {throw new ProvenanceError(3, 'Invalid registry cache mode');}
    const oci = booleanAttribute(attrs['oci-mediatypes'], true);
    const imageManifest = booleanAttribute(attrs['image-manifest'], oci);
    if (imageManifest && !oci) {throw new ProvenanceError(3, 'Image manifest cache requires OCI media types');}
  }
  return { imports, exports };
}

function cacheCompression(entry: CacheEntry): ImageExportOptions {
  const attrs = entry.attrs ?? {};
  return parseImageExportOptions({
    ...(attrs.compression === undefined ? {} : { compression: attrs.compression }),
    ...(attrs['compression-level'] === undefined ? {} : { 'compression-level': attrs['compression-level'] }),
    ...(attrs['force-compression'] === undefined ? {} : { 'force-compression': attrs['force-compression'] }),
  }, true);
}

async function cacheLayer(context: CacheContext, descriptor: OciDescriptor, diffId: string,
  options: ImageExportOptions): Promise<{ descriptor: OciDescriptor; diffId: string }> {
  const converted = await layerForExport(context.images, descriptor, diffId, options, false, context.signal);
  return { ...converted, descriptor: { ...converted.descriptor, annotations: { ...converted.descriptor.annotations,
    'containerd.io/uncompressed': converted.diffId } } };
}

async function clientFor(context: CacheContext, entry: CacheEntry): Promise<{ client: CacheClient; repository: string; target: string }> {
  if (entry.type === 'local') {
    const attrs = entry.attrs ?? {};
    const store = context.local('local:' + (attrs.src ?? attrs.dest));
    return { client: new LocalCacheClient(store), repository: '', target: attrs.digest ?? 'latest' };
  }
  const ref = entry.attrs?.ref ?? '';
  const parsed = parseImageReference(ref);
  const auth = await context.auth(ref);
  const insecure = booleanAttribute(entry.attrs?.['registry.insecure'], false) ? [...context.insecureRegistries, parsed.registry] : context.insecureRegistries;
  return { client: new RegistryClient(getRegistryOrigin(parsed, insecure), auth), repository: parsed.repository,
    target: parsed.digest ?? parsed.tag ?? 'latest' };
}

class LocalCacheClient implements CacheClient {
  constructor(private readonly store: SessionContentStore) {}

  async fetchManifest(_repository: string, digest: string): Promise<RegistryManifestResponse> {
    const info = await this.store.info(normalizeDigest(digest));
    if (!info) {throw new ImageEngineError(404, 'Local cache manifest was not found');}
    if (info.size > 16 * 1024 * 1024) {throw new ImageEngineError(502, 'Local cache manifest exceeds the size limit');}
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of this.store.read(digest)) {
      size += chunk.length;
      if (size > info.size) {throw new ImageEngineError(502, 'Local cache manifest exceeds its declared size');}
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const algorithm = digest.split(':', 1)[0]!;
    if (size !== info.size || algorithm + ':' + createHash(algorithm).update(bytes).digest('hex') !== digest) {
      throw new ImageEngineError(502, 'Local cache manifest does not match its digest');
    }
    const body = JSON.parse(bytes.toString('utf8')) as { mediaType?: string };
    return { body, bytes, digest, mediaType: body.mediaType ?? manifestType };
  }

  async fetchBlob(_repository: string, digest: string): Promise<Response> {
    return new Response(Readable.toWeb(Readable.from(this.store.read(digest))) as ReadableStream<Uint8Array>);
  }

  async pushBlob(_repository: string, digest: string, path: string, size: number): Promise<boolean> {
    return await this.store.write(digest, size, createReadStream(path));
  }

  async pushManifest(_repository: string, _reference: string, _mediaType: string, digest: string, bytes: Buffer): Promise<void> {
    await this.store.write(digest, bytes.length, Readable.from([bytes]));
  }
}

function descriptor(value: unknown): OciDescriptor {
  if (!value || typeof value !== 'object') {throw new ProvenanceError(3, 'Invalid registry cache descriptor');}
  const item = value as OciDescriptor;
  if (typeof item.mediaType !== 'string' || typeof item.digest !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0) {
    throw new ProvenanceError(3, 'Invalid registry cache descriptor');
  }
  return { mediaType: item.mediaType, digest: normalizeDigest(item.digest), size: item.size,
    ...(item.annotations ? { annotations: item.annotations } : {}) };
}

function checkCacheLayer(layer: OciDescriptor): void {
  if (!/^application\/(?:vnd\.oci\.image\.layer\.(?:nondistributable\.)?v1\.tar(?:\+gzip|\+zstd)?|vnd\.docker\.image\.rootfs\.(?:foreign\.)?diff\.tar(?:\.gzip|\.zstd)?)$/.test(layer.mediaType)) {
    throw new ProvenanceError(3, 'Unsupported BuildKit cache layer media type');
  }
}

function cacheDocument(value: unknown): { config: OciDescriptor; layers: OciDescriptor[] } | undefined {
  if (!value || typeof value !== 'object') {return undefined;}
  const document = value as { schemaVersion?: number; config?: unknown; layers?: unknown[]; manifests?: unknown[] };
  if (document.schemaVersion !== 2) {return undefined;}
  if (document.config && Array.isArray(document.layers)) {
    const config = descriptor(document.config);
    return config.mediaType === cacheType ? { config, layers: document.layers.map(descriptor) } : undefined;
  }
  if (Array.isArray(document.manifests)) {
    const descriptors = document.manifests.map(descriptor);
    const config = descriptors.find((item) => item.mediaType === cacheType);
    return config ? { config, layers: descriptors.filter((item) => item !== config) } : undefined;
  }
  return undefined;
}

export function nativeCacheImporter(context: CacheContext, entries: readonly CacheEntry[]): (node: NativeCacheNode) => Promise<readonly NativeCacheBlob[] | undefined> {
  type Source = { client: CacheClient; repository: string; graph: NativeCacheGraph };
  let sources: Promise<Source[]> | undefined;
  const load = async (): Promise<Source[]> => {
    const result: Source[] = [];
    for (const entry of entries) {
      context.signal.throwIfAborted();
      const { client, repository, target } = await clientFor(context, entry);
      let response;
      try {response = await client.fetchManifest(repository, target, context.signal);}
      catch (error) {if (error instanceof ImageEngineError && error.statusCode === 404) {continue;} throw error;}
      const document = cacheDocument(response.body);
      if (!document) {
        for (const graph of await inlineCacheGraphs(context, client, repository, response)) {result.push({ client, repository, graph });}
        continue;
      }
      if (document.config.size > 48 * 1024 * 1024) {continue;}
      const config = document.config;
      if (!await context.images.hasBlob(config.digest, config.size)) {
        await context.images.putBlobResponse(config.digest, config.size, await client.fetchBlob(repository, config.digest, context.signal),
          { signal: context.signal });
      }
      const data = JSON.parse((await context.images.readBlob(config.digest, 48 * 1024 * 1024)).toString('utf8')) as NativeCacheConfig;
      result.push({ client, repository, graph: new NativeCacheGraph(data, new Map(document.layers.map((layer) => [layer.digest, layer]))) });
    }
    return result;
  };
  return async (node) => {
    sources ??= context.images.withBlobTransaction(load);
    for (const source of await sources) {
      const layers = source.graph.find(node);
      if (!layers) {continue;}
      return await context.images.withBlobTransaction(async () => {
        const result: NativeCacheBlob[] = [];
        for (const { descriptor, diffId } of layers) {
          checkCacheLayer(descriptor);
          if (!await context.images.hasBlob(descriptor.digest, descriptor.size)) {
            await context.images.putBlobResponse(descriptor.digest, descriptor.size,
              await source.client.fetchBlob(source.repository, descriptor.digest, context.signal), { signal: context.signal });
          }
          const actual = await layerDiffId(context.images, descriptor, 'sha256', context.signal);
          if (diffId && diffId !== actual) {throw new ProvenanceError(3, 'Invalid BuildKit cache layer diff ID');}
          result.push({ descriptor, diffId: actual });
        }
        return result;
      });
    }
    return undefined;
  };
}

// Inline records use the image's layer order instead of a separate cache manifest.
async function inlineCacheGraphs(context: CacheContext, client: CacheClient, repository: string,
  root: RegistryManifestResponse): Promise<NativeCacheGraph[]> {
  const graphs: NativeCacheGraph[] = [];
  const seen = new Set<string>();
  const visit = async (response: RegistryManifestResponse, depth: number): Promise<void> => {
    if (depth > 32 || seen.size >= 256 || seen.has(response.digest)) {return;}
    seen.add(response.digest);
    const body = response.body as { schemaVersion?: number; mediaType?: string; manifests?: unknown[]; config?: unknown; layers?: unknown[] } | null;
    if (!body || body.schemaVersion !== 2) {return;}
    if (Array.isArray(body.manifests)) {
      for (const item of body.manifests) {
        if (seen.size >= 256) {break;}
        context.signal.throwIfAborted();
        const child = descriptor(item);
        if (child.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
          || !['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json',
            'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'].includes(child.mediaType)) {continue;}
        const nested = await client.fetchManifest(repository, child.digest, context.signal);
        if (nested.bytes.length !== child.size) {throw new ProvenanceError(3, 'Invalid inline cache manifest size');}
        await visit(nested, depth + 1);
      }
      return;
    }
    if (!body.config || !Array.isArray(body.layers)) {return;}
    const config = descriptor(body.config);
    if (!['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'].includes(config.mediaType)
      || config.size > 16 * 1024 * 1024) {return;}
    if (!await context.images.hasBlob(config.digest, config.size)) {
      await context.images.putBlobResponse(config.digest, config.size, await client.fetchBlob(repository, config.digest, context.signal),
        { signal: context.signal });
    }
    const bytes = await context.images.readBlob(config.digest, 16 * 1024 * 1024);
    const image = JSON.parse(bytes.toString('utf8')) as { rootfs?: { diff_ids?: unknown[] }; 'moby.buildkit.cache.v0'?: unknown } | null;
    if (!image || typeof image !== 'object') {return;}
    const encoded = image['moby.buildkit.cache.v0'];
    if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
      || !Array.isArray(image.rootfs?.diff_ids) || image.rootfs.diff_ids.length !== body.layers.length) {return;}
    const descriptors = body.layers.map(descriptor);
    const diffIds = image.rootfs.diff_ids;
    if (!diffIds.every((id): id is string => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id))) {return;}
    let records: NativeCacheConfig['records'];
    try {records = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as NativeCacheConfig['records'];}
    catch {throw new ProvenanceError(3, 'Invalid inline cache records');}
    const layers = descriptors.map((layer, index) => ({ blob: layer.digest, parent: index - 1,
      annotations: { mediaType: layer.mediaType, size: layer.size, diffID: diffIds[index]! } }));
    graphs.push(new NativeCacheGraph({ layers, ...(records ? { records } : {}) }, new Map(descriptors.map((layer) => [layer.digest, layer]))));
  };
  await visit(root, 0);
  return graphs;
}

export async function imageWithInlineCache(images: ImageStore, image: StoredImage, roots: readonly NativeCacheNode[]): Promise<StoredImage> {
  const imageLayers = image.manifest.layers;
  const diffIds = image.config.rootfs?.diff_ids ?? [];
  if (!imageLayers.length || diffIds.length !== imageLayers.length) {return image;}
  const indexes = new Map(diffIds.map((digest, index) => [digest, index]));
  const copies = new Map<NativeCacheNode, NativeCacheNode>();
  const copy = (node: NativeCacheNode): NativeCacheNode => {
    const existing = copies.get(node);
    if (existing) {return existing;}
    const result: NativeCacheNode = { digest: node.digest, inputs: [] };
    copies.set(node, result);
    result.inputs = node.inputs.map((links) => links.map((link) => ({ ...link, node: copy(link.node) })));
    if (node.inlineResult?.length && node.inlineResult.every((layer) => indexes.has(layer.diffId))) {
      result.result = node.inlineResult;
    }
    return result;
  };
  const graph = marshalNativeCache(roots.map(copy));
  const layers = graph.layers ?? [];
  const records = (graph.records ?? []).map((record) => {
    const results = record.layers ?? [];
    if (!results.length) {return record;}
    const { layers: _layers, ...rest } = record;
    const chains: Array<{ layers: number[] }> = [];
    const prefixes: Array<{ layer: number }> = [];
    for (const result of results) {
      const chain: number[] = [];
      for (let index = result.layer; index >= 0; index = layers[index]!.parent ?? -1) {
        chain.unshift(indexes.get(layers[index]!.annotations!.diffID!)!);
      }
      if (chain.every((index, position) => index === position)) {prefixes.push({ ...result, layer: chain.length - 1 });}
      else {chains.push({ layers: chain });}
    }
    return { ...rest, ...(prefixes.length ? { layers: prefixes } : {}), ...(chains.length ? { chains } : {}) };
  });
  if (!layers.length) {return image;}
  const config = JSON.parse((await images.readBlob(image.configDigest, 16 * 1024 * 1024)).toString('utf8')) as Record<string, unknown>;
  config['moby.buildkit.cache.v0'] = Buffer.from(JSON.stringify(records)).toString('base64');
  return await withImageConfiguration(images, image, Buffer.from(JSON.stringify(config)));
}

export function registryInstructionImporter(context: CacheContext, entries: readonly CacheEntry[]): (key: string) => Promise<void> {
  type Source = { client: CacheClient; repository: string; records: Map<string, BuildInstructionCacheMetadata>;
    layers: Map<string, OciDescriptor>; instructionBlobs: Record<string, string> };
  let sources: Promise<Source[]> | undefined;
  const load = async (): Promise<Source[]> => {
    const result: Source[] = [];
    for (const entry of entries) {
      context.signal.throwIfAborted();
      const { client, repository, target } = await clientFor(context, entry);
      let response;
      try {response = await client.fetchManifest(repository, target, context.signal);}
      catch (error) {if (error instanceof ImageEngineError && error.statusCode === 404) {continue;} throw error;}
      const manifest = cacheDocument(response.body);
      if (!manifest || manifest.config.size > 48 * 1024 * 1024) {continue;}
      const configDesc = manifest.config;
      if (!await context.images.hasBlob(configDesc.digest, configDesc.size)) {
        await context.images.putBlobResponse(configDesc.digest, configDesc.size, await client.fetchBlob(repository, configDesc.digest, context.signal),
          { signal: context.signal });
      }
      const config = JSON.parse((await context.images.readBlob(configDesc.digest, 48 * 1024 * 1024)).toString('utf8')) as RegistryCache;
      if (config.dockerTypescript?.version !== 1 || !Array.isArray(config.dockerTypescript.instructions)) {continue;}
      const records = new Map<string, BuildInstructionCacheMetadata>();
      for (const record of config.dockerTypescript.instructions) {
        if (record && typeof record.key === 'string' && /^[a-f0-9]{64}$/.test(record.key)
          && typeof record.snapshotDigest === 'string' && /^[a-f0-9]{64}$/.test(record.snapshotDigest)
          && Number.isSafeInteger(record.snapshotSize) && record.snapshotSize >= 0) {records.set(record.key, record);}
      }
      const layers = new Map(manifest.layers.map((layer) => [layer.digest, layer]));
      result.push({ client, repository, records, layers, instructionBlobs: config.dockerTypescript.instructionBlobs ?? {} });
    }
    return result;
  };
  return async (key) => {
    if (!/^[a-f0-9]{64}$/.test(key)) {return;}
    sources ??= context.images.withBlobTransaction(load);
    for (const source of await sources) {
      const record = source.records.get(key);
      if (!record) {continue;}
      const digest = 'sha256:' + record.snapshotDigest;
      const blobDigest = source.instructionBlobs[record.snapshotDigest] ?? digest;
      if (typeof blobDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(blobDigest)) {
        throw new ProvenanceError(3, 'Invalid registry instruction cache blob');
      }
      const layer = source.layers.get(blobDigest);
      if (!layer) {throw new ProvenanceError(3, 'Registry instruction cache is missing its snapshot');}
      checkCacheLayer(layer);
      await context.images.withBlobTransaction(async () => {
        if (!await context.images.hasBlob(layer.digest, layer.size)) {
          await context.images.putBlobResponse(layer.digest, layer.size, await source.client.fetchBlob(source.repository, layer.digest, context.signal),
            { signal: context.signal });
        }
        const raw = await layerForExport(context.images, layer, digest,
          { compression: 'uncompressed', force: true, ociMediaTypes: true }, false, context.signal);
        if (raw.descriptor.digest !== digest || raw.descriptor.size !== record.snapshotSize) {
          throw new ProvenanceError(3, 'Invalid registry instruction cache snapshot');
        }
        await installBuildInstructionCache(context.images, key, record);
      });
      return;
    }
  };
}

export async function importRegistryCache(context: CacheContext, entries: readonly CacheEntry[], key: string): Promise<StoredImage | undefined> {
  return await context.images.withBlobTransaction(() => importRegistryCacheWithTransaction(context, entries, key));
}

async function importRegistryCacheWithTransaction(context: CacheContext, entries: readonly CacheEntry[], key: string): Promise<StoredImage | undefined> {
  if (!/^[a-f0-9]{64}$/.test(key)) {return undefined;}
  for (const entry of entries) {
    context.signal.throwIfAborted();
    const { client, repository, target } = await clientFor(context, entry);
    let response;
    try {response = await client.fetchManifest(repository, target, context.signal);}
    catch (error) {if (error instanceof ImageEngineError && error.statusCode === 404) {continue;} throw error;}
    const manifest = cacheDocument(response.body);
    if (!manifest || manifest.config.size > 48 * 1024 * 1024) {continue;}
    const configDesc = manifest.config;
    if (!await context.images.hasBlob(configDesc.digest, configDesc.size)) {
      await context.images.putBlobResponse(configDesc.digest, configDesc.size, await client.fetchBlob(repository, configDesc.digest, context.signal),
        { signal: context.signal });
    }
    const config = JSON.parse((await context.images.readBlob(configDesc.digest, 48 * 1024 * 1024)).toString('utf8')) as RegistryCache;
    const record = config.dockerTypescript?.version === 1 && Array.isArray(config.dockerTypescript.records)
      ? config.dockerTypescript.records.find((item) => item.key === key) : undefined;
    if (!record || typeof record.manifest !== 'string' || typeof record.config !== 'string') {continue;}
    const manifestBytes = Buffer.from(record.manifest, 'base64');
    const imageConfigBytes = Buffer.from(record.config, 'base64');
    if (manifestBytes.length > 16 * 1024 * 1024 || imageConfigBytes.length > 16 * 1024 * 1024) {
      throw new ProvenanceError(3, 'Registry cache image metadata exceeds the size limit');
    }
    const imageManifest = parseManifestOrIndex(JSON.parse(manifestBytes.toString('utf8')) as unknown, manifestType);
    if (!('layers' in imageManifest) || imageManifest.annotations?.[BUILD_CACHE_ANNOTATION] !== key
      || hash(imageConfigBytes) !== imageManifest.config.digest || imageConfigBytes.length !== imageManifest.config.size) {
      throw new ProvenanceError(3, 'Invalid registry cache image metadata');
    }
    const imageConfig = parseImageConfiguration(imageConfigBytes);
    const diffIds = imageConfig.rootfs?.diff_ids ?? [];
    if (diffIds.length !== imageManifest.layers.length) {throw new ProvenanceError(3, 'Invalid registry cache layer count');}
    const available = new Map(manifest.layers.map((layer) => [layer.digest, layer.size]));
    return await context.images.withBlobTransaction(async () => {
      for (const [index, layer] of imageManifest.layers.entries()) {
        if (available.get(layer.digest) !== layer.size) {throw new ProvenanceError(3, 'Registry cache is missing an image layer');}
        if (!await context.images.hasBlob(layer.digest, layer.size)) {
          await context.images.putBlobResponse(layer.digest, layer.size, await client.fetchBlob(repository, layer.digest, context.signal),
            { signal: context.signal });
        }
        await verifyLayerDiffId(context.images, layer, diffIds[index]!, context.signal);
      }
      const manifestDigest = hash(manifestBytes);
      await context.images.putBlobBuffer(manifestDigest, manifestBytes);
      await context.images.putBlobBuffer(imageManifest.config.digest, imageConfigBytes);
      return await context.images.commit({ id: imageManifest.config.digest, configDigest: imageManifest.config.digest,
        manifestDigest, indexDigest: null, registry: '', repository: '', repoTags: [], repoDigests: [], lastTagTime: null,
        platform: { os: imageConfig.os, architecture: imageConfig.architecture, ...(imageConfig.variant ? { variant: imageConfig.variant } : {}) },
        manifest: imageManifest, config: imageConfig,
        size: manifestBytes.length + imageConfigBytes.length + imageManifest.layers.reduce((sum, layer) => sum + layer.size, 0) });
    });
  }
  return undefined;
}

export async function exportRegistryCache(context: CacheContext, entry: CacheEntry, image: StoredImage, instructionKeys: readonly string[] = []): Promise<OciDescriptor> {
  const { client, repository, target } = await clientFor(context, entry);
  if (entry.type === 'registry' && target.includes(':')) {throw new ProvenanceError(3, 'Registry cache export requires a tag');}
  const variants = image.indexDigest ? await context.images.indexVariants(image.indexDigest) : [image];
  return await context.images.withBlobTransaction(async () => {
    const layers: Array<Record<string, unknown>> = [];
    const records: Array<Record<string, unknown>> = [];
    const images: CacheRecord[] = [];
    const instructions: BuildInstructionCacheMetadata[] = [];
    const instructionBlobs: Record<string, string> = {};
    const compression = cacheCompression(entry);
    const blobs = new Map<string, OciDescriptor>();
    const createdAt = new Date().toISOString();
    for (const original of variants) {
      const key = original.manifest.annotations?.[BUILD_CACHE_ANNOTATION];
      if (!key || !/^[a-f0-9]{64}$/.test(key)) {continue;}
      const variant = await imageForExport(context.images, original, compression, context.signal);
      let parent = -1;
      for (const [index, layer] of variant.manifest.layers.entries()) {
        const next = layers.length;
        layers.push({ blob: layer.digest, parent, annotations: { mediaType: layer.mediaType,
          diffID: variant.config.rootfs?.diff_ids[index], size: layer.size, createdAt } });
        parent = next;
        blobs.set(layer.digest, layer);
      }
      records.push({ digest: 'sha256:' + key, ...(parent >= 0 ? { layers: [{ layer: parent, createdAt }] } : {}) });
      images.push({ key, manifest: (await context.images.readBlob(variant.manifestDigest, 16 * 1024 * 1024)).toString('base64'),
        config: (await context.images.readBlob(variant.configDigest, 16 * 1024 * 1024)).toString('base64') });
    }
    if (entry.attrs?.mode === 'max') {
      for (const key of new Set(instructionKeys)) {
        context.signal.throwIfAborted();
        const metadata = await getBuildInstructionCache(context.images.dataRoot, key);
        if (!metadata) {continue;}
        const digest = 'sha256:' + metadata.snapshotDigest;
        const snapshotPath = join(context.images.dataRoot, 'build-cache-v2', 'snapshots', metadata.snapshotDigest + '.tar');
        const stored = await context.images.putBlobStream(createReadStream(snapshotPath), context.signal);
        if (stored.digest !== digest || stored.size !== metadata.snapshotSize) {throw new ProvenanceError(3, 'Invalid build cache snapshot');}
        const converted = await cacheLayer(context, { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...stored }, digest, compression);
        const layer = converted.descriptor;
        instructionBlobs[metadata.snapshotDigest] = layer.digest;
        blobs.set(layer.digest, layer);
        let index = layers.findIndex((item) => item.blob === layer.digest && item.parent === -1);
        if (index < 0) {
          index = layers.length;
          layers.push({ blob: layer.digest, parent: -1, annotations: { mediaType: layer.mediaType, diffID: converted.diffId, size: layer.size, createdAt } });
        }
        records.push({ digest: 'sha256:' + key, layers: [{ layer: index, createdAt }] });
        instructions.push(metadata);
      }
    }
    if (!images.length && !instructions.length) {throw new ProvenanceError(12, 'This build has no reusable registry cache records');}
    const bytes = Buffer.from(JSON.stringify({ layers, records, dockerTypescript: { version: 1, records: images,
      ...(instructions.length ? { instructions, instructionBlobs } : {}) } }));
    return await publishCache(context, entry, client, repository, target, bytes, [...blobs.values()]);
  });
}

export async function exportNativeCache(context: CacheContext, entry: CacheEntry, roots: readonly NativeCacheNode[], image?: StoredImage): Promise<OciDescriptor> {
  if (!roots.length) {throw new ProvenanceError(12, 'This build has no reusable BuildKit cache records');}
  const { client, repository, target } = await clientFor(context, entry);
  if (entry.type === 'registry' && target.includes(':')) {throw new ProvenanceError(3, 'Registry cache export requires a tag');}
  return await context.images.withBlobTransaction(async () => {
    const graph = marshalNativeCache(roots);
    const compression = cacheCompression(entry);
    const originals = new Map(nativeCacheDescriptors(roots).map((layer) => [layer.digest, layer]));
    const descriptors = new Map<string, OciDescriptor>();
    const converted = new Map<string, { descriptor: OciDescriptor; diffId: string }>();
    for (const layer of graph.layers ?? []) {
      const original = originals.get(layer.blob);
      const diffId = layer.annotations?.diffID;
      if (!original || !diffId) {throw new ProvenanceError(3, 'Build cache layer is missing its diff ID');}
      let result = converted.get(layer.blob);
      if (!result) {
        result = await cacheLayer(context, original, diffId, compression);
        converted.set(layer.blob, result);
      }
      layer.blob = result.descriptor.digest;
      layer.annotations = { ...layer.annotations, mediaType: result.descriptor.mediaType,
        diffID: result.diffId, size: result.descriptor.size };
      descriptors.set(result.descriptor.digest, result.descriptor);
    }
    const records: CacheRecord[] = [];
    if (image) {
      const variants = image.indexDigest ? await context.images.indexVariants(image.indexDigest) : [image];
      for (const original of variants) {
        const key = original.manifest.annotations?.[BUILD_CACHE_ANNOTATION];
        if (!key || !/^[a-f0-9]{64}$/.test(key)) {continue;}
        const variant = await imageForExport(context.images, original, compression, context.signal);
        for (const layer of variant.manifest.layers) {descriptors.set(layer.digest, layer);}
        records.push({ key, manifest: (await context.images.readBlob(variant.manifestDigest, 16 * 1024 * 1024)).toString('base64'),
          config: (await context.images.readBlob(variant.configDigest, 16 * 1024 * 1024)).toString('base64') });
      }
    }
    const bytes = Buffer.from(JSON.stringify({ ...graph, ...(records.length ? { dockerTypescript: { version: 1, records } } : {}) }));
    return await publishCache(context, entry, client, repository, target, bytes, [...descriptors.values()]);
  });
}

async function publishCache(context: CacheContext, entry: CacheEntry, client: CacheClient, repository: string, target: string,
  bytes: Buffer, descriptors: readonly OciDescriptor[]): Promise<OciDescriptor> {
    if (bytes.length > 48 * 1024 * 1024) {throw new ProvenanceError(3, 'Registry cache metadata exceeds the size limit');}
    const blobs = new Map(descriptors.map((descriptor) => [descriptor.digest, descriptor]));
    const configDigest = hash(bytes);
    await context.images.putBlobBuffer(configDigest, bytes);
    const config: OciDescriptor = { mediaType: cacheType, digest: configDigest, size: bytes.length };
    for (const blob of [...blobs.values(), config]) {
      await client.pushBlob(repository, blob.digest, context.images.blobPath(blob.digest), blob.size, context.signal);
    }
    const oci = booleanAttribute(entry.attrs?.['oci-mediatypes'], true);
    const imageManifest = booleanAttribute(entry.attrs?.['image-manifest'], oci);
    if (imageManifest && !oci) {throw new ProvenanceError(3, 'Image manifest cache requires OCI media types');}
    const mediaType = imageManifest ? manifestType : oci ? indexType : dockerListType;
    const layersForExport = [...blobs.values()].map((layer) => oci ? layer : { ...layer, mediaType: dockerLayerType(layer.mediaType) });
    const document = imageManifest ? { schemaVersion: 2, mediaType, config, layers: layersForExport }
      : { schemaVersion: 2, mediaType, manifests: [...layersForExport, config] };
    const manifest = Buffer.from(JSON.stringify(document));
    const digest = hash(manifest);
    await client.pushManifest(repository, target, mediaType, digest, manifest, context.signal);
    return { mediaType, digest, size: manifest.length };
}

function dockerLayerType(mediaType: string): string {
  const types: Record<string, string> = {
    'application/vnd.oci.image.layer.v1.tar': 'application/vnd.docker.image.rootfs.diff.tar',
    'application/vnd.oci.image.layer.v1.tar+gzip': 'application/vnd.docker.image.rootfs.diff.tar.gzip',
    'application/vnd.oci.image.layer.v1.tar+zstd': 'application/vnd.docker.image.rootfs.diff.tar.zstd',
    'application/vnd.oci.image.layer.nondistributable.v1.tar': 'application/vnd.docker.image.rootfs.foreign.diff.tar',
    'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip': 'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip',
    'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd': 'application/vnd.docker.image.rootfs.foreign.diff.tar.zstd',
  };
  return types[mediaType] ?? mediaType;
}
