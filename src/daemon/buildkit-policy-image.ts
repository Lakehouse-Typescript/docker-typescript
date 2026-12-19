import { createHash } from 'node:crypto';
import { ImageEngineError } from '../images/errors.js';
import { getRegistryOrigin, normalizeDigest, parseImageReference } from '../images/reference.js';
import { RegistryClient } from '../images/registry-client.js';
import type { ImageStore } from '../images/store.js';
import type { OciDescriptor, RegistryAuth, StoredImage } from '../images/types.js';

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const MAX_CHAIN_BYTES = 4 * 1024 * 1024 - 64 * 1024;
const BUNDLE = 'application/vnd.dev.sigstore.bundle.v0.3+json';
const COSIGN = 'application/vnd.dev.cosign.artifact.sig.v1+json';

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {throw new ImageEngineError(502, 'Invalid policy image metadata');}
  return value as Record<string, unknown>;
}

function descriptor(value: unknown): OciDescriptor {
  const item = record(value);
  if (typeof item.mediaType !== 'string' || typeof item.digest !== 'string' || !Number.isSafeInteger(item.size) || Number(item.size) < 0) {
    throw new ImageEngineError(502, 'Invalid policy image descriptor');
  }
  const annotations = item.annotations ? Object.fromEntries(Object.entries(record(item.annotations))
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
  return { mediaType: item.mediaType, digest: normalizeDigest(item.digest), size: Number(item.size),
    ...(annotations ? { annotations } : {}), ...(typeof item.artifactType === 'string' ? { artifactType: item.artifactType } : {}) };
}

type PolicyBlob = { descriptor: OciDescriptor; data: Buffer };
type Chain = { root: string; imageManifest: string; attestationManifest?: string; signatureManifests?: string[];
  blobs: Record<string, PolicyBlob> };

export async function policyImageChain(store: ImageStore, image: StoredImage, types: readonly string[],
  insecureRegistries: readonly string[], auth: RegistryAuth | undefined, signal: AbortSignal): Promise<Chain | undefined> {
  if (!image.indexDigest) {return undefined;}
  const rootBytes = await store.readBlob(image.indexDigest, MAX_CHAIN_BYTES);
  const index = record(JSON.parse(rootBytes.toString('utf8')) as unknown);
  if (index.mediaType && index.mediaType !== OCI_INDEX) {return undefined;}
  if (!Array.isArray(index.manifests)) {throw new ImageEngineError(502, 'Invalid policy image index');}
  const manifests = index.manifests.map(descriptor);
  if (!manifests.some((item) => item.digest === image.manifestDigest)) {throw new ImageEngineError(502, 'Policy image manifest is absent from index');}
  const parsed = image.repoDigests.length && image.registry && image.repository
    ? parseImageReference(image.registry + '/' + image.repository) : undefined;
  const client = parsed ? new RegistryClient(getRegistryOrigin(parsed, insecureRegistries), auth) : undefined;
  const referrers = async (digest: string): Promise<OciDescriptor[]> => client && parsed
    ? (await client.fetchReferrers(parsed.repository, digest, signal)).map(descriptor) : [];
  const annotations = record(index.annotations ?? {});
  const dhi = String(annotations['org.opencontainers.image.title'] ?? '').startsWith('dhi/')
    && manifests.every((item) => Boolean(item.annotations?.['com.docker.dhi.build.id']));
  const attestation = dhi
    ? (await referrers(image.manifestDigest)).find((item) => item.artifactType === 'application/vnd.in-toto+json'
      && ['https://slsa.dev/provenance/v0.2', 'https://slsa.dev/provenance/v1'].includes(item.annotations?.['in-toto.io/predicate-type'] ?? ''))
    : manifests.find((item) => item.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
      && item.annotations['vnd.docker.reference.digest'] === image.manifestDigest);
  if (dhi && !attestation) {throw new ImageEngineError(404, 'No DHI provenance attestation was found');}
  const chain: Chain = { root: image.indexDigest, imageManifest: image.manifestDigest, blobs: {} };
  let total = 0;
  const add = async (item: OciDescriptor, supplied?: Buffer): Promise<Buffer> => {
    const previous = chain.blobs[item.digest];
    if (previous) {return previous.data;}
    total += item.size;
    if (total > MAX_CHAIN_BYTES) {throw new ImageEngineError(413, 'Policy image metadata exceeds the gRPC message limit');}
    let bytes = supplied;
    if (!bytes && await store.hasBlob(item.digest, item.size)) {bytes = await store.readBlob(item.digest, MAX_CHAIN_BYTES);}
    if (!bytes && client && parsed) {
      const response = await client.fetchBlob(parsed.repository, item.digest, signal);
      const reader = response.body?.getReader();
      if (!reader) {throw new ImageEngineError(502, 'Empty policy image blob');}
      const chunks: Buffer[] = [];
      let length = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) {break;}
          length += next.value.byteLength;
          if (length > item.size) {throw new ImageEngineError(502, 'Policy image blob exceeds its declared size');}
          chunks.push(Buffer.from(next.value));
        }
      } finally {await reader.cancel();}
      bytes = Buffer.concat(chunks);
    }
    if (!bytes) {throw new ImageEngineError(404, 'Policy image blob is unavailable');}
    const algorithm = item.digest.split(':', 1)[0]!;
    if (bytes.length !== item.size || algorithm + ':' + createHash(algorithm).update(bytes).digest('hex') !== item.digest) {
      throw new ImageEngineError(502, 'Policy image blob does not match its descriptor');
    }
    chain.blobs[item.digest] = { descriptor: { mediaType: item.mediaType, digest: item.digest, size: item.size,
      ...(item.annotations ? { annotations: item.annotations } : {}) }, data: bytes };
    return bytes;
  };
  await add({ mediaType: OCI_INDEX, digest: image.indexDigest, size: rootBytes.length }, rootBytes);
  if (!attestation) {return chain;}
  chain.attestationManifest = attestation.digest;
  const attestationBytes = client && parsed && !await store.hasBlob(attestation.digest, attestation.size)
    ? await client.fetchManifest(parsed.repository, attestation.digest, signal).then((result) => result.bytes) : undefined;
  const manifest = record(JSON.parse((await add(attestation, attestationBytes)).toString('utf8')) as unknown);
  const signatures = (await referrers(attestation.digest)).filter((item) => item.artifactType === BUNDLE || item.artifactType === COSIGN)
    .sort((left, right) => Number(right.artifactType === BUNDLE) - Number(left.artifactType === BUNDLE));
  const signature = signatures[0];
  if (signature) {
    if (!client || !parsed) {throw new ImageEngineError(404, 'Policy signature registry is unavailable');}
    chain.signatureManifests = [signature.digest];
    const bytes = await client.fetchManifest(parsed.repository, signature.digest, signal);
    const signatureManifest = record(JSON.parse((await add(signature, bytes.bytes)).toString('utf8')) as unknown);
    if (!Array.isArray(signatureManifest.layers)) {throw new ImageEngineError(502, 'Invalid policy signature manifest');}
    for (const layer of signatureManifest.layers) {await add(descriptor(layer));}
  }
  if (types.length && Array.isArray(manifest.layers)) {
    for (const layer of manifest.layers.map(descriptor)) {
      if (types.includes(layer.annotations?.['in-toto.io/predicate-type'] ?? '')) {await add(layer);}
    }
  }
  return chain;
}
