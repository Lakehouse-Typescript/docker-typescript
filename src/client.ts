import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  assertSupportedApiVersion,
  ENGINE_API_VERSION,
} from './engine/api-version.js';
import { DockerApiError } from './error-definitions.js';


export interface DockerClientOptions {
  /** Docker Engine endpoint, such as a Unix socket or HTTP URL. */
  readonly host?: string;
  /** Engine API version used for versioned requests. */
  readonly apiVersion?: string;
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Maximum response body size in bytes. */
  readonly maxResponseBytes?: number;
}

export interface DockerVersion {
  readonly ApiVersion: string;
  readonly MinAPIVersion?: string;
  readonly Version?: string;
  readonly [field: string]: unknown;
}

export type DockerInfo = Readonly<Record<string, unknown>>;

export interface DockerContainerSummary {
  readonly Id: string;
  readonly Names?: readonly string[];
  readonly Image?: string;
  readonly ImageID?: string;
  readonly State?: string;
  readonly Status?: string;
  readonly Created?: number;
  readonly Labels?: Readonly<Record<string, string>>;
}

export interface DockerContainerInspect {
  readonly Id: string;
  readonly Name?: string;
  readonly Created?: string;
  readonly State?: Readonly<Record<string, unknown>>;
  readonly Config?: Readonly<Record<string, unknown>>;
  readonly NetworkSettings?: Readonly<Record<string, unknown>>;
  readonly Mounts?: readonly Readonly<Record<string, unknown>>[];
}

export interface DockerContainerCreateOptions {
  readonly Image: string;
  readonly Cmd?: readonly string[];
  readonly Entrypoint?: readonly string[];
  readonly Env?: readonly string[];
  readonly Labels?: Readonly<Record<string, string>>;
  readonly Tty?: boolean;
  readonly OpenStdin?: boolean;
  readonly User?: string;
  readonly WorkingDir?: string;
  readonly HostConfig?: Readonly<Record<string, unknown>>;
  readonly NetworkingConfig?: Readonly<Record<string, unknown>>;
  readonly ExposedPorts?: Readonly<Record<string, Readonly<Record<string, never>>>>;
}

export interface DockerContainerListOptions {
  readonly all?: boolean;
  readonly limit?: number;
  readonly size?: boolean;
  readonly filters?: Readonly<Record<string, readonly string[]>>;
}

export interface DockerContainerLogsOptions {
  readonly stdout?: boolean;
  readonly stderr?: boolean;
  readonly timestamps?: boolean;
  readonly since?: number;
  readonly until?: number;
  readonly tail?: number | 'all';
}

export interface DockerContainerStopOptions {
  readonly timeoutSeconds?: number;
  readonly signal?: string;
}

export interface DockerContainerRemoveOptions {
  readonly force?: boolean;
  readonly removeVolumes?: boolean;
  readonly removeLinks?: boolean;
}

export interface DockerContainerExecOptions {
  readonly Cmd: readonly string[];
  readonly AttachStdin?: boolean;
  readonly AttachStdout?: boolean;
  readonly AttachStderr?: boolean;
  readonly Tty?: boolean;
  readonly Env?: readonly string[];
  readonly WorkingDir?: string;
  readonly User?: string;
}

export interface DockerContainerWaitResponse {
  readonly StatusCode: number;
  readonly Error?: Readonly<{ Message?: string; Errno?: number }>;
}

export interface DockerExecInspection {
  readonly ID: string;
  readonly Running?: boolean;
  readonly ExitCode?: number | null;
  readonly ProcessConfig?: Readonly<Record<string, unknown>>;
}

export interface DockerExecOutput {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export { DockerApiError } from './error-definitions.js';

type Endpoint =
  | Readonly<{ kind: 'unix'; socketPath: string }>
  | Readonly<{ kind: 'http'; protocol: 'http:' | 'https:'; hostname: string; port?: number }>;

type Request = (
  method: string,
  path: string,
  body?: unknown,
  options?: Readonly<{ versioned?: boolean; allowNotModified?: boolean }>,
) => Promise<Buffer>;

export class DockerClient {
  readonly apiVersion: string;
  readonly containers: DockerContainersClient;
  readonly #endpoint: Endpoint;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  constructor(options: DockerClientOptions = {}) {
    this.#endpoint = parseEndpoint(options.host ?? 'unix:///var/run/docker.sock');
    this.apiVersion = assertSupportedApiVersion(options.apiVersion ?? ENGINE_API_VERSION);
    this.#timeoutMs = positiveInteger(options.timeoutMs ?? 30_000, 'timeoutMs');
    this.#maxResponseBytes = positiveInteger(
      options.maxResponseBytes ?? 64 * 1024 * 1024,
      'maxResponseBytes',
    );
    const request: Request = (method, path, body, requestOptions) =>
      this.#request(method, path, body, requestOptions);
    this.containers = new DockerContainersClient(request);
  }

  version(): Promise<DockerVersion> {
    return this.#requestJson<DockerVersion>('GET', '/version', undefined, {
      versioned: false,
    });
  }

  info(): Promise<DockerInfo> {
    return this.#requestJson<DockerInfo>('GET', '/info');
  }

  async #requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: Readonly<{ versioned?: boolean; allowNotModified?: boolean }>,
  ): Promise<T> {
    const bytes = await this.#request(method, path, body, options);
    if (bytes.length === 0) return undefined as T;
    try {
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      throw new Error(`Docker Engine returned invalid JSON for ${method} ${path}`, {
        cause: error,
      });
    }
  }

  #request(
    method: string,
    path: string,
    body?: unknown,
    options: Readonly<{ versioned?: boolean; allowNotModified?: boolean }> = {},
  ): Promise<Buffer> {
    const requestPath = `${options.versioned === false ? '' : `/v${this.apiVersion}`}${path}`;
    const encodedBody = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = {};
    if (encodedBody !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(encodedBody.byteLength);
    }
    const requestOptions: RequestOptions = this.#endpoint.kind === 'unix'
      ? { socketPath: this.#endpoint.socketPath, path: requestPath, method, headers }
      : {
        protocol: this.#endpoint.protocol,
        hostname: this.#endpoint.hostname,
        ...(this.#endpoint.port === undefined ? {} : { port: this.#endpoint.port }),
        path: requestPath,
        method,
        headers,
      };

    return new Promise((resolve, reject) => {
      const handleResponse = (response: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          responseBytes += bytes.byteLength;
          if (responseBytes > this.#maxResponseBytes) {
            response.destroy(new Error('Docker Engine response exceeds maxResponseBytes'));
            return;
          }
          chunks.push(bytes);
        });
        response.once('error', reject);
        response.once('end', () => {
          const content = Buffer.concat(chunks, responseBytes);
          const statusCode = response.statusCode ?? 502;
          if ((statusCode >= 200 && statusCode < 300) ||
            (statusCode === 304 && options.allowNotModified === true)) {
            resolve(content);
            return;
          }
          const parsed = parseJson(content);
          const message = isRecord(parsed) && typeof parsed.message === 'string'
            ? parsed.message
            : content.toString('utf8') || `Docker Engine request failed with status ${statusCode}`;
          reject(new DockerApiError(statusCode, message, parsed ?? content.toString('utf8')));
        });
      };
      const request = this.#endpoint.kind === 'http' && this.#endpoint.protocol === 'https:'
        ? httpsRequest(requestOptions, handleResponse)
        : httpRequest(requestOptions, handleResponse);
      request.setTimeout(this.#timeoutMs, () => {
        request.destroy(new Error(`Docker Engine request timed out after ${this.#timeoutMs} ms`));
      });
      request.once('error', reject);
      request.end(encodedBody);
    });
  }
}

export class DockerContainersClient {
  readonly #request: Request;

  constructor(request: Request) {
    this.#request = request;
  }

  async list(options: DockerContainerListOptions = {}): Promise<readonly DockerContainerSummary[]> {
    const query = new URLSearchParams();
    if (options.all !== undefined) query.set('all', String(options.all));
    if (options.limit !== undefined) query.set('limit', String(nonNegativeInteger(options.limit, 'limit')));
    if (options.size !== undefined) query.set('size', String(options.size));
    if (options.filters !== undefined) query.set('filters', JSON.stringify(options.filters));
    const suffix = query.size === 0 ? '' : `?${query}`;
    return await this.#requestJson('GET', `/containers/json${suffix}`) as readonly DockerContainerSummary[];
  }

  async create(
    options: DockerContainerCreateOptions,
    name?: string,
  ): Promise<DockerContainer> {
    if (options.Image.trim().length === 0) throw new TypeError('Container Image must not be empty');
    const suffix = name === undefined ? '' : `?${new URLSearchParams({ name })}`;
    const result = await this.#requestJson<{ readonly Id: string }>(
      'POST',
      `/containers/create${suffix}`,
      options,
    );
    if (!result?.Id) throw new TypeError('Docker Engine did not return a container ID');
    return new DockerContainer(this.#request, result.Id);
  }

  get(id: string): DockerContainer {
    assertIdentifier(id, 'container ID');
    return new DockerContainer(this.#request, id);
  }

  async #requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const bytes = await this.#request(method, path, body);
    if (bytes.length === 0) return undefined as T;
    try {
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      throw new Error(`Docker Engine returned invalid JSON for ${method} ${path}`, {
        cause: error,
      });
    }
  }
}

export class DockerContainer {
  readonly id: string;
  readonly #request: Request;

  constructor(request: Request, id: string) {
    assertIdentifier(id, 'container ID');
    this.#request = request;
    this.id = id;
  }

  async start(): Promise<void> {
    await this.#request('POST', `/containers/${encodeURIComponent(this.id)}/start`, undefined, {
      allowNotModified: true,
    });
  }

  inspect(options: Readonly<{ size?: boolean }> = {}): Promise<DockerContainerInspect> {
    const suffix = options.size === undefined ? '' : `?size=${String(options.size)}`;
    return this.#requestJson('GET', `/containers/${encodeURIComponent(this.id)}/json${suffix}`);
  }

  async logs(options: DockerContainerLogsOptions = {}): Promise<Buffer> {
    const query = new URLSearchParams({
      stdout: String(options.stdout ?? true),
      stderr: String(options.stderr ?? true),
    });
    if (options.timestamps !== undefined) query.set('timestamps', String(options.timestamps));
    if (options.since !== undefined) query.set('since', String(options.since));
    if (options.until !== undefined) query.set('until', String(options.until));
    if (options.tail !== undefined) query.set('tail', String(options.tail));
    return this.#request('GET', `/containers/${encodeURIComponent(this.id)}/logs?${query}`);
  }

  async wait(condition: 'not-running' | 'next-exit' | 'removed' = 'not-running'): Promise<DockerContainerWaitResponse> {
    return this.#requestJson(
      'POST',
      `/containers/${encodeURIComponent(this.id)}/wait?${new URLSearchParams({ condition })}`,
    );
  }

  async stop(options: DockerContainerStopOptions = {}): Promise<void> {
    const query = new URLSearchParams();
    if (options.timeoutSeconds !== undefined) {
      if (!Number.isSafeInteger(options.timeoutSeconds) || options.timeoutSeconds < 0) {
        throw new TypeError('timeoutSeconds must be a non-negative safe integer');
      }
      query.set('t', String(options.timeoutSeconds));
    }
    if (options.signal !== undefined) query.set('signal', options.signal);
    await this.#request(
      'POST',
      `/containers/${encodeURIComponent(this.id)}/stop${query.size === 0 ? '' : `?${query}`}`,
      undefined,
      { allowNotModified: true },
    );
  }

  async remove(options: DockerContainerRemoveOptions = {}): Promise<void> {
    const query = new URLSearchParams();
    if (options.force !== undefined) query.set('force', String(options.force));
    if (options.removeVolumes !== undefined) query.set('v', String(options.removeVolumes));
    if (options.removeLinks !== undefined) query.set('link', String(options.removeLinks));
    await this.#request(
      'DELETE',
      `/containers/${encodeURIComponent(this.id)}${query.size === 0 ? '' : `?${query}`}`,
    );
  }

  async exec(options: DockerContainerExecOptions): Promise<DockerExec> {
    if (options.Cmd.length === 0 || options.Cmd.some((part) => part.length === 0)) {
      throw new TypeError('Container exec Cmd must contain non-empty command arguments');
    }
    const result = await this.#requestJson<{ readonly Id: string }>(
      'POST',
      `/containers/${encodeURIComponent(this.id)}/exec`,
      options,
    );
    if (!result?.Id) throw new TypeError('Docker Engine did not return an exec ID');
    return new DockerExec(this.#request, result.Id, options.Tty === true);
  }

  async #requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const bytes = await this.#request(method, path, body);
    if (bytes.length === 0) return undefined as T;
    try {
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      throw new Error(`Docker Engine returned invalid JSON for ${method} ${path}`, {
        cause: error,
      });
    }
  }
}

export class DockerExec {
  readonly id: string;
  readonly #request: Request;
  readonly #tty: boolean;

  constructor(request: Request, id: string, tty: boolean) {
    assertIdentifier(id, 'exec ID');
    this.#request = request;
    this.#tty = tty;
    this.id = id;
  }

  async start(): Promise<Buffer | DockerExecOutput> {
    const output = await this.#request('POST', `/exec/${encodeURIComponent(this.id)}/start`, {
      Detach: false,
      Tty: this.#tty,
    });
    return this.#tty ? output : decodeMultiplexedStream(output);
  }

  async inspect(): Promise<DockerExecInspection> {
    const bytes = await this.#request('GET', `/exec/${encodeURIComponent(this.id)}/json`);
    return parseJson(bytes) as DockerExecInspection;
  }
}

function parseEndpoint(host: string): Endpoint {
  if (host.startsWith('unix://')) {
    const socketPath = decodeURIComponent(new URL(host).pathname);
    if (!socketPath.startsWith('/')) throw new TypeError('Unix socket host must use an absolute path');
    return { kind: 'unix', socketPath };
  }
  const normalizedHost = host.startsWith('tcp://') ? `http://${host.slice('tcp://'.length)}` : host;
  const url = new URL(normalizedHost);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 || url.password.length > 0 ||
    (url.pathname !== '' && url.pathname !== '/') || url.search.length > 0 || url.hash.length > 0) {
    throw new TypeError('Docker host must be a Unix socket path or an HTTP(S) endpoint');
  }
  const port = url.port.length === 0 ? undefined : Number(url.port);
  return {
    kind: 'http',
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/gu, ''),
    ...(port === undefined ? {} : { port }),
  };
}

function decodeMultiplexedStream(bytes: Buffer): DockerExecOutput {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) throw new TypeError('Docker exec stream has a truncated frame header');
    const stream = bytes[offset]!;
    if ((stream !== 1 && stream !== 2) || bytes[offset + 1] !== 0 ||
      bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) {
      throw new TypeError('Docker exec stream has an invalid frame header');
    }
    const length = bytes.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) throw new TypeError('Docker exec stream has a truncated frame payload');
    (stream === 1 ? stdout : stderr).push(bytes.subarray(start, end));
    offset = end;
  }
  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

function parseJson(bytes: Buffer): unknown {
  if (bytes.length === 0) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertIdentifier(value: string, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}
