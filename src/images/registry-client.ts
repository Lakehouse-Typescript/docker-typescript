import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { ImageEngineError, RegistryRequestError } from './errors.js';
import { normalizeDigest } from './reference.js';
import { type RegistryAuth } from './types.js';
import { DOCKER_TYPESCRIPT_VERSION } from '../version.js';

export const IMAGE_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export type RegistryManifestResponse = Readonly<{
  body: unknown;
  bytes: Buffer;
  digest: string;
  mediaType: string;
}>;

export class RegistryClient {
  private readonly tokenCache = new Map<string, Readonly<{ token: string; expiresAt: number }>>();
  private refreshedIdentityToken: string | undefined;

  constructor(
    private readonly origin: string,
    private readonly auth?: RegistryAuth,
    private readonly userAgent = `docker-typescript/${DOCKER_TYPESCRIPT_VERSION}`,
  ) {}

  async authenticate(signal?: AbortSignal): Promise<string> {
    this.refreshedIdentityToken = undefined;
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000);
    const response = await this.request('/v2/', '', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, requestSignal, undefined, true);
    if (!response.ok) {throw await this.responseError(response, 'login request');}
    await response.body?.cancel();
    return this.refreshedIdentityToken ?? this.auth?.identityToken ?? '';
  }

  async fetchManifest(
    repository: string,
    reference: string,
    signal?: AbortSignal,
  ): Promise<RegistryManifestResponse> {
    const path = '/v2/' + encodeRepositoryPath(repository) + '/manifests/' + encodeURIComponent(reference);
    const response = await this.request(path, repository, {
      method: 'GET',
      headers: {
        Accept: IMAGE_MANIFEST_ACCEPT,
        'Accept-Encoding': 'identity',
      },
    }, signal);
    if (!response.ok) {
      throw await this.responseError(response, 'manifest request');
    }

    const bytes = await readResponseLimited(response, MAX_MANIFEST_BYTES);
    const headerDigest = response.headers.get('docker-content-digest');
    const registryDigest = headerDigest ? normalizeDigest(headerDigest, 'registry manifest digest') : undefined;
    const requestedDigest = isDigestReference(reference) ? normalizeDigest(reference) : undefined;
    const algorithm = (registryDigest ?? requestedDigest)?.split(':', 1)[0] ?? 'sha256';
    const computedDigest = digestBytes(algorithm, bytes);
    if ((registryDigest && registryDigest !== computedDigest)
      || (requestedDigest && requestedDigest !== computedDigest)) {
      throw new ImageEngineError(502, 'Registry returned a manifest with a mismatched content digest');
    }
    const digest = registryDigest ?? computedDigest;

    let body: unknown;
    try {
      body = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch (error) {
      throw new ImageEngineError(502, 'Registry returned invalid JSON for a manifest: ' + errorMessage(error));
    }
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim()
      || readStringProperty(body, 'mediaType')
      || 'application/octet-stream';
    return { body, bytes, digest, mediaType };
  }

  async fetchBlob(repository: string, digest: string, signal?: AbortSignal): Promise<Response> {
    const normalizedDigest = normalizeDigest(digest);
    const path = '/v2/' + encodeRepositoryPath(repository) + '/blobs/' + encodeURIComponent(normalizedDigest);
    const response = await this.request(path, repository, {
      method: 'GET',
      headers: { 'Accept-Encoding': 'identity' },
    }, signal);
    if (!response.ok) {
      throw await this.responseError(response, 'blob request');
    }
    return response;
  }

  async fetchReferrers(repository: string, digest: string, signal?: AbortSignal): Promise<readonly unknown[]> {
    const normalized = normalizeDigest(digest);
    const path = '/v2/' + encodeRepositoryPath(repository) + '/referrers/' + encodeURIComponent(normalized);
    const response = await this.request(path, repository, { method: 'GET',
      headers: { Accept: 'application/vnd.oci.image.index.v1+json' } }, signal);
    let body: unknown;
    if (response.status === 404 || response.status === 405) {
      await response.body?.cancel();
      try {body = (await this.fetchManifest(repository, normalized.replace(':', '-'), signal)).body;}
      catch (error) {if (error instanceof RegistryRequestError && error.registryStatus === 404) {return [];} throw error;}
    } else {
      if (!response.ok) {throw await this.responseError(response, 'referrers request');}
      try {body = JSON.parse((await readResponseLimited(response, MAX_MANIFEST_BYTES)).toString('utf8')) as unknown;}
      catch (error) {throw new ImageEngineError(502, 'Registry returned an invalid referrers index', { cause: error });}
    }
    if (!body || typeof body !== 'object' || !Array.isArray((body as { manifests?: unknown }).manifests)) {
      throw new ImageEngineError(502, 'Registry returned an invalid referrers index');
    }
    return (body as { manifests: unknown[] }).manifests;
  }

  async pushBlob(repository: string, digest: string, path: string, size: number, signal?: AbortSignal): Promise<boolean> {
    const normalizedDigest = normalizeDigest(digest);
    const blobPath = '/v2/' + encodeRepositoryPath(repository) + '/blobs/' + encodeURIComponent(normalizedDigest);
    const scope = 'repository:' + repository + ':pull,push';
    const existing = await this.request(blobPath, repository, { method: 'HEAD' }, signal, scope);
    if (existing.ok) {return true;}
    if (existing.status !== 404 && existing.status !== 405) {
      throw await this.responseError(existing, 'blob existence check');
    }
    await existing.body?.cancel();

    const uploadPath = '/v2/' + encodeRepositoryPath(repository) + '/blobs/uploads/';
    const session = await this.request(uploadPath, repository, {
      method: 'POST',
      headers: { 'Content-Length': '0' },
    }, signal, scope);
    if (session.status !== 202 && session.status !== 201) {
      throw await this.responseError(session, 'blob upload initialization');
    }
    const location = session.headers.get('location');
    await session.body?.cancel();
    if (!location) {throw new ImageEngineError(502, 'Registry did not return a blob upload location');}
    if (!Number.isSafeInteger(size) || size < 0) {throw new ImageEngineError(500, 'Image blob has an invalid size');}

    let target: URL;
    try {target = new URL(location, this.origin);}
    catch {throw new ImageEngineError(502, 'Registry returned an invalid blob upload location');}
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new ImageEngineError(502, 'Registry blob upload location must use HTTP or HTTPS');
    }
    target.searchParams.set('digest', normalizedDigest);
    const uploaded = await this.requestStream(target, repository, path, size, signal, scope);
    if (uploaded.status !== 201 && uploaded.status !== 202) {
      throw await this.responseError(uploaded, 'blob upload');
    }
    const returnedDigest = uploaded.headers.get('docker-content-digest');
    await uploaded.body?.cancel();
    if (returnedDigest && normalizeDigest(returnedDigest, 'registry blob digest') !== normalizedDigest) {
      throw new ImageEngineError(502, 'Registry stored a blob with a mismatched content digest');
    }
    return false;
  }

  async pushManifest(repository: string, reference: string, mediaType: string, expectedDigest: string, bytes: Buffer, signal?: AbortSignal): Promise<void> {
    const path = '/v2/' + encodeRepositoryPath(repository) + '/manifests/' + encodeURIComponent(reference);
    const response = await this.request(path, repository, {
      method: 'PUT',
      headers: {
        Accept: IMAGE_MANIFEST_ACCEPT,
        'Content-Type': mediaType,
        'Content-Length': String(bytes.byteLength),
      },
      body: Uint8Array.from(bytes),
    }, signal, 'repository:' + repository + ':pull,push');
    if (response.status !== 201) {throw await this.responseError(response, 'manifest upload');}
    const returnedDigest = response.headers.get('docker-content-digest');
    await response.body?.cancel();
    const [algorithm] = normalizeDigest(expectedDigest).split(':');
    const actualDigest = digestBytes(algorithm!, bytes);
    if (actualDigest !== normalizeDigest(expectedDigest)) {
      throw new ImageEngineError(500, 'Stored image manifest did not match its recorded digest');
    }
    if (returnedDigest && normalizeDigest(returnedDigest, 'registry manifest digest') !== actualDigest) {
      throw new ImageEngineError(502, 'Registry stored a manifest with a mismatched content digest');
    }
  }

  async listTags(repository: string, signal?: AbortSignal): Promise<readonly string[]> {
    const base = this.origin + '/v2/' + encodeRepositoryPath(repository) + '/tags/list';
    let nextUrl: URL | null = new URL(base);
    nextUrl.searchParams.set('n', '100');
    const visited = new Set<string>();
    const tags = new Set<string>();

    while (nextUrl) {
      const current = nextUrl;
      const currentKey = current.toString();
      if (visited.has(currentKey) || visited.size >= 10_000) {
        throw new ImageEngineError(502, 'Registry tag pagination did not make progress');
      }
      visited.add(currentKey);

      const response = await this.request(current.pathname + current.search, repository, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      }, signal);
      if (!response.ok) {
        throw await this.responseError(response, 'tag listing request');
      }

      let body: unknown;
      try {
        body = JSON.parse((await readResponseLimited(response, MAX_MANIFEST_BYTES)).toString('utf8')) as unknown;
      } catch (error) {
        if (error instanceof ImageEngineError) {
          throw error;
        }
        throw new ImageEngineError(502, 'Registry returned invalid JSON for its tag list: ' + errorMessage(error));
      }
      const pageTags = readArrayProperty(body, 'tags');
      for (const tag of pageTags) {
        if (typeof tag === 'string' && tag.length > 0) {
          tags.add(tag);
        }
      }

      nextUrl = this.nextPage(response.headers.get('link'), current, repository);
    }

    return [...tags].sort();
  }

  private async request(
    path: string,
    repository: string,
    init: RequestInit,
    signal?: AbortSignal,
    requestedScope?: string,
    offlineAccess = false,
  ): Promise<Response> {
    const url = new URL(path, this.origin);
    const headers = new Headers(init.headers);
    headers.set('User-Agent', this.userAgent);
    let authorization = this.directAuthorization();
    if (authorization) {
      headers.set('Authorization', authorization);
    }

    const requestInit: RequestInit = { ...init, headers, redirect: 'follow' };
    if (signal) {
      requestInit.signal = signal;
    }

    let response: Response;
    try {
      response = await fetch(url, requestInit);
    } catch (error) {
      throw new ImageEngineError(502, requestFailure(url, init.method, error), { cause: error });
    }

    if (response.status !== 401) {
      return response;
    }

    const challenge = parseAuthChallenge(response.headers.get('www-authenticate'));
    await response.body?.cancel();
    if (!challenge) {
      return response;
    }

    if (challenge.scheme.toLowerCase() === 'bearer') {
      const token = await this.requestBearerToken(challenge.parameters, repository, signal, requestedScope, offlineAccess);
      if (offlineAccess) {this.refreshedIdentityToken = token.identityToken;}
      authorization = 'Bearer ' + token.accessToken;
    } else if (challenge.scheme.toLowerCase() === 'basic' && this.auth?.username !== undefined) {
      authorization = 'Basic ' + Buffer.from(this.auth.username + ':' + (this.auth.password ?? ''), 'utf8').toString('base64');
    } else {
      return response;
    }

    const retryHeaders = new Headers(init.headers);
    retryHeaders.set('User-Agent', this.userAgent);
    retryHeaders.set('Authorization', authorization);
    const retryInit: RequestInit = { ...init, headers: retryHeaders, redirect: 'follow' };
    if (signal) {
      retryInit.signal = signal;
    }
    try {
      return await fetch(url, retryInit);
    } catch (error) {
      throw new ImageEngineError(502, requestFailure(url, init.method, error), { cause: error });
    }
  }

  private async requestStream(
    url: URL,
    repository: string,
    path: string,
    size: number,
    signal: AbortSignal | undefined,
    scope: string,
  ): Promise<Response> {
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'User-Agent': this.userAgent,
    });
    const sameOrigin = url.origin === this.origin;
    let authorization = sameOrigin ? this.directAuthorization() : undefined;
    if (authorization) {headers.set('Authorization', authorization);}
    const makeBody = (): ReadableStream<Uint8Array> => Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    const init = (): RequestInit & Readonly<{ duplex: 'half' }> => ({
      method: 'PUT',
      headers,
      body: makeBody(),
      duplex: 'half',
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    });
    let response: Response;
    try {response = await fetch(url, init());}
    catch (error) {throw new ImageEngineError(502, 'Registry blob upload request failed: ' + errorMessage(error), { cause: error });}
    if (response.status !== 401 || !sameOrigin) {return response;}

    const challenge = parseAuthChallenge(response.headers.get('www-authenticate'));
    await response.body?.cancel();
    if (!challenge) {return response;}
    if (challenge.scheme.toLowerCase() === 'bearer') {
      authorization = 'Bearer ' + await this.bearerToken(challenge.parameters, repository, signal, scope);
    } else if (challenge.scheme.toLowerCase() === 'basic' && this.auth?.username !== undefined) {
      authorization = 'Basic ' + Buffer.from(this.auth.username + ':' + (this.auth.password ?? ''), 'utf8').toString('base64');
    } else {
      return response;
    }
    headers.set('Authorization', authorization);
    try {return await fetch(url, init());}
    catch (error) {throw new ImageEngineError(502, 'Authenticated registry blob upload failed: ' + errorMessage(error), { cause: error });}
  }

  private directAuthorization(): string | undefined {
    if (this.auth?.registryToken) {
      return 'Bearer ' + this.auth.registryToken;
    }
    return undefined;
  }

  private async bearerToken(
    challenge: Readonly<Record<string, string>>,
    repository: string,
    signal?: AbortSignal,
    requestedScope?: string,
  ): Promise<string> {
    return (await this.requestBearerToken(challenge, repository, signal, requestedScope, false)).accessToken;
  }

  private async requestBearerToken(
    challenge: Readonly<Record<string, string>>,
    repository: string,
    signal?: AbortSignal,
    requestedScope?: string,
    offlineAccess = false,
  ): Promise<Readonly<{ accessToken: string; identityToken: string | undefined }>> {
    const realm = challenge.realm;
    if (!realm) {
      throw new ImageEngineError(502, 'Registry Bearer challenge did not include a token realm');
    }

    let tokenUrl: URL;
    try {
      tokenUrl = new URL(realm);
    } catch {
      throw new ImageEngineError(502, 'Registry Bearer challenge included an invalid token realm');
    }
    if (tokenUrl.protocol !== 'https:' && tokenUrl.protocol !== 'http:') {
      throw new ImageEngineError(502, 'Registry token realm must use HTTP or HTTPS');
    }

    const service = challenge.service;
    const scope = challenge.scope || requestedScope || (repository ? 'repository:' + repository + ':pull' : '');
    if (service) {tokenUrl.searchParams.set('service', service);}
    if (scope) {tokenUrl.searchParams.set('scope', scope);}
    if (offlineAccess) {
      tokenUrl.searchParams.set('offline_token', 'true');
      tokenUrl.searchParams.set('client_id', 'docker');
    }
    if (this.auth?.identityToken) {
      tokenUrl.searchParams.set('grant_type', 'refresh_token');
      tokenUrl.searchParams.set('refresh_token', this.auth.identityToken);
      tokenUrl.searchParams.set('client_id', 'docker');
    }
    const cacheKey = [tokenUrl.origin, service ?? '', scope, this.auth?.username ?? '', this.auth?.identityToken ?? ''].join('\u0000');
    const cached = offlineAccess ? undefined : this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 5_000) {
      return { accessToken: cached.token, identityToken: this.auth?.identityToken };
    }

    const headers = new Headers({ Accept: 'application/json', 'User-Agent': this.userAgent });
    if (!this.auth?.identityToken && this.auth?.username !== undefined) {
      headers.set('Authorization', 'Basic ' + Buffer.from(this.auth.username + ':' + (this.auth.password ?? ''), 'utf8').toString('base64'));
    }
    const requestInit: RequestInit = { headers, redirect: 'follow' };
    if (signal) {
      requestInit.signal = signal;
    }

    let response: Response;
    try {
      response = await fetch(tokenUrl, requestInit);
    } catch (error) {
      throw new ImageEngineError(502, 'Registry token request failed: ' + errorMessage(error), { cause: error });
    }
    if (!response.ok) {
      throw await this.responseError(response, 'token request');
    }

    let body: unknown;
    try {
      body = JSON.parse((await readResponseLimited(response, MAX_ERROR_BYTES)).toString('utf8')) as unknown;
    } catch (error) {
      if (error instanceof ImageEngineError) {
        throw error;
      }
      throw new ImageEngineError(502, 'Registry returned invalid JSON for a Bearer token: ' + errorMessage(error));
    }
    const token = readStringProperty(body, 'token') ?? readStringProperty(body, 'access_token');
    if (!token) {
      throw new ImageEngineError(502, 'Registry token response did not include a token');
    }
    const expiresIn = readNumberProperty(body, 'expires_in') ?? 60;
    if (!offlineAccess) {this.tokenCache.set(cacheKey, { token, expiresAt: Date.now() + Math.max(1, expiresIn) * 1000 });}
    return {
      accessToken: token,
      identityToken: readStringProperty(body, 'refresh_token') ?? this.auth?.identityToken,
    };
  }

  private nextPage(linkHeader: string | null, current: URL, repository: string): URL | null {
    if (!linkHeader) {
      return null;
    }

    const nextLink = linkHeader.split(',').find((part) => /rel\s*=\s*"?next"?/i.test(part));
    const match = nextLink && /<([^>]+)>/.exec(nextLink);
    if (!match?.[1]) {
      return null;
    }

    const next = new URL(match[1], current);
    const expectedPath = '/v2/' + encodeRepositoryPath(repository) + '/tags/list';
    if (next.origin !== this.origin || next.pathname !== expectedPath) {
      throw new ImageEngineError(502, 'Registry returned a tag pagination link outside the requested repository');
    }
    return next;
  }

  private async responseError(response: Response, operation: string): Promise<RegistryRequestError> {
    let detail = response.statusText;
    try {
      const bytes = await readResponseLimited(response, MAX_ERROR_BYTES);
      const body = JSON.parse(bytes.toString('utf8')) as unknown;
      const errors = readArrayProperty(body, 'errors');
      const firstError = errors[0];
      const registryMessage = readStringProperty(firstError, 'message') ?? readStringProperty(body, 'message');
      if (registryMessage) {
        detail = registryMessage;
      }
    } catch {
      // Use the HTTP status text when the registry error body is not JSON.
    }
    return new RegistryRequestError(response.status, 'Registry ' + operation + ' failed with HTTP ' + response.status + (detail ? ': ' + detail : ''), detail);
  }
}

export function encodeRepositoryPath(repository: string): string {
  return repository.split('/').map(encodeURIComponent).join('/');
}

export function digestBytes(algorithm: string, bytes: Uint8Array): string {
  return algorithm.toLowerCase() + ':' + createHash(algorithm).update(bytes).digest('hex');
}

async function readResponseLimited(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk = Buffer.from(result.value);
      size += chunk.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ImageEngineError(502, 'Registry response exceeded the configured size limit');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function parseAuthChallenge(value: string | null): Readonly<{ scheme: string; parameters: Readonly<Record<string, string>> }> | undefined {
  if (!value) {
    return undefined;
  }
  const match = /^\s*([A-Za-z]+)\s+(.*)$/.exec(value);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  const parameters: Record<string, string> = {};
  const expression = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|([^,\s]+))/g;
  for (const parameter of match[2].matchAll(expression)) {
    const key = parameter[1]?.toLowerCase();
    if (key) {
      parameters[key] = (parameter[2] ?? parameter[3] ?? '').replace(/\\(.)/g, '$1');
    }
  }
  return { scheme: match[1], parameters };
}

function isDigestReference(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_+.-]*:[A-Fa-f0-9]+$/.test(value);
}

function readStringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return typeof property === 'string' ? property : undefined;
}

function readArrayProperty(value: unknown, key: string): readonly unknown[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [];
  }
  const property = (value as Record<string, unknown>)[key];
  return Array.isArray(property) ? property : [];
}

function readNumberProperty(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const property = (value as Record<string, unknown>)[key];
  return typeof property === 'number' && Number.isFinite(property) ? property : undefined;
}

/** Names the address and the cause, which fetch hides behind "fetch failed". */
function requestFailure(url: URL, method: string | undefined, error: unknown): string {
  const name = (method ?? 'GET').toLowerCase();
  return name[0]!.toUpperCase() + name.slice(1) + ' "' + url.origin + url.pathname + '": ' + errorMessage(error);
}

function errorMessage(error: unknown): string {
  let cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof AggregateError && cause.errors[0] instanceof Error) {cause = cause.errors[0];}
  if (cause instanceof Error && cause.message) {
    const { code, address, port, hostname } = cause as NodeJS.ErrnoException & { address?: string; port?: number; hostname?: string };
    if (code === 'ECONNREFUSED' && address) {
      return 'dial tcp ' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port + ': connect: connection refused';
    }
    if (code === 'ENOTFOUND' && hostname) {return 'dial tcp: lookup ' + hostname + ': no such host';}
    return cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}
