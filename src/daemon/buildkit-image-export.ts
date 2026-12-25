import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { archiveNameAnnotations, linkBlobToPath, loadImageArchive, ociBlobPath, type PreparedImageArchive } from '../images/archive.js';
import { imageForEpoch, imageForExport, parseImageExportOptions } from '../images/export-compression.js';
import { parseImageReference, imageReferenceTag } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { OciDescriptor, OciPlatform, StoredImage } from '../images/types.js';
import { buildAttestationDescriptors, type BuildAttestationRecord } from './buildkit-provenance.js';

export type PreparedBuildImage = Omit<PreparedImageArchive, 'entries'> & Readonly<{
  paths: readonly string[];
  digest: string;
  configDigest: string;
  descriptor: OciDescriptor;
}>;

function descriptor(image: StoredImage): OciDescriptor {
  return { mediaType: image.manifest.mediaType!, digest: image.manifestDigest,
    size: image.size - image.manifest.config.size - image.manifest.layers.reduce((sum, layer) => sum + layer.size, 0),
    platform: image.platform };
}

async function jsonBlob(store: ImageStore, value: object, mediaType: string): Promise<OciDescriptor> {
  const bytes = Buffer.from(JSON.stringify(value));
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  await store.putBlobBuffer(digest, bytes);
  return { mediaType, digest, size: bytes.length };
}

function annotations(attrs: Readonly<Record<string, string>>, kind: string, platform?: OciPlatform): Record<string, string> {
  const general: Record<string, string> = {}, specific: Record<string, string> = {};
  const platformName = platform && [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/');
  for (const [key, value] of Object.entries(attrs)) {
    const match = /^annotation(?:-([a-z-]+))?(?:\[([A-Za-z0-9_/-]+)\])?\.(\S+)$/.exec(key);
    if (!match) {continue;}
    const type = match[1] ?? 'manifest';
    if (!['index', 'index-descriptor', 'manifest', 'manifest-descriptor'].includes(type)) {
      throw new Error('Unrecognized annotation type ' + type);
    }
    if (type !== kind) {continue;}
    if (!match[2]) {general[match[3]!] = value;}
    else if (match[2] === platformName) {specific[match[3]!] = value;}
  }
  return { ...general, ...specific };
}

export async function prepareBuildImageExport(store: ImageStore, variants: readonly StoredImage[],
  type: 'oci' | 'docker', attrs: Readonly<Record<string, string>>, signal: AbortSignal,
  records?: readonly BuildAttestationRecord[], directoryExport = false): Promise<PreparedBuildImage> {
  const options = parseImageExportOptions(attrs, type === 'oci');
  if (type === 'docker' && variants.length !== 1) {throw new Error('Use the OCI exporter for multiple platforms');}
  if (!variants.length) {throw new Error('Image export has no platforms');}
  const tags = (attrs.name ?? '').split(',').filter(Boolean);
  const directory = await mkdtemp(join(store.dataRoot, '.build-image-export-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    return await store.withBlobTransaction(async () => {
      const images: StoredImage[] = [];
      for (const variant of variants) {
        let image = await imageForExport(store, await imageForEpoch(store, variant, attrs, signal), options, signal);
        const extra = annotations(attrs, 'manifest', variant.platform);
        if (Object.keys(extra).length) {
          const manifest = { ...image.manifest, annotations: { ...image.manifest.annotations, ...extra } };
          const blob = await jsonBlob(store, manifest, manifest.mediaType!);
          image = { ...image, manifest, manifestDigest: blob.digest,
            size: blob.size + manifest.config.size + manifest.layers.reduce((sum, layer) => sum + layer.size, 0) };
        }
        images.push(image);
      }
      if (type === 'docker' && !directoryExport) {
        const image = images[0]!;
        // Docker archives store the original tar streams in their legacy manifest.
        const uncompressed = await imageForExport(store, image, { ...options, compression: 'uncompressed', force: true }, signal);
        const config = uncompressed.configDigest.replace(/^[^:]+:/, '') + '.json';
        await linkBlobToPath(store, uncompressed.configDigest, join(directory, config), true);
        const layers: string[] = [];
        for (const layer of uncompressed.manifest.layers) {
          const path = layer.digest.replace(/^[^:]+:/, '') + '/layer.tar';
          await linkBlobToPath(store, layer.digest, join(directory, path), true);
          layers.push(path);
        }
        await writeFile(join(directory, 'manifest.json'), JSON.stringify([{ Config: config, RepoTags: tags.length ? tags : null, Layers: layers }]));
        const repositories: Record<string, Record<string, string>> = {};
        for (const tag of tags) {
          const ref = parseImageReference(tag);
          if (ref.tag) {
            repositories[ref.familiarName] ??= {};
            repositories[ref.familiarName]![ref.tag] = (uncompressed.manifest.layers.at(-1)?.digest ?? image.configDigest).replace(/^[^:]+:/, '');
          }
        }
        await writeFile(join(directory, 'repositories'), JSON.stringify(repositories));
        return { directory, cleanup, paths: ['manifest.json', 'repositories', config, ...layers.map((path) => path.split('/')[0]!)],
          digest: image.manifestDigest, configDigest: image.configDigest, descriptor: descriptor(image) };
      }
      const linkBlob = (digest: string) => linkBlobToPath(store, digest, ociBlobPath(directory, digest));
      for (const image of images) {
        await linkBlob(image.configDigest);
        await linkBlob(image.manifestDigest);
        for (const layer of image.manifest.layers) {await linkBlob(layer.digest);}
      }
      let manifests: OciDescriptor[] = images.map((image) => {
        const extra = annotations(attrs, 'manifest-descriptor', image.platform);
        return { ...descriptor(image), ...(Object.keys(extra).length ? { annotations: extra } : {}) };
      });
      if (records?.length) {
        const attested = await buildAttestationDescriptors(store, images, records, tags);
        const attestations = attested.attestations;
        for (const attestation of attestations) {
          await linkBlob(attestation.manifest.digest);
          for (const blob of attestation.blobs) {await linkBlob(blob.digest);}
        }
        manifests = manifests.flatMap((manifest, index) => [manifest, attestations[index]!.manifest]);
      }
      const layoutType = 'application/vnd.oci.image.index.v1+json';
      const indexType = options.ociMediaTypes ? layoutType : 'application/vnd.docker.distribution.manifest.list.v2+json';
      let output: OciDescriptor;
      if (manifests.length > 1) {
        const extra = annotations(attrs, 'index');
        output = await jsonBlob(store, { schemaVersion: 2, mediaType: indexType, manifests,
          ...(Object.keys(extra).length ? { annotations: extra } : {}) }, indexType);
        await linkBlob(output.digest);
      } else {output = manifests[0]!;}
      const indexExtra = manifests.length > 1 ? annotations(attrs, 'index-descriptor') : {};
      const rootDescriptors = (tags.length ? tags : [undefined]).map((tag) => ({ ...output,
        annotations: { ...output.annotations, ...indexExtra, ...(tag ? archiveNameAnnotations(imageReferenceTag(parseImageReference(tag))) : {}) } }));
      await writeFile(join(directory, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
      await writeFile(join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: layoutType, manifests: rootDescriptors }));
      return { directory, cleanup, paths: ['oci-layout', 'index.json', 'blobs'], digest: output.digest,
        configDigest: images[0]!.configDigest, descriptor: output };
    });
  } catch (error) {await cleanup(); throw error;}
}

export async function importPreparedBuildImage(store: ImageStore, archive: PreparedBuildImage, signal: AbortSignal): Promise<StoredImage> {
  const tar = spawn('tar', ['-cf', '-', '-C', archive.directory, '--', ...archive.paths], { stdio: ['ignore', 'pipe', 'pipe'], signal });
  let stderr = '';
  tar.stderr.on('data', (chunk: Buffer) => {stderr += chunk.toString();});
  const exited = new Promise<void>((resolve, reject) => {
    tar.once('error', reject);
    tar.once('close', (code) => code === 0 ? resolve() : reject(new Error('Build image archive failed: ' + stderr)));
  });
  // A child process may drain its stdout on exit before the loader opens its temporary file.
  const output = new PassThrough();
  const transfer = pipeline(tar.stdout, output);
  try {
    const [loaded] = await Promise.all([loadImageArchive(store, output), exited, transfer]);
    const first = loaded[0];
    if (!first) {throw new Error('Build image export has no platforms');}
    if (first.indexDigest) {
      const image = (await store.indexVariants(first.indexDigest))[0];
      if (image) {return image;}
    }
    return await store.find(first.id);
  } finally {if (tar.exitCode === null) {tar.kill();}}
}
