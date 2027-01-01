import type { Duplex, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

function roomIn(input: Writable): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      input.off('drain', done);
      input.off('close', done);
      resolve();
    };
    input.on('drain', done);
    input.on('close', done);
  });
}

/**
 * Streams into a process. The process may stop reading once it has all that it needs, as tar does at the end of an archive.
 * That is no error here: its exit status, which the caller has to check, tells whether it stopped too early.
 */
export async function feedProcess(input: Writable, source: Readable | AsyncIterable<Uint8Array>,
  options: Readonly<{ through?: Duplex; signal?: AbortSignal | undefined }> = {}): Promise<void> {
  input.on('error', () => undefined);
  const write = async (chunks: AsyncIterable<Uint8Array>, transfer?: Readonly<{ signal: AbortSignal }>): Promise<void> => {
    // Pipeline also aborts its internal signal on success. Let end() flush queued writes.
    transfer?.signal.addEventListener('abort', () => {
      if (!input.writableEnded) {input.destroy();}
    }, { once: true });
    for await (const chunk of chunks) {
      if (input.destroyed) {return;}
      if (!input.write(chunk)) {await roomIn(input);}
    }
    input.end();
  };
  const settings = options.signal ? { signal: options.signal } : {};
  try {
    if (options.through) {await pipeline(source, options.through, write, settings);}
    else {await pipeline(source, write, settings);}
  } catch (error) {
    input.destroy();
    throw error;
  }
}
