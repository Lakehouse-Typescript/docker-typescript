import { type Readable, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { type ContainerStore } from './store.js';
import { type RuncRuntime } from './runtime.js';
import { type StoredContainer } from './types.js';
import { logCursors, readLogBatch, type LogChunk } from './log-storage.js';
import { containerLogConfig } from './log-config.js';
import { subscribeLiveLogs } from './log-writer.js';
import { readJournalLogs } from './journald.js';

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
  const logging = containerLogConfig(initial);
  const noLogs = !logging.storageType;
  const cursors = new Map<number, number>();
  const initialChunks: LogChunk[] = noLogs ? [] : booleanParameter(query, 'logs')
    ? [...await readLogBatch(initial, [1, 2], cursors, true)] : [];
  if (logging.type === 'journald' && booleanParameter(query, 'logs')) {
    for await (const chunk of readJournalLogs(initial, { tail: Infinity, follow: false })) {initialChunks.push(chunk);}
  }
  if (noLogs && logging.type === 'plugin' && booleanParameter(query, 'logs') && await runtime.canReadPluginLogs(initial)) {
    for await (const chunk of runtime.readPluginLogs(initial, { tail: Infinity, follow: false })) {initialChunks.push(chunk);}
  }
  if (!noLogs && !booleanParameter(query, 'logs')) {
    for (const [id, cursor] of await logCursors(initial)) {cursors.set(id, cursor);}
  }
  const container = await runtime.refreshState(initial.id);
  const options = attachOptions(container, query);
  if (container.state.paused || container.state.restarting) {
    throw new ImageEngineError(409, 'Container must be running or stopped before attaching');
  }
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

      const send = async (stream: 1 | 2, content: Buffer): Promise<void> => {
        if (signal.aborted || (stream === 1 ? !streamStdout : !streamStderr)) {return;}
        let abort = (): void => {};
        const cancelled = new Promise<void>((resolve) => {
          abort = resolve;
          signal.addEventListener('abort', abort, { once: true });
        });
        try {await Promise.race([write(options.tty ? content : multiplex(stream, content)), cancelled]);}
        finally {signal.removeEventListener('abort', abort);}
      };
      if (options.logs) {
        for (const chunk of initialChunks) {await send(chunk.stream, chunk.content);}
      }
      if (!options.stream || (!options.stdout && !options.stderr && !options.stdin)) {
        if (options.stdin && !stdinConnected) {input.resume();}
        return;
      }

      const unsubscribe = noLogs ? subscribeLiveLogs(container.stdoutPath, send) : () => {};
      let lastStateCheck = 0;
      let current = container;
      const initialStartedAt = container.state.startedAt;
      let awaitingStart = !container.state.running && container.state.status !== 'created';
      let finished = false;
      try {
        while (!finished && !signal.aborted) {
          if (Date.now() - lastStateCheck >= 250) {
            lastStateCheck = Date.now();
            current = await runtime.refreshState(container.id);
            connectStdin(current);
            if (current.state.running || current.state.startedAt !== initialStartedAt) {awaitingStart = false;}
            finished = !awaitingStart && !current.state.running && current.state.status !== 'created';
          }
          if (!noLogs) {
            for (const chunk of await readLogBatch(container, [1, 2], cursors)) {await send(chunk.stream, chunk.content);}
          }
          if (!finished && !signal.aborted) {
            await delay(40, undefined, { signal }).catch((error: unknown) => {
              if (!signal.aborted) {throw error;}
            });
          }
        }
      } finally {unsubscribe();}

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
  const decoded: number[] = [];
  for (const token of value.split(',')) {
    if (Buffer.byteLength(token) === 1) {decoded.push(token.charCodeAt(0));}
    else if (/^ctrl-[a-z]$/.test(token)) {decoded.push(token.charCodeAt(5) & 0x1f);}
    else if (token === 'ctrl-@') {decoded.push(0);}
    else if (token === 'ctrl-^') {decoded.push(30);}
    else if (token === 'ctrl-[') {decoded.push(27);}
    else if (token === 'ctrl-\\') {decoded.push(28);}
    else if (token === 'ctrl-]') {decoded.push(29);}
    else if (token === 'ctrl-_') {decoded.push(31);}
    else if (token === 'DEL') {decoded.push(127);}
    else {throw new ImageEngineError(400, 'detachKeys must be a character or comma-separated ctrl-key sequence');}
  }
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
