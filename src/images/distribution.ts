import { ImageEngineError } from './errors.js';
import { getRegistryOrigin, normalizeDigest, parseImageReference } from './reference.js';
import { digestBytes, RegistryClient } from './registry-client.js';
import { type RegistryAuth } from './types.js';

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

type ApiPlatform = Readonly<{
  architecture: string;
  os: string;
  variant?: string;
  'os.version'?: string;
  'os.features'?: readonly string[];
}>;

export type DistributionInspectResult = Readonly<{
  Descriptor: Readonly<{ mediaType: string; digest: string; size: number }>;
  Platforms: readonly ApiPlatform[];
}>;

export async function inspectDistribution(
  referenceValue: string,
  options: Readonly<{ insecureRegistries?: readonly string[]; auth?: RegistryAuth; signal?: AbortSignal }> = {},
): Promise<DistributionInspectResult> {
  const reference = parseImageReference(referenceValue);
  const origin = getRegistryOrigin(reference, options.insecureRegistries ?? []);
  const client = new RegistryClient(origin, options.auth);
  const manifestReference = reference.digest ?? reference.tag ?? 'latest';
  const manifestResponse = await client.fetchManifest(reference.repository, manifestReference, options.signal);
  const manifest = asRecord(manifestResponse.body);
  if (!manifest || manifest.schemaVersion !== 2) {
    throw new ImageEngineError(500, 'Registry returned an unsupported image manifest');
  }

  let platforms: readonly ApiPlatform[];
  if (Array.isArray(manifest.manifests)) {
    platforms = manifest.manifests.flatMap((descriptor) => {
      const record = asRecord(descriptor);
      const platform = record ? apiPlatform(record.platform) : undefined;
      return platform ? [platform] : [];
    });
  } else {
    const configDescriptor = asRecord(manifest.config);
    const configDigest = configDescriptor && typeof configDescriptor.digest === 'string' ? configDescriptor.digest : undefined;
    const configSize = configDescriptor?.size;
    if (!configDigest || typeof configSize !== 'number' || !Number.isSafeInteger(configSize) || configSize < 0) {
      throw new ImageEngineError(500, 'Registry image manifest does not include a valid config descriptor');
    }
    let normalizedConfigDigest: string;
    try {normalizedConfigDigest = normalizeDigest(configDigest, 'registry image config digest');}
    catch (error) {throw new ImageEngineError(502, 'Registry returned an invalid image config digest: ' + errorMessage(error));}
    const response = await client.fetchBlob(reference.repository, normalizedConfigDigest, options.signal);
    const bytes = await readLimited(response, MAX_CONFIG_BYTES);
    if (bytes.byteLength !== configSize) {
      throw new ImageEngineError(502, 'Registry returned an image config with an unexpected size');
    }
    const expectedDigest = digestBytes(normalizedConfigDigest.slice(0, normalizedConfigDigest.indexOf(':')), bytes);
    if (expectedDigest !== normalizedConfigDigest) {
      throw new ImageEngineError(502, 'Registry returned an image config with a mismatched content digest');
    }
    let config: unknown;
    try {config = JSON.parse(bytes.toString('utf8')) as unknown;}
    catch (error) {throw new ImageEngineError(502, 'Registry returned invalid JSON for an image config: ' + errorMessage(error));}
    const imageConfig = asRecord(config);
    const platform = imageConfig ? apiPlatform(imageConfig) : undefined;
    if (!platform) {throw new ImageEngineError(502, 'Registry image config does not include a valid platform');}
    platforms = [platform];
  }

  return {
    Descriptor: {
      mediaType: manifestResponse.mediaType,
      digest: manifestResponse.digest,
      size: manifestResponse.bytes.byteLength,
    },
    Platforms: platforms,
  };
}

function apiPlatform(value: unknown): ApiPlatform | undefined {
  const platform = asRecord(value);
  if (!platform || typeof platform.os !== 'string' || typeof platform.architecture !== 'string'
    || platform.os.length === 0 || platform.architecture.length === 0) {return undefined;}
  if (platform.os === 'unknown' && platform.architecture === 'unknown') {return undefined;}
  const osFeatures = platform['os.features'];
  return {
    os: platform.os.toLowerCase(),
    architecture: platform.architecture.toLowerCase(),
    ...(typeof platform.variant === 'string' ? { variant: platform.variant } : {}),
    ...(typeof platform['os.version'] === 'string' ? { 'os.version': platform['os.version'] } : {}),
    ...(Array.isArray(osFeatures) && osFeatures.every((feature) => typeof feature === 'string')
      ? { 'os.features': osFeatures as readonly string[] }
      : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function readLimited(response: Response, maximumBytes: number): Promise<Buffer> {
  if (!response.body) {return Buffer.alloc(0);}
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {break;}
      const chunk = Buffer.from(result.value);
      size += chunk.length;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new ImageEngineError(502, 'Registry image config exceeded the configured size limit');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
