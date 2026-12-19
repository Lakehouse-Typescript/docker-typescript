import { decode, encode, ExtData } from '@msgpack/msgpack';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { type PartialLog } from './log-format.js';
import { type ContainerLogStream } from './log-writer.js';
import { type StoredContainer } from './types.js';

type FluentConfig = Readonly<{
  protocol: 'tcp' | 'tls' | 'unix'; host: string; port: number; path: string;
  async: boolean; bufferLimit: number; maxRetries: number; retryWait: number; reconnectInterval: number;
  requestAck: boolean; subSecond: boolean; writeTimeout: number; readTimeout: number;
}>;

export function parseFluentConfig(options: Readonly<Record<string, string>>): FluentConfig {
  const address = options['fluentd-address'] || 'tcp://127.0.0.1:24224';
  let url: URL;
  try {url = new URL(address.includes('://') ? address : 'tcp://' + address);}
  catch {throw new ImageEngineError(400, 'Invalid fluentd-address');}
  const protocol = url.protocol.slice(0, -1);
  if (protocol !== 'tcp' && protocol !== 'tls' && protocol !== 'unix') {
    throw new ImageEngineError(400, 'Unsupported fluentd-address protocol');
  }
  if (url.username || url.password || url.search || url.hash
    || (protocol === 'unix' ? !!url.host || !url.pathname.replace(/^\/+/, '') : !!url.pathname)) {
    throw new ImageEngineError(400, 'Invalid fluentd-address');
  }
  const bool = (key: string): boolean => {
    const value = options[key] || 'false';
    if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) {return true;}
    if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) {return false;}
    throw new ImageEngineError(400, 'Invalid ' + key);
  };
  const duration = (key: string, fallback: number): number => {
    const value = options[key];
    if (!value || value === '0') {return value ? 0 : fallback;}
    const units: Record<string, number> = { ns: 0.000001, us: 0.001, 'µs': 0.001, 'μs': 0.001, ms: 1, s: 1000, m: 60000, h: 3600000 };
    let total = 0;
    let offset = value.startsWith('+') ? 1 : 0;
    const pattern = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gy;
    while (offset < value.length) {
      pattern.lastIndex = offset;
      const match = pattern.exec(value);
      if (!match) {throw new ImageEngineError(400, 'Invalid ' + key);}
      total += Number(match[1]) * units[match[2]!]!;
      offset = pattern.lastIndex;
    }
    if (!Number.isFinite(total) || total > 2_147_483_647) {throw new ImageEngineError(400, 'Invalid ' + key);}
    return total;
  };
  const retries = options['fluentd-max-retries'];
  if (retries && (!/^\d+$/.test(retries) || Number(retries) > 2_147_483_647)) {
    throw new ImageEngineError(400, 'Invalid fluentd-max-retries');
  }
  const limit = options['fluentd-buffer-limit'];
  let bufferLimit = 1_048_576;
  if (limit) {
    const match = /^(\d+(?:\.\d+)?)\s*([kmgtp]?)(?:i?b)?$/i.exec(limit);
    if (!match) {throw new ImageEngineError(400, 'Invalid fluentd-buffer-limit');}
    bufferLimit = Math.floor(Number(match[1]) * 1024 ** ' kmgtp'.indexOf((match[2] ?? '').toLowerCase() || ' '));
    if (!Number.isSafeInteger(bufferLimit) || bufferLimit < 0 || bufferLimit > 2_147_483_647) {
      throw new ImageEngineError(400, 'Invalid fluentd-buffer-limit');
    }
  }
  const reconnectInterval = duration('fluentd-async-reconnect-interval', 0);
  if (reconnectInterval && (reconnectInterval < 100 || reconnectInterval > 10000)) {
    throw new ImageEngineError(400, 'fluentd-async-reconnect-interval must be between 100ms and 10s');
  }
  let path = '';
  try {if (protocol === 'unix') {path = decodeURIComponent(url.pathname);}}
  catch {throw new ImageEngineError(400, 'Invalid fluentd-address');}
  return {
    protocol, host: url.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1', port: Number(url.port) || 24224,
    path, async: bool('fluentd-async'), bufferLimit: bufferLimit || 8192,
    maxRetries: retries === '0' ? 13 : Number(retries) || 2_147_483_647,
    retryWait: duration('fluentd-retry-wait', 1000) || 1000, reconnectInterval,
    requestAck: bool('fluentd-request-ack'), subSecond: bool('fluentd-sub-second-precision'),
    writeTimeout: duration('fluentd-write-timeout', 0), readTimeout: duration('fluentd-read-timeout', 0),
  };
}

export function encodeFluentMessage(tag: string, record: Record<string, string>, time: number,
  subSecond: boolean, ack?: string): Buffer {
  const seconds = Math.floor(time / 1000);
  let timestamp: number | ExtData = seconds;
  if (subSecond) {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeUInt32BE(seconds >>> 0, 0);
    bytes.writeUInt32BE((time % 1000) * 1_000_000, 4);
    timestamp = new ExtData(0, bytes);
  }
  return Buffer.from(encode([tag, timestamp, record, ack ? { chunk: ack } : {}]));
}

export class FluentTransport {
  private socket: Socket | undefined;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private connectedAt = 0;
  private readonly shutdown = new AbortController();

  private constructor(private readonly config: FluentConfig, private readonly tag: string,
    private readonly identity: StoredContainer, private readonly attributes: Readonly<Record<string, string>>) {}

  static async open(options: Readonly<Record<string, string>>, container: StoredContainer,
    attributes: Readonly<Record<string, string>>, defaultTag: string): Promise<FluentTransport> {
    const config = parseFluentConfig(options);
    const transport = new FluentTransport(config, attributes.tag ?? defaultTag, container, attributes);
    if (!config.async) {await transport.connect();}
    return transport;
  }

  async send(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): Promise<void> {
    const line = data.at(-1) === 0x0a ? data.subarray(0, -1) : data;
    const record: Record<string, string> = {
      container_id: this.identity.id, container_name: '/' + this.identity.name.replace(/^\//, ''),
      source: stream === 1 ? 'stdout' : 'stderr', log: line.toString('utf8'),
    };
    for (const [key, value] of Object.entries(this.attributes)) {if (key !== 'tag') {record[key] = value;}}
    if (partial) {
      record.partial_message = 'true'; record.partial_id = partial.id;
      record.partial_ordinal = String(partial.ordinal); record.partial_last = String(partial.last);
    }
    const ack = this.config.requestAck ? randomBytes(16).toString('base64') : undefined;
    const message = encodeFluentMessage(this.tag, record, time, this.config.subSecond, ack);
    if (!this.config.async) {await this.deliver(message, ack); return;}
    if (this.pending >= this.config.bufferLimit) {throw new Error('Fluentd buffer is full');}
    this.pending += 1;
    this.queue = this.queue.then(() => this.deliver(message, ack)).catch((error: unknown) => {
      if (!this.shutdown.signal.aborted) {
        console.error('Fluentd delivery failed:', error instanceof Error ? error.message : String(error));
      }
    }).finally(() => {this.pending -= 1;});
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    this.socket?.destroy();
    await this.queue;
  }

  private async connect(): Promise<void> {
    const { protocol, host, port, path } = this.config;
    const socket = protocol === 'unix' ? connect(path) : protocol === 'tls'
      ? connectTls({ host, port, ...(isIP(host) ? {} : { servername: host }) }) : connect(port, host);
    try {
      await once(socket, protocol === 'tls' ? 'secureConnect' : 'connect',
        { signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(3000)]) });
    } catch (error) {socket.destroy(); throw error;}
    socket.on('error', () => undefined);
    this.socket = socket;
    this.connectedAt = Date.now();
  }

  private async deliver(message: Buffer, ack: string | undefined): Promise<void> {
    let failure: unknown = new Error('Fluentd connection unavailable');
    for (let attempt = 0; attempt < this.config.maxRetries; attempt += 1) {
      if (this.shutdown.signal.aborted) {throw new Error('Fluentd logging stopped');}
      try {
        if (this.config.async && this.config.reconnectInterval
          && Date.now() - this.connectedAt >= this.config.reconnectInterval) {
          this.socket?.destroy(); this.socket = undefined;
        }
        if (!this.socket || this.socket.destroyed || !this.socket.writable) {await this.connect();}
        const socket = this.socket!;
        await writeFluent(socket, message, this.config.writeTimeout, this.shutdown.signal);
        if (ack) {await readFluentAck(socket, ack, this.config.readTimeout, this.shutdown.signal);}
        return;
      } catch (error) {
        failure = error;
        this.socket?.destroy();
        this.socket = undefined;
        if (attempt + 1 < this.config.maxRetries) {
          const wait = Math.min(60000, this.config.retryWait * 1.5 ** Math.min(attempt, 40));
          await delay(wait, undefined, { signal: this.shutdown.signal });
        }
      }
    }
    throw failure;
  }
}

function writeFluent(socket: Socket, message: Buffer, timeout: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const abort = (): void => {finish(new Error('Fluentd logging stopped'));};
    const finish = (error?: Error): void => {
      if (timer) {clearTimeout(timer);}
      signal.removeEventListener('abort', abort);
      if (error) {reject(error);} else {resolve();}
    };
    if (signal.aborted) {abort(); return;}
    signal.addEventListener('abort', abort, { once: true });
    if (timeout) {timer = setTimeout(() => {socket.destroy(); finish(new Error('Fluentd write timed out'));}, timeout);}
    socket.write(message, (error) => finish(error ?? undefined));
  });
}

function readFluentAck(socket: Socket, expected: string, timeout: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error): void => {
      if (timer) {clearTimeout(timer);}
      socket.off('data', data); socket.off('error', finish); socket.off('close', closed);
      signal.removeEventListener('abort', closed);
      if (error) {reject(error);} else {resolve();}
    };
    const closed = (): void => finish(new Error('Fluentd acknowledgment connection closed'));
    const data = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > 65536) {finish(new Error('Fluentd acknowledgment too large')); return;}
      try {
        const result = decode(pending, { maxStrLength: 65536, maxMapLength: 128 });
        if (!result || typeof result !== 'object' || (result as Record<string, unknown>).ack !== expected) {
          finish(new Error('Invalid Fluentd acknowledgment')); return;
        }
        finish();
      } catch (error) {
        if (!(error instanceof RangeError)) {finish(error instanceof Error ? error : new Error(String(error)));}
      }
    };
    if (signal.aborted || socket.destroyed) {closed(); return;}
    socket.on('data', data); socket.once('error', finish); socket.once('close', closed);
    signal.addEventListener('abort', closed, { once: true });
    if (timeout) {timer = setTimeout(() => finish(new Error('Fluentd acknowledgment timed out')), timeout);}
  });
}
