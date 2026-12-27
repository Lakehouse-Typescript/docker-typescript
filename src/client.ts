import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import {
  assertSupportedApiVersion,
  compareApiVersions,
  ENGINE_API_VERSION,
} from './engine/api-version.js';
import { DockerApiError } from './error-definitions.js';


/** PEM-encoded material for an endpoint that uses TLS. */
export interface DockerClientTlsOptions {
  /** Certificate authority that signed the Engine certificate. */
  readonly ca?: string | Buffer;
  /** Client certificate, for an Engine that requires mutual TLS. */
  readonly cert?: string | Buffer;
  /** Private key of the client certificate. */
  readonly key?: string | Buffer;
}

export interface DockerClientOptions {
  /** Docker Engine endpoint, such as a Unix socket or HTTP URL. */
  readonly host?: string;
  /** TLS material. A `tcp://` host uses HTTPS when this is set. */
  readonly tls?: DockerClientTlsOptions;
  /** Engine API version used for versioned requests. */
  readonly apiVersion?: string;
  /**
   * Time in milliseconds that a request can stay idle. `wait()` and `exec.start()` last as long as
   * the container process, so for them it limits only the time to connect.
   * The total including a stop grace period must fit in 1–2147483647 ms.
   */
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

/** Options for a request that lasts as long as a container process. */
export interface DockerLongRequestOptions {
  /** Cancels the request. The container process keeps running. */
  readonly signal?: AbortSignal;
}

export interface DockerContainerStopOptions {
  /** Grace period before the Engine kills the container. The request timeout is extended by this time. */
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
  /** Return standard output from `start()`. Defaults to true. */
  readonly AttachStdout?: boolean;
  /** Return standard error from `start()`. Defaults to true. */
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

type RequestSettings = Readonly<{
  versioned?: boolean;
  allowNotModified?: boolean;
  /** Extra idle time, or 'unlimited' when only the connection attempt has a limit. */
  extraIdleMs?: number | 'unlimited';
  signal?: AbortSignal | undefined;
  onContentType?: (contentType: string, apiVersion?: string) => void;
}>;

type Request = (
  method: string,
  path: string,
  body?: unknown,
  options?: RequestSettings,
) => Promise<Buffer>;

const DEFAULT_STOP_TIMEOUT_SECONDS = 10;
const RAW_STREAM_TYPE = 'application/vnd.docker.raw-stream';
const MULTIPLEXED_STREAM_TYPE = 'application/vnd.docker.multiplexed-stream';

export class DockerClient {
  readonly apiVersion: string;
  readonly containers: DockerContainersClient;
  readonly #request: Request;
  readonly #endpoint: Endpoint;
  readonly #tls: DockerClientTlsOptions | undefined;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  constructor(options: DockerClientOptions = {}) {
    this.#endpoint = parseEndpoint(options.host ?? 'unix:///var/run/docker.sock', options.tls !== undefined);
    this.#tls = options.tls;
    this.apiVersion = assertSupportedApiVersion(options.apiVersion ?? ENGINE_API_VERSION);
    this.#timeoutMs = requestTimeout(options.timeoutMs ?? 30_000);
    this.#maxResponseBytes = positiveInteger(
      options.maxResponseBytes ?? 64 * 1024 * 1024,
      'maxResponseBytes',
    );
    this.#request = this.#send.bind(this);
    this.containers = new DockerContainersClient(this.#request);
  }

  version(): Promise<DockerVersion> {
    return requestJson(this.#request, 'GET', '/version',
      (value) => isRecord(value) && typeof value.ApiVersion === 'string' && value.ApiVersion.trim().length > 0,
      undefined, { versioned: false });
  }

  info(): Promise<DockerInfo> {
    return requestJson(this.#request, 'GET', '/info', isRecord);
  }

  #send(
    method: string,
    path: string,
    body?: unknown,
    options: RequestSettings = {},
  ): Promise<Buffer> {
    const idleMs = requestTimeout(this.#timeoutMs + (typeof options.extraIdleMs === 'number' ? options.extraIdleMs : 0));
    const requestPath = `${options.versioned === false ? '' : `/v${this.apiVersion}`}${path}`;
    const encodedBody = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = {};
    if (encodedBody !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(encodedBody.byteLength);
    }
    const requestOptions: HttpsRequestOptions = this.#endpoint.kind === 'unix'
      ? { socketPath: this.#endpoint.socketPath, path: requestPath, method, headers }
      : {
        ...(this.#tls?.ca === undefined ? {} : { ca: this.#tls.ca }),
        ...(this.#tls?.cert === undefined ? {} : { cert: this.#tls.cert }),
        ...(this.#tls?.key === undefined ? {} : { key: this.#tls.key }),
        protocol: this.#endpoint.protocol,
        hostname: this.#endpoint.hostname,
        ...(this.#endpoint.port === undefined ? {} : { port: this.#endpoint.port }),
        path: requestPath,
        method,
        headers,
      };

    if (options.signal !== undefined) requestOptions.signal = options.signal;

    return new Promise((resolve, reject) => {
      const handleResponse = (response: IncomingMessage): void => {
        const statusCode = response.statusCode ?? 502;
        const tooLarge = (): void => {
          reject(new Error('Docker Engine response exceeds maxResponseBytes'));
          response.destroy();
        };
        response.on('error', reject);
        // A 304 can advertise the length of the representation without sending a body.
        if (statusCode !== 304 && statusCode !== 204 && Number(response.headers['content-length']) > this.#maxResponseBytes) {
          tooLarge();
          return;
        }
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          responseBytes += bytes.byteLength;
          if (responseBytes > this.#maxResponseBytes) {
            tooLarge();
            return;
          }
          chunks.push(bytes);
        });
        response.once('end', () => {
          const content = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, responseBytes);
          if ((statusCode >= 200 && statusCode < 300) ||
            (statusCode === 304 && options.allowNotModified === true)) {
            options.onContentType?.(response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '', this.apiVersion);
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
      const unlimited = options.extraIdleMs === 'unlimited';
      const connectTimer = unlimited ? setTimeout(() => {
        request.destroy(new Error(`Docker Engine connection timed out after ${idleMs} ms`));
      }, idleMs) : undefined;
      if (unlimited) {
        request.once('socket', (socket) => {
          if (!socket.connecting) clearTimeout(connectTimer);
          else socket.once(requestOptions.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
        });
        request.once('close', () => clearTimeout(connectTimer));
      } else {
        request.setTimeout(idleMs, () => {
          request.destroy(new Error(`Docker Engine request timed out after ${idleMs} ms`));
        });
      }
      request.on('error', reject);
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
    return requestJson(this.#request, 'GET', `/containers/json${suffix}`,
      (value) => Array.isArray(value) && value.every(hasId));
  }

  async create(
    options: DockerContainerCreateOptions,
    name?: string,
  ): Promise<DockerContainer> {
    if (options.Image.trim().length === 0) throw new TypeError('Container Image must not be empty');
    const suffix = name === undefined ? '' : `?${new URLSearchParams({ name })}`;
    const result = await requestJson<{ readonly Id: string }>(this.#request,
      'POST',
      `/containers/create${suffix}`,
      hasId,
      options,
    );
    return new DockerContainer(this.#request, result.Id);
  }

  get(id: string): DockerContainer {
    assertIdentifier(id, 'container ID');
    return new DockerContainer(this.#request, id);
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
    return requestJson(this.#request, 'GET', `/containers/${encodeURIComponent(this.id)}/json${suffix}`, hasId);
  }

  /** Returns the selected log output in the order in which the container wrote it. */
  async logs(options: DockerContainerLogsOptions = {}): Promise<Buffer> {
    const query = new URLSearchParams({
      stdout: String(options.stdout ?? true),
      stderr: String(options.stderr ?? true),
    });
    if (options.timestamps !== undefined) query.set('timestamps', String(options.timestamps));
    if (options.since !== undefined) query.set('since', String(options.since));
    if (options.until !== undefined) query.set('until', String(options.until));
    if (options.tail !== undefined) query.set('tail', String(options.tail));
    let multiplexed = false;
    let inspectRaw = false;
    const output = await this.#request('GET', `/containers/${encodeURIComponent(this.id)}/logs?${query}`, undefined, {
      onContentType: (type, apiVersion) => {
        multiplexed = type === MULTIPLEXED_STREAM_TYPE;
        // Before API 1.42, raw streams can also carry framed output. Custom requests may omit the version.
        inspectRaw = type === RAW_STREAM_TYPE && (apiVersion === undefined || compareApiVersions(apiVersion, '1.42') < 0);
      },
    });
    if (multiplexed || (inspectRaw && output.length > 0 && (await this.inspect()).Config?.Tty === false)) {
      return decodeMultiplexedStream(output, 'combined').stdout;
    }
    return output;
  }

  async wait(
    condition: 'not-running' | 'next-exit' | 'removed' = 'not-running',
    options: DockerLongRequestOptions = {},
  ): Promise<DockerContainerWaitResponse> {
    return requestJson(this.#request,
      'POST',
      `/containers/${encodeURIComponent(this.id)}/wait?${new URLSearchParams({ condition })}`,
      (value) => isRecord(value) && Number.isSafeInteger(value.StatusCode),
      undefined,
      { extraIdleMs: 'unlimited', signal: options.signal },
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
      {
        allowNotModified: true,
        extraIdleMs: (options.timeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS) * 1_000,
      },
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
    if (!options.Cmd[0]) throw new TypeError('Container exec Cmd must start with a command');
    const result = await requestJson<{ readonly Id: string }>(this.#request,
      'POST',
      `/containers/${encodeURIComponent(this.id)}/exec`,
      hasId,
      { AttachStdout: true, AttachStderr: true, ...options },
    );
    return new DockerExec(this.#request, result.Id, options.Tty === true);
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

  /** Runs the command and returns its output once it exits. */
  async start(options: DockerLongRequestOptions = {}): Promise<Buffer | DockerExecOutput> {
    const output = await this.#request('POST', `/exec/${encodeURIComponent(this.id)}/start`, {
      Detach: false,
      Tty: this.#tty,
    }, { extraIdleMs: 'unlimited', signal: options.signal });
    return this.#tty ? output : decodeMultiplexedStream(output);
  }

  /** Runs once and inspects the exit status. TTY output is combined in stdout. */
  async run(options: DockerLongRequestOptions = {}): Promise<DockerExecOutput & { exitCode: number | null }> {
    const output = await this.start(options);
    const inspection = await this.inspect(options);
    const streams = Buffer.isBuffer(output) ? { stdout: output, stderr: Buffer.alloc(0) } : output;
    return { ...streams, exitCode: inspection.Running ? null : inspection.ExitCode ?? null };
  }

  inspect(options: DockerLongRequestOptions = {}): Promise<DockerExecInspection> {
    return requestJson(this.#request, 'GET', `/exec/${encodeURIComponent(this.id)}/json`,
      (value) => isRecord(value) && typeof value.ID === 'string' && value.ID.trim().length > 0
        && (value.Running === undefined || typeof value.Running === 'boolean')
        && (value.ExitCode == null || Number.isSafeInteger(value.ExitCode)), undefined, { signal: options.signal });
  }
}

function hasId(value: unknown): boolean {
  return isRecord(value) && typeof value.Id === 'string' && value.Id.trim().length > 0;
}

async function requestJson<T>(request: Request, method: string, path: string,
  valid: (value: unknown) => boolean, body?: unknown, options?: RequestSettings): Promise<T> {
  const bytes = await request(method, path, body, options);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (cause) {
    throw new Error(`Docker Engine returned invalid JSON for ${method} ${path}`, { cause });
  }
  if (!valid(value)) throw new TypeError(`Docker Engine returned an invalid response for ${method} ${path}`);
  return value as T;
}

function parseEndpoint(host: string, tls: boolean): Endpoint {
  if (host.startsWith('unix://')) {
    if (tls) throw new TypeError('TLS options require an HTTPS or tcp:// Docker host');
    const socketPath = decodeURIComponent(new URL(host).pathname);
    if (!socketPath.startsWith('/')) throw new TypeError('Unix socket host must use an absolute path');
    return { kind: 'unix', socketPath };
  }
  const normalizedHost = host.startsWith('tcp://') ? `${tls ? 'https' : 'http'}://${host.slice('tcp://'.length)}` : host;
  const url = new URL(normalizedHost);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 || url.password.length > 0 ||
    (url.pathname !== '' && url.pathname !== '/') || url.search.length > 0 || url.hash.length > 0) {
    throw new TypeError('Docker host must be a Unix socket path or an HTTP(S) endpoint');
  }
  if (tls && url.protocol !== 'https:') {
    throw new TypeError('TLS options require an HTTPS or tcp:// Docker host');
  }
  const port = url.port.length === 0 ? undefined : Number(url.port);
  return {
    kind: 'http',
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/gu, ''),
    ...(port === undefined ? {} : { port }),
  };
}

function decodeMultiplexedStream(bytes: Buffer, mode: 'combined' | 'separate' = 'separate'): DockerExecOutput {
  // Validate and size the outputs first so many small frames need no per-frame objects or views.
  let stdoutLength = 0;
  let stderrLength = 0;
  let offset = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) throw new TypeError('Docker stream has a truncated frame header');
    const stream = bytes[offset]!;
    if (stream > 3 || bytes[offset + 1] !== 0 ||
      bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) {
      throw new TypeError('Docker stream has an invalid frame header');
    }
    const start = offset + 8;
    const end = start + bytes.readUInt32BE(offset + 4);
    if (end > bytes.length) throw new TypeError('Docker stream has a truncated frame payload');
    // Docker routes legacy stdin frames to stdout. Stream 3 carries an error from the daemon.
    if (stream === 3) throw new Error(start === end ? 'Docker stream error' : 'Docker stream error: ' + bytes.toString('utf8', start, end));
    if (mode === 'separate' && stream === 2) stderrLength += end - start;
    else stdoutLength += end - start;
    offset = end;
  }

  const stdout = Buffer.alloc(stdoutLength);
  const stderr = Buffer.alloc(stderrLength);
  let out = 0;
  let err = 0;
  for (let header = 0; header < bytes.length;) {
    const start = header + 8;
    const end = start + bytes.readUInt32BE(header + 4);
    if (mode === 'separate' && bytes[header] === 2) err += bytes.copy(stderr, err, start, end);
    else out += bytes.copy(stdout, out, start, end);
    header = end;
  }
  return { stdout, stderr };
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

function requestTimeout(value: number): number {
  if (value > 0x7fff_ffff) {
    throw new RangeError('timeoutMs including any stop grace period must be at most 2147483647 ms');
  }
  return positiveInteger(value, 'timeoutMs');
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
