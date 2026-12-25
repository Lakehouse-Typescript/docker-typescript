import { isUtf8 } from 'node:buffer';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createEngine } from '@promptctl/go-template-js';
import { RE2 } from 're2-wasm';
import { ImageEngineError } from '../images/errors.js';
import { type LogConfig } from './log-config.js';
import { type LogPaths } from './log-storage.js';
import { formatShortLogTime, logTimeNanoseconds } from './log-time.js';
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

/** What a log keeps as one entry at most. A longer line has several entries. */
export const MAX_LOG_ENTRY = 16 * 1024;

export type PartialLog = Readonly<{ id: string; ordinal: number; last: boolean; time: number }>;

function completeLogLines(data: Buffer): number | undefined {
  if (data.length > 1024 * 1024 || data.at(-1) !== 0x0a) {return undefined;}
  let count = 0;
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0x0a, start) + 1;
    if (end <= start || end - start > MAX_LOG_ENTRY) {return undefined;}
    count++;
    start = end;
  }
  return count;
}

export function encodeJsonLogBatch(stream: ContainerLogStream, data: Buffer, time: number,
  attributes: Readonly<Record<string, string>>): Buffer | undefined {
  if (completeLogLines(data) === undefined || !isUtf8(data)) {return undefined;}
  const text = data.toString('utf8');
  const suffix = ',"stream":"' + (stream === 1 ? 'stdout' : 'stderr') + '","time":"' + formatShortLogTime(time) + '"'
    + (Object.keys(attributes).length ? ',"attrs":' + JSON.stringify(attributes) : '') + '}\n';
  // For plain lines only the terminating newline needs JSON escaping.
  if (!/[\x00-\x09\x0b-\x1f"\\]/u.test(text)) {
    const prefix = '{"log":"';
    const end = '\\n"' + suffix;
    return Buffer.from(prefix + text.slice(0, -1).split('\n').join(end + prefix) + end);
  }
  const lines = text.split('\n');
  let output = '';
  for (let index = 0; index < lines.length - 1; index++) {
    output += '{"log":' + JSON.stringify(lines[index]! + '\n') + suffix;
  }
  return Buffer.from(output);
}

export function encodeLocalLogBatch(stream: ContainerLogStream, data: Buffer, time: number,
  attributes: Readonly<Record<string, string>>): Buffer | undefined {
  const count = completeLogLines(data);
  if (count === undefined) {return undefined;}
  const prefix = Buffer.concat([bytesField(1, Buffer.from(stream === 1 ? 'stdout' : 'stderr')),
    varintField(2, logTimeNanoseconds(time))]);
  const suffix = Buffer.concat(Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => bytesField(6, Buffer.concat([bytesField(1, Buffer.from(key)), bytesField(2, Buffer.from(value))]))));
  const output = Buffer.allocUnsafe(data.length + count * (prefix.length + suffix.length + 14));
  let offset = 0;
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0x0a, start);
    const length = end - start;
    const frameStart = offset;
    offset += 4;
    offset += prefix.copy(output, offset);
    output[offset++] = 0x1a;
    let remaining = length;
    while (remaining >= 128) {output[offset++] = (remaining & 127) | 128; remaining >>>= 7;}
    output[offset++] = remaining;
    offset += data.copy(output, offset, start, end);
    offset += suffix.copy(output, offset);
    const size = offset - frameStart - 4;
    output.writeUInt32BE(size, frameStart);
    output.writeUInt32BE(size, offset);
    offset += 4;
    start = end + 1;
  }
  return output.subarray(0, offset);
}

export function encodeDriverLog(
  config: LogConfig, stream: ContainerLogStream, data: Buffer, time: number,
  attributes: Readonly<Record<string, string>>, partial?: PartialLog,
): Buffer {
  const source = stream === 1 ? 'stdout' : 'stderr';
  if (config.type === 'json-file') {
    const log = data.toString('utf8');
    return Buffer.from(JSON.stringify({ log, ...(!Buffer.from(log).equals(data) ? { logBytes: data.toString('base64') } : {}),
      stream: source, time: formatShortLogTime(time),
      // Docker does not have this field. It tells a reader that starts here that this is not a whole line.
      ...(partial && partial.ordinal > 1 ? { continues: true } : {}),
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
  const fields: Buffer[] = [bytesField(1, Buffer.from(source)), varintField(2, logTimeNanoseconds(time)), bytesField(3, line)];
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
