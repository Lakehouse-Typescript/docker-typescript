import { once, setMaxListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { booleanQuery } from '../engine/boolean-query.js';
import { type ContainerEngine } from '../containers/engine.js';
import { ImageEngineError } from '../images/errors.js';
import { type SwarmLogBroker } from '../swarm/log-broker.js';
import { type SwarmEngine } from '../swarm/engine.js';
import { asRecord, errorMessage } from './api-errors.js';

type LogContainers = Pick<ContainerEngine, 'inspect' | 'streamLogs'>;

export type SwarmLogContext = Readonly<{
  containers: LogContainers;
  swarm: Pick<SwarmEngine, 'info' | 'listTasks' | 'onChange'>;
  remote: Pick<SwarmLogBroker, 'read'>;
}>;

/** Reads the log of a task on this node. A log that the client follows waits for the start of the container. */
export async function* readTaskLog(
  containers: LogContainers,
  containerId: string,
  query: URLSearchParams,
  attributes: Readonly<Record<string, string>>,
  signal: AbortSignal,
): AsyncGenerator<Buffer, void, void> {
  if (booleanQuery(query.get('follow'))) {
    while (asRecord((await containers.inspect(containerId)).State).Status === 'created') {
      await delay(100, undefined, { signal });
    }
  }
  yield* containers.streamLogs(containerId, query, signal, attributes);
}

/** The stream of a log that carries an error of the daemon. */
const ERROR_STREAM = 3;

/**
 * Reads the logs of the tasks that a filter selects, also of the ones on other nodes. A log that the client follows
 * takes in the tasks that start later and ends only with the signal.
 */
export async function* swarmTaskLogs(
  filter: Readonly<Record<string, readonly string[]>>,
  query: URLSearchParams,
  terminal: boolean,
  context: SwarmLogContext,
  signal: AbortSignal,
): AsyncGenerator<Buffer, void, void> {
  const follow = booleanQuery(query.get('follow'));
  const localNodeId = String(asRecord((await context.swarm.info()).swarm).NodeID ?? '');
  const output = new PassThrough({ objectMode: true });
  setMaxListeners(0, output, signal);
  const reads = new Map<string, Promise<void>>();
  const problems = new Set<string>();

  const read = async (task: Record<string, unknown>, containerId: string): Promise<void> => {
    const nodeId = String(task.NodeID);
    const attributes = {
      'com.docker.swarm.node.id': nodeId, 'com.docker.swarm.service.id': String(task.ServiceID), 'com.docker.swarm.task.id': String(task.ID),
    };
    let started = false;
    try {
      const log = nodeId === localNodeId ? readTaskLog(context.containers, containerId, query, attributes, signal)
        : context.remote.read(nodeId, { taskId: String(task.ID), containerId, query: query.toString(), attributes }, signal);
      for await (const chunk of log) {
        if (signal.aborted) {return;}
        started = true;
        if (!output.write(chunk)) {await once(output, 'drain', { signal });}
      }
    } catch (error) {
      // The container is gone, or its logging driver keeps nothing that can be read.
      if (signal.aborted || error instanceof ImageEngineError) {return;}
      problems.add(errorMessage(error));
      // The node may come back. A log that already started must not start again.
      if (!started) {reads.delete(String(task.ID));}
    }
  };
  const readTasks = async (): Promise<void> => {
    for (const task of await context.swarm.listTasks(filter)) {
      const taskId = String(task.ID);
      const containerId = asRecord(asRecord(task.Status).ContainerStatus).ContainerID;
      if (typeof containerId === 'string' && containerId && !reads.has(taskId)) {reads.set(taskId, read(task, containerId));}
    }
  };
  let searching = Promise.resolve();
  const search = (): void => {searching = searching.then(readTasks).catch((error: unknown) => {problems.add(errorMessage(error));});};
  const stopListening = follow ? context.swarm.onChange(search) : undefined;
  search();
  const end = (): void => {output.end();};
  if (follow) {signal.addEventListener('abort', end, { once: true });}
  else {
    void searching.then(() => Promise.all(reads.values())).then(() => {
      if (problems.size > 0 && !terminal) {
        output.write(errorFrame('Error grabbing logs: rpc error: code = Unknown desc = warning: incomplete log stream. '
          + 'some logs could not be retrieved for the following reasons: ' + [...problems].join(', ') + '\n'));
      }
      end();
    });
  }
  try {
    for await (const chunk of output) {yield chunk as Buffer;}
  } finally {
    stopListening?.();
    signal.removeEventListener('abort', end);
    output.destroy();
  }
}

function errorFrame(message: string): Buffer {
  const content = Buffer.from(message);
  const header = Buffer.alloc(8);
  header[0] = ERROR_STREAM;
  header.writeUInt32BE(content.length, 4);
  return Buffer.concat([header, content]);
}
