import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ImageEngineError } from '../images/errors.js';
import { type PartialLog } from './log-format.js';
import { type ContainerLogStream } from './log-writer.js';
import { type PluginReadOptions, type PluginLogChunk } from './log-plugin.js';
import { type UnixDatagram, openUnixgram } from './unix-datagram.js';

/** An entry of one run of a container. */
export type JournalPosition = Readonly<{ epoch: string; ordinal: number }>;
/** How long the journal may take to store what it has been sent. */
const JOURNAL_DELAY = 2_000;

type JournalIdentity = Readonly<{ id: string; name: string; imageReference: string }>;

export class JournalTransport {
  private ordinal = 0;
  private readonly epoch = randomBytes(32).toString('hex');

  private constructor(
    private readonly socket: UnixDatagram, private readonly fields: Readonly<Record<string, string>>,
  ) {}

  static async open(
    identity: JournalIdentity, tag: string, attributes: Readonly<Record<string, string>>,
    path = '/run/systemd/journal/socket',
  ): Promise<JournalTransport> {
    const fields: Record<string, string> = {
      CONTAINER_ID: identity.id.slice(0, 12), CONTAINER_ID_FULL: identity.id,
      CONTAINER_NAME: identity.name.replace(/^\//, ''), CONTAINER_TAG: tag,
      IMAGE_NAME: identity.imageReference, SYSLOG_IDENTIFIER: tag,
    };
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'tag') {continue;}
      const sanitized = key.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^_+/, '');
      if (sanitized) {fields[sanitized] = value;}
    }
    const socket = await openUnixgram(path, true);
    return new JournalTransport(socket, fields);
  }

  async send(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): Promise<void> {
    const line = data.at(-1) === 0x0a ? data.subarray(0, -1) : data;
    const fields: Record<string, string | Buffer> = {
      ...this.fields, PRIORITY: stream === 1 ? '6' : '3', MESSAGE: line,
      SYSLOG_TIMESTAMP: new Date(time).toISOString(), CONTAINER_LOG_EPOCH: this.epoch,
      CONTAINER_LOG_ORDINAL: String(++this.ordinal),
    };
    if (partial) {
      fields.CONTAINER_PARTIAL_ID = partial.id;
      fields.CONTAINER_PARTIAL_ORDINAL = String(partial.ordinal);
      fields.CONTAINER_PARTIAL_LAST = String(partial.last);
      if (!partial.last) {fields.CONTAINER_PARTIAL_MESSAGE = 'true';}
    }
    await this.socket.send(encodeJournalFields(fields));
  }

  get position(): JournalPosition {return { epoch: this.epoch, ordinal: this.ordinal };}

  close(): void {this.socket.close();}
}

export function encodeJournalFields(fields: Readonly<Record<string, string | Buffer>>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!/^[A-Z0-9][A-Z0-9_]*$/.test(key)) {continue;}
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (bytes.includes(0x0a)) {
      const size = Buffer.allocUnsafe(8);
      size.writeBigUInt64LE(BigInt(bytes.length));
      chunks.push(Buffer.from(key + '\n'), size, bytes, Buffer.from('\n'));
    } else {chunks.push(Buffer.from(key + '='), bytes, Buffer.from('\n'));}
  }
  return Buffer.concat(chunks);
}

export async function* readJournalLogs(
  container: Readonly<{ id: string }>, options: PluginReadOptions, command = 'journalctl',
): AsyncGenerator<PluginLogChunk> {
  const last = options.last?.journal?.ordinal ? options.last.journal : undefined;
  const args = ['--no-pager', '--quiet', '--all', '--output=json',
    '--output-fields=MESSAGE,PRIORITY,CONTAINER_PARTIAL_MESSAGE' + (last ? ',CONTAINER_LOG_EPOCH,CONTAINER_LOG_ORDINAL' : ''),
    '--lines=' + (Number.isFinite(options.tail) ? options.tail : 'all'),
    ...(options.follow || last ? ['--follow'] : []),
    ...(options.since === undefined ? [] : ['--since=@' + options.since / 1000]),
    ...(options.until === undefined ? [] : ['--until=@' + options.until / 1000]),
    'CONTAINER_ID_FULL=' + container.id];
  if (options.signal?.aborted) {return;}
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once('error', (error) => resolve({ code: null, error }));
    child.once('close', (code) => resolve({ code }));
  });
  const errors: Buffer[] = [];
  let errorBytes = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    if (errorBytes < 64 * 1024) {errors.push(chunk.subarray(0, 64 * 1024 - errorBytes)); errorBytes += chunk.length;}
  });
  const abort = (): void => {child.kill('SIGKILL');};
  options.signal?.addEventListener('abort', abort, { once: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let reading = true;
  let missing = false;
  // The journal drops entries when it gets too many.
  const timer = last && setInterval(() => {
    if (reading) {
      missing = true;
      child.kill('SIGKILL');
    }
  }, JOURNAL_DELAY);
  try {
    for await (const line of lines) {
      if (options.signal?.aborted) {return;}
      if (!line) {continue;}
      timer?.refresh();
      const entry = decodeJournalEntry(line);
      const position = last ? journalPosition(line) : undefined;
      const ordinal = position?.epoch === last?.epoch ? position?.ordinal : undefined;
      if (last && ordinal !== undefined && ordinal > last.ordinal) {return;}
      if (entry && !(options.since !== undefined && entry.time < options.since)) {
        if (options.until !== undefined && entry.time > options.until) {return;}
        reading = false;
        yield entry;
        reading = true;
        timer?.refresh();
      }
      if (last && ordinal === last.ordinal) {return;}
    }
    const result = await exited;
    if (options.signal?.aborted || missing) {return;}
    if (result.error) {throw new ImageEngineError(501, 'Journal reader is unavailable', { cause: result.error });}
    if (result.code !== 0) {
      throw new ImageEngineError(500, Buffer.concat(errors).toString().trim() || 'Journal reader failed');
    }
  } finally {
    clearInterval(timer);
    options.signal?.removeEventListener('abort', abort);
    lines.close();
    if (child.exitCode === null) {child.kill('SIGKILL');}
  }
}

function journalPosition(line: string): JournalPosition | undefined {
  const entry = JSON.parse(line) as Record<string, unknown>;
  const ordinal = Number(entry.CONTAINER_LOG_ORDINAL);
  return typeof entry.CONTAINER_LOG_EPOCH === 'string' && Number.isSafeInteger(ordinal) ? { epoch: entry.CONTAINER_LOG_EPOCH, ordinal } : undefined;
}

export function decodeJournalEntry(line: string): PluginLogChunk | undefined {
  let entry: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {throw new Error('Invalid entry');}
    entry = parsed as Record<string, unknown>;
  } catch (error) {throw new ImageEngineError(502, 'Invalid journal entry', { cause: error });}
  const priority = entry.PRIORITY;
  if (priority !== '3' && priority !== '6') {return undefined;}
  const message = entry.MESSAGE;
  let content: Buffer;
  if (typeof message === 'string') {content = Buffer.from(message);}
  else if (Array.isArray(message) && message.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) {
    content = Buffer.from(message as number[]);
  } else {return undefined;}
  const microseconds = Number(entry.__REALTIME_TIMESTAMP);
  if (!Number.isSafeInteger(microseconds) || microseconds < 0) {throw new ImageEngineError(502, 'Invalid journal timestamp');}
  if (entry.CONTAINER_PARTIAL_MESSAGE !== 'true') {content = Buffer.concat([content, Buffer.from('\n')]);}
  return { stream: priority === '6' ? 1 : 2, time: microseconds / 1000, content };
}
