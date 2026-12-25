import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import {
  Metadata,
  Server,
  ServerCredentials,
  status as grpcStatus,
  type ServerReadableStream,
  type ServerUnaryCall,
  type ServerWritableStream,
  type UntypedServiceImplementation,
} from '@grpc/grpc-js';
import { ImageEngineError } from '../images/errors.js';
import { ContainerEngine } from '../containers/engine.js';
import { MANAGER_JOIN_REFUSED } from './client.js';
import { SwarmEngine } from './engine.js';
import { SwarmLogBroker } from './log-broker.js';
import { swarmKitApi } from './proto.js';

type RpcObject = Record<string, unknown>;
type UnaryCall = ServerUnaryCall<RpcObject, RpcObject>;
type WritableCall = ServerWritableStream<RpcObject, RpcObject>;
type ReadableCall = ServerReadableStream<RpcObject, RpcObject>;
type RpcCallback = (error: Error | null, response?: RpcObject) => void;
type Session = Readonly<{ nodeId: string; role: 'manager' | 'worker'; certificateFingerprint: string; lastHeartbeatAt: number }>;

/** A node that sends no heartbeat for this long is down. A daemon that starts again is back sooner, and its tasks stay. */
const HEARTBEAT_TIMEOUT = 15_000;

class OptionalClientCertificateCredentials extends ServerCredentials {
  constructor(rootCACert: string, certificate: string, privateKey: string) {
    super({ requestCert: true, rejectUnauthorized: false }, {
      ca: Buffer.from(rootCACert),
      cert: [Buffer.from(certificate)],
      key: [Buffer.from(privateKey)],
    });
  }

  override _equals(other: ServerCredentials): boolean {
    return this === other;
  }
}

export class SwarmControlServer {
  private server: Server | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private renewalTimer: NodeJS.Timeout | undefined;
  private renewingCertificate = false;
  private readonly sessions = new Map<string, Session>();
  /** The logs of the containers on worker nodes. */
  readonly logs = new SwarmLogBroker();

  constructor(private readonly swarm: SwarmEngine, private readonly containers: ContainerEngine) {}

  async startIfActive(): Promise<void> {
    if (this.server) {return;}
    const identity = await this.swarm.controlConfiguration();
    if (!identity) {return;}

    const server = new Server();
    server.addService(swarmKitApi.docker.swarmkit.v1.CA.service, this.caImplementation() as UntypedServiceImplementation);
    server.addService(swarmKitApi.docker.swarmkit.v1.NodeCA.service, this.nodeCAImplementation() as UntypedServiceImplementation);
    server.addService(swarmKitApi.docker.swarmkit.v1.Dispatcher.service, this.dispatcherImplementation() as UntypedServiceImplementation);
    server.addService(swarmKitApi.docker.swarmkit.v1.LogBroker.service, this.logBrokerImplementation() as UntypedServiceImplementation);
    const credentials = new OptionalClientCertificateCredentials(
      identity.rootCACert,
      identity.managerCertificate,
      identity.managerPrivateKey,
    );
    const address = identity.listenAddr;
    await new Promise<void>((resolve, reject) => {
      server.bindAsync(address, credentials, (error) => error ? reject(error) : resolve());
    });
    this.server = server;
    // The nodes connect again. Until then they count as connected, as long as after their last heartbeat.
    for (const nodeId of await this.swarm.connectedNodes()) {
      this.sessions.set(randomUUID(), { nodeId, role: 'worker', certificateFingerprint: '', lastHeartbeatAt: Date.now() });
    }
    this.expiryTimer = setInterval(() => {void this.expireSessions();}, 5_000);
    this.expiryTimer.unref();
    this.renewalTimer = setInterval(() => {void this.renewManagerCertificate();}, 60 * 60 * 1_000);
    this.renewalTimer.unref();
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {return;}
    this.server = undefined;
    if (this.expiryTimer) {clearInterval(this.expiryTimer); this.expiryTimer = undefined;}
    if (this.renewalTimer) {clearInterval(this.renewalTimer); this.renewalTimer = undefined;}
    this.sessions.clear();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        server.forceShutdown();
        resolve();
      }, 2_000);
      timer.unref();
      server.tryShutdown(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async renewManagerCertificate(): Promise<void> {
    if (this.renewingCertificate || !this.server) {return;}
    this.renewingCertificate = true;
    try {
      if (await this.swarm.renewManagerCertificateIfNeeded()) {
        await this.stop();
        await this.startIfActive();
      }
    } catch (error) {
      console.error('Swarm manager certificate renewal failed:', error instanceof Error ? error.message : String(error));
    } finally {
      this.renewingCertificate = false;
    }
  }

  async refreshNetworkPeers(): Promise<void> {
    await this.syncManagerNetworkPeers();
  }

  private caImplementation(): RpcObject {
    return {
      getRootCaCertificate: (_call: UnaryCall, callback: RpcCallback): void => {
        void this.swarm.controlConfiguration().then((identity) => {
          if (!identity) {callback(rpcError(grpcStatus.UNAVAILABLE, 'This node is not an active swarm manager')); return;}
          callback(null, { certificate: Buffer.from(identity.rootCACert) });
        }, (error: unknown) => callback(toRpcError(error)));
      },
    };
  }

  private nodeCAImplementation(): RpcObject {
    return {
      issueNodeCertificate: (call: UnaryCall, callback: RpcCallback): void => {
        const csr = asBuffer(call.request.csr);
        const token = typeof call.request.token === 'string' ? call.request.token : '';
        const availability = typeof call.request.availability === 'number' ? call.request.availability : 0;
        void (async () => {
          const renewal = await this.authenticateDispatcherCall(call, true);
          const issued = await this.swarm.issueNodeCertificate({
            csr,
            token,
            availability,
            ...(renewal ? { renewal: { nodeId: renewal.nodeId, role: renewal.role } } : {}),
          });
          if (issued.role === 'manager' && !renewal) {
            await this.swarm.removeNode(issued.nodeId, true);
            throw rpcError(grpcStatus.FAILED_PRECONDITION, MANAGER_JOIN_REFUSED);
          }
          callback(null, { nodeId: issued.nodeId, nodeMembership: 1 });
        })().catch((error: unknown) => callback(toRpcError(error)));
      },
      nodeCertificateStatus: (call: UnaryCall, callback: RpcCallback): void => {
        const nodeId = typeof call.request.nodeId === 'string' ? call.request.nodeId : '';
        void this.swarm.nodeCertificateStatus(nodeId).then((result) => {
          callback(null, { status: { state: 3, err: '' }, certificate: result.certificate });
        }, (error: unknown) => callback(toRpcError(error)));
      },
    };
  }

  private dispatcherImplementation(): RpcObject {
    return {
      session: (call: WritableCall): void => {
        void this.handleSession(call).catch((error: unknown) => endCall(call, error));
      },
      heartbeat: (call: UnaryCall, callback: RpcCallback): void => {
        void this.requireSession(call, call.request.sessionId).then((session) => {
          if (!session) {callback(rpcError(grpcStatus.UNAUTHENTICATED, 'Dispatcher session is not active')); return;}
          if (typeof call.request.sessionId === 'string') {
            this.sessions.set(call.request.sessionId, { ...session, lastHeartbeatAt: Date.now() });
          }
          callback(null, { period: { seconds: 5, nanos: 0 } });
        }, (error: unknown) => callback(toRpcError(error)));
      },
      updateTaskStatus: (call: UnaryCall, callback: RpcCallback): void => {
        void this.requireSession(call, call.request.sessionId).then((session) => {
          if (!session) {callback(rpcError(grpcStatus.UNAUTHENTICATED, 'Dispatcher session is not active')); return;}
          const updates = Array.isArray(call.request.updates) ? call.request.updates : [];
          void (async () => {
            for (const value of updates) {
              const update = asObject(value);
              const taskId = typeof update.taskId === 'string' ? update.taskId : '';
              const status = asObject(update.status);
              const state = taskStateName(status.state);
              if (!taskId || !state) {throw rpcError(grpcStatus.INVALID_ARGUMENT, 'Task status update is invalid');}
              const container = asObject(status.container);
              let runtimePayload: Record<string, unknown> = {};
              const runtimePayloadBytes = asBuffer(status.runtimePayload ?? status.runtime_payload);
              if (runtimePayloadBytes.length > 0) {
                try {runtimePayload = asObject(JSON.parse(runtimePayloadBytes.toString('utf8')));}
                catch {throw rpcError(grpcStatus.INVALID_ARGUMENT, 'Task runtime payload is invalid');}
              }
              const networksAttachments = Array.isArray(runtimePayload.networksAttachments)
                ? runtimePayload.networksAttachments.filter((value): value is Record<string, unknown> =>
                  typeof value === 'object' && value !== null && !Array.isArray(value))
                : undefined;
              await this.swarm.updateTaskRuntime(taskId, {
                state,
                message: typeof status.message === 'string' ? status.message : '',
                ...(typeof status.err === 'string' && status.err ? { error: status.err } : {}),
                ...(typeof container.containerId === 'string' && container.containerId ? { containerId: container.containerId } : {}),
                ...(typeof container.pid === 'number' ? { pid: container.pid } : {}),
                ...(typeof container.exitCode === 'number' ? { exitCode: container.exitCode } : {}),
                ...(typeof runtimePayload.portStatus === 'object' && runtimePayload.portStatus !== null
                  && !Array.isArray(runtimePayload.portStatus) ? { portStatus: runtimePayload.portStatus as Record<string, unknown> } : {}),
                ...(networksAttachments !== undefined ? { networksAttachments } : {}),
              }, session.nodeId);
            }
            await this.syncManagerNetworkPeers();
          })().then(() => callback(null, {}), (error: unknown) => callback(toRpcError(error)));
        }, (error: unknown) => callback(toRpcError(error)));
      },
      assignments: (call: WritableCall): void => {
        void this.handleAssignments(call).catch((error: unknown) => endCall(call, error));
      },
      tasks: (call: WritableCall): void => {
        void this.requireSession(call, call.request.sessionId).then((session) => {
          if (!session) {endCall(call, rpcError(grpcStatus.UNAUTHENTICATED, 'Dispatcher session is not active')); return;}
          call.write({ tasks: [] });
        }, (error: unknown) => endCall(call, error));
      },
    };
  }

  private logBrokerImplementation(): RpcObject {
    return {
      listenSubscriptions: (call: WritableCall): void => {
        call.on('error', () => undefined);
        void this.authenticateDispatcherCall(call).then((node) => {
          if (!node) {throw rpcError(grpcStatus.UNAUTHENTICATED, 'A valid Swarm node certificate is required');}
          const disconnect = this.logs.listen(node.nodeId, ({ subscription, close }) => {
            const { id, taskId, ...request } = subscription;
            call.write({ id, selector: { taskIds: [taskId] }, close, runtimePayload: Buffer.from(JSON.stringify(request)) });
          });
          for (const event of ['cancelled', 'close', 'error']) {call.once(event, disconnect);}
          call.sendMetadata(new Metadata());
        }).catch((error: unknown) => endCall(call, error));
      },
      publishLogs: (call: ReadableCall, callback: RpcCallback): void => {
        void (async () => {
          const node = await this.authenticateDispatcherCall(call);
          if (!node) {throw rpcError(grpcStatus.UNAUTHENTICATED, 'A valid Swarm node certificate is required');}
          for await (const value of call) {
            const message = asObject(value);
            const id = String(message.subscriptionId);
            const content = asBuffer(message.runtimePayload);
            if (content.length > 0 && !await this.logs.publish(node.nodeId, id, content)) {break;}
            if (message.close === true) {this.logs.finish(node.nodeId, id);}
          }
          callback(null, {});
        })().catch((error: unknown) => callback(toRpcError(error)));
      },
    };
  }

  private async handleSession(call: WritableCall): Promise<void> {
    // The connection may break at any time. Only the time without a heartbeat ends the session.
    call.on('error', () => undefined);
    const authenticated = await this.authenticateDispatcherCall(call);
    if (!authenticated) {throw rpcError(grpcStatus.UNAUTHENTICATED, 'A valid Swarm node certificate is required');}
    const description = call.request.description;
    const address = peerAddress(call.getPeer());
    await this.swarm.registerNodeSession(authenticated.nodeId, description, address);
    await this.syncManagerNetworkPeers();
    const identity = await this.swarm.controlConfiguration();
    if (!identity) {throw rpcError(grpcStatus.UNAVAILABLE, 'This node is not an active swarm manager');}
    const node = await this.swarm.dispatcherNode(authenticated.nodeId, description, address);
    const sessionId = randomUUID();
    this.sessions.set(sessionId, { ...authenticated, lastHeartbeatAt: Date.now() });
    call.write({
      sessionId,
      node,
      managers: [{ peer: { nodeId: identity.nodeId, addr: identity.advertiseAddr }, weight: 1 }],
      networkBootstrapKeys: [],
      rootCa: Buffer.from(identity.rootCACert),
    });
  }

  private async handleAssignments(call: WritableCall): Promise<void> {
    call.on('error', () => undefined);
    const session = await this.requireSession(call, call.request.sessionId);
    if (!session) {throw rpcError(grpcStatus.UNAUTHENTICATED, 'Dispatcher session is not active');}
    let previousFingerprint = '';
    let sending = false;
    let closed = false;
    const sendAssignments = async (): Promise<void> => {
      if (closed || sending) {return;}
      sending = true;
      try {
        const assignmentState = await this.swarm.dispatcherNetworkPeers();
        const networkState = await this.syncManagerNetworkPeers(assignmentState);
        const assignments = await this.swarm.dispatcherAssignments(session.nodeId);
        const changes: Record<string, unknown>[] = [];
        for (const envelope of assignments) {
          const { ID, Status } = asObject(envelope.task);
          try {
            changes.push({ assignment: { task: dispatcherTask(await this.assignmentEnvelope(envelope, assignmentState, networkState)) }, action: 0 });
          } catch (error) {
            // A task that cannot start does not hold up the others of the node. One that runs goes on.
            if (asObject(Status).State === 'assigned') {await this.swarm.rejectTask(String(ID), error); continue;}
            changes.push({ assignment: { task: dispatcherTask({ ...envelope, dataPathPort: assignmentState.dataPathPort }) }, action: 0 });
          }
        }
        const endedTasks = await this.swarm.endedTasks(session.nodeId);
        const runtimePayload = Buffer.from(JSON.stringify({ networks: networkState, dataPathPort: assignmentState.dataPathPort, endedTasks }), 'utf8');
        const fingerprint = createHash('sha256').update(JSON.stringify({ changes, runtimePayload }, (_key, value: unknown) =>
          Buffer.isBuffer(value) ? value.toString('base64') : value)).digest('hex');
        if (fingerprint === previousFingerprint || closed) {return;}
        previousFingerprint = fingerprint;
        call.write({ type: 0, appliesTo: '', resultsIn: fingerprint, changes, runtimePayload });
      } finally {sending = false;}
    };
    const timer = setInterval(() => {
      void sendAssignments().catch((error: unknown) => endCall(call, error));
    }, 1_000);
    timer.unref();
    const close = (): void => {
      if (closed) {return;}
      closed = true;
      clearInterval(timer);
    };
    for (const event of ['cancelled', 'close', 'error', 'finish']) {call.once(event, close);}
    await sendAssignments();
  }

  private async syncManagerNetworkPeers(
    providedAssignmentState?: Awaited<ReturnType<SwarmEngine['dispatcherNetworkPeers']>>,
  ): Promise<readonly Record<string, unknown>[]> {
    const assignmentState = providedAssignmentState ?? await this.swarm.dispatcherNetworkPeers();
    const localNodeId = String(asObject((await this.swarm.info()).swarm).NodeID ?? '');
    const peers = dispatcherNetworkPeerObjects(assignmentState.peers);
    const reservations = await this.swarm.dispatcherNetworkReservations();
    const dnsRecords = await this.swarm.dispatcherNetworkDnsRecords();
    const routingTargets = await this.swarm.dispatcherNetworkRoutingTargets();
    const networks = await this.containers.listNetworks(new URLSearchParams());
    const assignmentNetworks: Record<string, unknown>[] = [];
    for (const network of networks) {
      if (network.Scope !== 'swarm' || (network.Driver !== 'overlay' && network.Driver !== 'bridge')) {continue;}
      const networkId = typeof network.Id === 'string' ? network.Id : '';
      const assignmentNetwork = {
        ...network,
        Peers: peers,
        ReservedAddresses: networkId ? reservations[networkId] ?? [] : [],
        DNSRecords: dnsRecords.filter((record) => record.networkId === networkId),
        RoutingTargets: networkId ? routingTargets[networkId] ?? [] : [],
      };
      await this.containers.importSwarmNetwork(assignmentNetwork, assignmentState.dataPathPort, localNodeId);
      assignmentNetworks.push(assignmentNetwork);
    }
    return assignmentNetworks;
  }

  private async assignmentEnvelope(
    envelope: Record<string, unknown>,
    assignmentState: Awaited<ReturnType<SwarmEngine['dispatcherNetworkPeers']>>,
    networkState: readonly Record<string, unknown>[],
  ): Promise<Record<string, unknown>> {
    const task = asObject(envelope.task);
    const service = asObject(envelope.service);
    const taskSpec = asObject(task.Spec);
    const serviceSpec = asObject(service.Spec);
    const pluginRuntime = taskSpec.Runtime === 'plugin';
    const taskNetworks = Array.isArray(taskSpec.Networks) ? taskSpec.Networks : [];
    const serviceNetworks = Array.isArray(serviceSpec.Networks) ? serviceSpec.Networks : [];
    const attachments = pluginRuntime ? [] : taskNetworks.length > 0 ? taskNetworks : serviceNetworks;
    const targets = attachments.flatMap((value) => {
      const target = asObject(value).Target;
      return typeof target === 'string' && target !== 'host' ? [target] : [];
    });
    if (!pluginRuntime && targets.length === 0 && attachments.length === 0) {targets.push('ingress');}
    const peers = dispatcherNetworkPeerObjects(assignmentState.peers);
    const networkStateById = new Map(networkState.flatMap((network) => typeof network.Id === 'string' ? [[network.Id, network] as const] : []));
    const networks: Record<string, unknown>[] = [];
    for (const target of [...new Set(targets)]) {
      try {
        const network = await this.containers.inspectNetwork(target);
        if (network.Scope === 'swarm' && (network.Driver === 'overlay' || network.Driver === 'bridge')) {
          const networkId = typeof network.Id === 'string' ? network.Id : '';
          networks.push({ ...network, ...(networkId ? networkStateById.get(networkId) : {}), Peers: peers });
        }
      } catch (error) {
        if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
      }
    }
    const taskId = typeof task.ID === 'string' ? task.ID : '';
    const localOccupied: Record<string, readonly string[]> = {};
    for (const network of networks) {
      const networkId = typeof network.Id === 'string' ? network.Id : '';
      if (networkId && network.Scope === 'swarm') {
        localOccupied[networkId] = await this.containers.networkOccupiedAddresses(networkId);
      }
    }
    const taskReservations = taskId
      ? await this.swarm.reserveTaskNetworkAddresses(taskId, networks, localOccupied)
      : {};
    const activeReservations = await this.swarm.dispatcherNetworkReservations();
    const dnsRecords = await this.swarm.dispatcherNetworkDnsRecords();
    const assignedNetworks: Record<string, unknown>[] = networks.map((network) => {
      const networkId = typeof network.Id === 'string' ? network.Id : '';
      return {
        ...network,
        ReservedAddresses: networkId ? activeReservations[networkId] ?? [] : [],
        DNSRecords: dnsRecords.filter((record) => record.networkId === networkId),
        RoutingTargets: networkId ? asObject(networkStateById.get(networkId) ?? {}).RoutingTargets ?? [] : [],
      };
    });
    for (const network of assignedNetworks) {
      const networkId = typeof network.Id === 'string' ? network.Id : '';
      if (networkId && network.Scope === 'swarm') {
        await this.containers.updateSwarmNetworkReservations(networkId, activeReservations[networkId] ?? []);
      }
    }
    const registryAuth = typeof task.ServiceID === 'string' ? await this.swarm.serviceRegistryAuth(task.ServiceID) : undefined;
    return {
      ...envelope,
      ...(registryAuth ? { registryAuth } : {}),
      task: { ...task, NetworkReservations: taskReservations },
      networks: assignedNetworks,
      dataPathPort: assignmentState.dataPathPort,
    };
  }

  private async requireSession(call: UnaryCall | WritableCall, sessionId: unknown): Promise<Session | undefined> {
    if (typeof sessionId !== 'string' || !sessionId) {return undefined;}
    const session = this.sessions.get(sessionId);
    if (!session) {return undefined;}
    const authenticated = await this.authenticateDispatcherCall(call);
    if (!authenticated || authenticated.nodeId !== session.nodeId
      || authenticated.certificateFingerprint !== session.certificateFingerprint) {
      this.sessions.delete(sessionId);
      return undefined;
    }
    return session;
  }

  private async authenticateDispatcherCall(call: UnaryCall | WritableCall | ReadableCall, allowExpired = false): Promise<Session | undefined> {
    const peer = call.getAuthContext().sslPeerCertificate;
    if (!peer?.raw) {return undefined;}
    const identity = await this.swarm.controlConfiguration();
    if (!identity) {return undefined;}
    try {
      const certificate = new X509Certificate(peer.raw);
      const root = new X509Certificate(identity.rootCACert);
      if (!certificate.checkIssued(root) || !certificate.verify(root.publicKey)
        || Date.now() < Date.parse(certificate.validFrom)
        || (!allowExpired && Date.now() > Date.parse(certificate.validTo))) {return undefined;}
      const nodeId = subjectValue(peer.subject?.CN);
      const roleName = subjectValue(peer.subject?.OU);
      const clusterId = subjectValue(peer.subject?.O);
      if (!nodeId || clusterId !== identity.clusterId || (roleName !== 'swarm-worker' && roleName !== 'swarm-manager')) {return undefined;}
      const stored = await this.swarm.getRemoteNode(nodeId);
      if (!stored || stored.role !== (roleName === 'swarm-manager' ? 'manager' : 'worker')) {return undefined;}
      const registeredCertificate = new X509Certificate(stored.certificate);
      if (!certificate.raw.equals(registeredCertificate.raw)) {return undefined;}
      return {
        nodeId,
        role: stored.role,
        certificateFingerprint: createHash('sha256').update(certificate.raw).digest('hex'),
        lastHeartbeatAt: Date.now(),
      };
    } catch {return undefined;}
  }

  private async expireSessions(): Promise<void> {
    const cutoff = Date.now() - HEARTBEAT_TIMEOUT;
    const disconnected = new Set<string>();
    for (const [sessionId, session] of this.sessions) {
      if (session.lastHeartbeatAt < cutoff) {
        this.sessions.delete(sessionId);
        disconnected.add(session.nodeId);
      }
    }
    for (const nodeId of disconnected) {
      if ([...this.sessions.values()].some((session) => session.nodeId === nodeId)) {continue;}
      await this.swarm.markNodeDisconnected(nodeId).then(() => this.syncManagerNetworkPeers()).catch((error: unknown) => {
        console.error('Swarm heartbeat expiry update failed:', error instanceof Error ? error.message : String(error));
      });
    }
  }
}

function asBuffer(value: unknown): Buffer {
  return Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : Buffer.alloc(0);
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function dispatcherTask(envelope: Record<string, unknown>): Record<string, unknown> {
  const task = asObject(envelope.task);
  const service = asObject(envelope.service);
  const serviceSpec = asObject(service.Spec);
  const taskSpec = asObject(task.Spec);
  const containerSpec = asObject(taskSpec.ContainerSpec);
  const taskStatus = asObject(task.Status);
  const containerStatus = asObject(taskStatus.ContainerStatus);
  return {
    id: typeof task.ID === 'string' ? task.ID : '',
    meta: {
      version: { index: Number(asObject(task.Version).Index ?? 0) },
      createdAt: protoTimestamp(task.CreatedAt),
      updatedAt: protoTimestamp(task.UpdatedAt),
    },
    spec: {
      container: {
        image: typeof containerSpec.Image === 'string' ? containerSpec.Image : '',
        labels: stringMap(asObject(containerSpec.Labels)),
        command: stringArray(containerSpec.Command),
        args: stringArray(containerSpec.Args),
        env: stringArray(containerSpec.Env),
        dir: typeof containerSpec.Dir === 'string' ? containerSpec.Dir : '',
        user: typeof containerSpec.User === 'string' ? containerSpec.User : '',
        groups: stringArray(containerSpec.Groups),
        tty: containerSpec.TTY === true,
        hostname: typeof containerSpec.Hostname === 'string' ? containerSpec.Hostname : '',
        openStdin: containerSpec.OpenStdin === true,
        readOnly: containerSpec.ReadOnly === true,
        stopSignal: typeof containerSpec.StopSignal === 'string' ? containerSpec.StopSignal : '',
        pidsLimit: Number(containerSpec.PidsLimit ?? 0),
        sysctls: stringMap(asObject(containerSpec.Sysctls)),
      },
    },
    serviceId: typeof task.ServiceID === 'string' ? task.ServiceID : '',
    slot: Number(task.Slot ?? 0),
    nodeId: typeof task.NodeID === 'string' ? task.NodeID : '',
    annotations: {
      name: typeof task.Name === 'string' ? task.Name : '',
      labels: stringMap(asObject(task.Labels)),
    },
    serviceAnnotations: {
      name: typeof serviceSpec.Name === 'string' ? serviceSpec.Name : '',
      labels: stringMap(asObject(serviceSpec.Labels)),
    },
    status: {
      timestamp: protoTimestamp(taskStatus.Timestamp),
      state: taskStateNumber(taskStatus.State),
      message: typeof taskStatus.Message === 'string' ? taskStatus.Message : '',
      err: typeof taskStatus.Err === 'string' ? taskStatus.Err : '',
      ...(Object.keys(containerStatus).length > 0 ? { container: {
        containerId: typeof containerStatus.ContainerID === 'string' ? containerStatus.ContainerID : '',
        pid: Number(containerStatus.PID ?? 0),
        exitCode: Number(containerStatus.ExitCode ?? 0),
      } } : {}),
    },
    desiredState: taskStateNumber(task.DesiredState),
    runtimePayload: Buffer.from(JSON.stringify(envelope), 'utf8'),
  };
}

function taskStateNumber(value: unknown): number {
  switch (String(value ?? '').toLowerCase()) {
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

function dispatcherNetworkPeerObjects(peers: readonly Record<string, string>[]): Record<string, string>[] {
  return peers.map((peer) => ({ NodeID: peer.nodeId ?? '', Name: peer.name ?? '', IP: peer.address ?? '' }))
    .filter((peer) => peer.NodeID && peer.IP);
}

function taskStateName(value: unknown): string | undefined {
  if (typeof value !== 'number') {return undefined;}
  return new Map<number, string>([
    [0, 'new'], [64, 'pending'], [192, 'assigned'], [256, 'accepted'], [320, 'preparing'],
    [384, 'ready'], [448, 'starting'], [512, 'running'], [576, 'complete'], [640, 'shutdown'],
    [704, 'failed'], [768, 'rejected'], [800, 'remove'], [832, 'orphaned'],
  ]).get(value);
}

function protoTimestamp(value: unknown): Record<string, number> {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) {return { seconds: 0, nanos: 0 };}
  const seconds = Math.floor(time / 1_000);
  return { seconds, nanos: (time - seconds * 1_000) * 1_000_000 };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function stringMap(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function subjectValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function peerAddress(peer: string): string {
  const value = peer.replace(/^ipv[46]:/, '');
  const match = /^(.*):\d+$/.exec(value);
  return (match?.[1] ?? value).replace(/^\[|\]$/g, '');
}

/** Ends a streaming call with an error. The other side would not notice a call that is only destroyed. */
function endCall(call: WritableCall, error: unknown): void {
  call.emit('error', toRpcError(error));
}

function rpcError(code: number, message: string): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

function toRpcError(error: unknown): Error & { code: number } {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'number') {
    return error as Error & { code: number };
  }
  if (error instanceof ImageEngineError) {
    const code = error.statusCode === 400 ? grpcStatus.INVALID_ARGUMENT
      : error.statusCode === 404 ? grpcStatus.NOT_FOUND
        : error.statusCode === 403 ? grpcStatus.PERMISSION_DENIED
        : error.statusCode === 409 ? grpcStatus.FAILED_PRECONDITION
          : grpcStatus.UNAVAILABLE;
    return rpcError(code, error.message);
  }
  return rpcError(grpcStatus.INTERNAL, error instanceof Error ? error.message : 'Swarm control operation failed');
}

