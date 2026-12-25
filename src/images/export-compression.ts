import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { feedProcess } from '../engine/process-input.js';
import { ImageEngineError } from './errors.js';
import { encodeEStargz, type EStargzInfo } from './estargz.js';
import { layerDiffId } from './pull.js';
import { rewriteTarTimestamps } from './tar-timestamps.js';
import type { ImageStore } from './store.js';
import { asOciLayerDescriptor, type OciDescriptor, type OciManifest, type StoredImage } from './types.js';

export type LayerCompression = 'uncompressed' | 'gzip' | 'zstd' | 'estargz';
export type ImageExportOptions = Readonly<{
  compression: LayerCompression;
  force: boolean;
  ociMediaTypes: boolean;
  level?: number;
}>;

export function parseImageExportOptions(attrs: Readonly<Record<string, string>>, oci: boolean): ImageExportOptions {
  const compression = attrs.compression ?? 'gzip';
  if (!['uncompressed', 'gzip', 'zstd', 'estargz'].includes(compression)) {
    throw new ImageEngineError(400, 'Unsupported compression type ' + compression);
  }
  const boolean = (key: string, fallback: boolean): boolean => {
    const value = attrs[key];
    if (value === undefined) {return fallback;}
    if (value === '' && key === 'force-compression') {return true;}
    if (['true', '1', 't', 'T', 'TRUE', 'True'].includes(value)) {return true;}
    if (['false', '0', 'f', 'F', 'FALSE', 'False'].includes(value)) {return false;}
    throw new ImageEngineError(400, 'Invalid ' + key + ' value');
  };
  let level: number | undefined;
  if (attrs['compression-level'] !== undefined) {
    const value = attrs['compression-level'];
    if (!/^-?\d+$/.test(value)) {throw new ImageEngineError(400, 'Invalid compression-level value');}
    level = Number(value);
    if (!Number.isSafeInteger(level) || level < 0 || level > 22 || (['gzip', 'estargz'].includes(compression) && level > 9)) {
      throw new ImageEngineError(400, 'Invalid compression-level value');
    }
  }
  const ociMediaTypes = boolean('oci-mediatypes', oci);
  if (compression === 'estargz' && !ociMediaTypes) {throw new ImageEngineError(400, 'eStargz requires OCI media types');}
  return { compression: compression as LayerCompression, force: boolean('force-compression', false),
    ociMediaTypes, ...(level === undefined ? {} : { level }) };
}

function layerCompression(layer: OciDescriptor): LayerCompression {
  const mediaType = layer.mediaType.toLowerCase();
  if (mediaType.includes('zstd')) {return 'zstd';}
  if (mediaType.includes('gzip')) {return 'gzip';}
  if (mediaType.endsWith('.tar')) {return 'uncompressed';}
  throw new ImageEngineError(400, 'Unsupported image layer media type ' + layer.mediaType);
}

function layerMediaType(compression: LayerCompression, oci: boolean, foreign: boolean): string {
  if (oci) {
    return 'application/vnd.oci.image.layer.' + (foreign ? 'nondistributable' : 'v1') +
      (foreign ? '.v1' : '') + '.tar' + (compression === 'uncompressed' ? '' : '+' + (compression === 'estargz' ? 'gzip' : compression));
  }
  if (compression === 'zstd') {
    return foreign ? 'application/vnd.docker.image.rootfs.foreign.diff.tar.zstd' : 'application/vnd.docker.image.rootfs.diff.tar.zstd';
  }
  return 'application/vnd.docker.image.rootfs.' + (foreign ? 'foreign.' : '') + 'diff.tar' +
    (compression === 'gzip' || compression === 'estargz' ? '.gzip' : '');
}

function childExit(child: ChildProcess, action: string): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {if (stderr.length < 8192) {stderr += chunk.toString();}});
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(action + ' failed: ' + stderr.trim())));
  });
}

// The subprocess streams are joined through a pipeline so a failed consumer also stops the codec.
async function transcode(store: ImageStore, layer: OciDescriptor, from: LayerCompression, to: LayerCompression,
  level: number | undefined, signal?: AbortSignal): Promise<Readonly<{ digest: string; size: number }>> {
  const children: ChildProcess[] = [];
  const tasks: Promise<unknown>[] = [];
  const end = from === 'estargz' ? (await eStargzTocOffset(store, layer)) - 1 : undefined;
  let stream: Readable = createReadStream(store.blobPath(layer.digest), end === undefined ? {} : { end });
  const codec = (args: string[], action: string): Readable => {
    const child = spawn('zstd', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    tasks.push(childExit(child, action));
    tasks.push(feedProcess(child.stdin!, stream, { signal }));
    return child.stdout!;
  };
  try {
    if (from === 'gzip' || from === 'estargz') {const output = new PassThrough(); tasks.push(pipeline(stream, createGunzip(), output, signal ? { signal } : {})); stream = output;}
    else if (from === 'zstd') {stream = codec(['-q', '-d', '-c'], 'zstd decoding');}
    if (to === 'gzip') {
      const output = new PassThrough();
      tasks.push(pipeline(stream, createGzip(level === undefined ? {} : { level }), output, signal ? { signal } : {}));
      stream = output;
    } else if (to === 'zstd') {
      const args = ['-q', '-c', ...(level === undefined || level === 0 ? [] : [level > 19 ? '--ultra' : '', '-' + level].filter(Boolean))];
      stream = codec(args, 'zstd encoding');
    }
    const result = store.putBlobStream(stream, signal);
    const [blob] = await Promise.all([result, ...tasks]);
    return blob;
  } catch (error) {
    stream.destroy();
    for (const child of children) {child.kill();}
    await Promise.allSettled(tasks);
    throw error;
  }
}

async function eStargzTocOffset(store: ImageStore, layer: OciDescriptor): Promise<number> {
  if (layer.size < 51) {throw new Error('Invalid eStargz footer');}
  const file = await open(store.blobPath(layer.digest), 'r');
  try {
    const bytes = Buffer.alloc(51);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, layer.size - bytes.length);
    const offset = bytes.subarray(16, 32).toString('ascii');
    if (bytesRead !== 51 || bytes[0] !== 31 || bytes[1] !== 139 || bytes[3] !== 4 ||
      bytes.subarray(12, 14).toString() !== 'SG' || bytes.subarray(32, 38).toString() !== 'STARGZ' || !/^[0-9a-f]{16}$/.test(offset)) {
      throw new Error('Invalid eStargz footer');
    }
    const position = Number.parseInt(offset, 16);
    if (!Number.isSafeInteger(position) || position <= 0 || position >= layer.size - 51) {throw new Error('Invalid eStargz TOC offset');}
    return position;
  } finally {await file.close();}
}

async function isEStargz(store: ImageStore, layer: OciDescriptor): Promise<boolean> {
  if (layer.annotations?.['containerd.io/snapshot/stargz/toc.digest']) {return true;}
  if (layer.size < 51) {return false;}
  try {await eStargzTocOffset(store, layer); return true;}
  catch {return false;}
}

async function exportBase(store: ImageStore, image: StoredImage): Promise<StoredImage | undefined> {
  if (!image.parentId) {return undefined;}
  try {return await store.find(image.parentId);}
  catch (error) {
    if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
    return undefined;
  }
}

export async function layerForExport(store: ImageStore, original: OciDescriptor, diffId: string,
  options: ImageExportOptions, preserve = false, signal?: AbortSignal): Promise<{ descriptor: OciDescriptor; diffId: string }> {
  signal?.throwIfAborted();
  const layer = asOciLayerDescriptor(original);
  let from = layerCompression(layer);
  if (from === 'gzip' && await isEStargz(store, layer)) {from = 'estargz';}
  const to = options.force || (from === 'uncompressed' && !preserve) ? options.compression : from;
  const foreign = /nondistributable|foreign/.test(layer.mediaType);
  const mediaType = layerMediaType(to, options.ociMediaTypes, foreign);
  if (from === to) {return { descriptor: { ...layer, mediaType }, diffId };}
  const { urls: _urls, data: _data, annotations: oldAnnotations, ...rest } = layer;
  const annotations = { ...oldAnnotations };
  delete annotations['containerd.io/snapshot/stargz/toc.digest'];
  delete annotations['io.containers.estargz.uncompressed-size'];
  delete annotations['containerd.io/uncompressed'];
  if (to === 'estargz') {
    const raw = from === 'uncompressed' ? layer : { ...layer, ...await transcode(store, layer, from, 'uncompressed', undefined, signal) };
    const info: EStargzInfo = {};
    const blob = await store.putBlobStream(Readable.from(encodeEStargz(createReadStream(store.blobPath(raw.digest)), info, options.level)), signal);
    if (!info.diffId || !info.tocDigest || info.uncompressedSize === undefined) {throw new Error('Incomplete eStargz layer');}
    return { diffId: info.diffId, descriptor: { ...rest, ...blob, mediaType, annotations: { ...annotations,
      'containerd.io/snapshot/stargz/toc.digest': info.tocDigest,
      'io.containers.estargz.uncompressed-size': String(info.uncompressedSize),
      'containerd.io/uncompressed': info.diffId } } };
  }
  const blob = await transcode(store, layer, from, to, options.level, signal);
  const descriptor = { ...rest, ...blob, mediaType, ...(Object.keys(annotations).length ? { annotations } : {}) };
  return { descriptor, diffId: from === 'estargz' ? await layerDiffId(store, descriptor, 'sha256', signal) : diffId };
}

export async function imageForExport(store: ImageStore, image: StoredImage, options: ImageExportOptions,
  signal?: AbortSignal): Promise<StoredImage> {
  return store.withBlobTransaction(async () => {
    const layers: OciDescriptor[] = [];
    const base = await exportBase(store, image);
    let basePrefix = true;
    const diffIds = [...(image.config.rootfs?.diff_ids ?? [])];
    if (diffIds.length !== image.manifest.layers.length) {throw new ImageEngineError(500, 'Image has inconsistent filesystem layers');}
    for (const [index, original] of image.manifest.layers.entries()) {
      signal?.throwIfAborted();
      if (diffIds[index] !== base?.config.rootfs?.diff_ids[index]) {basePrefix = false;}
      const converted = await layerForExport(store, original, diffIds[index]!, options, basePrefix, signal);
      layers.push(converted.descriptor);
      diffIds[index] = converted.diffId;
    }
    let config = { ...image.manifest.config, mediaType: options.ociMediaTypes
      ? 'application/vnd.oci.image.config.v1+json' : 'application/vnd.docker.container.image.v1+json' };
    let configDigest = image.configDigest;
    let imageConfig = image.config;
    if (diffIds.some((id, index) => id !== image.config.rootfs?.diff_ids[index])) {
      imageConfig = { ...image.config, rootfs: { type: 'layers', diff_ids: diffIds } };
      const bytes = Buffer.from(JSON.stringify(imageConfig));
      configDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      await store.putBlobBuffer(configDigest, bytes);
      config = { ...config, digest: configDigest, size: bytes.length };
    }
    const manifest: OciManifest = { ...image.manifest, schemaVersion: 2, mediaType: options.ociMediaTypes
      ? 'application/vnd.oci.image.manifest.v1+json' : 'application/vnd.docker.distribution.manifest.v2+json', config, layers };
    const bytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    await store.putBlobBuffer(manifestDigest, bytes);
    return { ...image, id: configDigest, configDigest, config: imageConfig, manifest, manifestDigest, indexDigest: null, size: bytes.length + config.size + layers.reduce((sum, layer) => sum + layer.size, 0) };
  });
}

export async function imageForEpoch(store: ImageStore, image: StoredImage, attrs: Readonly<Record<string, string>>,
  signal?: AbortSignal): Promise<StoredImage> {
  const value = attrs['source-date-epoch'];
  const rewrite = attrs['rewrite-timestamp'];
  if (rewrite !== undefined && !['true', '1', 't', 'T', 'TRUE', 'True', 'false', '0', 'f', 'F', 'FALSE', 'False'].includes(rewrite)) {
    throw new ImageEngineError(400, 'Invalid rewrite-timestamp value');
  }
  if (!value) {return image;}
  if (!/^-?\d+$/.test(value)) {throw new ImageEngineError(400, 'Invalid source-date-epoch value');}
  const epoch = Number(value);
  const date = new Date(epoch * 1000);
  if (!Number.isSafeInteger(epoch) || !Number.isFinite(date.getTime())) {throw new ImageEngineError(400, 'Invalid source-date-epoch value');}
  const timestamp = date.toISOString();
  return store.withBlobTransaction(async () => {
    const base = await exportBase(store, image);
    const diffIds = [...(image.config.rootfs?.diff_ids ?? [])];
    if (diffIds.length !== image.manifest.layers.length) {throw new ImageEngineError(500, 'Image has inconsistent filesystem layers');}
    const layers: OciDescriptor[] = [];
    let basePrefix = true;
    for (const [index, original] of image.manifest.layers.entries()) {
      signal?.throwIfAborted();
      if (diffIds[index] !== base?.config.rootfs?.diff_ids[index]) {basePrefix = false;}
      if (!['true', '1', 't', 'T', 'TRUE', 'True'].includes(rewrite ?? '') || basePrefix
        || original.annotations?.['buildkit/rewritten-timestamp'] === value) {
        layers.push(original); continue;
      }
      const layer = asOciLayerDescriptor(original);
      let from = layerCompression(layer);
      if (from === 'gzip' && await isEStargz(store, layer)) {from = 'estargz';}
      const raw = from === 'uncompressed' ? layer : { ...layer, ...await transcode(store, layer, from, 'uncompressed', undefined, signal) };
      const blob = await store.putBlobStream(Readable.from(rewriteTarTimestamps(createReadStream(store.blobPath(raw.digest)), epoch)), signal);
      const { urls: _urls, data: _data, annotations: oldAnnotations, ...rest } = layer;
      const annotations = { ...oldAnnotations };
      delete annotations['containerd.io/snapshot/stargz/toc.digest'];
      delete annotations['io.containers.estargz.uncompressed-size'];
      delete annotations['containerd.io/uncompressed'];
      layers.push({ ...rest, ...blob, mediaType: layerMediaType('uncompressed', true, /nondistributable|foreign/.test(layer.mediaType)),
        annotations: { ...annotations, 'buildkit/rewritten-timestamp': value } });
      diffIds[index] = blob.digest;
    }
    const clamp = (time: string | undefined): string | undefined => {
      if (!time) {return timestamp;}
      return Date.parse(time) > date.getTime() ? timestamp : time;
    };
    let historyPrefix = true;
    const history = image.config.history?.map((item, index) => {
      if (JSON.stringify(item) !== JSON.stringify(base?.config.history?.[index])) {historyPrefix = false;}
      return historyPrefix ? item : { ...item, created: clamp(item.created)! };
    });
    const created = clamp(image.config.created) ?? timestamp;
    const config = { ...image.config, created, ...(history ? { history } : {}), rootfs: { type: 'layers', diff_ids: diffIds } };
    const bytes = Buffer.from(JSON.stringify(config));
    const configDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    await store.putBlobBuffer(configDigest, bytes);
    return { ...image, id: configDigest, configDigest, config, manifest: { ...image.manifest, layers,
      config: { ...image.manifest.config, digest: configDigest, size: bytes.length } } };
  });
}
