import { Readable } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';
import { assertPlatformMatches, parseImageConfiguration, parseManifestOrIndex, parsePlatform, selectPlatformManifest, verifyLayerDiffId } from '../images/pull.js';
import { normalizeDigest } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { OciDescriptor, StoredImage } from '../images/types.js';
import type { BuildSessionManager } from './build-session.js';

export async function loadOciLayout(images: ImageStore, sessions: BuildSessionManager, session: string,
  identifier: string, attrs: Record<string, string>, platform: string | undefined, signal: AbortSignal): Promise<{ image: StoredImage; digest: string }> {
  if (Object.keys(attrs).some((key) => !['oci.session', 'oci.store', 'oci.layerlimit'].includes(key))) {
    throw new ImageEngineError(400, 'Invalid OCI layout source attributes');
  }
  const at = identifier.lastIndexOf('@');
  if (at <= 'oci-layout://'.length || !attrs['oci.store']) {throw new ImageEngineError(400, 'OCI layout requires a digest and store');}
  const digest = normalizeDigest(identifier.slice(at + 1));
  const store = sessions.contentStore(attrs['oci.session'] || session, 'oci:' + attrs['oci.store'], signal);
  const target = parsePlatform(platform);
  return await images.withBlobTransaction(async () => {
    const transfer = async (value: string, expected?: number, maxBytes?: number): Promise<number> => {
      const info = await store.info(value);
      if (!info) {throw new ImageEngineError(404, 'OCI layout blob was not found: ' + value);}
      if (expected !== undefined && info.size !== expected) {throw new ImageEngineError(502, 'OCI layout blob size mismatch');}
      if (maxBytes !== undefined && info.size > maxBytes) {throw new ImageEngineError(502, 'OCI layout metadata exceeds the size limit');}
      if (!await images.hasBlob(value, info.size)) {
        const body = Readable.toWeb(Readable.from(store.read(value))) as ReadableStream<Uint8Array>;
        await images.putBlobResponse(value, info.size, new Response(body), { signal });
      }
      return info.size;
    };
    const document = async (value: string, descriptor?: OciDescriptor) => {
      await transfer(value, descriptor?.size, 16 * 1024 * 1024);
      const data: unknown = JSON.parse((await images.readBlob(value, 16 * 1024 * 1024)).toString('utf8'));
      const fallback = descriptor?.mediaType ?? (data && typeof data === 'object' && 'manifests' in data
        ? 'application/vnd.oci.image.index.v1+json' : 'application/vnd.oci.image.manifest.v1+json');
      return parseManifestOrIndex(data, fallback);
    };
    let selectedDigest = digest;
    let manifest = await document(digest);
    const indexBlobs: OciDescriptor[] = [];
    for (let depth = 0; 'manifests' in manifest; depth++) {
      if (depth >= 32) {throw new ImageEngineError(502, 'OCI layout index nesting exceeds the limit');}
      const selected = selectPlatformManifest(manifest, target, identifier);
      indexBlobs.push(selected);
      selectedDigest = selected.digest;
      manifest = await document(selected.digest, selected);
    }
    await transfer(manifest.config.digest, manifest.config.size, 16 * 1024 * 1024);
    const config = parseImageConfiguration(await images.readBlob(manifest.config.digest, 16 * 1024 * 1024));
    const actual = { os: config.os, architecture: config.architecture, ...(config.variant ? { variant: config.variant } : {}) };
    assertPlatformMatches(actual, target, identifier);
    const diffIds = config.rootfs?.diff_ids ?? [];
    if (diffIds.length !== manifest.layers.length) {throw new ImageEngineError(502, 'OCI layout layer count mismatch');}
    for (const [index, layer] of manifest.layers.entries()) {
      signal.throwIfAborted();
      await transfer(layer.digest, layer.size);
      await verifyLayerDiffId(images, layer, diffIds[index]!, signal);
    }
    const manifestSize = (await store.info(selectedDigest))?.size ?? 0;
    const rootSize = (await store.info(digest))?.size ?? 0;
    const image = await images.commit({ id: manifest.config.digest, configDigest: manifest.config.digest, manifestDigest: selectedDigest,
      indexDigest: indexBlobs.length ? digest : null, indexBlobs, registry: '', repository: '', repoTags: [], repoDigests: [], lastTagTime: null,
      platform: actual, manifest, config, size: (indexBlobs.length ? rootSize : 0) + manifestSize + manifest.config.size + manifest.layers.reduce((sum, layer) => sum + layer.size, 0) });
    return { image, digest };
  });
}
