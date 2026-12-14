import { open, stat } from 'node:fs/promises';
import { type Readable, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { type ContainerStore } from './store.js';
import { type RuncRuntime } from './runtime.js';
import { type StoredContainer } from './types.js';

export type AttachWriter = (bytes: Buffer) => Promise<void>;

type AttachOptions = Readonly<{
  logs: boolean;
  stream: boolean;
  stdin: boolean;
  stdout: boolean;
  stderr: boolean;
  tty: boolean;
  stdinOnce: boolean;
  detachKeys: Buffer;
}>;

type FileOffsets = Readonly<{ stdout: number; stderr: number }>;

export type ContainerAttachSession = Readonly<{
  contentType: string;
  run: (input: Readable, write: AttachWriter, signal: AbortSignal, onDetach: () => void) => Promise<void>;
}>;

export async function prepareContainerAttach(
  containers: ContainerStore,
  runtime: RuncRuntime,
  reference: string,
  query: URLSearchParams,
): Promise<ContainerAttachSession> {
  const initial = await containers.get(reference);
  const offsets: FileOffsets = {
    stdout: await fileSize(initial.stdoutPath),
    stderr: await fileSize(initial.stderrPath),
  };
  const container = await runtime.refreshState(initial.id);
  const options = attachOptions(container, query);
  if (!options.logs && !options.stream) {
    throw new ImageEngineError(400, 'Either logs or stream must be enabled');
  }
  if (options.stdin && !options.stream) {
    throw new ImageEngineError(400, 'stdin requires stream=true');
  }
  if (options.stdin && !booleanValue(container.config, 'OpenStdin', false)) {
    throw new ImageEngineError(409, 'Container stdin is not open');
  }
  if (options.stdin && container.state.running && !runtime.stdin(container.id)) {
    throw new ImageEngineError(409, 'Container stdin is not available');
  }

  return {
    contentType: options.tty ? 'application/vnd.docker.raw-stream' : 'application/vnd.docker.multiplexed-stream',
    run: async (input, write, signal, onDetach) => {
      const streamStdout = options.stdout || (options.tty && options.stderr);
      const streamStderr = options.stderr && !options.tty;
      let stdinConnected = false;
      const connectStdin = (current: StoredContainer): void => {
        if (!options.stdin || stdinConnected || !current.state.running) {return;}
        const stdin = runtime.stdin(current.id);
        if (!stdin) {throw new ImageEngineError(409, 'Container stdin is not available');}
        const decoder = detachKeyTransform(options.detachKeys, onDetach);
        const detachInput = (): void => {
          input.unpipe(decoder);
          decoder.unpipe(stdin);
          input.resume();
        };
        stdin.once('error', detachInput);
        stdin.once('close', detachInput);
        signal.addEventListener('abort', () => {
          stdin.off('error', detachInput);
          stdin.off('close', detachInput);
        }, { once: true });
        input.pipe(decoder).pipe(stdin, { end: options.stdinOnce });
        stdinConnected = true;
      };
      if (!options.stdin) {input.resume();}
      else {connectStdin(container);}

      if (options.logs) {
        if (streamStdout) {await streamFileRange(container.stdoutPath, 0, offsets.stdout, write, options.tty, 1, signal);}
        if (streamStderr) {await streamFileRange(container.stderrPath, 0, offsets.stderr, write, options.tty, 2, signal);}
      }
      if (!options.stream || (!options.stdout && !options.stderr && !options.stdin)
        || (!container.state.running && container.state.status !== 'created')) {
        if (options.stdin && !stdinConnected) {input.resume();}
        return;
      }

      let cursor = offsets;
      let lastStateCheck = 0;
      let current = container;
      let finished = false;
      while (!finished && !signal.aborted) {
        if (Date.now() - lastStateCheck >= 250) {
          lastStateCheck = Date.now();
          current = await runtime.refreshState(container.id);
          connectStdin(current);
          finished = !current.state.running && current.state.status !== 'created';
        }
        let next = cursor;
        if (streamStdout) {
          next = { ...next, stdout: await streamFileRange(container.stdoutPath, cursor.stdout, await fileSize(container.stdoutPath), write, options.tty, 1, signal) };
        }
        if (streamStderr) {
          next = { ...next, stderr: await streamFileRange(container.stderrPath, cursor.stderr, await fileSize(container.stderrPath), write, options.tty, 2, signal) };
        }
        cursor = next;
        if (finished) {
          const finalOffsets: FileOffsets = {
            stdout: await fileSize(container.stdoutPath),
            stderr: await fileSize(container.stderrPath),
          };
          if (streamStdout) {cursor = { ...cursor, stdout: await streamFileRange(container.stdoutPath, cursor.stdout, finalOffsets.stdout, write, options.tty, 1, signal) };}
          if (streamStderr) {cursor = { ...cursor, stderr: await streamFileRange(container.stderrPath, cursor.stderr, finalOffsets.stderr, write, options.tty, 2, signal) };}
        }
        if (!finished && !signal.aborted) {
          await delay(40, undefined, { signal }).catch((error: unknown) => {
            if (!signal.aborted) {throw error;}
          });
        }
      }
    },
  };
}

function attachOptions(container: StoredContainer, query: URLSearchParams): AttachOptions {
  const tty = booleanValue(container.config, 'Tty', false);
  return {
    logs: booleanParameter(query, 'logs'),
    stream: booleanParameter(query, 'stream'),
    stdin: booleanParameter(query, 'stdin'),
    stdout: booleanParameter(query, 'stdout'),
    stderr: booleanParameter(query, 'stderr'),
    tty,
    stdinOnce: booleanValue(container.config, 'StdinOnce', false),
    detachKeys: parseDetachKeys(query.get('detachKeys') ?? stringValue(container.config, 'DetachKeys') ?? 'ctrl-p,ctrl-q'),
  };
}

async function fileSize(path: string): Promise<number> {
  try {return (await stat(path)).size;}
  catch (error) {
    if (isMissingFile(error)) {return 0;}
    throw error;
  }
}

async function streamFileRange(
  path: string,
  start: number,
  end: number,
  write: AttachWriter,
  tty: boolean,
  streamId: 1 | 2,
  signal: AbortSignal,
): Promise<number> {
  if (end <= start || signal.aborted) {return start;}
  let handle;
  try {handle = await open(path, 'r');}
  catch (error) {
    if (isMissingFile(error)) {return start;}
    throw error;
  }
  const buffer = Buffer.allocUnsafe(32 * 1024);
  let offset = start;
  try {
    while (offset < end && !signal.aborted) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (bytesRead === 0) {break;}
      const bytes = Buffer.from(buffer.subarray(0, bytesRead));
      await write(tty ? bytes : multiplex(streamId, bytes));
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return offset;
}

function multiplex(streamId: 1 | 2, content: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = streamId;
  header.writeUInt32BE(content.length, 4);
  return Buffer.concat([header, content]);
}

function detachKeyTransform(keys: Buffer, onDetach: () => void): Transform {
  let pending = Buffer.alloc(0);
  let detached = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (detached) {callback(); return;}
      const output: number[] = [];
      for (const byte of chunk) {
        pending = Buffer.concat([pending, Buffer.from([byte])]);
        while (pending.length > 0 && !keys.subarray(0, pending.length).equals(pending)) {
          output.push(pending[0]!);
          pending = pending.subarray(1);
        }
        if (pending.length === keys.length) {
          detached = true;
          pending = Buffer.alloc(0);
          onDetach();
          break;
        }
      }
      if (output.length > 0) {this.push(Buffer.from(output));}
      callback();
    },
    flush(callback) {
      if (pending.length > 0 && !detached) {this.push(pending);}
      callback();
    },
  });
}

function parseDetachKeys(value: string): Buffer {
  const tokens = value.split(',');
  if (tokens.length === 1 && /^[A-Za-z]$/.test(tokens[0]!)) {return Buffer.from(tokens[0]!);}
  const decoded: number[] = [];
  for (const token of tokens) {
    if (/^ctrl-[a-z]$/.test(token)) {decoded.push(token.charCodeAt(5) & 0x1f);}
    else if (token === 'ctrl-@') {decoded.push(0);}
    else if (token === 'ctrl-^') {decoded.push(30);}
    else if (token === 'ctrl-[') {decoded.push(27);}
    else if (token === 'ctrl-,') {decoded.push(12);}
    else if (token === 'ctrl-_') {decoded.push(31);}
    else {throw new ImageEngineError(400, 'detachKeys must be a character or comma-separated ctrl-key sequence');}
  }
  if (decoded.length === 0) {throw new ImageEngineError(400, 'detachKeys cannot be empty');}
  return Buffer.from(decoded);
}

function booleanParameter(query: URLSearchParams, name: string): boolean {
  const value = query.get(name);
  if (value === null || value === '0' || value.toLowerCase() === 'false') {return false;}
  if (value === '1' || value.toLowerCase() === 'true') {return true;}
  throw new ImageEngineError(400, name + ' must be true or false');
}

function stringValue(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}

function booleanValue(value: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof value[key] === 'boolean' ? value[key] as boolean : fallback;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
