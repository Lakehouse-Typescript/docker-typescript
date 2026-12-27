import { type JournalPosition } from './journald.js';
import { type ContainerLogStream } from './log-writer.js';
import { LogFiles, type LogPaths } from './log-storage.js';

export type OutputPart = Readonly<{ stream: ContainerLogStream; data: Buffer }>;
type OutputListener = (stream: ContainerLogStream, data: Buffer) => Promise<unknown>;
type Subscription = Readonly<{ data: OutputListener; ended?: (() => void) | undefined }>;

/** The last entry that another program got for its log. */
export type LogPosition = Readonly<{ time: number; journal?: JournalPosition | undefined }>;

/** The output of a running container in relation to its log. */
export type OutputSource = {
  /** What each stream has printed of a line that has no end yet. The log gets it with the rest of the line. */
  unfinishedLines(): readonly OutputPart[];
  /** Runs once the log has all that was printed before the call. The log of what comes later waits for it. */
  afterEarlierOutput<T>(read: (last?: LogPosition) => Promise<T>): Promise<T>;
};

const subscriptions = new Map<string, Set<Subscription>>();
const sources = new Map<string, OutputSource>();

/** Calls the listener with what a container prints from now on, and tells when the container has ended. */
export function subscribeLiveOutput(path: string, data: OutputListener, ended?: () => void): () => void {
  const subscribed = subscriptions.get(path) ?? new Set<Subscription>();
  const subscription = { data, ended };
  subscribed.add(subscription);
  subscriptions.set(path, subscribed);
  return () => {
    subscribed.delete(subscription);
    if (!subscribed.size && subscriptions.get(path) === subscribed) {subscriptions.delete(path);}
  };
}

/** Announces a source of output. The result announces its end. */
export function openLiveOutput(path: string, source: OutputSource): () => void {
  sources.set(path, source);
  return () => {
    if (sources.get(path) !== source) {return;}
    sources.delete(path);
    for (const { ended } of [...subscriptions.get(path) ?? []]) {ended?.();}
  };
}

/** Returns a wait for the slowest listener, or nothing when nobody is listening. */
export function publishLiveOutput(path: string, stream: ContainerLogStream, data: Buffer): Promise<unknown> | undefined {
  const subscribed = subscriptions.get(path);
  if (!subscribed?.size) {return undefined;}
  return Promise.all([...subscribed].map(async (subscription) => {
    try {await subscription.data(stream, data);} catch {
      subscribed.delete(subscription);
      if (!subscribed.size && subscriptions.get(path) === subscribed) {subscriptions.delete(path);}
    }
  }));
}

/** What a log has at some time. It can be read later, when the log has more. */
export type EarlierOutput = Readonly<{ read(): AsyncIterable<OutputPart>; close(): Promise<void> }>;
export type OpenEarlierOutput = (last?: LogPosition) => Promise<EarlierOutput | undefined>;

type JoinedOutput = Readonly<{
  /** Ends when the listener has got what was in the log. */
  replayed: Promise<void>;
  /** Ends when the listener has got everything so far. */
  delivered(): Promise<void>;
  /** The listener gets nothing more, and the container does not wait for it any longer. */
  leave(): void;
}>;

/**
 * Passes on what a container prints. With a log, that comes after what is in it, and nothing is lost or repeated in
 * between. The listener gets one part after the other, and hears about the end of the container after the last one.
 */
export function joinLiveOutput(path: string, listener: OutputListener, openLog?: OpenEarlierOutput, ended?: () => void): JoinedOutput {
  let left = false;
  const source = sources.get(path);
  // What comes from now on is not in these.
  const unfinished = openLog && source?.unfinishedLines();
  const replay = async (): Promise<void> => {
    if (!openLog) {return;}
    const log = await (source ? source.afterEarlierOutput(openLog) : openLog());
    try {
      if (left) {return;}
      for await (const { stream, data } of log?.read() ?? []) {
        await listener(stream, data);
        if (left) {return;}
      }
    } finally {await log?.close();}
    for (const { stream, data } of unfinished ?? []) {if (!left) {await listener(stream, data);}}
  };
  const replayed = replay();
  const stop = (): void => {
    left = true;
    unsubscribe();
  };
  let last: Promise<unknown> = replayed.catch(stop);
  const unsubscribe = subscribeLiveOutput(path, (stream, data) => {
    const sent = last.then(() => left ? undefined : listener(stream, data));
    last = sent.catch(stop);
    return sent;
  }, ended && ((): void => {void last.then(ended);}));
  return { replayed, delivered: async () => {await last;}, leave: stop };
}

/** All output of a container that has been started: what its log has, and what follows until it ends. */
export async function* containerOutput(paths: LogPaths, signal: AbortSignal): AsyncGenerator<OutputPart, void, void> {
  const waiting: Readonly<{ part: OutputPart; taken: () => void }>[] = [];
  let left = false;
  let ended = !sources.has(paths.stdoutPath);
  let failure: unknown;
  let wake = (): void => undefined;
  const add = (stream: ContainerLogStream, data: Buffer): Promise<void> => new Promise((taken) => {
    if (left) {taken(); return;}
    waiting.push({ part: { stream, data }, taken });
    wake();
  });
  const joined = joinLiveOutput(paths.stdoutPath, add, () => storedOutput(paths), () => {ended = true; wake();});
  let replayed = false;
  joined.replayed.then(() => {replayed = true; wake();}, (error: unknown) => {failure = error; replayed = ended = true; wake();});
  const abort = (): void => wake();
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (!signal.aborted) {
      const next = waiting.shift();
      if (next) {
        next.taken();
        yield next.part;
      } else if (replayed && ended) {
        if (failure) {throw failure;}
        return;
      } else {await new Promise<void>((resolve) => {wake = resolve;});}
    }
  } finally {
    signal.removeEventListener('abort', abort);
    left = true;
    joined.leave();
    for (const { taken } of waiting) {taken();}
  }
}

/** The output in a log that the engine keeps itself, up to its end at the time of the call. */
export async function storedOutput(paths: LogPaths): Promise<EarlierOutput> {
  const files = await LogFiles.open(paths);
  return {
    close: () => files.close(),
    async* read() {
      for await (const chunks of files.batches([1, 2])) {
        for (let start = 0; start < chunks.length;) {
          const { stream } = chunks[start]!;
          let next = start + 1;
          while (chunks[next]?.stream === stream) {next++;}
          const data = next === start + 1 ? chunks[start]!.content : Buffer.concat(chunks.slice(start, next).map(({ content }) => content));
          if (data.length) {yield { stream, data };}
          start = next;
        }
      }
    },
  };
}
