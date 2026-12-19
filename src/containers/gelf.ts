import { randomBytes } from 'node:crypto';
import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deflate, gzip } from 'node:zlib';
import { ImageEngineError } from '../images/errors.js';
import { type ContainerLogStream } from './log-writer.js';
import { type StoredContainer } from './types.js';

const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const CHUNK_SIZE = 1420;
const CHUNK_DATA = CHUNK_SIZE - 12;

type GelfConfig = Readonly<{
  protocol: 'udp' | 'tcp'; host: string; port: number; compression: 'gzip' | 'zlib' | 'none';
  level: number; reconnects: number; reconnectDelay: number;
}>;

export function parseGelfConfig(options: Readonly<Record<string, string>>): GelfConfig {
  const address = options['gelf-address'];
  if (!address) {throw new ImageEngineError(400, 'gelf-address is a required parameter');}
  let url: URL;
  try {url = new URL(address);} catch {throw new ImageEngineError(400, 'Invalid gelf-address');}
  const protocol = url.protocol.slice(0, -1);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port);
  if ((protocol !== 'udp' && protocol !== 'tcp') || !host || !port || url.username || url.password
    || url.pathname || url.search || url.hash) {
    throw new ImageEngineError(400, 'gelf-address must be udp://host:port or tcp://host:port');
  }
  for (const key of ['gelf-compression-type', 'gelf-compression-level']) {
    if (options[key] !== undefined && protocol !== 'udp') {throw new ImageEngineError(400, 'GELF compression requires UDP');}
  }
  for (const key of ['gelf-tcp-max-reconnect', 'gelf-tcp-reconnect-delay']) {
    if (options[key] !== undefined && protocol !== 'tcp') {throw new ImageEngineError(400, key + ' requires TCP');}
  }
  const compression = options['gelf-compression-type'] ?? 'gzip';
  if (compression !== 'gzip' && compression !== 'zlib' && compression !== 'none') {
    throw new ImageEngineError(400, 'Invalid GELF compression type');
  }
  const integer = (key: string, fallback: number, min: number, max: number): number => {
    const value = options[key];
    if (value === undefined) {return fallback;}
    if (!/^[+-]?\d+$/.test(value)) {throw new ImageEngineError(400, 'Invalid ' + key);}
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max) {throw new ImageEngineError(400, 'Invalid ' + key);}
    return number;
  };
  return { protocol, host, port, compression, level: integer('gelf-compression-level', 1, -1, 9),
    reconnects: integer('gelf-tcp-max-reconnect', 3, 0, 2_147_483_647),
    reconnectDelay: integer('gelf-tcp-reconnect-delay', 1, 0, 2_147_483) };
}

export class GelfTransport {
  private socket: Socket | undefined;
  private datagram: DatagramSocket | undefined;
  private closed = false;

  private constructor(private readonly config: GelfConfig, private readonly extra: Record<string, unknown>,
    private readonly host: string) {}

  static async open(options: Readonly<Record<string, string>>, container: StoredContainer,
    attributes: Readonly<Record<string, string>>, defaultTag: string): Promise<GelfTransport> {
    const config = parseGelfConfig(options);
    const extra: Record<string, unknown> = {
      _container_id: container.id, _container_name: container.name.replace(/^\//, ''),
      _image_id: container.imageId, _image_name: container.imageReference,
      _command: [container.path, ...container.args].join(' '), _tag: attributes.tag ?? defaultTag,
      _created: container.createdAt,
    };
    for (const [key, value] of Object.entries(attributes)) {extra[key.startsWith('_') ? key : '_' + key] = value;}
    const transport = new GelfTransport(config, extra, hostname());
    if (config.protocol === 'tcp') {transport.socket = await connectTcp(config);}
    else {
      const resolved = await lookup(config.host);
      const socket = createSocket(resolved.family === 6 ? 'udp6' : 'udp4');
      try {
        const connected = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
        socket.connect(config.port, resolved.address);
        await connected;
      } catch (error) {socket.close(); throw error;}
      socket.on('error', () => undefined);
      transport.datagram = socket;
    }
    return transport;
  }

  async send(stream: ContainerLogStream, data: Buffer, time: number): Promise<void> {
    const line = data.at(-1) === 0x0a ? data.subarray(0, -1) : data;
    if (!line.length) {return;}
    const message = Buffer.from(JSON.stringify({
      version: '1.1', host: this.host, short_message: line.toString('utf8'), timestamp: time / 1000,
      level: stream === 1 ? 6 : 3, ...this.extra,
    }));
    if (this.datagram) {
      const compressed = this.config.compression === 'gzip' ? await gzipAsync(message, { level: this.config.level })
        : this.config.compression === 'zlib' ? await deflateAsync(message, { level: this.config.level }) : message;
      for (const chunk of gelfDatagrams(compressed)) {
        await new Promise<void>((resolve, reject) => this.datagram!.send(chunk, (error) => error ? reject(error) : resolve()));
      }
      return;
    }
    const framed = Buffer.concat([message, Buffer.from([0])]);
    for (let attempt = 0; ; attempt += 1) {
      try {await writeTcp(this.socket, framed); return;}
      catch (error) {
        this.socket?.destroy();
        if (this.closed || attempt >= this.config.reconnects) {throw error;}
        await delay(this.config.reconnectDelay * 1000);
        if (this.closed) {throw error;}
        this.socket = await connectTcp(this.config).catch(() => undefined);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.datagram?.close();
    this.socket?.end();
  }
}

export function gelfDatagrams(message: Buffer): readonly Buffer[] {
  if (message.length <= CHUNK_SIZE) {return [message];}
  const count = Math.ceil(message.length / CHUNK_DATA);
  if (count > 128) {throw new Error('GELF message exceeds 128 chunks');}
  const id = randomBytes(8);
  const chunks: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    const header = Buffer.allocUnsafe(12);
    header[0] = 0x1e; header[1] = 0x0f; id.copy(header, 2);
    header[10] = index; header[11] = count;
    chunks.push(Buffer.concat([header, message.subarray(index * CHUNK_DATA, (index + 1) * CHUNK_DATA)]));
  }
  return chunks;
}

async function connectTcp(config: GelfConfig): Promise<Socket> {
  const socket = connect(config.port, config.host);
  try {await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });}
  catch (error) {socket.destroy(); throw error;}
  socket.on('error', () => undefined);
  return socket;
}

function writeTcp(socket: Socket | undefined, message: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!socket || socket.destroyed || !socket.writable || socket.writableEnded) {reject(new Error('GELF connection closed')); return;}
    const timeout = setTimeout(() => {socket.destroy(); reject(new Error('GELF write timed out'));}, 5000);
    socket.write(message, (error) => {
      clearTimeout(timeout);
      if (error) {reject(error);} else {resolve();}
    });
  });
}
