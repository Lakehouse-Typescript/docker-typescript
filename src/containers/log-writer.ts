import { createReadStream, createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { access, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { type LogConfig, containerLogConfig, parseLogConfig } from './log-config.js';
import { driverLogPath, encodeDriverLog, encodeJsonLogBatch, encodeLocalLogBatch, type PartialLog } from './log-format.js';
import { readLogFormat, readLogIndex } from './log-index.js';
import { SyslogTransport } from './syslog.js';
import { GelfTransport } from './gelf.js';
import { FluentTransport } from './fluentd.js';
import { SplunkTransport } from './splunk.js';
import { JournalTransport } from './journald.js';
import { LogPluginTransport, type LogPluginClient } from './log-plugin.js';
import { type StoredContainer } from './types.js';
import { containerLogEventsPath, isMissingLogFile, listLogSegments, logSegment, logSegmentsDirectory, type LogPaths, type LogSegment } from './log-storage.js';
export { containerLogEventsPath } from './log-storage.js';

export type ContainerLogStream = 1 | 2;
export type ContainerLogEvent = Readonly<{
  stream: ContainerLogStream; time: number; offset: number; length: number;
}>;

type LiveListener = (stream: ContainerLogStream, data: Buffer) => Promise<void>;
const liveListeners = new Map<string, Set<LiveListener>>();

export function subscribeLiveLogs(path: string, listener: LiveListener): () => void {
  const listeners = liveListeners.get(path) ?? new Set<LiveListener>();
  listeners.add(listener);
  liveListeners.set(path, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {liveListeners.delete(path);}
  };
}

type LogHandles = { stdout: FileHandle; stderr: FileHandle; events: FileHandle; driver: FileHandle;
  format: 'driver' | 'legacy'; stdoutOffset: number; stderrOffset: number; driverOffset: number };

async function openHandles(paths: LogPaths, config: LogConfig, attributes: Readonly<Record<string, string>>): Promise<LogHandles> {
  const opened: FileHandle[] = [];
  try {
    const stdout = await open(paths.stdoutPath, 'a+', 0o600); opened.push(stdout);
    const stderr = await open(paths.stderrPath, 'a+', 0o600); opened.push(stderr);
    const events = await open(containerLogEventsPath(paths.stdoutPath), 'a', 0o600); opened.push(events);
    const driver = await open(driverLogPath(paths, config.storageType!), 'a', 0o640); opened.push(driver);
    const [out, err, index, log] = await Promise.all([stdout.stat(), stderr.stat(), events.stat(), driver.stat()]);
    const existingFormat = await readLogFormat(containerLogEventsPath(paths.stdoutPath));
    if (existingFormat && existingFormat !== config.storageType) {throw new Error('Container log driver changed');}
    const format = existingFormat || (!index.size && !out.size && !err.size && !log.size) ? 'driver' : 'legacy';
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
        await driver.writeFile(encodeDriverLog(config, stream, entry, time, attributes, nextLogPartial(partials, stream, entry)));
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
  send(stream: ContainerLogStream, data: Buffer, time: number, partial?: PartialLog): void | Promise<void>;
  close(): void | Promise<void>;
};
type LogContext = Readonly<{ client?: LogPluginClient; container: StoredContainer }>;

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
        case 'awslogs': return (await import('./awslogs.js')).AwsLogsTransport.open(config.options, container, attributes, config.mode === 'non-blocking');
        case 'gcplogs': return (await import('./gcplogs.js')).GcpLogsTransport.open(config.options, container, attributes);
      }
    default: return undefined;
  }
}

export class ContainerLogWriter {
  readonly stdout: Writable;
  readonly stderr: Writable;
  private queue: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private pendingBytes = 0;
  private lastRemoteError = 0;
  private readonly partials = new Map<ContainerLogStream, PartialLog>();

  private constructor(
    private readonly paths: LogPaths, private readonly config: LogConfig,
    private handles: LogHandles | undefined, private segment: LogSegment | undefined,
    private readonly attributes: Readonly<Record<string, string>>, private readonly transport?: LogTransport,
  ) {
    this.stdout = this.createSink(1);
    this.stderr = this.createSink(2);
    this.stdout.on('error', () => undefined);
    this.stderr.on('error', () => undefined);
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

  async close(): Promise<void> {
    if (this.closePromise) {return this.closePromise;}
    if (!this.stdout.writableEnded) {this.stdout.end();}
    if (!this.stderr.writableEnded) {this.stderr.end();}
    this.closePromise = (async () => {
      const results = await Promise.allSettled([finished(this.stdout), finished(this.stderr)]);
      try {
        await this.queue;
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failure) {throw failure.reason;}
      } finally {
        try {await this.transport?.close();} finally {if (this.handles) {await closeHandles(this.handles);}}
      }
    })();
    return this.closePromise;
  }

  private createSink(stream: ContainerLogStream): Writable {
    return new Writable({
      write: (chunk: Buffer | string, encoding, callback) => {
        const data = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding);
        const operation = this.append(stream, data);
        if (this.config.mode === 'non-blocking') {void operation.catch(() => undefined); callback();}
        else {void operation.then(() => callback(), (error: Error) => callback(error));}
      },
    });
  }

  private append(stream: ContainerLogStream, data: Buffer): Promise<void> {
    if (!data.length) {return this.queue;}
    if (this.config.mode === 'non-blocking' && this.pendingBytes + data.length > this.config.bufferSize) {
      return Promise.resolve();
    }
    this.pendingBytes += data.length;
    const time = Date.now();
    const next = this.queue.then(async () => {
      if (!this.config.storageType && !this.transport) {
        await this.publishLive(stream, data);
        return;
      }
      const current = this.handles;
      if (this.config.type === 'json-file' && current?.format === 'driver' && !this.segment && !this.transport
        && !this.partials.has(stream)) {
        const batch = encodeJsonLogBatch(stream, data, time, this.attributes);
        if (batch) {
          await current.driver.writeFile(batch);
          current.driverOffset += batch.length;
          return;
        }
      }
      if (this.config.type === 'local' && current?.format === 'driver' && !this.transport && !this.partials.has(stream)) {
        const batch = encodeLocalLogBatch(stream, data, time, this.attributes);
        if (batch && (!this.segment || current.driverOffset + batch.length <= this.config.maxSize)) {
          await current.driver.writeFile(batch);
          current.driverOffset += batch.length;
          return;
        }
      }
      let handles = this.handles;
      let raw: Buffer[] = [], encoded: Buffer[] = [], index: Buffer[] = [];
      let rawBytes = 0, encodedBytes = 0;
      const flush = async (): Promise<void> => {
        if (!handles || !encodedBytes) {return;}
        if (handles.format === 'legacy') {
          await (stream === 1 ? handles.stdout : handles.stderr).writeFile(Buffer.concat(raw, rawBytes));
        }
        await handles.driver.writeFile(Buffer.concat(encoded, encodedBytes));
        if (handles.format === 'legacy') {
          await handles.events.writeFile(Buffer.concat(index));
          if (stream === 1) {handles.stdoutOffset += rawBytes;} else {handles.stderrOffset += rawBytes;}
        }
        handles.driverOffset += encodedBytes;
        raw = []; encoded = []; index = []; rawBytes = 0; encodedBytes = 0;
      };
      for (const entry of splitLogEntries(data)) {
        const partial = this.logPartial(stream, entry);
        if (this.transport) {
          try {await this.transport.send(stream, entry, time, partial);}
          catch (error) {
            if (Date.now() - this.lastRemoteError > 30_000) {
              this.lastRemoteError = Date.now();
              console.error(this.config.driverName + ' write failed:', error instanceof Error ? error.message : String(error));
            }
            continue;
          }
        }
        if (!this.config.storageType) {await this.publishLive(stream, entry); continue;}
        handles = this.handles!;
        if (this.segment && handles.driverOffset + encodedBytes > 0 && handles.driverOffset + encodedBytes >= this.config.maxSize) {
          await flush();
          await this.rotate();
          handles = this.handles!;
        }
        const record = encodeDriverLog(this.config, stream, entry, time, this.attributes, partial);
        encoded.push(record); encodedBytes += record.length;
        if (handles.format === 'legacy') {
          const offset = (stream === 1 ? handles.stdoutOffset : handles.stderrOffset) + rawBytes;
          raw.push(entry); rawBytes += entry.length;
          index.push(Buffer.from(JSON.stringify({ stream, time, offset, length: entry.length }) + '\n'));
        }
      }
      await flush();
    }).finally(() => {this.pendingBytes -= data.length;});
    // Keep the queue usable after a failed write while preserving the failure for its caller.
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async publishLive(stream: ContainerLogStream, data: Buffer): Promise<void> {
    const listeners = liveListeners.get(this.paths.stdoutPath);
    await Promise.all([...(listeners ?? [])].map(async (listener) => {
      try {await listener(stream, data);} catch {listeners?.delete(listener);}
    }));
  }

  private logPartial(stream: ContainerLogStream, entry: Buffer): PartialLog | undefined {
    return nextLogPartial(this.partials, stream, entry);
  }

  private async rotate(): Promise<void> {
    const previous = this.segment!;
    const format = this.handles!.format;
    await closeHandles(this.handles!);
    this.handles = undefined;
    const next = logSegment(this.paths.stdoutPath, previous.id + 1);
    await mkdir(dirname(next.stdoutPath), { mode: 0o700 });
    this.handles = await openHandles(next, this.config, this.attributes);
    this.segment = next;
    if (this.config.compress) {
      const paths = format === 'driver' ? [driverLogPath(previous, this.config.storageType!)]
        : [previous.stdoutPath, previous.stderrPath, driverLogPath(previous, this.config.storageType!)];
      await Promise.all(paths
        .map(compressLogStream)).catch((error: unknown) => {
        console.error('Log compression failed:', error instanceof Error ? error.message : String(error));
      });
    }
    const segments = await listLogSegments(this.paths);
    await Promise.all(segments.slice(0, Math.max(0, segments.length - Math.max(1, this.config.maxFiles)))
      .map((segment) => rm(dirname(segment.stdoutPath), { recursive: true, force: true })));
  }
}

function nextLogPartial(partials: Map<ContainerLogStream, PartialLog>, stream: ContainerLogStream, entry: Buffer): PartialLog | undefined {
  const previous = partials.get(stream);
  const last = entry.at(-1) === 0x0a;
  if (!previous && last) {return undefined;}
  const partial = { id: previous?.id ?? randomUUID().replaceAll('-', ''), ordinal: (previous?.ordinal ?? 0) + 1, last };
  if (last) {partials.delete(stream);} else {partials.set(stream, partial);}
  return partial;
}

function* splitLogEntries(data: Buffer): Generator<Buffer> {
  for (let start = 0; start < data.length;) {
    const newline = data.indexOf(0x0a, start);
    const end = Math.min(newline < 0 ? data.length : newline + 1, start + 16 * 1024);
    yield data.subarray(start, end);
    start = end;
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
