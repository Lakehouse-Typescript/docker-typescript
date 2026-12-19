import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createEngine } from '@promptctl/go-template-js';
import { RE2 } from 're2-wasm';
import { ImageEngineError } from '../images/errors.js';
import { type LogConfig } from './log-config.js';
import { type LogPaths } from './log-storage.js';
import { type ContainerLogStream } from './log-writer.js';
import { type StoredContainer } from './types.js';

export function driverLogPath(paths: LogPaths, type: 'json-file' | 'local'): string {
  return join(dirname(paths.stdoutPath), type === 'json-file' ? 'container-json.log' : 'container-local.log');
}

export function logAttributes(options: Readonly<Record<string, string>>, container: Pick<StoredContainer,
  'id' | 'name' | 'imageId' | 'imageReference' | 'path' | 'args' | 'config'>): Record<string, string> {
  const attributes: Record<string, string> = {};
  const labels = container.config.Labels && typeof container.config.Labels === 'object'
    ? container.config.Labels as Record<string, unknown> : {};
  const env: Record<string, string> = {};
  if (Array.isArray(container.config.Env)) {
    for (const entry of container.config.Env) {
      if (typeof entry !== 'string') {continue;}
      const separator = entry.indexOf('=');
      if (separator >= 0) {env[entry.slice(0, separator)] = entry.slice(separator + 1);}
    }
  }
  const add = (values: Record<string, unknown>, list: string | undefined, pattern: string | undefined): void => {
    const names = new Set(list ? list.split(',') : []);
    const regex = pattern ? new RE2(pattern, 'u') : undefined;
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'string' && (names.has(key) || regex?.test(key))) {attributes[key] = value;}
    }
  };
  add(labels, options.labels, options['labels-regex']);
  add(env, options.env, options['env-regex']);
  if (options.tag) {
    const image = container.imageId.replace(/^sha256:/, '');
    const context = {
      ID: container.id.slice(0, 12), FullID: container.id, Name: container.name,
      Command: [container.path, ...container.args].join(' '), ImageID: image.slice(0, 12),
      ImageFullID: container.imageId, ImageName: container.imageReference, Hostname: hostname(),
    };
    try {
      const engine = createEngine<string>({ fromString: (value) => value, missingKey: 'error' });
      attributes.tag = engine.parse(options.tag).evaluate(context).join('');
    } catch (error) {throw new ImageEngineError(400, 'Invalid logging tag template', { cause: error });}
  }
  return attributes;
}

export type PartialLog = Readonly<{ id: string; ordinal: number; last: boolean }>;

export function encodeDriverLog(
  config: LogConfig, stream: ContainerLogStream, data: Buffer, time: number,
  attributes: Readonly<Record<string, string>>, partial?: PartialLog,
): Buffer {
  const source = stream === 1 ? 'stdout' : 'stderr';
  if (config.type === 'json-file') {
    return Buffer.from(JSON.stringify({ log: data.toString('utf8'), stream: source, time: new Date(time).toISOString(),
      ...(Object.keys(attributes).length ? { attrs: attributes } : {}) }) + '\n');
  }
  const payload = encodeLogPayload(stream, data, time, attributes, partial);
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32BE(payload.length);
  return Buffer.concat([size, payload, size]);
}

export function encodePluginLog(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): Buffer {
  const payload = encodeLogPayload(stream, data, time, {}, partial);
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32BE(payload.length);
  return Buffer.concat([size, payload]);
}

function encodeLogPayload(stream: ContainerLogStream, data: Buffer, time: number,
  attributes: Readonly<Record<string, string>>, partial?: PartialLog): Buffer {
  const source = stream === 1 ? 'stdout' : 'stderr';
  const line = data.at(-1) === 0x0a ? data.subarray(0, -1) : data;
  const fields: Buffer[] = [bytesField(1, Buffer.from(source)), varintField(2, BigInt(time) * 1_000_000n), bytesField(3, line)];
  if (partial) {
    const metadata = Buffer.concat([
      ...(partial.last ? [varintField(1, 1n)] : []), bytesField(2, Buffer.from(partial.id)),
      varintField(3, BigInt(partial.ordinal)),
    ]);
    fields.push(varintField(4, 1n), bytesField(5, metadata));
  }
  for (const [key, value] of Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b))) {
    fields.push(bytesField(6, Buffer.concat([bytesField(1, Buffer.from(key)), bytesField(2, Buffer.from(value))])));
  }
  return Buffer.concat(fields);
}

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  while (value >= 128n) {bytes.push(Number(value & 127n) | 128); value >>= 7n;}
  bytes.push(Number(value));
  return Buffer.from(bytes);
}
function varintField(field: number, value: bigint): Buffer {
  return Buffer.concat([varint(BigInt(field << 3)), varint(value)]);
}
function bytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([varint(BigInt((field << 3) | 2)), varint(BigInt(value.length)), value]);
}
