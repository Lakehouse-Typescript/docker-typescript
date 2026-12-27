import type { ContainerEngine } from './engine.js';

export type CommandOutput = Readonly<{ stream: 1 | 2; text: string }>;

/** The log of a container whose output is read here. The default of the daemon can be one that nobody can read. */
export const COMMAND_LOG = { Type: 'json-file' };

/** Reads what a container without a terminal prints, while it runs. */
export async function* commandOutput(containers: ContainerEngine, id: string, signal: AbortSignal): AsyncGenerator<CommandOutput> {
  const decoders = {
    1: new TextDecoder('utf-8', { ignoreBOM: true }),
    2: new TextDecoder('utf-8', { ignoreBOM: true }),
  };
  for await (const { stream, data } of containers.output(id, signal)) {
    const text = decoders[stream].decode(data, { stream: true });
    if (text) {yield { stream, text };}
  }
  for (const stream of [1, 2] as const) {
    // A character that is not complete at the end.
    const text = decoders[stream].decode();
    if (text) {yield { stream, text };}
  }
}
