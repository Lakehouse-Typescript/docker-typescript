import { type Readable } from 'node:stream';

type Forward = (chunk: Buffer) => void;
type Attach = () => void;
type HeldChunk = Readonly<{ forward: Forward; chunk: Buffer }>;
type HeldSource = Readonly<{ source: Readable; onData: (chunk: Buffer) => void; attach: Attach }>;

const MAX_HELD_BYTES = 1024 * 1024;

/**
 * Holds the output of a runtime command until it is known whether the command started a process. Until then
 * the runtime writes its own errors to the same streams. Released output keeps its order across streams.
 */
export class StartupOutput {
  readonly decided: Promise<void>;
  private readonly sources: HeldSource[] = [];
  private chunks: HeldChunk[] = [];
  private size = 0;
  private finished = false;
  private decide: () => void = () => undefined;

  constructor() {this.decided = new Promise((resolve) => {this.decide = resolve;});}

  /**
   * `forward` receives the held chunks. Then `attach` connects the source to its final destination, and has to resume it,
   * because a source with much output is paused here.
   */
  add(source: Readable, forward: Forward, attach: Attach): void {
    const onData = (chunk: Buffer): void => {
      this.chunks.push({ forward, chunk });
      this.size += chunk.length;
      if (this.size > MAX_HELD_BYTES) {source.pause();}
    };
    source.on('data', onData);
    this.sources.push({ source, onData, attach });
  }

  release(): void {this.finish(true);}

  discard(): void {this.finish(false);}

  private finish(started: boolean): void {
    if (this.finished) {return;}
    this.finished = true;
    const chunks = this.chunks;
    this.chunks = [];
    if (started) {for (const { forward, chunk } of chunks) {forward(chunk);}}
    for (const { source, onData, attach } of this.sources) {
      source.off('data', onData);
      if (started) {attach();} else {source.resume();}
    }
    this.decide();
  }
}
