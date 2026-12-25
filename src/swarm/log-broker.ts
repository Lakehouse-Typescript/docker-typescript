import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';

export type LogSubscription = Readonly<{ id: string; taskId: string; containerId: string; query: string; attributes: Readonly<Record<string, string>> }>;
type Listener = (message: Readonly<{ subscription: LogSubscription; close: boolean }>) => void;
type ActiveSubscription = Readonly<{ nodeId: string; subscription: LogSubscription; output: PassThrough }>;

/** Passes the logs of containers on other nodes to the manager that a client asks for them. */
export class SwarmLogBroker {
  private readonly listeners = new Map<string, Listener>();
  private readonly subscriptions = new Map<string, ActiveSubscription>();

  /** Connects a node. It serves subscriptions until the returned function is called. */
  listen(nodeId: string, listener: Listener): () => void {
    this.listeners.set(nodeId, listener);
    return () => {
      if (this.listeners.get(nodeId) !== listener) {return;}
      this.listeners.delete(nodeId);
      for (const active of this.subscriptions.values()) {
        if (active.nodeId === nodeId) {active.output.destroy(new Error('node ' + nodeId + ' disconnected unexpectedly'));}
      }
    };
  }

  async *read(nodeId: string, request: Omit<LogSubscription, 'id'>, signal: AbortSignal): AsyncGenerator<Buffer, void, void> {
    const listener = this.listeners.get(nodeId);
    if (!listener) {throw new Error('node ' + nodeId + ' is not available');}
    const subscription = { ...request, id: randomUUID() };
    const output = new PassThrough({ objectMode: true });
    const stop = (): void => {output.destroy();};
    // The reader below gets the error. Without a reader nobody needs it.
    output.on('error', () => undefined);
    this.subscriptions.set(subscription.id, { nodeId, subscription, output });
    signal.addEventListener('abort', stop, { once: true });
    try {
      listener({ subscription, close: false });
      for await (const chunk of output) {yield chunk as Buffer;}
    } catch (error) {
      if (!signal.aborted) {throw error;}
    } finally {
      signal.removeEventListener('abort', stop);
      this.subscriptions.delete(subscription.id);
      output.destroy();
      if (this.listeners.get(nodeId) === listener) {listener({ subscription, close: true });}
    }
  }

  /** Takes log lines from a node. Returns false if nobody reads them any more. */
  async publish(nodeId: string, id: string, content: Buffer): Promise<boolean> {
    const active = this.subscriptions.get(id);
    if (!active || active.nodeId !== nodeId || active.output.destroyed) {return false;}
    if (!active.output.write(content)) {
      const waiting = new AbortController();
      const { signal } = waiting;
      await Promise.race([once(active.output, 'drain', { signal }), once(active.output, 'close', { signal })]).catch(() => undefined);
      waiting.abort();
    }
    return !active.output.destroyed;
  }

  finish(nodeId: string, id: string): void {
    const active = this.subscriptions.get(id);
    if (active?.nodeId === nodeId) {active.output.end();}
  }
}
