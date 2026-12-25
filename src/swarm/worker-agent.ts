import { Client, credentials, status as grpcStatus, type CallOptions, type ChannelCredentials, type ClientReadableStream, type ClientWritableStream } from '@grpc/grpc-js';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { SwarmEngine } from './engine.js';
import { swarmKitApi } from './proto.js';
import { renewWorkerCertificate } from './client.js';
import { isTerminalTaskState } from './orchestrator.js';

type DynamicClient = Client & {
  session: (request: Record<string, unknown>) => ClientReadableStream<Record<string, unknown>>;
  heartbeat: (request: Record<string, unknown>, options: CallOptions, callback: (error: Error | null, response?: Record<string, unknown>) => void) => void;
  assignments: (request: Record<string, unknown>) => ClientReadableStream<Record<string, unknown>>;
  updateTaskStatus: (request: Record<string, unknown>, options: CallOptions, callback: (error: Error | null, response?: Record<string, unknown>) => void) => void;
};
type LogBrokerClient = Client & {
  listenSubscriptions: (request: Record<string, unknown>) => ClientReadableStream<Record<string, unknown>>;
  publishLogs: (callback: (error: Error | null) => void) => ClientWritableStream<Record<string, unknown>>;
};
type RpcClient<T> = new (address: string, credentials: ChannelCredentials, options: Record<string, unknown>) => T;
type WorkerConfiguration = NonNullable<Awaited<ReturnType<SwarmEngine['workerControlConfiguration']>>>;
export type WorkerTaskStatus = Readonly<{
  state: string;
  message: string;
  containerId?: string;
  pid?: number;
  exitCode?: number;
  error?: string;
  portStatus?: Record<string, unknown>;
  networksAttachments?: readonly Record<string, unknown>[];
}>;
export type WorkerTaskEnvelope = Readonly<{
  task: Record<string, unknown>;
  service: Record<string, unknown>;
  resources: readonly Record<string, unknown>[];
  networks?: readonly Record<string, unknown>[];
  dataPathPort?: number;
  /** The registry credentials of the client that created the service. */
  registryAuth?: string;
}>;
type TaskReport = (taskId: string, status: WorkerTaskStatus) => Promise<void>;
export type WorkerTaskRuntime = Readonly<{
  start: (envelope: WorkerTaskEnvelope, report: TaskReport, isWanted: () => boolean) => Promise<string | undefined>;
  /** Stops a task. Its container stays with its log if `keep` is set. */
  stop: (taskId: string, containerId: string | undefined, keep: boolean) => Promise<void>;
  /** Removes the containers of all other tasks and returns those tasks. */
  removeStale: (assignedTaskIds: readonly string[]) => Promise<readonly string[]>;
  refresh: (envelope: WorkerTaskEnvelope, containerId: string | undefined, report: TaskReport) => Promise<void>;
  /** Updates the networks of a task after a change of their members. */
  importNetworks: (envelope: WorkerTaskEnvelope) => Promise<void>;
  /** Reads the log of a container in the format of the API. */
  logs?: (containerId: string, query: URLSearchParams, attributes: Readonly<Record<string, string>>, signal: AbortSignal) => AsyncIterable<Buffer>;
  syncNetworks?: (networks: readonly Record<string, unknown>[], dataPathPort: number) => Promise<void>;
}>;
type TaskOperation = { waiting: boolean; readonly done: Promise<void> };
type ActiveAssignment = Readonly<{ envelope: WorkerTaskEnvelope; containerId?: string }>;

const RETRY_DELAY = 5_000;
/** A manager that vanished from the network does not even refuse a connection. */
const ANSWER_TIMEOUT = 10_000;
const answerSoon = (): CallOptions => ({ deadline: Date.now() + ANSWER_TIMEOUT });
/** The manager will not take such a report later either: the task has ended, or it does not exist any more. */
const REFUSED: ReadonlySet<unknown> = new Set([grpcStatus.INVALID_ARGUMENT, grpcStatus.NOT_FOUND, grpcStatus.PERMISSION_DENIED, grpcStatus.FAILED_PRECONDITION]);
const logError = (what: string) => (error: unknown): void => {console.error(what, error instanceof Error ? error.message : String(error));};

export class SwarmWorkerAgent {
  private running = false;
  private controller: AbortController | undefined;
  private activeConnection: AbortController | undefined;
  private runTask: Promise<void> | undefined;
  /** The tasks that the manager wants on this node. */
  private wantedTasks = new Map<string, WorkerTaskEnvelope>();
  /** The tasks that this node has started. */
  private readonly assignedTasks = new Map<string, ActiveAssignment>();
  private readonly operations = new Map<string, TaskOperation>();
  /** When to try again what failed, for each task. */
  private readonly retries = new Map<string, number>();
  /** The tasks that are over but still in the history of their service. Their containers stay for the logs. */
  private endedTasks: ReadonlySet<string> = new Set();
  /** The ended tasks whose containers are known to be stopped. */
  private readonly keptTasks = new Set<string>();
  /** The newest report for each task that the manager does not have yet. */
  private readonly unsentReports = new Map<string, WorkerTaskStatus>();
  private readonly lastReports = new Map<string, WorkerTaskStatus>();
  /** Sends a report through the current connection. */
  private send: TaskReport | undefined;
  private applying: Promise<void> = Promise.resolve();
  /** Changes when the node leaves a swarm. */
  private membership = 0;

  constructor(private readonly swarm: SwarmEngine, private readonly taskRuntime?: WorkerTaskRuntime) {}

  start(): void {
    if (this.running) {return;}
    this.running = true;
    this.controller = new AbortController();
    this.runTask = this.run(this.controller.signal);
  }

  refresh(): void {
    this.activeConnection?.abort();
  }

  /** Forgets the tasks of the swarm that this node has left. A task that is about to start does not start any more. */
  async leave(): Promise<void> {
    this.membership += 1;
    this.wantedTasks = new Map();
    this.endedTasks = new Set();
    for (const known of [this.assignedTasks, this.keptTasks, this.retries, this.unsentReports, this.lastReports]) {known.clear();}
    this.refresh();
    await this.applying;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.activeConnection?.abort();
    this.controller?.abort();
    await this.runTask;
    this.controller = undefined;
    this.activeConnection = undefined;
    this.runTask = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const configuration = await this.swarm.workerControlConfiguration();
        if (!configuration) {
          await delay(1_000, undefined, { signal });
          continue;
        }
        const certificate = new X509Certificate(configuration.certificate);
        if (Date.parse(certificate.validTo) < Date.now() + 30 * 24 * 60 * 60 * 1000) {
          let renewed: Awaited<ReturnType<typeof renewWorkerCertificate>> | undefined;
          let renewalError: unknown;
          for (const remoteAddress of configuration.remoteAddrs) {
            try {
              renewed = await renewWorkerCertificate({ ...configuration, remoteAddrs: [remoteAddress] });
              break;
            } catch (error) {renewalError = error;}
          }
          if (!renewed) {throw renewalError ?? new Error('No swarm manager could renew the worker certificate');}
          await this.swarm.updateWorkerIdentity(renewed.certificate, renewed.privateKey);
          continue;
        }
        for (const remoteAddress of configuration.remoteAddrs) {
          if (signal.aborted) {break;}
          const connection = new AbortController();
          this.activeConnection = connection;
          const abortConnection = (): void => connection.abort();
          signal.addEventListener('abort', abortConnection, { once: true });
          try {
            await this.connect(configuration, remoteAddress, connection.signal);
            break;
          } catch (error) {
            console.error('Swarm worker connection failed:', error instanceof Error ? error.message : String(error));
          } finally {
            signal.removeEventListener('abort', abortConnection);
            if (this.activeConnection === connection) {this.activeConnection = undefined;}
          }
        }
        if (!signal.aborted) {await delay(2_000, undefined, { signal });}
      } catch (error) {
        if (!signal.aborted) {
          console.error('Swarm worker agent failed:', error instanceof Error ? error.message : String(error));
          await delay(2_000, undefined, { signal }).catch(() => undefined);
        }
      }
    }
  }

  private async connect(configuration: WorkerConfiguration, address: string, signal: AbortSignal): Promise<void> {
    const services = swarmKitApi.docker.swarmkit.v1 as unknown as { Dispatcher: RpcClient<DynamicClient>; LogBroker: RpcClient<LogBrokerClient> };
    const channelCredentials = credentials.createSsl(
      Buffer.from(configuration.rootCACert),
      Buffer.from(configuration.privateKey),
      Buffer.from(configuration.certificate),
      { rejectUnauthorized: true },
    );
    // The secrets and configurations of all tasks arrive in one message.
    const options = { 'grpc.ssl_target_name_override': 'swarm-ca', 'grpc.default_authority': 'swarm-ca', 'grpc.max_receive_message_length': -1 };
    const client = new services.Dispatcher(address, channelCredentials, options);
    const logClient = new services.LogBroker(address, channelCredentials, options);
    const logs = new AbortController();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let sessionId = '';
      let heartbeat: NodeJS.Timeout | undefined;
      let monitor: NodeJS.Timeout | undefined;
      let assignments: ClientReadableStream<Record<string, unknown>> | undefined;
      const send = async (taskId: string, status: WorkerTaskStatus): Promise<void> => {
        await invoke(client.updateTaskStatus.bind(client), {
          sessionId,
          updates: [{ taskId, status: {
            timestamp: protoTimestamp(),
            state: taskStateNumber(status.state),
            message: status.message,
            ...(status.error ? { err: status.error } : {}),
            ...(status.containerId ? { container: {
              containerId: status.containerId,
              ...(status.pid !== undefined ? { pid: status.pid } : {}),
              ...(status.exitCode !== undefined ? { exitCode: status.exitCode } : {}),
            } } : {}),
            runtimePayload: Buffer.from(JSON.stringify({
              ...(status.portStatus ? { portStatus: status.portStatus } : {}),
              ...(status.networksAttachments ? { networksAttachments: status.networksAttachments } : {}),
            }), 'utf8'),
          } }],
        });
      };
      const session = client.session({ description: configuration.description, sessionId: '' });
      const finish = (error?: Error): void => {
        if (settled) {return;}
        settled = true;
        if (heartbeat) {clearInterval(heartbeat);}
        if (monitor) {clearInterval(monitor);}
        assignments?.cancel();
        session.cancel();
        if (this.send === send) {this.send = undefined;}
        signal.removeEventListener('abort', onAbort);
        logs.abort();
        logClient.close();
        client.close();
        if (error) {reject(error);}
        else {resolve();}
      };
      const onAbort = (): void => finish();
      signal.addEventListener('abort', onAbort, { once: true });
      session.on('data', (message: unknown) => {
        if (sessionId) {return;}
        const response = asObject(message);
        sessionId = typeof response.sessionId === 'string' ? response.sessionId : '';
        if (!sessionId) {finish(new Error('Manager did not create a Swarm session')); return;}
        heartbeat = setInterval(() => {
          client.heartbeat({ sessionId }, answerSoon(), (error: Error | null) => {
            if (error) {finish(error);}
          });
        }, 5_000);
        heartbeat.unref();
        this.serveLogs(logClient, logs.signal);
        // What happened without a connection comes first, because the answer of the manager depends on it.
        this.send = send;
        const reports = this.sendReports();
        const assignmentStream = client.assignments({ sessionId });
        assignments = assignmentStream;
        assignmentStream.on('data', (value: unknown) => {
          const failed = logError('Swarm worker assignment failed:');
          this.applying = this.applying.then(async () => {
            await reports;
            // One task that takes long to start or to stop does not hold the others back.
            for (const operation of await this.applyAssignments(asObject(value), signal)) {operation.catch(failed);}
          }).catch(failed);
        });
        if (this.taskRuntime) {
          monitor = setInterval(() => this.observeTasks(), 1_000);
          monitor.unref();
        }
        assignmentStream.on('error', (error: Error) => finish(error));
        assignmentStream.on('end', () => finish());
      });
      session.on('error', (error: Error) => finish(error));
      session.once('end', () => finish());
      session.once('close', () => finish());
      if (signal.aborted) {onAbort();}
    });
  }

  /** Sends the logs that clients of the manager ask for. An older manager has no such service. */
  private serveLogs(client: LogBrokerClient, signal: AbortSignal): void {
    if (!this.taskRuntime?.logs) {return;}
    const active = new Map<string, AbortController>();
    const requests = client.listenSubscriptions({});
    signal.addEventListener('abort', () => {
      requests.cancel();
      for (const controller of active.values()) {controller.abort();}
    }, { once: true });
    requests.on('error', () => undefined);
    requests.on('data', (value: unknown) => {
      const message = asObject(value);
      const id = String(message.id);
      if (message.close === true) {active.get(id)?.abort(); return;}
      const controller = new AbortController();
      active.set(id, controller);
      void this.publishLogs(client, id, asBuffer(message.runtimePayload), controller.signal).catch((error: unknown) => {
        if (!controller.signal.aborted) {console.error('Swarm worker logs failed:', error instanceof Error ? error.message : String(error));}
      }).finally(() => {active.delete(id);});
    });
  }

  private async publishLogs(client: LogBrokerClient, id: string, payload: Buffer, signal: AbortSignal): Promise<void> {
    const request = asObject(JSON.parse(payload.toString('utf8')));
    const reading = new AbortController();
    // The manager answers early when nobody reads the log any more.
    const output = client.publishLogs(() => reading.abort());
    output.on('error', () => reading.abort());
    const both = AbortSignal.any([signal, reading.signal]);
    try {
      const attributes = Object.fromEntries(Object.entries(asObject(request.attributes)).map(([key, value]) => [key, String(value)]));
      for await (const content of this.taskRuntime!.logs!(String(request.containerId), new URLSearchParams(String(request.query)), attributes, both)) {
        if (both.aborted) {break;}
        if (!output.write({ subscriptionId: id, runtimePayload: content })) {await once(output, 'drain', { signal: both });}
      }
    } finally {
      if (!reading.signal.aborted) {output.write({ subscriptionId: id, close: true });}
      output.end();
    }
  }

  /** Tells the manager about a task, now or as soon as there is a connection. */
  private readonly report: TaskReport = async (taskId, status) => {
    const last = this.unsentReports.get(taskId) ?? this.lastReports.get(taskId);
    // Nothing follows the end of a task.
    if (last && (isTerminalTaskState(last.state) || JSON.stringify(last) === JSON.stringify(status))) {return;}
    this.unsentReports.set(taskId, status);
    await this.sendReport(taskId);
  };

  private async sendReport(taskId: string): Promise<void> {
    const status = this.unsentReports.get(taskId);
    if (!status || !this.send) {return;}
    try {await this.send(taskId, status);}
    catch (error) {
      if (!REFUSED.has((error as { code?: unknown }).code)) {return;}
    }
    if (this.unsentReports.get(taskId) !== status) {return;}
    this.unsentReports.delete(taskId);
    this.lastReports.set(taskId, status);
  }

  private async sendReports(): Promise<void> {
    await Promise.all([...this.unsentReports.keys()].map((taskId) => this.sendReport(taskId)));
  }

  /** Looks at the containers, and tries again what did not work. */
  private observeTasks(): void {
    void this.sendReports();
    for (const [taskId, assignment] of this.assignedTasks) {
      if (this.operations.has(taskId) || !this.wantedTasks.has(taskId)) {continue;}
      void this.taskRuntime!.refresh(assignment.envelope, assignment.containerId, this.report).catch(logError('Swarm worker task refresh failed: ' + taskId));
    }
    for (const [taskId, time] of this.retries) {
      if (Date.now() >= time) {this.operate(taskId).catch(logError('Swarm worker assignment failed:'));}
    }
  }

  /** Takes over what the manager wants and returns the work that follows from that, which has begun. */
  private async applyAssignments(message: Record<string, unknown>, signal: AbortSignal): Promise<Promise<void>[]> {
    if (!this.taskRuntime || signal.aborted) {return [];}
    const payload = asBuffer(message.runtimePayload ?? message.runtime_payload);
    let shared: Record<string, unknown> = {};
    if (payload.length > 0) {
      try {
        shared = asObject(JSON.parse(payload.toString('utf8')));
        const networks = Array.isArray(shared.networks)
          ? shared.networks.filter((network): network is Record<string, unknown> =>
            typeof network === 'object' && network !== null && !Array.isArray(network))
          : [];
        const dataPathPort = Number.isSafeInteger(shared.dataPathPort) && Number(shared.dataPathPort) >= 1 && Number(shared.dataPathPort) <= 65535
          ? Number(shared.dataPathPort)
          : 4789;
        await this.taskRuntime.syncNetworks?.(networks, dataPathPort);
      } catch (error) {
        logError('Swarm network state update failed:')(error);
      }
    }
    const changes = Array.isArray(message.changes) ? message.changes : [];
    const complete = Number(message.type) === 0;
    const incoming = new Map<string, WorkerTaskEnvelope>(complete ? [] : this.wantedTasks);
    for (const value of changes) {
      const change = asObject(value);
      const assignment = asObject(change.assignment);
      const task = asObject(assignment.task);
      const runtimePayload = asBuffer(task.runtimePayload ?? task.runtime_payload);
      if (runtimePayload.length === 0) {continue;}
      const envelope = parseTaskEnvelope(runtimePayload);
      if (!envelope) {continue;}
      const taskId = typeof envelope.task.ID === 'string' ? envelope.task.ID : '';
      if (!taskId) {continue;}
      if (Number(change.action) === 1) {incoming.delete(taskId);}
      else {incoming.set(taskId, envelope);}
    }

    // The node may have left the swarm in the meantime.
    if (signal.aborted) {return [];}
    this.wantedTasks = incoming;
    if (complete || shared.endedTasks !== undefined) {
      // An older manager does not tell which tasks have ended. Their containers go at once.
      this.endedTasks = new Set(Array.isArray(shared.endedTasks) ? shared.endedTasks.map(String) : []);
    }
    const known = new Set([...incoming.keys(), ...this.assignedTasks.keys(), ...this.operations.keys(), ...this.keptTasks, ...this.endedTasks]);
    for (const taskId of this.lastReports.keys()) {if (!known.has(taskId)) {this.lastReports.delete(taskId);}}
    // An earlier process may have left containers of tasks that ended in the meantime.
    if (complete) {
      for (const taskId of await this.taskRuntime.removeStale([...known])) {await this.report(taskId, { state: 'shutdown', message: 'shutdown' });}
    }
    return [...known].filter((taskId) => incoming.has(taskId) || this.assignedTasks.has(taskId) || this.operations.has(taskId)
      || this.keptTasks.has(taskId) !== this.endedTasks.has(taskId)).map((taskId) => this.operate(taskId));
  }

  /** Brings a task to the state that the manager wants, after the work on it that is not done yet. */
  private operate(taskId: string): Promise<void> {
    const previous = this.operations.get(taskId);
    // Work that has not begun yet will see the newest state.
    if (previous?.waiting) {return previous.done;}
    this.retries.delete(taskId);
    const operation: TaskOperation = { waiting: true, done: (previous?.done.catch(() => undefined) ?? Promise.resolve()).then(() => {
      operation.waiting = false;
      return this.reconcileTask(taskId);
    }) };
    this.operations.set(taskId, operation);
    const finish = (): void => {if (this.operations.get(taskId) === operation) {this.operations.delete(taskId);}};
    operation.done.then(finish, () => {
      finish();
      if (this.wantedTasks.has(taskId) || this.assignedTasks.has(taskId) || this.keptTasks.has(taskId) !== this.endedTasks.has(taskId)) {
        this.retries.set(taskId, Date.now() + RETRY_DELAY);
      }
    });
    return operation.done;
  }

  private async reconcileTask(taskId: string): Promise<void> {
    const runtime = this.taskRuntime!;
    const envelope = this.wantedTasks.get(taskId);
    const current = this.assignedTasks.get(taskId);
    if (!envelope) {
      const keep = this.endedTasks.has(taskId);
      if (current || keep !== this.keptTasks.has(taskId)) {
        await runtime.stop(taskId, current?.containerId, keep);
        this.assignedTasks.delete(taskId);
        if (keep) {this.keptTasks.add(taskId);} else {this.keptTasks.delete(taskId);}
      }
      // The manager waits for this before it starts the replacement. It refuses the report of a task that ended by itself.
      await this.report(taskId, { state: 'shutdown', message: 'shutdown' });
      return;
    }
    if (!current) {
      const { membership } = this;
      const containerId = await runtime.start(envelope, this.report, () => this.wantedTasks.has(taskId));
      // After it left the swarm, the node has no tasks.
      if (this.membership === membership) {this.assignedTasks.set(taskId, { envelope, ...(containerId ? { containerId } : {}) });}
      return;
    }
    const networkStateChanged = JSON.stringify(current.envelope.networks) !== JSON.stringify(envelope.networks)
      || JSON.stringify(current.envelope.task.NetworkReservations) !== JSON.stringify(envelope.task.NetworkReservations)
      || (current.envelope.dataPathPort ?? 4789) !== (envelope.dataPathPort ?? 4789);
    if (networkStateChanged) {await runtime.importNetworks(envelope);}
    this.assignedTasks.set(taskId, { envelope, ...(current.containerId ? { containerId: current.containerId } : {}) });
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseTaskEnvelope(value: Buffer): WorkerTaskEnvelope | undefined {
  try {
    const parsed = asObject(JSON.parse(value.toString('utf8')));
    if (!Object.keys(asObject(parsed.task)).length || !Object.keys(asObject(parsed.service)).length) {return undefined;}
    return {
      task: asObject(parsed.task),
      service: asObject(parsed.service),
      resources: Array.isArray(parsed.resources) ? parsed.resources.filter((resource): resource is Record<string, unknown> =>
        typeof resource === 'object' && resource !== null && !Array.isArray(resource)) : [],
      ...(Array.isArray(parsed.networks) ? { networks: parsed.networks.filter((network): network is Record<string, unknown> =>
        typeof network === 'object' && network !== null && !Array.isArray(network)) } : {}),
      ...(typeof parsed.dataPathPort === 'number' ? { dataPathPort: parsed.dataPathPort } : {}),
      ...(typeof parsed.registryAuth === 'string' ? { registryAuth: parsed.registryAuth } : {}),
    };
  } catch {return undefined;}
}

function asBuffer(value: unknown): Buffer {
  return Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : Buffer.alloc(0);
}

function taskStateNumber(state: string): number {
  switch (state.toLowerCase()) {
    case 'new': return 0;
    case 'pending': return 64;
    case 'assigned': return 192;
    case 'accepted': return 256;
    case 'preparing': return 320;
    case 'ready': return 384;
    case 'starting': return 448;
    case 'running': return 512;
    case 'complete': return 576;
    case 'shutdown': return 640;
    case 'failed': return 704;
    case 'rejected': return 768;
    case 'remove': return 800;
    case 'orphaned': return 832;
    default: return 0;
  }
}

function protoTimestamp(): Record<string, number> {
  const milliseconds = Date.now();
  const seconds = Math.floor(milliseconds / 1_000);
  return { seconds, nanos: (milliseconds - seconds * 1_000) * 1_000_000 };
}

function invoke<T>(
  method: (request: Record<string, unknown>, options: CallOptions, callback: (error: Error | null, response?: T) => void) => void,
  request: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => method(request, answerSoon(), (error, response) => {
    if (error) {reject(error);}
    else {resolve(response as T);}
  }));
}
