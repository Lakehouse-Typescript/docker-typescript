import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { type IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ImageEngineError } from '../images/errors.js';
import { type LogPosition } from './live-output.js';
import { encodePluginLog, type PartialLog } from './log-format.js';
import { type ContainerLogStream } from './log-writer.js';
import { type StoredContainer } from './types.js';
import { type LogConfig } from './log-config.js';
import { logTimeFromNanoseconds } from './log-time.js';

export interface LogPluginClient {
  canonicalName(reference: string): string;
  socketPathForCapability(reference: string, capability: string): string;
  loggingDirectoryForCapability(reference: string): string;
  callForCapability(reference: string, capability: string, method: string, payload: unknown): Promise<Record<string, unknown>>;
}

const execute = promisify(execFile);

export function logPluginInfo(container: StoredContainer, config: LogConfig): Record<string, unknown> {
  return {
    Config: config.options, ContainerID: container.id, ContainerName: '/' + container.name.replace(/^\//, ''),
    ContainerEntrypoint: container.path, ContainerArgs: container.args, ContainerImageID: container.imageId,
    ContainerImageName: container.imageReference, ContainerCreated: container.createdAt,
    ContainerEnv: Array.isArray(container.config.Env) ? container.config.Env : [],
    ContainerLabels: container.config.Labels ?? {}, LogPath: '', DaemonName: '',
  };
}

export class LogPluginTransport {
  private constructor(
    private readonly client: LogPluginClient, private readonly name: string,
    private readonly path: string, private readonly file: string, private readonly handle: FileHandle,
  ) {}

  static async open(client: LogPluginClient, container: StoredContainer, config: LogConfig): Promise<LogPluginTransport> {
    const name = config.driverName;
    const directory = client.loggingDirectoryForCapability(name);
    const id = randomBytes(32).toString('hex');
    const path = join(directory, id);
    const file = '/run/docker/logging/' + id;
    await execute('mkfifo', ['-m', '700', path]);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
      await client.callForCapability(name, 'logdriver', 'LogDriver.StartLogging', { File: file, Info: logPluginInfo(container, config) });
      return new LogPluginTransport(client, name, path, file, handle);
    } catch (error) {
      await handle?.close();
      await rm(path, { force: true });
      throw error;
    }
  }

  async send(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): Promise<void> {
    const message = encodePluginLog(stream, data, time, partial);
    const deadline = Date.now() + 5000;
    for (let offset = 0; offset < message.length;) {
      try {
        const { bytesWritten } = await this.handle.write(message, offset, message.length - offset);
        if (!bytesWritten) {throw new Error('Logging plugin FIFO closed');}
        offset += bytesWritten;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN' || Date.now() >= deadline) {throw error;}
        await delay(10);
      }
    }
  }

  async close(): Promise<void> {
    try {await this.client.callForCapability(this.name, 'logdriver', 'LogDriver.StopLogging', { File: this.file });}
    finally {await this.handle.close(); await rm(this.path, { force: true });}
  }
}

export async function pluginCanRead(client: LogPluginClient, name: string): Promise<boolean> {
  const response = await client.callForCapability(name, 'logdriver', 'LogDriver.Capabilities', {});
  const cap = response.Cap;
  return typeof cap === 'object' && cap !== null && (cap as Record<string, unknown>).ReadLogs === true;
}

export type PluginReadOptions = Readonly<{
  since?: number; until?: number; tail: number; follow: boolean; signal?: AbortSignal;
  /** Reads up to this entry instead of a time. */
  last?: LogPosition | undefined;
}>;
export type PluginLogChunk = Readonly<{ stream: ContainerLogStream; time: number; content: Buffer }>;

export async function* readPluginLogs(
  client: LogPluginClient, container: StoredContainer, config: LogConfig, options: PluginReadOptions,
): AsyncGenerator<PluginLogChunk> {
  if (!await pluginCanRead(client, config.driverName)) {
    throw new ImageEngineError(501, 'configured logging driver does not support reading');
  }
  const until = options.until ?? options.last?.time;
  const socketPath = client.socketPathForCapability(config.driverName, 'logdriver');
  const body = JSON.stringify({
    Info: logPluginInfo(container, config),
    ReadConfig: {
      Since: options.since === undefined ? '0001-01-01T00:00:00Z' : new Date(options.since).toISOString(),
      Until: until === undefined ? '0001-01-01T00:00:00Z' : new Date(until).toISOString(),
      Tail: Number.isFinite(options.tail) ? options.tail : -1, Follow: options.follow,
    },
  });
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ socketPath, path: '/LogDriver.ReadLogs', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      ...(options.signal ? { signal: options.signal } : {}),
    }, (res) => {
      if (res.statusCode !== 200) {res.resume(); reject(new ImageEngineError(500, 'Logging plugin returned HTTP ' + res.statusCode));}
      else {resolve(res);}
    });
    req.once('error', reject);
    req.end(body);
  });
  const frames = new PluginLogFrames();
  try {
    for await (const chunk of response) {
      for (const record of frames.append(chunk as Buffer)) {
        const entry = decodePluginLog(record);
        if (options.since !== undefined && entry.time < options.since) {continue;}
        if (until !== undefined && entry.time > until) {return;}
        yield entry;
      }
    }
    frames.finish();
  } finally {response.destroy();}
}

/** A response can split a length or payload anywhere, or carry many complete records. */
class PluginLogFrames {
  private readonly header = Buffer.allocUnsafe(4);
  private headerBytes = 0;
  private size = 0;
  private received = 0;
  private partial: Buffer | undefined;

  *append(bytes: Buffer): Generator<Buffer> {
    for (let offset = 0; offset < bytes.length;) {
      if (this.headerBytes < this.header.length) {
        const copied = bytes.copy(this.header, this.headerBytes, offset);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < this.header.length) {return;}
        this.size = this.header.readUInt32BE(0);
        if (this.size > 16 * 1024 * 1024) {throw new ImageEngineError(502, 'Logging plugin record exceeds size limit');}
      }
      const count = Math.min(bytes.length - offset, this.size - this.received);
      if (count === this.size) {
        yield bytes.subarray(offset, offset + count);
        offset += count;
      } else {
        // Grow with received bytes instead of copying the entire prefix on every read.
        const needed = this.received + count;
        if (!this.partial || needed > this.partial.length) {
          const capacity = Math.min(this.size, Math.max(needed, this.received * 2));
          const grown = Buffer.allocUnsafe(capacity);
          this.partial?.copy(grown, 0, 0, this.received);
          this.partial = grown;
        }
        bytes.copy(this.partial, this.received, offset, offset + count);
        offset += count;
        this.received = needed;
        if (this.received < this.size) {return;}
        yield this.partial;
      }
      this.headerBytes = this.received = 0;
      this.partial = undefined;
    }
  }

  finish(): void {
    if (this.headerBytes) {throw new ImageEngineError(502, 'Logging plugin returned a truncated record');}
  }
}

function decodePluginLog(bytes: Buffer): PluginLogChunk {
  let cursor = 0;
  let source = '';
  let time = 0;
  let content: Buffer = Buffer.alloc(0);
  let partial = false;
  let last = false;
  const readVarint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && cursor < bytes.length; shift += 7n) {
      const byte = bytes[cursor++]!;
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) {return value;}
    }
    throw new ImageEngineError(502, 'Invalid logging plugin protobuf');
  };
  while (cursor < bytes.length) {
    const tag = Number(readVarint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const value = readVarint();
      if (field === 2) {time = logTimeFromNanoseconds(value);}
      if (field === 4) {partial = value !== 0n;}
    } else if (wire === 2) {
      const size = Number(readVarint());
      if (!Number.isSafeInteger(size) || size > bytes.length - cursor) {throw new ImageEngineError(502, 'Invalid logging plugin protobuf');}
      const value = bytes.subarray(cursor, cursor + size);
      cursor += size;
      if (field === 1) {source = value.toString();}
      if (field === 3) {content = value;}
      if (field === 5 && value.length >= 2 && value[0] === 8) {last = value[1] !== 0;}
    } else if (wire === 1 || wire === 5) {
      cursor += wire === 1 ? 8 : 4;
      if (cursor > bytes.length) {throw new ImageEngineError(502, 'Invalid logging plugin protobuf');}
    } else {throw new ImageEngineError(502, 'Invalid logging plugin protobuf');}
  }
  if (source !== 'stdout' && source !== 'stderr') {throw new ImageEngineError(502, 'Invalid logging plugin stream');}
  if (!partial || last) {
    const line = Buffer.allocUnsafe(content.length + 1);
    content.copy(line);
    line[content.length] = 0x0a;
    content = line;
  }
  return { stream: source === 'stdout' ? 1 : 2, time, content };
}
