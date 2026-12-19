import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { pullImage } from '../images/pull.js';
import { parseImageReference } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { EngineConfig } from './config.js';
import type { BuildSessionManager } from './build-session.js';
import { gitSource } from './buildkit-git.js';
import { httpSource } from './buildkit-llb.js';
import { loadOciLayout } from './buildkit-oci-layout.js';
import { policyImageChain } from './buildkit-policy-image.js';
import { applySourcePolicy, SourcePolicyError, verifyPolicyImageChecksum, type BuildSource, type PolicyPlatform, type SourceEvaluator, type SourcePolicies } from './buildkit-source-policy.js';

export type MetadataRequest = { source?: BuildSource; platform?: PolicyPlatform; resolveMode?: string;
  image?: { noConfig?: boolean; attestationChain?: boolean; resolveAttestations?: string[] };
  git?: { returnObject?: boolean }; http?: { checksumRequest?: { algo?: number; suffix?: Buffer } } };
type CheckResponse = { decision?: { action?: number; denyMessages?: Array<{ message?: string }>; update?: BuildSource }; request?: MetadataRequest };
type PolicyMetadata = { source: BuildSource; image?: { digest?: string; config?: Buffer; attestationChain?: { root: string } };
  git?: Awaited<ReturnType<typeof gitSource>>;
  http?: { checksum: string; filename: string; lastModified?: { seconds: number }; checksumResponse?: { digest: string; suffix: Buffer } } };
type Context = { images: ImageStore; config: EngineConfig; sessions: BuildSessionManager; session: string; policySession: string;
  signal: AbortSignal; policies: SourcePolicies };

export async function resolveSourceMetadata(context: Omit<Context, 'policySession' | 'policies'>, request: MetadataRequest): Promise<PolicyMetadata> {
  const source = request.source;
  if (!source?.identifier) {throw new SourcePolicyError(3, 'A source is required');}
  return await metadata({ ...context, policySession: context.session, policies: [] }, request, source);
}

function sameSource(left: BuildSource | undefined, right: BuildSource): boolean {
  return left?.identifier === right.identifier && Object.keys(left.attrs ?? {}).length === Object.keys(right.attrs).length
    && Object.entries(right.attrs).every(([key, value]) => left.attrs?.[key] === value);
}

async function metadata(context: Context, request: MetadataRequest, source: BuildSource): Promise<PolicyMetadata> {
  if (!sameSource(request.source, source)) {throw new SourcePolicyError(3, 'Policy requested metadata for a different source');}
  const { identifier, attrs } = source;
  if (identifier.startsWith('oci-layout://')) {
    const platform = request.platform?.os && request.platform.architecture
      ? [request.platform.os, request.platform.architecture, request.platform.variant].filter(Boolean).join('/') : undefined;
    const { image, digest } = await loadOciLayout(context.images, context.sessions, context.session, identifier, attrs, platform, context.signal);
    const chain = request.image?.attestationChain || request.image?.resolveAttestations?.length
      ? await policyImageChain(context.images, image, request.image.resolveAttestations ?? [], context.config.insecureRegistries, undefined, context.signal)
      : undefined;
    return { source, image: {
      ...(!request.image?.noConfig ? { digest, config: await context.images.readBlob(image.configDigest, 16 * 1024 * 1024) } : {}),
      ...(chain ? { attestationChain: chain } : {}),
    } };
  }
  if (identifier.startsWith('docker-image://')) {
    const reference = identifier.slice('docker-image://'.length);
    const parsed = parseImageReference(reference);
    const platform = request.platform?.os && request.platform.architecture
      ? [request.platform.os, request.platform.architecture, request.platform.variant].filter(Boolean).join('/') : undefined;
    let image;
    if (request.resolveMode !== 'pull' && attrs['image.resolvemode'] !== 'pull') {
      try {image = await context.images.find(reference, platform);}
      catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
    }
    if (!image) {
      const auth = await context.sessions.registryAuth(context.session, parsed.registryHost);
      image = (await pullImage(context.images, parsed.tag || parsed.digest ? reference : reference + ':latest', {
        ...(platform ? { platform } : {}), ...(auth ? { auth } : {}), insecureRegistries: context.config.insecureRegistries, signal: context.signal,
      }))[0];
    }
    if (!image) {throw new SourcePolicyError(5, 'Policy image could not be resolved');}
    verifyPolicyImageChecksum(attrs['image.checksum'], image);
    let chain;
    if (request.image?.attestationChain || request.image?.resolveAttestations?.length) {
      const registry = image.repoDigests.length && image.registry && image.repository
        ? parseImageReference(image.registry + '/' + image.repository).registryHost : undefined;
      const auth = registry ? await context.sessions.registryAuth(context.session, registry) : undefined;
      chain = await policyImageChain(context.images, image, request.image.resolveAttestations ?? [],
        context.config.insecureRegistries, auth, context.signal);
    }
    return { source, image: {
      ...(!request.image?.noConfig ? { digest: image.indexDigest ?? image.manifestDigest,
        config: await context.images.readBlob(image.configDigest, 16 * 1024 * 1024) } : {}),
      ...(chain ? { attestationChain: chain } : {}),
    } };
  }
  const directory = await mkdtemp(join(context.images.dataRoot, '.policy-meta-'));
  try {
    if (identifier.startsWith('git://')) {
      const git = await gitSource(identifier, attrs, join(directory, 'root'), context.sessions, context.session, context.signal,
        { metadataOnly: true, returnObject: request.git?.returnObject ?? false, insecureRegistries: context.config.insecureRegistries });
      return { source, git };
    }
    if (/^https?:\/\//.test(identifier)) {
      const file = await httpSource(context, identifier, attrs, join(directory, 'root'));
      const info = await stat(file);
      const digest = createHash('sha256');
      const checksumRequest = request.http?.checksumRequest;
      const algorithm = checksumRequest ? ['sha256', 'sha384', 'sha512'][checksumRequest.algo ?? 0] : undefined;
      if (checksumRequest && !algorithm) {throw new SourcePolicyError(3, 'Invalid policy checksum algorithm');}
      const checksum = algorithm ? createHash(algorithm) : undefined;
      for await (const chunk of createReadStream(file)) {digest.update(chunk); checksum?.update(chunk);}
      const suffix = checksumRequest?.suffix ?? Buffer.alloc(0);
      checksum?.update(suffix);
      return { source, http: { checksum: attrs['http.checksum'] ?? 'sha256:' + digest.digest('hex'), filename: basename(file),
        ...(info.mtimeMs > 0 ? { lastModified: { seconds: Math.floor(info.mtimeMs / 1000) } } : {}),
        ...(checksum && algorithm ? { checksumResponse: { digest: algorithm + ':' + checksum.digest('hex'), suffix } } : {}) } };
    }
    throw new SourcePolicyError(12, 'Policy metadata is unavailable for source ' + identifier);
  } finally {await rm(directory, { recursive: true, force: true });}
}

export function sourcePolicySession(context: Context): SourceEvaluator {
  const pending = new Map<string, Promise<BuildSource>>();
  const evaluate: SourceEvaluator = async (input, platform) => {
    const target = platform;
    let source = applySourcePolicy(context.policies, input);
    let response: PolicyMetadata = { source };
    for (let attempt = 0; attempt < 10; attempt++) {
      context.signal.throwIfAborted();
      const result = await context.sessions.checkPolicy(context.policySession, { ...(target ? { platform: target } : {}), source: response }, context.signal) as CheckResponse;
      if (result.request) {response = await metadata(context, result.request, source); continue;}
      const decision = result.decision;
      if (!decision) {throw new SourcePolicyError(3, 'Policy verifier returned no decision');}
      if ((decision.action ?? 0) === 0) {
        const imageDigest = response.image?.digest ?? response.image?.attestationChain?.root;
        if (imageDigest && source.identifier.startsWith('docker-image://')) {
          const parsed = parseImageReference(source.identifier.slice('docker-image://'.length));
          return { identifier: 'docker-image://' + parsed.registry + '/' + parsed.repository + '@' + imageDigest,
            attrs: { ...source.attrs, 'image.checksum': imageDigest, 'image.resolvemode': 'default' } };
        }
        if (response.http) {return { ...source, attrs: { ...source.attrs, 'http.checksum': response.http.checksum } };}
        if (response.git) {return { ...source, attrs: { ...source.attrs, 'git.checksum': response.git.checksum } };}
        return source;
      }
      if (decision.action === 1) {
        const details = (decision.denyMessages ?? []).map((item) => item.message).filter(Boolean).join('; ');
        throw new SourcePolicyError(7, 'Source ' + JSON.stringify(source.identifier) + ' denied by policy' + (details ? ': ' + details : ''));
      }
      if (decision.action !== 2 || !decision.update?.identifier) {throw new SourcePolicyError(3, 'Invalid policy decision');}
      source = applySourcePolicy(context.policies, { identifier: decision.update.identifier, attrs: decision.update.attrs ?? {} });
      response = { source };
    }
    throw new SourcePolicyError(3, 'Too many source policy requests');
  };
  return (input, platform) => {
    const key = JSON.stringify([input.identifier, Object.entries(input.attrs).sort(([a], [b]) => a.localeCompare(b)), platform]);
    let result = pending.get(key);
    if (!result) {result = evaluate(input, platform); pending.set(key, result);}
    return result;
  };
}
