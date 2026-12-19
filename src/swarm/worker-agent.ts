import { Client, credentials, type ChannelCredentials, type ClientReadableStream } from '@grpc/grpc-js';
import { X509Certificate } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SwarmEngine } from './engine.js';
import { swarmKitApi } from './proto.js';
import { renewWorkerCertificate } from './client.js';

type DynamicClient = Client & {
  session: (request: Record<string, unknown>) => ClientReadableStream<Record<string, unknown>>;
  heartbeat: (request: Record<string, unknown>, callback: (error: Error | null, response?: Record<string, unknown>) => void) => void;
  assignments: (request: Record<string, unknown>) => ClientReadableStream<Record<string, unknown>>;
  updateTaskStatus: (request: Record<string, unknown>, callback: (error: Error | null, response?: Record<string, unknown>) => void) => void;
};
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
}>;
export type WorkerTaskRuntime = Readonly<{
  start: (envelope: WorkerTaskEnvelope, report: (taskId: string, status: WorkerTaskStatus) => Promise<void>) => Promise<string | undefined>;
  stop: (taskId: string, containerId: string | undefined) => Promise<void>;
  removeStale: (assignedTaskIds: readonly string[]) => Promise<void>;
  refresh: (envelope: WorkerTaskEnvelope, containerId: string | undefined, report: (taskId: string, status: WorkerTaskStatus) => Promise<void>) => Promise<void>;
  syncNetworks?: (networks: readonly Record<string, unknown>[], dataPathPort: number) => Promise<void>;
}>;
type ActiveAssignment = Readonly<{ envelope: WorkerTaskEnvelope; containerId?: string }>;

export class SwarmWorkerAgent {
  private running = false;
  private controller: AbortController | undefined;
  private activeConnection: AbortController | undefined;
  private runTask: Promise<void> | undefined;
  private readonly assignedTasks = new Map<string, ActiveAssignment>();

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
    const dispatcherService = (swarmKitApi.docker.swarmkit.v1 as unknown as Record<string, unknown>).Dispatcher as unknown as new (
      address: string,
      credentials: ChannelCredentials,
      options: Record<string, unknown>,
    ) => DynamicClient;
    const channelCredentials = credentials.createSsl(
      Buffer.from(configuration.rootCACert),
      Buffer.from(configuration.privateKey),
      Buffer.from(configuration.certificate),
      { rejectUnauthorized: true },
    );
    const client = new dispatcherService(address, channelCredentials, {
      'grpc.ssl_target_name_override': 'swarm-ca',
      'grpc.default_authority': 'swarm-ca',
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let sessionId = '';
      let heartbeat: NodeJS.Timeout | undefined;
      let monitor: NodeJS.Timeout | undefined;
      let assignments: ClientReadableStream<Record<string, unknown>> | undefined;
      let assignmentQueue: Promise<void> = Promise.resolve();
      const report = async (taskId: string, status: WorkerTaskStatus): Promise<void> => {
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
        signal.removeEventListener('abort', onAbort);
        client.close();
        if (error) {reject(error);}
        else {resolve();}
      };
      const onAbort = (): void => {session.cancel(); finish();};
      signal.addEventListener('abort', onAbort, { once: true });
      session.on('data', (message: unknown) => {
        if (sessionId) {return;}
        const response = asObject(message);
        sessionId = typeof response.sessionId === 'string' ? response.sessionId : '';
        if (!sessionId) {finish(new Error('Manager did not create a Swarm session')); return;}
        heartbeat = setInterval(() => {
          client.heartbeat({ sessionId }, (error: Error | null) => {
            if (error) {session.cancel(); finish(error);}
          });
        }, 5_000);
        heartbeat.unref();
        const assignmentStream = client.assignments({ sessionId });
        assignments = assignmentStream;
        assignmentStream.on('data', (value: unknown) => {
          assignmentQueue = assignmentQueue.then(() => this.applyAssignments(asObject(value), report))
            .catch((error: unknown) => {
              console.error('Swarm worker assignment failed:', error instanceof Error ? error.message : String(error));
            });
        });
        if (this.taskRuntime) {
          monitor = setInterval(() => {
            for (const [taskId, assignment] of this.assignedTasks) {
              void this.taskRuntime!.refresh(assignment.envelope, assignment.containerId, report).catch((error: unknown) => {
                console.error('Swarm worker task refresh failed:', taskId, error instanceof Error ? error.message : String(error));
              });
            }
          }, 1_000);
          monitor.unref();
        }
        assignmentStream.on('error', (error: Error) => {session.cancel(); finish(error);});
      });
      session.once('error', (error: Error) => finish(error));
      session.once('end', () => finish());
      session.once('close', () => finish());
      if (signal.aborted) {onAbort();}
    });
  }

  private async applyAssignments(
    message: Record<string, unknown>,
    report: (taskId: string, status: WorkerTaskStatus) => Promise<void>,
  ): Promise<void> {
    if (!this.taskRuntime) {return;}
    const networkPayload = asBuffer(message.runtimePayload ?? message.runtime_payload);
    if (networkPayload.length > 0 && this.taskRuntime.syncNetworks) {
      try {
        const parsed = asObject(JSON.parse(networkPayload.toString('utf8')));
        const networks = Array.isArray(parsed.networks)
          ? parsed.networks.filter((network): network is Record<string, unknown> =>
            typeof network === 'object' && network !== null && !Array.isArray(network))
          : [];
        const dataPathPort = Number.isSafeInteger(parsed.dataPathPort) && Number(parsed.dataPathPort) >= 1 && Number(parsed.dataPathPort) <= 65535
          ? Number(parsed.dataPathPort)
          : 4789;
        await this.taskRuntime.syncNetworks(networks, dataPathPort);
      } catch (error) {
        console.error('Swarm network state update failed:', error instanceof Error ? error.message : String(error));
      }
    }
    const changes = Array.isArray(message.changes) ? message.changes : [];
    const complete = Number(message.type) === 0;
    const incoming = new Map<string, WorkerTaskEnvelope>();
    if (!complete) {
      for (const [taskId, assignment] of this.assignedTasks) {incoming.set(taskId, assignment.envelope);}
    }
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

    if (complete) {await this.taskRuntime.removeStale([...incoming.keys()]);}

    for (const [taskId, current] of this.assignedTasks) {
      if (incoming.has(taskId)) {continue;}
      await this.taskRuntime.stop(taskId, current.containerId);
      this.assignedTasks.delete(taskId);
    }
    for (const [taskId, envelope] of incoming) {
      const current = this.assignedTasks.get(taskId);
      if (current) {
        const networkStateChanged = JSON.stringify(current.envelope.networks) !== JSON.stringify(envelope.networks)
          || JSON.stringify(current.envelope.task.NetworkReservations) !== JSON.stringify(envelope.task.NetworkReservations)
          || (current.envelope.dataPathPort ?? 4789) !== (envelope.dataPathPort ?? 4789);
        if (networkStateChanged) {await this.taskRuntime.refresh(envelope, current.containerId, report);}
        this.assignedTasks.set(taskId, { envelope, ...(current.containerId ? { containerId: current.containerId } : {}) });
        continue;
      }
      const containerId = await this.taskRuntime.start(envelope, report);
      this.assignedTasks.set(taskId, { envelope, ...(containerId ? { containerId } : {}) });
    }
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
  method: (request: Record<string, unknown>, callback: (error: Error | null, response?: T) => void) => void,
  request: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => method(request, (error, response) => {
    if (error) {reject(error);}
    else {resolve(response as T);}
  }));
}
