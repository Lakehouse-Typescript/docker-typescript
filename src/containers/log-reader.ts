import { setTimeout as delay } from 'node:timers/promises';
import { booleanQuery } from '../engine/boolean-query.js';
import { ImageEngineError } from '../images/errors.js';
import { readJournalLogs } from './journald.js';
import { subscribeLiveOutput } from './live-output.js';
import { containerLogConfig } from './log-config.js';
import { logAttributes } from './log-format.js';
import { type PluginReadOptions } from './log-plugin.js';
import { LogFiles, type LogChunk } from './log-storage.js';
import { formatLogTime, parseLogTime, roundLogTime } from './log-time.js';
import { type ContainerLogStream } from './log-writer.js';
import { type RuncRuntime } from './runtime.js';
import { type StoredContainer } from './types.js';

export type ContainerLogOptions = Readonly<{
  streams: readonly ContainerLogStream[];
  tail: number;
  since?: number;
  until?: number;
  follow: boolean;
  timestamps: boolean;
  /** Writes the lines without the header that names their stream. */
  tty: boolean;
  /** What stands before each line, in the form that the API has for it. */
  details?: string;
}>;
type ContainerLogLine = Readonly<{
  stream: ContainerLogStream; time?: number; content: Buffer;
  /** Not the first piece of a very long line. It has no prefix. */
  continued?: boolean;
  /** An output piece that does not finish the logical line. */
  more?: boolean;
  /** The line was stored in several records. */
  joined?: boolean;
  /** The beginning of the line is before the place where reading began. */
  cut?: boolean;
}>;

const MAX_FRAME = 32 * 1024;
/** A line that is longer comes out in pieces, so that it does not have to fit into memory. */
const MAX_LINE = 1024 * 1024;
/** How often to look for new lines in a log. */
const READ_INTERVAL = 100;
/** How often to look whether a container still runs, in case nothing tells about its end. */
const STATE_INTERVAL = 500;

/** Reads the options of a request for logs. Throws if it asks for no stream or has an invalid time. */
export function parseLogOptions(query: URLSearchParams): Omit<ContainerLogOptions, 'tty' | 'details'> {
  const streams: ContainerLogStream[] = [...(booleanQuery(query.get('stdout')) ? [1 as const] : []), ...(booleanQuery(query.get('stderr')) ? [2 as const] : [])];
  if (streams.length === 0) {throw new ImageEngineError(400, "must specify at least one of 'stdout' or 'stderr'");}
  const since = parseLogTimestamp(query.get('since'), 'since');
  const until = parseLogTimestamp(query.get('until'), 'until');
  const tail = query.get('tail') ?? '';
  return {
    streams,
    tail: /^\+?\d+$/.test(tail) ? Number(tail) : Infinity,
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    follow: booleanQuery(query.get('follow')),
    timestamps: booleanQuery(query.get('timestamps')),
  };
}

/** The options for one container. The attributes replace the ones that its logging options select. */
export function containerLogOptions(container: StoredContainer, query: URLSearchParams, attributes?: Readonly<Record<string, string>>): ContainerLogOptions {
  const options = parseLogOptions(query);
  const tty = container.config.Tty === true;
  return {
    ...options,
    tty,
    ...(tty ? { streams: [1] } : {}),
    ...(booleanQuery(query.get('details')) ? { details: encodeLogDetails(attributes ?? logAttributes(containerLogConfig(container).options, container)) } : {}),
  };
}

function encodeLogDetails(attributes: Readonly<Record<string, string>>): string {
  const encode = (value: string): string => encodeURIComponent(value)
    .replace(/[!'()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase()).replaceAll('%20', '+');
  return Object.entries(attributes).map(([key, value]) => encode(key) + '=' + encode(value)).sort().join(',');
}

/** Accepts the time formats of Docker, seconds with an optional fraction, and also RFC3339. */
function parseLogTimestamp(value: string | null, name: string): number | undefined {
  if (value === null || value === '') {return undefined;}
  const invalid = (reason: string): ImageEngineError => new ImageEngineError(400, 'invalid value for ' + JSON.stringify(name) + ': invalid timestamp '
    + JSON.stringify(value) + ': ' + reason);
  const date = /^\d{4}-\d{2}-\d{2}T/.test(value) ? parseLogTime(value) : undefined;
  if (date !== undefined) {return date;}
  const separator = value.indexOf('.');
  const seconds = separator < 0 ? value : value.slice(0, separator);
  const fraction = separator < 0 ? '' : value.slice(separator + 1);
  if (!/^[+-]?\d+$/.test(seconds)) {throw invalid('invalid seconds ' + JSON.stringify(seconds) + ': invalid syntax');}
  const wrong = fraction.search(/\D/);
  if (wrong >= 0) {throw invalid('invalid nanoseconds: invalid character ' + "'" + fraction[wrong]! + "'" + ' at position ' + wrong);}
  const time = roundLogTime(Number(seconds) * 1000 + Number('0.' + (fraction || '0')) * 1000);
  if (!Number.isFinite(new Date(time).getTime())) {throw invalid('value out of range');}
  return time === 0 ? undefined : time;
}

/** Reads the logs that a container has now. */
export async function readContainerLogs(container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions): Promise<Buffer> {
  const output: Buffer[] = [];
  for await (const bytes of streamContainerLogs(container, runtime, { ...options, follow: false }, new AbortController().signal)) {output.push(bytes);}
  return Buffer.concat(output);
}

/** Reads logs in the form of the API, in pieces of any number of lines. */
export async function* streamContainerLogs(
  container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions, signal: AbortSignal,
): AsyncGenerator<Buffer, void, void> {
  const { storageType } = containerLogConfig(container);
  const assembler = new ContainerLogLineAssembler();
  const external = options.follow ? followedLogLines : readLogLines;
  const read = storageType ? storedLogLines : external;
  for await (const batch of read(container, runtime, options, assembler, signal)) {
    if (signal.aborted) {return;}
    if (batch.length) {yield encodeContainerLogLines(batch, options);}
  }
  const rest = filterContainerLogLines(assembler.flush(), options);
  if (rest.length && !signal.aborted) {yield encodeContainerLogLines(rest, options);}
}

/** The lines of a log that the engine keeps itself. */
async function* storedLogLines(container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions,
  assembler: ContainerLogLineAssembler, signal: AbortSignal): AsyncGenerator<readonly ContainerLogLine[], void, void> {
  const files = await LogFiles.open(container, options.follow);
  try {
    if (options.tail === Infinity) {
      for await (const chunks of files.batches(options.streams)) {yield filterContainerLogLines(assembler.append(chunks), options);}
    } else {yield* readLogTail(files, options, assembler, signal);}
    if (options.follow) {yield* newLogLines(files, container, runtime, options, assembler, signal);}
  } finally {await files.close();}
}

/** The lines that a log gets until its container ends. */
async function* newLogLines(files: LogFiles, container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions,
  assembler: ContainerLogLineAssembler, signal: AbortSignal): AsyncGenerator<readonly ContainerLogLine[], void, void> {
  const ended = new AbortController();
  const stop = (): void => ended.abort();
  const unsubscribe = subscribeLiveOutput(container.stdoutPath, async () => undefined, stop);
  signal.addEventListener('abort', stop, { once: true });
  try {
    let startedAt: string | undefined;
    let running = true;
    for (let nextCheck = 0; !signal.aborted;) {
      if (ended.signal.aborted) {running = false;}
      else if (Date.now() >= nextCheck) {
        const { state } = await runtime.refreshState(container.id);
        startedAt ??= state.startedAt;
        running = state.running && state.startedAt === startedAt;
        nextCheck = Date.now() + STATE_INTERVAL;
      }
      // The log is read once more after the end of the container.
      await files.update();
      for await (const chunks of files.batches(options.streams)) {
        const lines = filterContainerLogLines(assembler.append(chunks), options);
        if (lines.length) {yield lines;}
      }
      await files.closeFinished();
      if (!running || options.until !== undefined && Date.now() >= options.until) {return;}
      await delay(READ_INTERVAL, undefined, { signal: ended.signal }).catch(() => undefined);
    }
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', stop);
  }
}

/** Keeps the last lines of many. One more than wanted shows that there are others before them. */
function keepLastLines(lines: ContainerLogLine[], tail: number): ContainerLogLine[] {
  return lines.length > 2 * tail + 100 ? lines.slice(-tail - 1) : lines;
}

/** Reads the last lines of a log, and only as much of it as that takes. */
async function* readLogTail(files: LogFiles, options: ContainerLogOptions, assembler: ContainerLogLineAssembler,
  signal: AbortSignal): AsyncGenerator<readonly ContainerLogLine[], void, void> {
  // The first record can be the end of a line, and some records may not count. So this looks for more than it needs.
  for (let records = options.tail && options.tail + 1; ; records *= 16) {
    const earlier = await files.startAtTail(records);
    const rewind = files.savePosition();
    const counts = { 1: 0, 2: 0 };
    let lines: ContainerLogLine[] = [];
    const remember = (line: ContainerLogLine): void => {
      if (!line.continued) {counts[line.stream]++;}
      else {
        // The last nonempty piece determines the line's place in the tail.
        // The other stream can have emitted lines between its pieces.
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i]!.stream === line.stream) {lines.splice(i, 1); break;}
        }
      }
      lines.push(line);
    };
    let beyondStart = false;
    for await (const chunks of files.batches(options.streams)) {
      if (signal.aborted) {return;}
      const read = assembler.append(chunks);
      beyondStart ||= options.since !== undefined && read.some(({ time, joined, cut }) => !joined && !cut && time !== undefined && time < options.since!);
      for (const line of filterContainerLogLines(read, options)) {remember(line);}
      lines = keepLastLines(lines, options.tail);
    }
    const missingStart = assembler.missingStart;
    const pending = filterContainerLogLines(assembler.flush(), options);
    for (const line of pending) {remember(line);}
    const selected = selectContainerLogTail(lines, options.tail);
    const incomplete = missingStart || selected.some(({ cut }) => cut) || (!beyondStart && selected.length < options.tail);
    if (earlier && options.tail && incomplete) {continue;}
    if (!selected.length) {return;}
    if (!selected.some(({ continued, more }) => continued || more) && !(options.follow && pending.length)) {
      yield selected;
      return;
    }

    // A split line may be arbitrarily large. Replay it in bounded pieces instead
    // of holding every piece during the search. Each stream can have a partial
    // line of its own, so count line starts independently on each stream.
    for (const line of selected) {counts[line.stream]--;}
    const seen = { 1: 0, 2: 0 };
    const take = (batch: ContainerLogLine[]) => filterContainerLogLines(batch, options).filter(({ stream, continued }) => {
      if (!continued) {seen[stream]++;}
      return seen[stream] > counts[stream];
    });
    rewind();
    for await (const chunks of files.batches(options.streams)) {
      if (signal.aborted) {return;}
      yield take(assembler.append(chunks));
    }
    if (!options.follow) {yield take(assembler.flush());}
    else {
      for (const stream of options.streams) {
        if (counts[stream] && !selected.some((line) => line.stream === stream)) {assembler.discard(stream);}
      }
    }
    return;
  }
}

type TailPiece = { line: ContainerLogLine; order: number; previous: TailPiece | undefined };

/** External logs cannot rewind. Keep the last complete lines and one unfinished line per stream. */
class ExternalLogTail {
  private readonly pending = new Map<ContainerLogStream, TailPiece>();
  private readonly complete: TailPiece[] = [];
  private next = 0;
  private order = 0;

  constructor(private readonly limit: number) {}

  append(lines: readonly ContainerLogLine[]): void {
    for (const line of lines) {
      const piece = { line, order: this.order++, previous: this.pending.get(line.stream) };
      if (line.more) {
        this.pending.set(line.stream, piece);
      } else {
        this.pending.delete(line.stream);
        this.complete[this.next] = piece;
        this.next = (this.next + 1) % this.limit;
      }
    }
  }

  *batches(): Generator<ContainerLogLine[]> {
    // At EOF an exact multiple of MAX_LINE has no final piece. Rank each line
    // by its last bytes, then restore the original ordering of all its pieces.
    const byOrder = (a: TailPiece, b: TailPiece) => a.order - b.order;
    const pieces = [...this.complete, ...this.pending.values()].sort(byOrder);
    if (pieces.length > this.limit) {pieces.splice(0, pieces.length - this.limit);}
    const lines = pieces.length;
    for (let i = 0; i < lines; i++) {
      for (let part = pieces[i]!.previous; part; part = part.previous) {pieces.push(part);}
    }
    if (pieces.length > lines) {pieces.sort(byOrder);}
    let batch: ContainerLogLine[] = [];
    let size = 0;
    for (const { line } of pieces) {
      if (size && size + line.content.length > MAX_LINE) {
        yield batch;
        batch = [];
        size = 0;
      }
      batch.push(line);
      size += line.content.length;
    }
    if (batch.length) {yield batch;}
  }
}

/** Lines that another program keeps, until now. */
async function* readLogLines(container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions,
  assembler: ContainerLogLineAssembler, signal: AbortSignal): AsyncGenerator<readonly ContainerLogLine[], void, void> {
  if (!options.tail || signal.aborted) {return;}
  const tail = options.tail === Infinity ? undefined : new ExternalLogTail(options.tail);
  try {
    for await (const chunk of externalLog(container, runtime, { ...options, follow: false, signal })) {
      if (signal.aborted) {return;}
      if (!options.streams.includes(chunk.stream)) {continue;}
      const read = filterContainerLogLines(assembler.append([chunk]), options);
      if (tail) {tail.append(read);}
      else {yield read;}
    }
  } catch (error) {
    if (!signal.aborted) {throw error;}
  }
  if (tail && !signal.aborted) {
    tail.append(filterContainerLogLines(assembler.flush(), options));
    yield* tail.batches();
  }
}

/** Lines that another program keeps, as they come. */
async function* followedLogLines(container: StoredContainer, runtime: RuncRuntime, options: ContainerLogOptions,
  assembler: ContainerLogLineAssembler, signal: AbortSignal): AsyncGenerator<readonly ContainerLogLine[], void, void> {
  const journal = containerLogConfig(container).type === 'journald';
  const requestedFollow = !journal || (await runtime.refreshState(container.id)).state.running;
  const remaining = options.until === undefined ? undefined : options.until - Date.now();
  const follow = requestedFollow && (remaining === undefined || remaining > 0);
  const deadline = new AbortController();
  const timer = follow && remaining !== undefined && remaining <= 2_147_483_647
    ? setTimeout(() => deadline.abort(), remaining) : undefined;
  timer?.unref();
  const reading = AbortSignal.any([signal, deadline.signal]);
  let checking = false;
  let stopped = false;
  const monitor = journal && follow ? setInterval(() => {
    if (checking) {return;}
    checking = true;
    void runtime.refreshState(container.id).then((current) => {
      if (!current.state.running || current.state.startedAt !== container.state.startedAt) {
        if (stopped) {deadline.abort();}
        stopped = true;
      }
    }, () => deadline.abort()).finally(() => {checking = false;});
  }, STATE_INTERVAL) : undefined;
  monitor?.unref();
  try {
    for await (const chunk of externalLog(container, runtime, { ...options, follow, signal: reading })) {
      if (reading.aborted) {return;}
      if (options.streams.includes(chunk.stream)) {yield filterContainerLogLines(assembler.append([chunk]), options);}
    }
  } catch (error) {
    if (!reading.aborted) {throw error;}
  } finally {
    if (timer) {clearTimeout(timer);}
    if (monitor) {clearInterval(monitor);}
  }
}

/** The log of a container whose driver has it kept by the journal or by a plugin. */
export function externalLog(container: StoredContainer, runtime: RuncRuntime, options: PluginReadOptions): AsyncIterable<LogChunk> {
  return containerLogConfig(container).type === 'journald' ? readJournalLogs(container, options) : runtime.readPluginLogs(container, options);
}

type BegunLine = { time?: number; parts: Buffer[]; size: number; continued?: boolean; joined?: boolean; cut?: boolean };

/** Joins the parts of a line that is stored in several records. */
class ContainerLogLineAssembler {
  private readonly begun = new Map<ContainerLogStream, BegunLine>();
  missingStart = false;

  discard(stream: ContainerLogStream): void {this.begun.delete(stream);}

  append(chunks: readonly LogChunk[]): ContainerLogLine[] {
    const lines: ContainerLogLine[] = [];
    for (const chunk of chunks) {
      const { stream, time, content, continues, ends } = chunk;
      // A clean close writes an empty continuation. After an abrupt stop,
      // the next new record on this stream also ends the previous line.
      const terminator = continues && ends && !content.length;
      if (terminator || (continues === false && this.begun.size)) {
        const previous = this.begun.get(stream);
        // Older json-file writers had no continuation flag. The entries
        // of a long line in one write share their original timestamp.
        if (previous && (terminator || previous.time !== time)) {
          if (previous.size) {lines.push(finishContainerLogLine(stream, previous));}
          this.begun.delete(stream);
        } else if (terminator) {this.missingStart = true;}
        if (terminator) {continue;}
      }
      // A complete driver record already has everything needed for a single line.
      if (!continues && !this.begun.has(stream) && content[content.length - 1] === 0x0a && content.indexOf(0x0a) === content.length - 1) {
        lines.push(chunk);
        continue;
      }
      for (let start = 0; start < content.length;) {
        const newline = content.indexOf(0x0a, start);
        const end = newline < 0 ? content.length : newline + 1;
        const part = content.subarray(start, end);
        const begun = this.begun.get(stream);
        const line: BegunLine = begun ?? { ...(time !== undefined ? { time } : {}), parts: [], size: 0, ...(continues && !start ? { cut: true } : {}) };
        if (begun) {line.joined = true;}
        line.parts.push(part);
        line.size += part.length;
        const complete = newline >= 0 || ends;
        if (complete) {lines.push(finishContainerLogLine(stream, line));}
        else if (line.size >= MAX_LINE) {lines.push({ ...finishContainerLogLine(stream, line), more: true });}
        if (complete) {this.begun.delete(stream);}
        else {this.begun.set(stream, line.size >= MAX_LINE ? { ...line, parts: [], size: 0, continued: true } : line);}
        start = end;
      }
    }
    return lines;
  }

  flush(): ContainerLogLine[] {
    const lines = [...this.begun].filter(([, { size }]) => size).map(([stream, line]) => finishContainerLogLine(stream, line));
    this.begun.clear();
    this.missingStart = false;
    return lines;
  }
}

function finishContainerLogLine(stream: ContainerLogStream, { parts, size: _, ...line }: BegunLine): ContainerLogLine {
  return { stream, ...line, content: parts.length === 1 ? parts[0]! : Buffer.concat(parts) };
}

function filterContainerLogLines(lines: readonly ContainerLogLine[], options: ContainerLogOptions): readonly ContainerLogLine[] {
  if (options.since === undefined && options.until === undefined) {return lines;}
  return lines.filter((line) => {
    if (line.time === undefined) {return options.since === undefined && options.until === undefined;}
    return (options.since === undefined || line.time >= options.since)
      && (options.until === undefined || line.time < options.until);
  });
}

function selectContainerLogTail(lines: readonly ContainerLogLine[], tail: number): readonly ContainerLogLine[] {
  if (tail === Infinity || lines.length <= tail) {return lines;}
  return tail === 0 ? [] : lines.slice(-tail);
}

/** Lines in a write batch often share a timestamp. Format each run just once. */
function logPrefixes(lines: readonly ContainerLogLine[], options: ContainerLogOptions): (Buffer | undefined)[] {
  const details = options.details === undefined ? '' : options.details + ' ';
  const detailsOnly = details ? Buffer.from(details) : undefined;
  let previous: number | undefined;
  let prefix: Buffer | undefined;
  return lines.map((line) => {
    if (line.continued) {return undefined;}
    if (!options.timestamps || line.time === undefined) {return detailsOnly;}
    if (line.time !== previous) {
      previous = line.time;
      prefix = Buffer.from(formatLogTime(line.time) + ' ' + details);
    }
    return prefix;
  });
}

function encodeContainerLogLines(lines: readonly ContainerLogLine[], options: ContainerLogOptions): Buffer {
  const prefixes = options.timestamps || options.details !== undefined ? logPrefixes(lines, options) : undefined;
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    const length = (prefixes?.[i]?.length ?? 0) + lines[i]!.content.length;
    size += length + (options.tty ? 0 : 8 * Math.ceil(length / MAX_FRAME));
  }

  // Write headers and payloads straight into the batch, even when a prefix spans frames.
  const output = Buffer.allocUnsafe(size);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const { stream, content } = lines[i]!;
    const prefix = prefixes?.[i];
    const prefixLength = prefix?.length ?? 0;
    const length = prefixLength + content.length;
    for (let start = 0; start < length;) {
      const end = options.tty ? length : Math.min(start + MAX_FRAME, length);
      if (!options.tty) {
        output.writeUInt32BE(stream * 0x1000000, offset);
        output.writeUInt32BE(end - start, offset + 4);
        offset += 8;
      }
      if (prefix && start < prefixLength) {offset += prefix.copy(output, offset, start, Math.min(end, prefixLength));}
      if (end > prefixLength) {offset += content.copy(output, offset, Math.max(0, start - prefixLength), end - prefixLength);}
      start = end;
    }
  }
  return output;
}
