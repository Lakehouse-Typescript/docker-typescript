import { createReadStream, createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { access, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { type LogConfig, containerLogConfig, parseLogConfig } from './log-config.js';
import { findLogFileEnd } from './log-driver-reader.js';
import { driverLogPath, encodeDriverLog, encodeJsonLogBatch, encodeLocalLogBatch, MAX_LOG_ENTRY, type PartialLog } from './log-format.js';
import { readLogFormat, readLogIndex } from './log-index.js';
import { SyslogTransport } from './syslog.js';
import { GelfTransport } from './gelf.js';
import { FluentTransport } from './fluentd.js';
import { SplunkTransport } from './splunk.js';
import { JournalTransport } from './journald.js';
import { LogPluginTransport, type LogPluginClient } from './log-plugin.js';
import { type StoredContainer } from './types.js';
import { logTime } from './log-time.js';
import { openLiveOutput, publishLiveOutput, type LogPosition, type OutputPart, type OutputSource } from './live-output.js';
import { announceLogRemoval, containerLogEventsPath, isMissingLogFile, listLogSegments, logSegment, logSegmentsDirectory, type LogPaths, type LogSegment } from './log-storage.js';
export { containerLogEventsPath } from './log-storage.js';

export type ContainerLogStream = 1 | 2;
export type ContainerLogEvent = Readonly<{
  stream: ContainerLogStream; time: number; offset: number; length: number;
}>;

type LogHandles = { stdout: FileHandle; stderr: FileHandle; events: FileHandle; driver: FileHandle;
  format: 'driver' | 'legacy'; stdoutOffset: number; stderrOffset: number; driverOffset: number };

async function openHandles(paths: LogPaths, config: LogConfig, attributes: Readonly<Record<string, string>>): Promise<LogHandles> {
  const opened: FileHandle[] = [];
  try {
    const stdout = await open(paths.stdoutPath, 'a+', 0o600); opened.push(stdout);
    const stderr = await open(paths.stderrPath, 'a+', 0o600); opened.push(stderr);
    const events = await open(containerLogEventsPath(paths.stdoutPath), 'a', 0o600); opened.push(events);
    const driver = await open(driverLogPath(paths, config.storageType!), 'a+', 0o640); opened.push(driver);
    const [out, err, index, log] = await Promise.all([stdout.stat(), stderr.stat(), events.stat(), driver.stat()]);
    const existingFormat = await readLogFormat(containerLogEventsPath(paths.stdoutPath));
    if (existingFormat && existingFormat !== config.storageType) {throw new Error('Container log driver changed');}
    const format = existingFormat || (!index.size && !out.size && !err.size && !log.size) ? 'driver' : 'legacy';
    if (log.size) {
      // What comes after half a record could not be read.
      const end = await findLogFileEnd(driver, config.storageType!);
      if (end < log.size) {await driver.truncate(end);}
    }
    if (!index.size) {
      await events.writeFile(JSON.stringify(format === 'driver'
        ? { version: 2, driver: config.storageType }
        : { version: 1, base: { stdout: out.size, stderr: err.size } }) + '\n');
    }
    if (format === 'legacy' && !log.size && out.size + err.size > 0) {
      await restoreDriverLog(paths, config, attributes, stdout, stderr, driver, out.size, err.size);
    }
    return { stdout, stderr, events, driver, format, stdoutOffset: out.size, stderrOffset: err.size, driverOffset: (await driver.stat()).size };
  } catch (error) {
    await Promise.all(opened.map((handle) => handle.close().catch(() => undefined)));
    throw error;
  }
}

async function closeHandles(handles: LogHandles): Promise<void> {
  await Promise.all([handles.stdout.close(), handles.stderr.close(), handles.events.close(), handles.driver.close()]);
}

async function restoreDriverLog(paths: LogPaths, config: LogConfig, attributes: Readonly<Record<string, string>>,
  stdout: FileHandle, stderr: FileHandle, driver: FileHandle, stdoutSize: number, stderrSize: number): Promise<void> {
  const index = await readLogIndex(containerLogEventsPath(paths.stdoutPath));
  const partials = new Map<ContainerLogStream, PartialLog>();
  const copy = async (stream: ContainerLogStream, start: number, end: number, time: number): Promise<void> => {
    const handle = stream === 1 ? stdout : stderr;
    for (let offset = start; offset < end;) {
      const buffer = Buffer.allocUnsafe(Math.min(16 * 1024, end - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) {break;}
      for (const entry of splitLogEntries(buffer.subarray(0, bytesRead))) {
        await driver.writeFile(encodeDriverLog(config, stream, entry, time, attributes, nextLogPartial(partials, stream, entry, time)));
      }
      offset += bytesRead;
    }
  };
  const time = Date.now();
  await copy(1, 0, index.base?.stdout ?? index.events.find((event) => event.stream === 1)?.offset ?? stdoutSize, time);
  await copy(2, 0, index.base?.stderr ?? index.events.find((event) => event.stream === 2)?.offset ?? stderrSize, time);
  for (const event of index.events) {await copy(event.stream, event.offset, event.offset + event.length, event.time);}
}

type LogTransport = {
  readonly position?: LogPosition['journal'];
  send(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): void | Promise<void>;
  close(): void | Promise<void>;
};
type LogContext = Readonly<{ client?: LogPluginClient; container: StoredContainer }>;

const cloudDrivers = {
  awslogs: ['@aws-sdk/client-cloudwatch-logs', '@aws-sdk/credential-provider-http', '@aws-sdk/credential-provider-imds'],
  gcplogs: ['google-auth-library', 'gcp-metadata'],
};

async function loadCloudDriver<T>(name: keyof typeof cloudDrivers, module: Promise<T>): Promise<T> {
  try {
    return await module;
  } catch (error) {
    const packages = cloudDrivers[name];
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND' &&
        packages.some((pkg) => error.message.includes(`package '${pkg}'`))) {
      throw new Error(`For ${name}, run npm install ${packages.join(' ')} alongside docker-typescript`, { cause: error });
    }
    throw error;
  }
}

async function openLogTransport(config: LogConfig, attributes: Readonly<Record<string, string>>, defaultTag: string,
  context?: LogContext): Promise<LogTransport | undefined> {
  const container = context?.container;
  switch (config.type) {
    case 'syslog': return SyslogTransport.open(config.options, attributes.tag ?? defaultTag);
    case 'splunk': return SplunkTransport.open(config.options, attributes, defaultTag);
    case 'plugin':
      if (!context?.client) {throw new Error('Logging plugins are unavailable');}
      return LogPluginTransport.open(context.client, context.container, config);
    case 'journald':
    case 'gelf':
    case 'fluentd':
    case 'awslogs':
    case 'gcplogs':
      if (!container) {throw new Error('Container logging identity is unavailable');}
      switch (config.type) {
        case 'journald': return JournalTransport.open(container, attributes.tag ?? defaultTag, attributes);
        case 'gelf': return GelfTransport.open(config.options, container, attributes, defaultTag);
        case 'fluentd': return FluentTransport.open(config.options, container, attributes, defaultTag);
        case 'awslogs': return (await loadCloudDriver('awslogs', import('./awslogs.js'))).AwsLogsTransport.open(config.options, container, attributes, config.mode === 'non-blocking');
        case 'gcplogs': return (await loadCloudDriver('gcplogs', import('./gcplogs.js'))).GcpLogsTransport.open(config.options, container, attributes);
      }
    default: return undefined;
  }
}

/** How often to look whether a container has ended while clients are slow to read its output. */
const WAIT_CHECK_INTERVAL = 200;
/** How long a failure that repeats is not reported again. */
const REPORT_INTERVAL = 30_000;
/** Flush large writes in batches without splitting an encoded record. */
const WRITE_BATCH_BYTES = 1024 * 1024;

/** Writes what a container prints to its log and passes it on to attached clients. A log that fails does not stop the container. */
export class ContainerLogWriter implements OutputSource {
  readonly stdout: Writable;
  readonly stderr: Writable;
  private queue: Promise<unknown> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private compression: Promise<void> = Promise.resolve();
  private pendingBytes = 0;
  private lastTime = logTime();
  /** Entries from here on have at least this time. */
  private earliestTime = 0;
  private readonly reports = new Map<string, number>();
  private readonly partials = new Map<ContainerLogStream, PartialLog>();
  private readonly unfinished = new Map<ContainerLogStream, Buffer>();
  private readonly endOutput: () => void;
  /** The writes that wait for attached clients to read, until the container has ended. */
  private waiting: Set<() => void> | undefined = new Set();
  private waitCheck: NodeJS.Timeout | undefined;
  private isRunning: () => Promise<boolean> = () => Promise.resolve(true);

  private constructor(
    private readonly paths: LogPaths, private readonly config: LogConfig,
    private handles: LogHandles | undefined, private segment: LogSegment | undefined,
    private readonly attributes: Readonly<Record<string, string>>, private readonly transport?: LogTransport,
  ) {
    this.stdout = this.createSink(1);
    this.stderr = this.createSink(2);
    this.endOutput = openLiveOutput(paths.stdoutPath, this);
  }

  static async open(stdoutPath: string, stderrPath: string, logConfig?: unknown,
    attributes: Readonly<Record<string, string>> = {}, defaultTag = 'container',
    pluginContext?: LogContext): Promise<ContainerLogWriter> {
    const config = pluginContext ? containerLogConfig(pluginContext.container) : parseLogConfig(logConfig, true);
    const paths = { stdoutPath, stderrPath };
    let segment: LogSegment | undefined;
    if (config.storageType && config.maxSize >= 0) {
      await mkdir(logSegmentsDirectory(stdoutPath), { recursive: true, mode: 0o700 });
      const segments = await listLogSegments(paths);
      segment = segments.at(-1) ?? logSegment(stdoutPath, 1);
      const compressed = await Promise.all([segment.stdoutPath, segment.stderrPath, driverLogPath(segment, config.storageType)].map((path) =>
        access(path + '.gz').then(() => true, () => false)));
      if (compressed.some(Boolean)) {segment = logSegment(stdoutPath, segment.id + 1);}
      await mkdir(dirname(segment.stdoutPath), { recursive: true, mode: 0o700 });
    }
    const transport = await openLogTransport(config, attributes, defaultTag, pluginContext);
    try {
      const handles = config.storageType ? await openHandles(segment ?? paths, config, attributes) : undefined;
      return new ContainerLogWriter(paths, config, handles, segment, attributes, transport);
    } catch (error) {
      try {await transport?.close();} catch { /* Preserve the file initialization error. */ }
      throw error;
    }
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.stopWaitingForClients();
      for (const sink of [this.stdout, this.stderr]) {if (!sink.writableEnded) {sink.end();}}
      try {
        await Promise.all([finished(this.stdout), finished(this.stderr)]);
        await this.queue;
      } finally {
        try {await this.transport?.close();}
        finally {
          try {if (this.handles) {await closeHandles(this.handles);}} finally {this.endOutput();}
          await this.compression;
        }
      }
    })();
    return this.closePromise;
  }

  unfinishedLines(): readonly OutputPart[] {
    return [...this.unfinished].map(([stream, data]) => ({ stream, data }));
  }

  afterEarlierOutput<T>(read: (last?: LogPosition) => Promise<T>): Promise<T> {
    // Programs that keep a log tell its entries apart by their time, some only by the millisecond.
    const time = Math.floor(this.lastTime);
    this.earliestTime = time + 1;
    const result = this.queue.then(() => read({ time, journal: this.transport?.position }));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private createSink(stream: ContainerLogStream): Writable {
    return new Writable({
      write: (chunk: Buffer | string, encoding, callback) => {
        const data = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding);
        const published = this.publish(stream, data);
        const logged = this.log(stream, this.takeEntries(stream, data));
        const saved = this.config.mode === 'non-blocking' ? undefined : logged;
        const ready = published && saved ? Promise.all([published, saved]) : published ?? saved;
        if (ready) {void ready.then(() => callback());}
        else {callback();}
      },
      final: (callback) => {
        const rest = this.unfinished.get(stream);
        this.unfinished.delete(stream);
        const logged = rest ? this.log(stream, rest) : this.finishPartial(stream);
        void logged.then(() => callback());
      },
    });
  }

  /** An exact multiple of MAX_LOG_ENTRY has no short final record. Close it
   * with an empty continuation in storage, without publishing any new bytes. */
  private finishPartial(stream: ContainerLogStream): Promise<unknown> {
    this.queue = this.queue.then(async () => {
      const previous = this.partials.get(stream);
      if (!previous || this.handles?.format !== 'driver') {return;}
      const end = { ...previous, ordinal: previous.ordinal + 1 };
      const record = encodeDriverLog(this.config, stream, Buffer.alloc(0), end.time, {}, end);
      await writeDriverLog(this.handles, this.config.storageType!, record);
    }).catch((error: unknown) => this.report('Container log write failed:', error));
    return this.queue;
  }

  /**
   * Tells how to find out whether the container still runs. A client that does not read slows a container down, but it
   * does not keep one from ending, although the runtime waits until all output is taken.
   */
  watchContainer(isRunning: () => Promise<boolean>): void {this.isRunning = isRunning;}

  /** What the clients have not read then waits in memory. */
  private stopWaitingForClients(): void {
    const { waiting } = this;
    this.waiting = undefined;
    clearInterval(this.waitCheck);
    for (const resolve of waiting ?? []) {resolve();}
  }

  private publish(stream: ContainerLogStream, data: Buffer): Promise<void> | undefined {
    const published = publishLiveOutput(this.paths.stdoutPath, stream, data);
    const { waiting } = this;
    if (!published || !waiting) {return undefined;}
    this.waitCheck ??= setInterval(() => {void this.checkWaiting();}, WAIT_CHECK_INTERVAL).unref();
    return new Promise((resolve) => {
      waiting.add(resolve);
      void published.then(() => {waiting.delete(resolve); resolve();});
    });
  }

  private async checkWaiting(): Promise<void> {
    if (!this.waiting?.size) {
      clearInterval(this.waitCheck);
      this.waitCheck = undefined;
    } else if (!await this.isRunning()) {this.stopWaitingForClients();}
  }

  /** Returns the lines that are complete now, and the full parts of a line that is too long for one entry. */
  private takeEntries(stream: ContainerLogStream, data: Buffer): Buffer {
    const begun = this.unfinished.get(stream);
    const bytes = begun ? Buffer.concat([begun, data]) : data;
    const lines = bytes.lastIndexOf(0x0a) + 1;
    const rest = (bytes.length - lines) % MAX_LOG_ENTRY;
    if (rest) {this.unfinished.set(stream, Buffer.from(bytes.subarray(bytes.length - rest)));} else {this.unfinished.delete(stream);}
    return bytes.subarray(0, bytes.length - rest);
  }

  /** Adds entries to the log. The result only tells when that is done, not whether it worked. */
  private log(stream: ContainerLogStream, entries: Buffer): Promise<unknown> {
    if (!this.config.storageType && !this.transport) {return Promise.resolve();}
    const data = this.config.mode === 'non-blocking' ? this.fitting(entries) : entries;
    if (!data.length) {return Promise.resolve();}
    this.pendingBytes += data.length;
    const time = Math.max(logTime(), this.transport ? this.earliestTime : 0);
    this.lastTime = time;
    this.queue = this.queue.then(() => this.write(stream, data, time))
      .catch((error: unknown) => this.report('Container log write failed:', error))
      .finally(() => {this.pendingBytes -= data.length;});
    return this.queue;
  }

  /** The entries that still have room in the buffer. A single entry always has if the buffer is empty. */
  private fitting(entries: Buffer): Buffer {
    const room = this.config.bufferSize - this.pendingBytes;
    if (entries.length <= room) {return entries;}
    let length = 0;
    for (const entry of splitLogEntries(entries)) {
      if (length + entry.length > room && (length || this.pendingBytes)) {break;}
      length += entry.length;
    }
    return entries.subarray(0, length);
  }

  private async write(stream: ContainerLogStream, data: Buffer, time: number): Promise<void> {
    let rest = data;
    if (!this.transport) {
      if (this.partials.has(stream)) {
        // Only the first line continues the earlier write. Keep all of its
        // records in the normal batching path with the original timestamp.
        const newline = rest.indexOf(0x0a);
        if (newline < 0 || newline + 1 === rest.length) {return this.writeEntries(stream, rest, time);}
        await this.writeEntries(stream, rest.subarray(0, newline + 1), time);
        rest = rest.subarray(newline + 1);
      }
      const batch = this.encodeBatch(stream, rest, time);
      if (batch) {
        await writeDriverLog(this.handles!, this.config.storageType!, batch);
        return;
      }
    }
    await this.writeEntries(stream, rest, time);
  }

  private encodeBatch(stream: ContainerLogStream, data: Buffer, time: number): Buffer | undefined {
    if (this.handles?.format !== 'driver') {return undefined;}
    const batch = (this.config.storageType === 'local' ? encodeLocalLogBatch : encodeJsonLogBatch)(stream, data, time, this.attributes);
    return batch && this.segment && this.handles.driverOffset + batch.length > this.config.maxSize ? undefined : batch;
  }

  private async writeEntries(stream: ContainerLogStream, data: Buffer, now: number): Promise<void> {
    let raw: Buffer[] = [], encoded: Buffer[] = [], index: Buffer[] = [];
    let rawBytes = 0, encodedBytes = 0;
    const flush = async (): Promise<void> => {
      const { handles } = this;
      if (!handles || !encodedBytes) {return;}
      const records = encoded.length === 1 ? encoded[0]! : Buffer.concat(encoded, encodedBytes);
      const lines = handles.format === 'legacy' ? Buffer.concat(raw, rawBytes) : undefined;
      const events = handles.format === 'legacy' ? Buffer.concat(index) : undefined;
      raw = []; encoded = []; index = []; rawBytes = 0; encodedBytes = 0;
      if (lines) {await (stream === 1 ? handles.stdout : handles.stderr).writeFile(lines);}
      await writeDriverLog(handles, this.config.storageType!, records);
      if (events && lines) {
        await handles.events.writeFile(events);
        if (stream === 1) {handles.stdoutOffset += lines.length;} else {handles.stderrOffset += lines.length;}
      }
    };
    for (const entry of splitLogEntries(data)) {
      const partial = nextLogPartial(this.partials, stream, entry, now);
      const time = partial?.time ?? now;
      if (this.transport) {
        try {await this.transport.send(stream, entry, Math.floor(time), partial);}
        catch (error) {
          this.report(this.config.driverName + ' write failed:', error);
          continue;
        }
      }
      if (!this.handles) {continue;}
      if (this.segment && this.handles.driverOffset + encodedBytes > 0 && this.handles.driverOffset + encodedBytes >= this.config.maxSize) {
        await flush();
        await this.rotate().catch((error: unknown) => this.report('Container log rotation failed:', error));
      }
      const record = encodeDriverLog(this.config, stream, entry, time, this.attributes, partial);
      encoded.push(record); encodedBytes += record.length;
      if (this.handles.format === 'legacy') {
        const offset = (stream === 1 ? this.handles.stdoutOffset : this.handles.stderrOffset) + rawBytes;
        raw.push(entry); rawBytes += entry.length;
        index.push(Buffer.from(JSON.stringify({ stream, time, offset, length: entry.length }) + '\n'));
      }
      if (encodedBytes >= WRITE_BATCH_BYTES) {await flush();}
    }
    await flush();
  }

  private report(what: string, error: unknown): void {
    if (Date.now() - (this.reports.get(what) ?? 0) <= REPORT_INTERVAL) {return;}
    this.reports.set(what, Date.now());
    console.error(what, error instanceof Error ? error.message : String(error));
  }

  /** Goes on with a new file. The old one stays in use if that fails. */
  private async rotate(): Promise<void> {
    const previous = this.segment!;
    const handles = this.handles!;
    const next = logSegment(this.paths.stdoutPath, previous.id + 1);
    await mkdir(dirname(next.stdoutPath), { recursive: true, mode: 0o700 });
    this.handles = await openHandles(next, this.config, this.attributes).catch(async (error: unknown) => {
      await rm(dirname(next.stdoutPath), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    });
    this.segment = next;
    await closeHandles(handles);
    // The container goes on while a file is compressed, but not faster than that.
    await this.compression;
    const segments = await listLogSegments(this.paths);
    const old = segments.slice(0, Math.max(0, segments.length - Math.max(1, this.config.maxFiles)));
    if (old.length) {
      await announceLogRemoval(this.paths.stdoutPath);
      await Promise.all(old.map((segment) => rm(dirname(segment.stdoutPath), { recursive: true, force: true })));
    }
    if (this.config.compress) {
      const paths = handles.format === 'driver' ? [driverLogPath(previous, this.config.storageType!)]
        : [previous.stdoutPath, previous.stderrPath, driverLogPath(previous, this.config.storageType!)];
      this.compression = Promise.all(paths.map(compressLogStream))
        .then(() => undefined, (error: unknown) => this.report('Log compression failed:', error));
    }
  }
}

async function writeDriverLog(handles: LogHandles, driver: 'json-file' | 'local', records: Buffer): Promise<void> {
  try {
    await handles.driver.writeFile(records);
    handles.driverOffset += records.length;
  } catch (error) {
    // Half a record would make the ones after it unreadable. Those before it stay, because someone may have read them.
    await findLogFileEnd(handles.driver, driver, handles.driverOffset).then(async (end) => {
      await handles.driver.truncate(end);
      handles.driverOffset = end;
    }).catch(() => undefined);
    throw error;
  }
}

/** What makes an entry a part of a longer line. All parts have the time of the first. */
function nextLogPartial(partials: Map<ContainerLogStream, PartialLog>, stream: ContainerLogStream, entry: Buffer, now: number): PartialLog | undefined {
  const previous = partials.get(stream);
  const last = entry.at(-1) === 0x0a;
  if (!previous && last) {return undefined;}
  const partial = { id: previous?.id ?? randomUUID().replaceAll('-', ''), ordinal: (previous?.ordinal ?? 0) + 1, last, time: previous?.time ?? now };
  if (last) {partials.delete(stream);} else {partials.set(stream, partial);}
  return partial;
}

function* splitLogEntries(data: Buffer): Generator<Buffer> {
  for (let start = 0; start < data.length;) {
    const newline = data.indexOf(0x0a, start);
    const lineEnd = newline < 0 ? data.length : newline + 1;
    // Find each newline once, even if the line spans hundreds of entries.
    while (start < lineEnd) {
      const end = Math.min(lineEnd, start + MAX_LOG_ENTRY);
      yield data.subarray(start, end);
      start = end;
    }
  }
}

async function compressLogStream(path: string): Promise<void> {
  const temporary = path + '.gz.tmp';
  try {
    await pipeline(createReadStream(path), createGzip(), createWriteStream(temporary, { mode: 0o600 }));
    await rename(temporary, path + '.gz');
    await rm(path);
  } catch (error) {
    await rm(temporary, { force: true });
    if (!isMissingLogFile(error)) {throw error;}
  }
}
