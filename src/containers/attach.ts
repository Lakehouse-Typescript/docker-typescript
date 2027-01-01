import { PassThrough, type Readable, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { multiplex } from '../engine/multiplex.js';
import { ImageEngineError } from '../images/errors.js';
import { type ContainerStore } from './store.js';
import { type RuncRuntime } from './runtime.js';
import { type StoredContainer } from './types.js';
import { containerLogConfig } from './log-config.js';
import { joinLiveOutput, storedOutput, type OpenEarlierOutput } from './live-output.js';
import { externalLog } from './log-reader.js';

/** How often to look whether the container still runs, in case nothing tells about its end. */
const STATE_INTERVAL = 1000;
/** How often to look for the input of a container that is about to start. */
const STDIN_INTERVAL = 20;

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
      if (signal.aborted) {return;}
      const over = new AbortController();
      const streamStdout = options.stdout || (options.tty && options.stderr);
      const streamStderr = options.stderr && !options.tty;
      let disconnectStdin: (() => void) | undefined;
      const connectStdin = (): void => {
        if (!options.stdin || disconnectStdin || over.signal.aborted) {return;}
        const stdin = runtime.stdin(container.id);
        if (!stdin) {return;}
        const decoder = options.tty ? detachKeyTransform(options.detachKeys, onDetach) : new PassThrough();
        const disconnect = (): void => {
          stdin.off('error', closed);
          stdin.off('close', closed);
          input.unpipe(decoder);
          decoder.unpipe(stdin);
          decoder.destroy();
        };
        const closed = (): void => {
          disconnect();
          input.resume();
        };
        disconnectStdin = disconnect;
        stdin.once('error', closed);
        stdin.once('close', closed);
        decoder.pipe(stdin, { end: options.stdinOnce });
        input.pipe(decoder);
      };
      if (!options.stdin) {input.resume();}

      let writeFailure: { error: unknown } | undefined;
      const send = async (stream: 1 | 2, content: Buffer): Promise<void> => {
        if (signal.aborted || (stream === 1 ? !streamStdout : !streamStderr)) {return;}
        let abort = (): void => {};
        const cancelled = new Promise<void>((resolve) => {
          abort = resolve;
          signal.addEventListener('abort', abort, { once: true });
        });
        try {await Promise.race([write(options.tty ? content : multiplex(stream, content)), cancelled]);}
        catch (error) {
          writeFailure = { error };
          over.abort();
          throw error;
        } finally {signal.removeEventListener('abort', abort);}
      };
      const openLog = options.logs ? containerLog(container, runtime) : undefined;
      if (!options.stream || (!options.stdout && !options.stderr && !options.stdin)) {
        const log = await openLog?.();
        try {
          for await (const { stream, data } of log?.read() ?? []) {
            await send(stream, data);
            if (signal.aborted) {return;}
          }
        } finally {await log?.close();}
        return;
      }

      // This subscribes at once. The client can start the container as soon as it has the answer to its request.
      const output = joinLiveOutput(container.stdoutPath, send, openLog, () => over.abort());
      const leave = (): void => {
        output.leave();
        over.abort();
        disconnectStdin?.();
      };
      signal.addEventListener('abort', leave, { once: true });
      try {
        if (signal.aborted) {leave();}
        connectStdin();
        await output.replayed;
        const initialStartedAt = container.state.startedAt;
        let current = container;
        let awaitingStart = !container.state.running && container.state.status !== 'created';
        let lastStateCheck = 0;
        while (!over.signal.aborted) {
          if (Date.now() - lastStateCheck >= STATE_INTERVAL) {
            lastStateCheck = Date.now();
            current = await runtime.refreshState(container.id);
            if (current.state.running || current.state.startedAt !== initialStartedAt) {awaitingStart = false;}
            if (!awaitingStart && !current.state.running && current.state.status !== 'created') {break;}
          }
          connectStdin();
          await delay(options.stdin && !disconnectStdin ? STDIN_INTERVAL : STATE_INTERVAL, undefined, { signal: over.signal }).catch(() => undefined);
        }
        await output.delivered();
        if (writeFailure) {throw writeFailure.error;}
      } finally {
        leave();
        signal.removeEventListener('abort', leave);
      }
      // Whoever looks at the container after the end of its output finds that it has exited.
      for (let check = 0; check < 50 && !signal.aborted; check++) {
        if (!(await runtime.refreshState(container.id).catch(() => undefined))?.state.running) {return;}
        await delay(20);
      }
    },
  };
}

/** The log of a container until now, or nothing if its driver keeps none. */
function containerLog(container: StoredContainer, runtime: RuncRuntime): OpenEarlierOutput {
  const logging = containerLogConfig(container);
  if (logging.storageType) {return () => storedOutput(container);}
  return async (last) => {
    const readable = logging.type === 'journald' || logging.type === 'plugin' && await runtime.canReadPluginLogs(container);
    if (!readable) {return undefined;}
    return {
      close: async () => undefined,
      async* read() {
        for await (const { stream, content } of externalLog(container, runtime, { tail: Infinity, follow: false, last })) {yield { stream, data: content };}
      },
    };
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

function detachKeyTransform(keys: Buffer, onDetach: () => void): Transform {
  // On a mismatch, keep the longest suffix that can still start a detach sequence.
  // For example, x,x,x can still become x,x,y starting at the second byte.
  const fallback = new Uint32Array(keys.length);
  for (let i = 1, prefix = 0; i < keys.length; i++) {
    while (prefix && keys[i] !== keys[prefix]) {prefix = fallback[prefix - 1]!;}
    if (keys[i] === keys[prefix]) {prefix++;}
    fallback[i] = prefix;
  }

  let matched = 0;
  let detached = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (detached) {callback(); return;}
      const previous = matched;
      let end = chunk.length;
      const start = previous ? 0 : chunk.indexOf(keys[0]!);
      if (start === -1) {callback(null, chunk); return;}
      for (let i = start; i < chunk.length; i++) {
        while (matched && chunk[i] !== keys[matched]) {matched = fallback[matched - 1]!;}
        if (chunk[i] === keys[matched]) {matched++;}
        if (matched === keys.length) {
          end = i + 1;
          detached = true;
          break;
        }
      }
      // The only bytes held back from the previous chunk are a known prefix of keys.
      const length = previous + end - matched;
      if (length > 0) {
        this.push(previous ? Buffer.concat([keys.subarray(0, previous), chunk], length) : chunk.subarray(0, length));
      }
      if (detached) {onDetach();}
      callback();
    },
    flush(callback) {
      if (matched && !detached) {this.push(keys.subarray(0, matched));}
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
