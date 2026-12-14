import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

export type ContainerLogStream = 1 | 2;

export type ContainerLogEvent = Readonly<{
  stream: ContainerLogStream;
  time: number;
  offset: number;
  length: number;
}>;

export function containerLogEventsPath(stdoutPath: string): string {
  return join(dirname(stdoutPath), 'log-events.jsonl');
}

export class ContainerLogWriter {
  readonly stdout: Writable;
  readonly stderr: Writable;
  private queue: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private stdoutOffset: number;
  private stderrOffset: number;

  private constructor(
    private readonly stdoutHandle: FileHandle,
    private readonly stderrHandle: FileHandle,
    private readonly eventsHandle: FileHandle,
    stdoutOffset: number,
    stderrOffset: number,
  ) {
    this.stdoutOffset = stdoutOffset;
    this.stderrOffset = stderrOffset;
    this.stdout = this.createSink(1);
    this.stderr = this.createSink(2);
    this.stdout.on('error', () => undefined);
    this.stderr.on('error', () => undefined);
  }

  static async open(stdoutPath: string, stderrPath: string): Promise<ContainerLogWriter> {
    const opened: FileHandle[] = [];
    try {
      const stdout = await open(stdoutPath, 'a', 0o600);
      opened.push(stdout);
      const stderr = await open(stderrPath, 'a', 0o600);
      opened.push(stderr);
      const events = await open(containerLogEventsPath(stdoutPath), 'a', 0o600);
      opened.push(events);
      const [stdoutStat, stderrStat] = await Promise.all([stdout.stat(), stderr.stat()]);
      if ((await events.stat()).size === 0) {
        await events.writeFile(JSON.stringify({
          version: 1,
          base: { stdout: stdoutStat.size, stderr: stderrStat.size },
        }) + '\n');
      }
      return new ContainerLogWriter(stdout, stderr, events, stdoutStat.size, stderrStat.size);
    } catch (error) {
      await Promise.all(opened.map((handle) => handle.close().catch(() => undefined)));
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {return this.closePromise;}
    if (!this.stdout.writableEnded) {this.stdout.end();}
    if (!this.stderr.writableEnded) {this.stderr.end();}
    this.closePromise = (async (): Promise<void> => {
      let failure: unknown;
      try {
        const results = await Promise.allSettled([
          finished(this.stdout),
          finished(this.stderr),
          this.queue,
        ]);
        failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')?.reason;
      } finally {
        await Promise.all([
          this.stdoutHandle.close(),
          this.stderrHandle.close(),
          this.eventsHandle.close(),
        ]);
      }
      if (failure !== undefined) {throw failure;}
    })();
    return this.closePromise;
  }

  private createSink(stream: ContainerLogStream): Writable {
    return new Writable({
      write: (chunk: Buffer | string, encoding, callback) => {
        const data = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding);
        void this.append(stream, data).then(() => callback(), (error: Error) => callback(error));
      },
    });
  }

  private append(stream: ContainerLogStream, data: Buffer): Promise<void> {
    if (data.length === 0) {return this.queue;}
    const offset = stream === 1 ? this.stdoutOffset : this.stderrOffset;
    if (stream === 1) {this.stdoutOffset += data.length;}
    else {this.stderrOffset += data.length;}
    const event: ContainerLogEvent = { stream, time: Date.now(), offset, length: data.length };
    const next = this.queue.then(async () => {
      const output = stream === 1 ? this.stdoutHandle : this.stderrHandle;
      await output.writeFile(data);
      await this.eventsHandle.writeFile(JSON.stringify(event) + '\n');
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
