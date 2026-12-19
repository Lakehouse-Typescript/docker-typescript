import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { arch, availableParallelism, hostname, networkInterfaces, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { type EngineConfig } from '../daemon/config.js';
import { ImageEngineError } from '../images/errors.js';
import { isJsonObject } from '../containers/store.js';
import { generate as generateCertificate } from 'selfsigned';
import { createNodeIdentity, signCertificateRequest, validateCertificateRequest, type SwarmNodeRole } from './certificates.js';
import { requestJoinCertificate } from './client.js';

type SwarmState = {
  schema: 1;
  id: string;
  index: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: Record<string, unknown>;
  defaultAddrPool: string[];
  subnetSize: number;
  dataPathPort: number;
  listenAddr: string;
  advertiseAddr: string;
  dataPathAddr: string;
  rootCACert: string;
  rootCAKey: string;
  managerCertificate?: string;
  managerPrivateKey?: string;
  nodeCertificate?: string;
  nodePrivateKey?: string;
  remoteAddrs?: string[];
  workerJoinToken: string;
  managerJoinToken: string;
  unlockKey: string;
  secretKey: string;
  configs: StoredConfig[];
  secrets: StoredSecret[];
  services: StoredService[];
  tasks: StoredTask[];
  remoteNodes?: StoredRemoteNode[];
  node: {
    id: string;
    version: number;
    createdAt: string;
    updatedAt: string;
    spec: Record<string, unknown>;
  };
};
type StoredRemoteNode = {
  id: string;
  role: SwarmNodeRole;
  availability: 'active' | 'pause' | 'drain';
  name: string;
  labels: Record<string, string>;
  version: number;
  createdAt: string;
  updatedAt: string;
  csr: string;
  certificate: string;
  status: 'ready' | 'down';
  address: string;
  description?: Record<string, unknown>;
};
type StoredDriver = Readonly<{ Name: string; Options: Readonly<Record<string, string>> }>;
type EncryptedResourceData = Readonly<{ iv: string; tag: string; ciphertext: string }>;
type StoredConfig = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: { Name: string; Labels: Record<string, string>; Data: string; Templating?: StoredDriver };
};
type StoredSecret = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: { Name: string; Labels: Record<string, string>; Driver?: StoredDriver; Templating?: StoredDriver };
  encryptedData: EncryptedResourceData;
};
type StoredService = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: Record<string, unknown>;
  previousSpec?: Record<string, unknown>;
  updateStatus?: Record<string, unknown>;
  jobIteration?: number;
  lastExecution?: string;
  allocatedEndpointPorts?: Record<string, unknown>[];
  networkVirtualIPs?: Record<string, ServiceNetworkVirtualIP>;
};
type StoredTask = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  name: string;
  labels: Record<string, string>;
  spec: Record<string, unknown>;
  serviceId: string;
  slot: number;
  nodeId: string;
  status: Record<string, unknown>;
  desiredState: string;
  containerId?: string;
  attempt?: number;
  jobIteration?: number;
  networksAttachments?: Record<string, unknown>[];
  networkReservations?: Record<string, TaskNetworkReservation>;
};
type TaskNetworkReservation = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4Addresses?: readonly string[];
  IPv6Addresses?: readonly string[];
}>;
type ServiceNetworkVirtualIP = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4PrefixLength?: number;
  IPv6PrefixLength?: number;
}>;
type EncryptedSwarmState = Readonly<{
  schema: 1;
  format: 'aes-256-gcm';
  kdf: 'pbkdf2-sha256';
  iterations: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}>;

const defaultSwarmSpec: Record<string, unknown> = {
  Name: hostname(),
  Orchestration: { TaskHistoryRetentionLimit: 5 },
  Raft: { SnapshotInterval: 10000, KeepOldSnapshots: 0, LogEntriesForSlowFollowers: 500, ElectionTick: 3, HeartbeatTick: 1 },
  Dispatcher: { HeartbeatPeriod: 5_000_000_000 },
  CAConfig: { NodeCertExpiry: 7_776_000_000_000_000, ExternalCAs: [] },
  EncryptionConfig: { AutoLockManagers: false },
  TaskDefaults: {},
};
const SWARM_KDF_ITERATIONS = 310_000;

export class SwarmEngine {
  private readonly directory: string;
  private readonly statePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private unlockedState: SwarmState | undefined;
  private locked = false;

  constructor(dataRoot: string, private readonly config: EngineConfig) {
    this.directory = join(dataRoot, 'swarm');
    this.statePath = join(this.directory, 'state.json');
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const state = await this.readState();
    if (state) {
      await this.withWriteLock(async () => {
        let latest = await this.requireState();
        if (latest.node.spec.Role === 'manager') {
          await this.ensureSecurityMaterial(latest);
          latest = await this.requireState();
          const bounded = trimTaskHistory(latest);
          if (bounded !== latest) {
            await this.writeState(bounded);
            latest = await this.requireState();
          }
          let changed = false;
          let services = [...latest.services];
          for (const [index, service] of services.entries()) {
            if (service.allocatedEndpointPorts) {continue;}
            const allocatedEndpointPorts = allocateServiceEndpointPorts(service.spec, services, service.id);
            services[index] = { ...service, allocatedEndpointPorts };
            latest = { ...latest, index: latest.index + 1, services };
            changed = true;
          }
          if (changed) {await this.writeState({ ...latest, services });}
        }
      });
    }
  }

  async init(body: unknown): Promise<string> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Swarm initialization request must be a JSON object');}
    if (body.ForceNewCluster !== undefined && typeof body.ForceNewCluster !== 'boolean') {
      throw new ImageEngineError(400, 'ForceNewCluster must be a boolean');
    }
    const current = await this.readState();
    if ((current || this.locked) && body.ForceNewCluster !== true) {throw new ImageEngineError(503, 'This node is already part of a swarm');}
    const listenAddr = normalizeAddress(body.ListenAddr, 'ListenAddr', '0.0.0.0:2377', 2377);
    const listenPort = addressPort(listenAddr);
    const advertiseAddr = normalizeAddress(body.AdvertiseAddr, 'AdvertiseAddr', detectAdvertiseAddress(listenPort), listenPort);
    const advertiseHost = addressHost(advertiseAddr);
    const dataPathAddr = normalizeDataPathAddress(body.DataPathAddr, advertiseHost);
    const dataPathPort = numberField(body, 'DataPathPort', 0);
    if (!Number.isSafeInteger(dataPathPort) || (dataPathPort !== 0 && (dataPathPort < 1024 || dataPathPort > 49151))) {
      throw new ImageEngineError(400, 'DataPathPort must be 0 or between 1024 and 49151');
    }
    const requestedSubnetSize = numberField(body, 'SubnetSize', 24);
    if (!Number.isSafeInteger(requestedSubnetSize) || requestedSubnetSize < 0 || requestedSubnetSize > 29) {
      throw new ImageEngineError(400, 'SubnetSize must be an integer from 0 to 29');
    }
    const subnetSize = requestedSubnetSize || 24;
    const defaultAddrPool = stringArray(body.DefaultAddrPool, 'DefaultAddrPool');
    for (const pool of defaultAddrPool) {validateCidr(pool, 'DefaultAddrPool');}
    const inputSpec = body.Spec === undefined ? {} : body.Spec;
    if (!isJsonObject(inputSpec)) {throw new ImageEngineError(400, 'Spec must be a JSON object');}
    const spec = mergeSwarmSpec(inputSpec);
    const now = new Date().toISOString();
    const id = newObjectId();
    const nodeId = newObjectId();
    const securityMaterial = await createRootCA();
    const managerIdentity = await createNodeIdentity(securityMaterial.rootCACert, securityMaterial.rootCAKey, id, nodeId, 'manager');
    const state: SwarmState = {
      schema: 1,
      id,
      index: 1,
      version: 1,
      createdAt: now,
      updatedAt: now,
      spec,
      defaultAddrPool,
      subnetSize,
      dataPathPort: dataPathPort || 4789,
      listenAddr,
      advertiseAddr,
      dataPathAddr,
      ...securityMaterial,
      managerCertificate: managerIdentity.certificate,
      managerPrivateKey: managerIdentity.privateKey,
      workerJoinToken: joinToken(securityMaterial.rootCACert),
      managerJoinToken: joinToken(securityMaterial.rootCACert),
      unlockKey: unlockKey(),
      secretKey: randomBytes(32).toString('base64url'),
      configs: [],
      secrets: [],
      services: [],
      tasks: [],
      node: {
        id: nodeId,
        version: 1,
        createdAt: now,
        updatedAt: now,
        spec: { Name: hostname(), Labels: {}, Role: 'manager', Availability: 'active' },
      },
    };
    await this.withWriteLock(async () => {
      const latest = await this.readState();
      if ((latest || this.locked) && body.ForceNewCluster !== true) {throw new ImageEngineError(503, 'This node is already part of a swarm');}
      await this.writeState(state);
    });
    return nodeId;
  }

  async join(body: unknown): Promise<string> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Swarm join request must be a JSON object');}
    if (typeof body.JoinToken !== 'string' || body.JoinToken.trim() === '') {
      throw new ImageEngineError(400, 'JoinToken is required');
    }
    if (!Array.isArray(body.RemoteAddrs) || body.RemoteAddrs.length === 0
      || !body.RemoteAddrs.every((address) => typeof address === 'string')) {
      throw new ImageEngineError(400, 'RemoteAddrs must be a non-empty array of manager addresses');
    }
    const current = await this.readState();
    if (current || this.locked) {throw new ImageEngineError(503, 'This node is already part of a swarm');}
    const remoteAddrs = body.RemoteAddrs.map((address) => normalizeAddress(address, 'RemoteAddrs', address, 2377));
    const listenAddr = normalizeAddress(body.ListenAddr, 'ListenAddr', '0.0.0.0:2377', 2377);
    const advertiseAddr = normalizeAddress(body.AdvertiseAddr, 'AdvertiseAddr', detectAdvertiseAddress(addressPort(listenAddr)), addressPort(listenAddr));
    const identity = await requestJoinCertificate(remoteAddrs, body.JoinToken);
    const now = new Date().toISOString();
    const state: SwarmState = {
      schema: 1,
      id: identity.clusterId,
      index: 1,
      version: 1,
      createdAt: now,
      updatedAt: now,
      spec: cloneJsonObject(defaultSwarmSpec),
      defaultAddrPool: [],
      subnetSize: 24,
      dataPathPort: 4789,
      listenAddr,
      advertiseAddr,
      dataPathAddr: addressHost(advertiseAddr),
      rootCACert: identity.rootCACert,
      rootCAKey: '',
      nodeCertificate: identity.certificate,
      nodePrivateKey: identity.privateKey,
      remoteAddrs,
      workerJoinToken: '',
      managerJoinToken: '',
      unlockKey: '',
      secretKey: randomBytes(32).toString('base64url'),
      configs: [],
      secrets: [],
      services: [],
      tasks: [],
      remoteNodes: [],
      node: {
        id: identity.nodeId,
        version: 1,
        createdAt: now,
        updatedAt: now,
        spec: { Name: hostname(), Labels: {}, Role: 'worker', Availability: 'active' },
      },
    };
    await this.withWriteLock(async () => {
      const latest = await this.readState();
      if (latest || this.locked) {throw new ImageEngineError(503, 'This node is already part of a swarm');}
      await this.writeState(state);
    });
    return identity.nodeId;
  }

  async inspect(): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    return { ...this.clusterInfo(state), JoinTokens: { Worker: state.workerJoinToken, Manager: state.managerJoinToken } };
  }

  async clusterInfoOrNull(): Promise<Record<string, unknown> | null> {
    const state = await this.readState();
    return state ? this.clusterInfo(state) : null;
  }

  async info(): Promise<Readonly<{ swarm: Record<string, unknown>; cluster: Record<string, unknown> | null }>> {
    const state = await this.readState();
    if (!state) {
      return {
        swarm: {
          LocalNodeState: this.locked ? 'locked' : 'inactive',
          ControlAvailable: false,
          Error: this.locked ? 'Swarm manager is locked' : '',
          RemoteManagers: null,
        },
        cluster: null,
      };
    }
    const isManager = state.node.spec.Role === 'manager';
    return {
      swarm: {
        NodeID: state.node.id,
        NodeAddr: addressHost(state.advertiseAddr),
        LocalNodeState: 'active',
        ControlAvailable: isManager,
        Error: '',
        RemoteManagers: isManager
          ? [{ NodeID: state.node.id, Addr: state.advertiseAddr }]
          : (state.remoteAddrs ?? []).map((address) => ({ NodeID: '', Addr: address })),
      },
      cluster: this.clusterInfo(state),
    };
  }

  async localNodeDescription(): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    return asObject(this.nodeInfo(state).Description);
  }

  async controlConfiguration(): Promise<Readonly<{
    clusterId: string;
    nodeId: string;
    listenAddr: string;
    advertiseAddr: string;
    rootCACert: string;
    managerCertificate: string;
    managerPrivateKey: string;
  }> | undefined> {
    const state = await this.readState();
    if (!state || state.node.spec.Role !== 'manager') {return undefined;}
    if (!state.managerCertificate || !state.managerPrivateKey) {
      throw new ImageEngineError(503, 'Swarm manager TLS identity is unavailable');
    }
    return {
      clusterId: state.id,
      nodeId: state.node.id,
      listenAddr: state.listenAddr,
      advertiseAddr: state.advertiseAddr,
      rootCACert: state.rootCACert,
      managerCertificate: state.managerCertificate,
      managerPrivateKey: state.managerPrivateKey,
    };
  }

  async workerControlConfiguration(): Promise<Readonly<{
    nodeId: string;
    rootCACert: string;
    certificate: string;
    privateKey: string;
    remoteAddrs: readonly string[];
    description: Record<string, unknown>;
  }> | undefined> {
    const state = await this.readState();
    if (!state || state.node.spec.Role !== 'worker') {return undefined;}
    if (!state.nodeCertificate || !state.nodePrivateKey || !state.rootCACert || (state.remoteAddrs ?? []).length === 0) {
      throw new ImageEngineError(503, 'Swarm worker identity is unavailable');
    }
    const platformArch = arch() === 'x64' ? 'x86_64' : arch() === 'arm64' ? 'aarch64' : arch();
    return {
      nodeId: state.node.id,
      rootCACert: state.rootCACert,
      certificate: state.nodeCertificate,
      privateKey: state.nodePrivateKey,
      remoteAddrs: state.remoteAddrs ?? [],
      description: {
        hostname: hostname(),
        platform: { architecture: platformArch, os: 'linux' },
        resources: { nanoCpus: Math.max(1, availableParallelism()) * 1_000_000_000, memoryBytes: totalmem() },
        engine: { engineVersion: this.config.serverVersion, labels: {}, plugins: [] },
        tlsInfo: { trustRoot: Buffer.from(state.rootCACert) },
        dataPathAddr: dataPathPeerAddress(state.dataPathAddr),
      },
    };
  }

  async updateWorkerIdentity(certificate: string, privateKey: string): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'worker') {throw new ImageEngineError(503, 'Only swarm workers can replace their node identity');}
      await this.writeState({ ...state, nodeCertificate: certificate, nodePrivateKey: privateKey });
    });
  }

  async renewManagerCertificateIfNeeded(): Promise<boolean> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'manager') {return false;}
      const previous = state.managerCertificate;
      if (previous && state.managerPrivateKey && !certificateExpiresSoon(previous)) {return false;}
      await this.ensureSecurityMaterial(state);
      const updated = await this.requireState();
      return updated.managerCertificate !== previous;
    });
  }

  async issueNodeCertificate(request: Readonly<{
    csr: Buffer;
    token: string;
    availability: number;
    renewal?: Readonly<{ nodeId: string; role: SwarmNodeRole }>;
  }>): Promise<Readonly<{ nodeId: string; role: SwarmNodeRole }>> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'manager' || !state.rootCAKey) {
        throw new ImageEngineError(503, 'Only an active swarm manager can issue node certificates');
      }
      const existing = request.renewal
        ? (state.remoteNodes ?? []).find((node) => node.id === request.renewal?.nodeId && node.role === request.renewal.role)
        : undefined;
      const workerTokenMatches = constantTimeStringEqual(request.token, state.workerJoinToken);
      const managerTokenMatches = constantTimeStringEqual(request.token, state.managerJoinToken);
      if ((request.renewal && !existing) || (!request.renewal && !workerTokenMatches && !managerTokenMatches)) {
        throw new ImageEngineError(400, 'A valid join token is required to join this swarm');
      }
      if (!Number.isInteger(request.availability) || request.availability < 0 || request.availability > 2) {
        throw new ImageEngineError(400, 'Node availability is invalid');
      }
      let validated;
      try {validated = await validateCertificateRequest(request.csr);}
      catch (error) {throw new ImageEngineError(400, error instanceof Error ? error.message : 'Certificate request is invalid');}
      const role: SwarmNodeRole = existing?.role ?? (managerTokenMatches ? 'manager' : 'worker');
      const nodeId = existing?.id ?? newObjectId();
      const certificate = await signCertificateRequest(state.rootCACert, state.rootCAKey, state.id, nodeId, role, validated);
      const now = new Date().toISOString();
      const remote: StoredRemoteNode = {
        ...existing,
        id: nodeId,
        role,
        availability: existing?.availability ?? (request.availability === 1 ? 'pause' : request.availability === 2 ? 'drain' : 'active'),
        name: existing?.name ?? nodeId,
        labels: existing?.labels ?? {},
        version: state.index + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        csr: request.csr.toString('base64'),
        certificate,
        status: existing?.status ?? 'down',
        address: existing?.address ?? '',
      };
      const nodes = state.remoteNodes ?? [];
      await this.writeState({
        ...state,
        index: state.index + 1,
        remoteNodes: existing ? nodes.map((node) => node.id === nodeId ? remote : node) : [...nodes, remote],
      });
      return { nodeId, role };
    });
  }

  async nodeCertificateStatus(nodeId: string): Promise<Readonly<{ certificate: Record<string, unknown> }>> {
    const state = await this.requireState();
    const node = (state.remoteNodes ?? []).find((candidate) => candidate.id === nodeId);
    if (!node) {throw new ImageEngineError(404, 'Node certificate request was not found');}
    return {
      certificate: {
        role: node.role === 'manager' ? 1 : 0,
        csr: Buffer.from(node.csr, 'base64'),
        status: { state: 3, err: '' },
        certificate: Buffer.from(node.certificate),
        cn: node.id,
      },
    };
  }

  async registerNodeSession(nodeId: string, description: unknown, address: string): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const nodes = state.remoteNodes ?? [];
      const current = nodes.find((candidate) => candidate.id === nodeId);
      if (!current) {throw new ImageEngineError(404, 'Node is not registered in this swarm');}
      const nodeDescription = isJsonObject(description) ? description : {};
      const hostnameValue = typeof nodeDescription.hostname === 'string' && nodeDescription.hostname.trim()
        ? nodeDescription.hostname.trim() : current.name;
      const now = new Date().toISOString();
      const next: StoredRemoteNode = {
        ...current,
        name: hostnameValue,
        address,
        status: 'ready',
        updatedAt: now,
        version: state.index + 1,
        description: nodeDescription,
      };
      await this.writeState({ ...state, index: state.index + 1, remoteNodes: nodes.map((node) => node.id === nodeId ? next : node) });
    });
  }

  async markNodeDisconnected(nodeId: string): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.readState();
      if (!state || state.node.spec.Role !== 'manager') {return;}
      const nodes = state.remoteNodes ?? [];
      const current = nodes.find((candidate) => candidate.id === nodeId);
      if (!current || current.status === 'down') {return;}
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const updated: StoredRemoteNode = { ...current, status: 'down', updatedAt: now, version: nextIndex };
      const tasks = state.tasks.map((task) => task.nodeId === nodeId && task.desiredState === 'running'
        && ['assigned', 'accepted', 'preparing', 'ready', 'starting', 'running'].includes(String(task.status.State))
        ? {
          ...task,
          version: nextIndex,
          updatedAt: now,
          status: { Timestamp: now, State: 'failed', Message: 'worker disconnected', Err: 'worker heartbeat was lost' },
        }
        : task);
      await this.writeState({
        ...state,
        index: nextIndex,
        remoteNodes: nodes.map((node) => node.id === nodeId ? updated : node),
        tasks,
      });
    });
  }

  async getRemoteNode(nodeId: string): Promise<Readonly<{ id: string; role: SwarmNodeRole; certificate: string }> | undefined> {
    const state = await this.requireState();
    const node = (state.remoteNodes ?? []).find((candidate) => candidate.id === nodeId);
    return node ? { id: node.id, role: node.role, certificate: node.certificate } : undefined;
  }

  async dispatcherNode(nodeId: string, description: unknown, address: string): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    const node = (state.remoteNodes ?? []).find((candidate) => candidate.id === nodeId);
    if (!node) {throw new ImageEngineError(404, 'Node is not registered in this swarm');}
    const nodeDescription = isJsonObject(description) ? description : {};
    return {
      id: node.id,
      meta: { version: { index: node.version } },
      spec: {
        annotations: { name: node.name, labels: node.labels },
        desiredRole: node.role === 'manager' ? 1 : 0,
        membership: 1,
        availability: node.availability === 'pause' ? 1 : node.availability === 'drain' ? 2 : 0,
      },
      description: nodeDescription,
      status: { state: 2, message: '', addr: address },
      certificate: {
        role: node.role === 'manager' ? 1 : 0,
        csr: Buffer.from(node.csr, 'base64'),
        status: { state: 3, err: '' },
        certificate: Buffer.from(node.certificate),
        cn: node.id,
      },
      role: node.role === 'manager' ? 1 : 0,
    };
  }

  async dispatcherAssignments(nodeId: string): Promise<readonly Record<string, unknown>[]> {
    const state = await this.requireState();
    if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can dispatch task assignments');}
    const assignments: Record<string, unknown>[] = [];
    for (const task of state.tasks) {
      if (task.nodeId !== nodeId || task.desiredState !== 'running'
        || !['assigned', 'accepted', 'preparing', 'ready', 'starting', 'running'].includes(String(task.status.State))) {continue;}
      const service = state.services.find((candidate) => candidate.id === task.serviceId);
      if (!service) {continue;}
      const containerSpec = asObject(task.spec.ContainerSpec);
      const resources: Record<string, unknown>[] = [];
      for (const [kind, references, idField, nameField] of [
        ['secret', containerSpec.Secrets, 'SecretID', 'SecretName'],
        ['config', containerSpec.Configs, 'ConfigID', 'ConfigName'],
      ] as const) {
        if (!Array.isArray(references)) {continue;}
        for (const value of references) {
          if (!isJsonObject(value)) {continue;}
          const reference = typeof value[idField] === 'string' && value[idField]
            ? value[idField] as string
            : typeof value[nameField] === 'string' ? value[nameField] as string : '';
          if (!reference) {continue;}
          const data = kind === 'secret' ? await this.secretData(reference) : await this.configData(reference);
          const resource = kind === 'secret' ? await this.inspectSecret(reference) : await this.inspectConfig(reference);
          const resourceSpec = asObject(resource.Spec);
          resources.push({
            kind,
            reference,
            name: resourceSpec.Name,
            ...(resourceSpec.Templating !== undefined ? { templating: resourceSpec.Templating } : {}),
            ...(resourceSpec.Driver !== undefined ? { driver: resourceSpec.Driver } : {}),
            data: data.toString('base64'),
          });
        }
      }
      assignments.push({
        task: { ...taskApiObject(task), NetworkReservations: task.networkReservations ?? {} },
        service: serviceApiObject(service),
        resources,
      });
    }
    return assignments;
  }

  async reserveTaskNetworkAddresses(
    reference: string,
    networks: readonly Record<string, unknown>[],
    localOccupiedAddresses: Readonly<Record<string, readonly string[]>> = {},
  ): Promise<Readonly<Record<string, TaskNetworkReservation>>> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can reserve task network addresses');}
      const current = resolveTask(state.tasks, reference);
      const reservations: Record<string, TaskNetworkReservation> = {};
      for (const network of networks) {
        if (network.Scope !== 'swarm' || (network.Driver !== 'bridge' && network.Driver !== 'overlay')) {continue;}
        const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
        if (!networkId) {continue;}
        const pools = taskNetworkAddressPools(network);
        if (pools.ipv4.length === 0 && pools.ipv6.length === 0) {continue;}
        const occupied = new Set(localOccupiedAddresses[networkId] ?? []);
        const otherTaskAddresses = new Set<string>();
        for (const task of state.tasks) {
          if (task.id === current.id || task.desiredState !== 'running' || isTerminalTaskState(String(task.status.State))) {continue;}
          const reservation = task.networkReservations?.[networkId];
          if (reservation?.IPv4Address) {occupied.add(reservation.IPv4Address); otherTaskAddresses.add(reservation.IPv4Address);}
          if (reservation?.IPv6Address) {occupied.add(reservation.IPv6Address); otherTaskAddresses.add(reservation.IPv6Address);}
          for (const address of [...(reservation?.IPv4Addresses ?? []), ...(reservation?.IPv6Addresses ?? [])]) {
            occupied.add(address);
            otherTaskAddresses.add(address);
          }
          for (const address of taskNetworkAttachmentAddresses(task, networkId)) {
            occupied.add(address);
            otherTaskAddresses.add(address);
          }
        }
        for (const service of state.services) {
          const serviceReservation = service.networkVirtualIPs?.[networkId];
          if (serviceReservation?.IPv4Address) {occupied.add(serviceReservation.IPv4Address); otherTaskAddresses.add(serviceReservation.IPv4Address);}
          if (serviceReservation?.IPv6Address) {occupied.add(serviceReservation.IPv6Address); otherTaskAddresses.add(serviceReservation.IPv6Address);}
        }
        const previous = current.networkReservations?.[networkId];
        const actualAddresses = taskNetworkAttachmentAddresses(current, networkId);
        const networkName = String(network.Name ?? networkId);
        const previousIPv4 = [...actualAddresses.filter((address) => isIP(address) === 4), ...(previous?.IPv4Addresses ?? []), ...(previous?.IPv4Address ? [previous.IPv4Address] : [])];
        const previousIPv6 = [...actualAddresses.filter((address) => isIP(address) === 6), ...(previous?.IPv6Addresses ?? []), ...(previous?.IPv6Address ? [previous.IPv6Address] : [])];
        const ipv4Addresses = pools.ipv4.map((pool) => reserveTaskAddress(pool, previousIPv4, occupied, otherTaskAddresses, networkName, 4));
        const ipv6Addresses = pools.ipv6.map((pool) => reserveTaskAddress(pool, previousIPv6, occupied, otherTaskAddresses, networkName, 6));
        const reservation: { IPv4Address?: string; IPv6Address?: string; IPv4Addresses?: readonly string[]; IPv6Addresses?: readonly string[] } = {};
        if (ipv4Addresses[0]) {reservation.IPv4Address = ipv4Addresses[0]; reservation.IPv4Addresses = ipv4Addresses;}
        if (ipv6Addresses[0]) {reservation.IPv6Address = ipv6Addresses[0]; reservation.IPv6Addresses = ipv6Addresses;}
        reservations[networkId] = reservation;
      }
      if (isDeepStrictEqual(current.networkReservations ?? {}, reservations)) {return reservations;}
      const nextIndex = state.index + 1;
      const updated: StoredTask = {
        ...current,
        version: nextIndex,
        updatedAt: new Date().toISOString(),
        networkReservations: reservations,
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        tasks: state.tasks.map((task) => task.id === current.id ? updated : task),
      });
      return reservations;
    });
  }

  async dispatcherNetworkReservations(): Promise<Readonly<Record<string, readonly string[]>>> {
    const state = await this.requireState();
    const reservations: Record<string, Set<string>> = {};
    for (const task of state.tasks) {
      if (task.desiredState !== 'running' || isTerminalTaskState(String(task.status.State))) {continue;}
      for (const [networkId, reservation] of Object.entries(task.networkReservations ?? {})) {
        const addresses = reservations[networkId] ?? new Set<string>();
        if (reservation.IPv4Address) {addresses.add(reservation.IPv4Address);}
        if (reservation.IPv6Address) {addresses.add(reservation.IPv6Address);}
        for (const address of [...(reservation.IPv4Addresses ?? []), ...(reservation.IPv6Addresses ?? [])]) {addresses.add(address);}
        reservations[networkId] = addresses;
      }
      for (const attachment of taskNetworkAttachments(task)) {
        const addresses = reservations[attachment.networkId] ?? new Set<string>();
        for (const address of attachment.addresses) {addresses.add(address);}
        reservations[attachment.networkId] = addresses;
      }
    }
    for (const service of state.services) {
      for (const [networkId, reservation] of Object.entries(service.networkVirtualIPs ?? {})) {
        const addresses = reservations[networkId] ?? new Set<string>();
        if (reservation.IPv4Address) {addresses.add(reservation.IPv4Address);}
        if (reservation.IPv6Address) {addresses.add(reservation.IPv6Address);}
        reservations[networkId] = addresses;
      }
    }
    return Object.fromEntries(Object.entries(reservations).map(([networkId, addresses]) => [networkId, [...addresses].sort()]));
  }

  async dispatcherNetworkDnsRecords(): Promise<readonly Record<string, unknown>[]> {
    const state = await this.requireState();
    const records: Record<string, Record<string, { ipv4: Set<string>; ipv6: Set<string> }>> = {};
    const add = (networkId: string, name: string, address: string): void => {
      const normalizedName = name.trim().toLowerCase().replace(/\.$/, '');
      const family = isIP(address);
      if (!networkId || !normalizedName || family === 0) {return;}
      const networkRecords = records[networkId] ?? {};
      const addressRecord = networkRecords[normalizedName] ?? { ipv4: new Set<string>(), ipv6: new Set<string>() };
      if (family === 4) {addressRecord.ipv4.add(address);}
      else {addressRecord.ipv6.add(address);}
      networkRecords[normalizedName] = addressRecord;
      records[networkId] = networkRecords;
    };
    for (const service of state.services) {
      if (asObject(service.spec.EndpointSpec).Mode === 'dnsrr') {continue;}
      const serviceName = String(service.spec.Name ?? '');
      for (const [networkId, virtualIP] of Object.entries(service.networkVirtualIPs ?? {})) {
        if (virtualIP.IPv4Address) {add(networkId, serviceName, virtualIP.IPv4Address);}
        if (virtualIP.IPv6Address) {add(networkId, serviceName, virtualIP.IPv6Address);}
      }
    }
    for (const task of state.tasks) {
      if (task.desiredState !== 'running' || String(task.status.State) !== 'running') {continue;}
      const service = state.services.find((item) => item.id === task.serviceId);
      if (!service) {continue;}
      const serviceName = String(service.spec.Name ?? '');
      const dnsrr = asObject(service.spec.EndpointSpec).Mode === 'dnsrr';
      const serviceNetworks = Array.isArray(asObject(service.spec).Networks) ? asObject(service.spec).Networks as unknown[] : [];
      const taskNetworks = Array.isArray(task.spec.Networks) && task.spec.Networks.length > 0 ? task.spec.Networks : serviceNetworks;
      for (const attachment of taskNetworkAttachments(task)) {
        const networkVIP = service.networkVirtualIPs?.[attachment.networkId];
        const actualIPv4 = attachment.addresses.filter((address) => isIP(address) === 4);
        const actualIPv6 = attachment.addresses.filter((address) => isIP(address) === 6);
        const aliases = taskNetworks.flatMap((value) => {
          if (!isJsonObject(value)) {return [];}
          const target = typeof value.Target === 'string' ? value.Target : '';
          if (target !== attachment.networkId && target !== attachment.networkName) {return [];}
          return Array.isArray(value.Aliases) ? value.Aliases.filter((alias): alias is string => typeof alias === 'string') : [];
        });
        for (const name of [`tasks.${serviceName}`, ...new Set([serviceName, ...aliases])]) {
          if (dnsrr || name.startsWith('tasks.')) {
            for (const address of actualIPv4) {add(attachment.networkId, name, address);}
            for (const address of actualIPv6) {add(attachment.networkId, name, address);}
          } else {
            if (networkVIP?.IPv4Address) {add(attachment.networkId, name, networkVIP.IPv4Address);}
            if (networkVIP?.IPv6Address) {add(attachment.networkId, name, networkVIP.IPv6Address);}
          }
        }
      }
    }
    return Object.entries(records).flatMap(([networkId, networkRecords]) => Object.entries(networkRecords).map(([name, value]) => ({
      networkId,
      name,
      ipv4: [...value.ipv4].sort(),
      ipv6: [...value.ipv6].sort(),
    })));
  }

  async dispatcherNetworkRoutingTargets(): Promise<Readonly<Record<string, readonly Record<string, unknown>[]>>> {
    const state = await this.requireState();
    const routes: Record<string, Record<string, unknown>[]> = {};
    const activeTasks = state.tasks.filter((task) => task.desiredState === 'running' && task.status.State === 'running');
    const taskAddresses = (task: StoredTask, networkId: string): string[] => {
      const reserved = task.networkReservations?.[networkId];
      const candidates = [...new Set([
        ...(reserved?.IPv4Address ? [reserved.IPv4Address] : []),
        ...(reserved?.IPv6Address ? [reserved.IPv6Address] : []),
        ...(reserved?.IPv4Addresses ?? []),
        ...(reserved?.IPv6Addresses ?? []),
        ...taskNetworkAttachmentAddresses(task, networkId),
      ])];
      return [candidates.find((address) => isIP(address) === 4), candidates.find((address) => isIP(address) === 6)]
        .filter((address): address is string => Boolean(address));
    };
    const add = (networkId: string, target: Record<string, unknown>): void => {
      const current = routes[networkId] ?? [];
      current.push(target);
      routes[networkId] = current;
    };
    for (const service of state.services) {
      const endpoint = asObject(service.spec.EndpointSpec);
      const serviceTasks = activeTasks.filter((task) => task.serviceId === service.id);
      const serviceNetworks = Object.keys(service.networkVirtualIPs ?? {});
      for (const networkId of serviceNetworks) {
        const virtualIP = service.networkVirtualIPs?.[networkId];
        const backends = serviceTasks.flatMap((task) => taskAddresses(task, networkId));
        if (virtualIP?.IPv4Address) {
          add(networkId, { virtualIP: virtualIP.IPv4Address, backends: [...new Set(backends.filter((address) => isIP(address) === 4))] });
        }
        if (virtualIP?.IPv6Address) {
          add(networkId, { virtualIP: virtualIP.IPv6Address, backends: [...new Set(backends.filter((address) => isIP(address) === 6))] });
        }
      }
      const ports = service.allocatedEndpointPorts ?? (Array.isArray(endpoint.Ports) ? endpoint.Ports.filter(isJsonObject) : []);
      for (const port of ports) {
        if ((port.PublishMode ?? 'ingress') !== 'ingress' || typeof port.TargetPort !== 'number'
          || typeof port.PublishedPort !== 'number' || port.PublishedPort < 1 || port.PublishedPort > 65535) {continue;}
        const networkId = serviceNetworks.find((candidate) => serviceTasks.some((task) => taskAddresses(task, candidate).length > 0));
        if (!networkId) {continue;}
        const backends = [...new Set(serviceTasks.flatMap((task) => taskAddresses(task, networkId)))];
        if (backends.length === 0) {continue;}
        add(networkId, {
          publishedPort: port.PublishedPort,
          targetPort: port.TargetPort,
          protocol: typeof port.Protocol === 'string' ? port.Protocol : 'tcp',
          backends,
        });
      }
    }
    return Object.fromEntries(Object.entries(routes).map(([networkId, targets]) => [networkId, targets]));
  }

  async reserveServiceNetworkVirtualIPs(
    reference: string,
    networks: readonly Record<string, unknown>[],
    localOccupiedAddresses: Readonly<Record<string, readonly string[]>> = {},
  ): Promise<Readonly<Record<string, ServiceNetworkVirtualIP>>> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can reserve service virtual IPs');}
      const current = resolveService(state.services, reference);
      const endpoint = asObject(current.spec.EndpointSpec);
      const virtualIPs: Record<string, ServiceNetworkVirtualIP> = {};
      if (endpoint.Mode !== 'dnsrr') {
        for (const network of networks) {
          if (network.Scope !== 'swarm' || (network.Driver !== 'bridge' && network.Driver !== 'overlay')) {continue;}
          const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
          if (!networkId) {continue;}
          const pools = taskNetworkAddressPools(network);
          if (pools.ipv4.length === 0 && pools.ipv6.length === 0) {continue;}
          const occupied = new Set(localOccupiedAddresses[networkId] ?? []);
          const otherVirtualOrTaskAddresses = new Set<string>();
          for (const task of state.tasks) {
            if (task.desiredState !== 'running' || isTerminalTaskState(String(task.status.State))) {continue;}
            const taskReservation = task.networkReservations?.[networkId];
            if (taskReservation?.IPv4Address) {occupied.add(taskReservation.IPv4Address); otherVirtualOrTaskAddresses.add(taskReservation.IPv4Address);}
            if (taskReservation?.IPv6Address) {occupied.add(taskReservation.IPv6Address); otherVirtualOrTaskAddresses.add(taskReservation.IPv6Address);}
            for (const address of [...(taskReservation?.IPv4Addresses ?? []), ...(taskReservation?.IPv6Addresses ?? [])]) {
              occupied.add(address);
              otherVirtualOrTaskAddresses.add(address);
            }
            for (const address of taskNetworkAttachmentAddresses(task, networkId)) {
              occupied.add(address);
              otherVirtualOrTaskAddresses.add(address);
            }
          }
          for (const service of state.services) {
            if (service.id === current.id) {continue;}
            const serviceReservation = service.networkVirtualIPs?.[networkId];
            if (serviceReservation?.IPv4Address) {occupied.add(serviceReservation.IPv4Address); otherVirtualOrTaskAddresses.add(serviceReservation.IPv4Address);}
            if (serviceReservation?.IPv6Address) {occupied.add(serviceReservation.IPv6Address); otherVirtualOrTaskAddresses.add(serviceReservation.IPv6Address);}
          }
          const previous = current.networkVirtualIPs?.[networkId];
          const reservation: {
            IPv4Address?: string;
            IPv6Address?: string;
            IPv4PrefixLength?: number;
            IPv6PrefixLength?: number;
          } = {};
          const ipv4Pool = pools.ipv4[0];
          const ipv6Pool = pools.ipv6[0];
          if (ipv4Pool) {
            reservation.IPv4Address = previous?.IPv4Address && !otherVirtualOrTaskAddresses.has(previous.IPv4Address)
              ? previous.IPv4Address
              : allocateTaskIPv4Address(ipv4Pool, occupied, String(network.Name ?? networkId));
            reservation.IPv4PrefixLength = cidrPrefixLength(ipv4Pool.subnet);
            occupied.add(reservation.IPv4Address);
          }
          if (ipv6Pool) {
            reservation.IPv6Address = previous?.IPv6Address && !otherVirtualOrTaskAddresses.has(previous.IPv6Address)
              ? previous.IPv6Address
              : allocateTaskIPv6Address(ipv6Pool, occupied, String(network.Name ?? networkId));
            reservation.IPv6PrefixLength = cidrPrefixLength(ipv6Pool.subnet);
          }
          virtualIPs[networkId] = reservation;
        }
      }
      if (isDeepStrictEqual(current.networkVirtualIPs ?? {}, virtualIPs)) {return virtualIPs;}
      const nextIndex = state.index + 1;
      const updated: StoredService = {
        ...current,
        version: nextIndex,
        updatedAt: new Date().toISOString(),
        networkVirtualIPs: virtualIPs,
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        services: state.services.map((service) => service.id === current.id ? updated : service),
      });
      return virtualIPs;
    });
  }

  async dispatcherNetworkPeers(): Promise<Readonly<{ dataPathPort: number; peers: readonly Record<string, string>[] }>> {
    const state = await this.requireState();
    if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can provide overlay network peers');}
    const peers: Record<string, string>[] = [];
    const localAddress = dataPathPeerAddress(state.dataPathAddr);
    if (state.node.spec.Availability === 'active' && localAddress) {
      peers.push({ nodeId: state.node.id, name: String(state.node.spec.Name), address: localAddress });
    }
    for (const node of state.remoteNodes ?? []) {
      if (node.status !== 'ready' || node.availability !== 'active') {continue;}
      const descriptionAddress = asObject(node.description).dataPathAddr;
      const address = typeof descriptionAddress === 'string' && isIP(descriptionAddress) !== 0
        ? descriptionAddress
        : isIP(node.address) !== 0 ? node.address : '';
      if (address) {peers.push({ nodeId: node.id, name: node.name, address });}
    }
    return { dataPathPort: state.dataPathPort, peers };
  }

  async leave(force: boolean): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      if (!force && state.node.spec.Role === 'manager') {
        throw new ImageEngineError(409, 'This node is the last manager. Use force to leave the swarm');
      }
      await rm(this.statePath, { force: true });
      this.unlockedState = undefined;
      this.locked = false;
    });
  }

  async update(
    version: number,
    specValue: unknown,
    options: Readonly<{ rotateWorkerToken: boolean; rotateManagerToken: boolean; rotateManagerUnlockKey: boolean }>,
  ): Promise<void> {
    if (!isJsonObject(specValue)) {throw new ImageEngineError(400, 'Swarm specification must be a JSON object');}
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      if (version !== state.version) {throw new ImageEngineError(409, 'Swarm was modified since it was inspected');}
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const updated: SwarmState = {
        ...state,
        index: nextIndex,
        version: nextIndex,
        updatedAt: now,
        spec: mergeSwarmSpec(specValue),
        ...(options.rotateWorkerToken ? { workerJoinToken: joinToken(state.rootCACert) } : {}),
        ...(options.rotateManagerToken ? { managerJoinToken: joinToken(state.rootCACert) } : {}),
        ...(options.rotateManagerUnlockKey ? { unlockKey: unlockKey() } : {}),
      };
      await this.writeState(updated);
    });
  }

  async unlockKey(): Promise<Readonly<{ UnlockKey: string }>> {
    const state = await this.requireState();
    return { UnlockKey: state.unlockKey };
  }

  async unlock(body: unknown): Promise<void> {
    if (!isJsonObject(body) || typeof body.UnlockKey !== 'string') {
      throw new ImageEngineError(400, 'UnlockKey is required');
    }
    let value: unknown;
    try {value = JSON.parse(await readFile(this.statePath, 'utf8')) as unknown;}
    catch (error) {
      if (isMissing(error)) {throw new ImageEngineError(503, 'This node is not part of a swarm');}
      throw new ImageEngineError(500, 'Could not read swarm metadata', { cause: error });
    }
    if (!isEncryptedSwarmState(value)) {throw new ImageEngineError(503, 'This swarm manager is not locked');}
    try {
      const decipher = createDecipheriv('aes-256-gcm', deriveUnlockKey(body.UnlockKey, value.salt, value.iterations), Buffer.from(value.iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64url'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(value.ciphertext, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
      const parsed = JSON.parse(plaintext) as unknown;
      if (!isSwarmState(parsed)) {throw new Error('Decrypted swarm metadata has an invalid shape');}
      const state = normalizeSwarmState(parsed);
      this.unlockedState = state;
      this.locked = false;
      await this.withWriteLock(async () => {
        const latest = await this.requireState();
        await this.ensureSecurityMaterial(latest);
      });
    } catch (error) {
      if (error instanceof ImageEngineError) {throw error;}
      throw new ImageEngineError(403, 'The unlock key is invalid', { cause: error });
    }
  }

  async listSecrets(filters: Readonly<Record<string, readonly string[]>>): Promise<readonly Record<string, unknown>[]> {
    validateResourceFilters(filters, ['id', 'label', 'name', 'names']);
    const state = await this.requireState();
    return state.secrets.filter((secret) => resourceMatchesFilters(
      secret.id, secret.spec.Name, secret.spec.Labels, filters, true,
    )).map(secretApiObject);
  }

  async createSecret(body: unknown): Promise<Readonly<{ Id: string }>> {
    const input = normalizeSecretInput(body);
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.secrets.some((secret) => secret.spec.Name === input.spec.Name)) {
        throw new ImageEngineError(409, 'secret ' + input.spec.Name + ' already exists');
      }
      const id = newObjectId();
      const now = new Date().toISOString();
      const version = state.index + 1;
      const secret: StoredSecret = {
        id,
        version,
        createdAt: now,
        updatedAt: now,
        spec: input.spec,
        encryptedData: encryptResourceData(input.data, id, state.secretKey),
      };
      await this.writeState({ ...state, index: version, secrets: [...state.secrets, secret] });
      return { Id: id };
    });
  }

  async inspectSecret(reference: string): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    return secretApiObject(resolveResource(state.secrets, reference, 'secret'));
  }

  async secretData(reference: string): Promise<Buffer> {
    const state = await this.requireState();
    const secret = resolveResource(state.secrets, reference, 'secret');
    if (secret.spec.Driver) {
      throw new ImageEngineError(501, 'Swarm external secret drivers are not available for local task file delivery');
    }
    return decryptResourceData(secret.encryptedData, secret.id, state.secretKey);
  }

  async updateSecret(reference: string, version: number, body: unknown): Promise<void> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Secret specification must be a JSON object');}
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveResource(state.secrets, reference, 'secret');
      if (version !== current.version) {throw new ImageEngineError(409, 'Secret was modified since it was inspected');}
      assertImmutableResourceFields(body, current.spec, ['Name', 'Driver', 'Templating']);
      if (Object.hasOwn(body, 'Data')) {throw new ImageEngineError(400, 'Secret Data can only be set when the secret is created');}
      const labels = body.Labels === undefined ? current.spec.Labels : normalizeLabels(body.Labels);
      const nextIndex = state.index + 1;
      const updated: StoredSecret = {
        ...current,
        version: nextIndex,
        updatedAt: new Date().toISOString(),
        spec: { ...current.spec, Labels: labels },
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        secrets: state.secrets.map((secret) => secret.id === current.id ? updated : secret),
      });
    });
  }

  async removeSecret(reference: string): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveResource(state.secrets, reference, 'secret');
      const referencesSecret = (value: unknown): boolean => Array.isArray(value) && value.some((item: unknown) => {
        if (!isJsonObject(item)) {return false;}
        return item.SecretID === current.id || item.SecretName === current.spec.Name;
      });
      const serviceUsesSecret = state.services.some((service) => {
        const template = asObject(service.spec.TaskTemplate);
        return referencesSecret(asObject(template.ContainerSpec).Secrets);
      });
      const taskUsesSecret = state.tasks.some((task) => !isTerminalTaskState(String(task.status.State))
        && referencesSecret(asObject(task.spec.ContainerSpec).Secrets));
      if (serviceUsesSecret || taskUsesSecret) {
        throw new ImageEngineError(409, 'Secret is in use by a service or task');
      }
      await this.writeState({
        ...state,
        index: state.index + 1,
        secrets: state.secrets.filter((secret) => secret.id !== current.id),
      });
    });
  }

  async listConfigs(filters: Readonly<Record<string, readonly string[]>>): Promise<readonly Record<string, unknown>[]> {
    validateResourceFilters(filters, ['id', 'label', 'name']);
    const state = await this.requireState();
    return state.configs.filter((config) => resourceMatchesFilters(
      config.id, config.spec.Name, config.spec.Labels, filters, false,
    )).map(configApiObject);
  }

  async createConfig(body: unknown): Promise<Readonly<{ Id: string }>> {
    const spec = normalizeConfigInput(body);
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.configs.some((config) => config.spec.Name === spec.Name)) {
        throw new ImageEngineError(409, 'config ' + spec.Name + ' already exists');
      }
      const id = newObjectId();
      const now = new Date().toISOString();
      const version = state.index + 1;
      const config: StoredConfig = { id, version, createdAt: now, updatedAt: now, spec };
      await this.writeState({ ...state, index: version, configs: [...state.configs, config] });
      return { Id: id };
    });
  }

  async inspectConfig(reference: string): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    return configApiObject(resolveResource(state.configs, reference, 'config'));
  }

  async configData(reference: string): Promise<Buffer> {
    const state = await this.requireState();
    const config = resolveResource(state.configs, reference, 'config');
    return Buffer.from(config.spec.Data, 'base64');
  }

  async updateConfig(reference: string, version: number, body: unknown): Promise<void> {
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Config specification must be a JSON object');}
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveResource(state.configs, reference, 'config');
      if (version !== current.version) {throw new ImageEngineError(409, 'Config was modified since it was inspected');}
      assertImmutableResourceFields(body, current.spec, ['Name', 'Data', 'Templating']);
      const labels = body.Labels === undefined ? current.spec.Labels : normalizeLabels(body.Labels);
      const nextIndex = state.index + 1;
      const updated: StoredConfig = {
        ...current,
        version: nextIndex,
        updatedAt: new Date().toISOString(),
        spec: { ...current.spec, Labels: labels },
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        configs: state.configs.map((config) => config.id === current.id ? updated : config),
      });
    });
  }

  async removeConfig(reference: string): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveResource(state.configs, reference, 'config');
      const inUse = state.services.some((service) => {
        const template = asObject(service.spec.TaskTemplate);
        const configs = asObject(template.ContainerSpec).Configs;
        return Array.isArray(configs) && configs.some((config: unknown) => isJsonObject(config)
          && (config.ConfigID === current.id || config.ConfigName === current.spec.Name));
      });
      if (inUse) {throw new ImageEngineError(400, 'Config is in use by a service');}
      await this.writeState({
        ...state,
        index: state.index + 1,
        configs: state.configs.filter((config) => config.id !== current.id),
      });
    });
  }

  async listServices(
    filters: Readonly<Record<string, readonly string[]>>,
    includeStatus: boolean,
  ): Promise<readonly Record<string, unknown>[]> {
    validateResourceFilters(filters, ['id', 'label', 'mode', 'name']);
    const state = await this.requireState();
    return state.services.filter((service) => serviceMatchesFilters(service, filters))
      .map((service) => serviceApiObject(service, includeStatus
        ? state.tasks.filter((task) => task.serviceId === service.id)
        : undefined));
  }

  async createService(value: unknown): Promise<Readonly<{ ID: string; Warnings: readonly string[] }>> {
    const spec = normalizeServiceSpec(value);
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      validateServiceResources(spec, state);
      if (state.services.some((service) => service.spec.Name === spec.Name)) {
        throw new ImageEngineError(409, 'service ' + spec.Name + ' already exists');
      }
      const now = new Date().toISOString();
      const service: StoredService = {
        id: newObjectId(),
        version: state.index + 1,
        createdAt: now,
        updatedAt: now,
        spec,
        allocatedEndpointPorts: allocateServiceEndpointPorts(spec, state.services),
        ...(isJobServiceSpec(spec) ? { jobIteration: state.index + 1, lastExecution: now } : {}),
      };
      await this.writeState({ ...state, index: service.version, services: [...state.services, service] });
      return { ID: service.id, Warnings: [] };
    });
  }

  async inspectService(reference: string, insertDefaults = false): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    const service = resolveService(state.services, reference);
    return serviceApiObject(service, undefined, insertDefaults);
  }

  async updateService(
    reference: string,
    version: number,
    value: unknown,
    rollback: boolean,
    validateSpec?: (spec: Readonly<Record<string, unknown>>) => Promise<void>,
  ): Promise<readonly string[]> {
    const proposed = rollback ? undefined : normalizeServiceSpec(value);
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveService(state.services, reference);
      if (version !== current.version) {throw new ImageEngineError(409, 'Service was modified since it was inspected');}
      const spec = rollback
        ? current.previousSpec
        : proposed;
      if (!spec) {throw new ImageEngineError(400, 'The service has no previous specification to roll back to');}
      validateServiceResources(spec, state);
      if (state.services.some((service) => service.id !== current.id && service.spec.Name === spec.Name)) {
        throw new ImageEngineError(409, 'service ' + spec.Name + ' already exists');
      }
      await validateSpec?.(spec);
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const updated: StoredService = {
        ...current,
        version: nextIndex,
        updatedAt: now,
        previousSpec: current.spec,
        spec: cloneJsonObject(spec),
        allocatedEndpointPorts: allocateServiceEndpointPorts(spec, state.services, current.id, current.allocatedEndpointPorts),
        updateStatus: { State: 'completed', StartedAt: now, CompletedAt: now, Message: '' },
        ...(isJobServiceSpec(spec) ? { jobIteration: (current.jobIteration ?? current.version) + 1, lastExecution: now } : {}),
      };
      const previousContainerIds = state.tasks.filter((task) => task.serviceId === current.id && task.desiredState === 'running' && task.containerId)
        .map((task) => task.containerId!);
      const tasks = state.tasks.map((task) => task.serviceId === current.id
        && task.desiredState === 'running'
        ? { ...task, version: nextIndex, updatedAt: now, desiredState: 'shutdown', status: { ...task.status, State: 'shutdown', Timestamp: now, Message: 'service updated' } }
        : task);
      await this.writeState({
        ...state,
        index: nextIndex,
        services: state.services.map((service) => service.id === current.id ? updated : service),
        tasks,
      });
      return previousContainerIds;
    });
  }

  async removeService(reference: string): Promise<readonly string[]> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      const service = resolveService(state.services, reference);
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const tasks = state.tasks.map((task) => task.serviceId === service.id
        && task.desiredState === 'running'
        ? { ...task, version: nextIndex, updatedAt: now, desiredState: 'shutdown', status: { ...task.status, State: 'shutdown', Timestamp: now, Message: 'service removed' } }
        : task);
      await this.writeState({
        ...state,
        index: nextIndex,
        services: state.services.filter((item) => item.id !== service.id),
        tasks,
      });
      return tasks.filter((task) => task.serviceId === service.id && task.containerId).map((task) => task.containerId!);
    });
  }

  async scheduleService(reference: string): Promise<readonly Record<string, unknown>[]> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      const service = resolveService(state.services, reference);
      const taskTemplate = asObject(service.spec.TaskTemplate);
      const candidates = schedulingNodeIds(state, taskTemplate);
      const slots = serviceInitialTaskSlots(service.spec, candidates.length);
      if (slots > 1000) {throw new ImageEngineError(400, 'A local service can schedule at most 1000 tasks at a time');}
      const now = new Date().toISOString();
      let nextIndex = state.index;
      const oldTasks = state.tasks.map((task) => task.serviceId === service.id && task.desiredState === 'running'
        ? { ...task, version: ++nextIndex, updatedAt: now, desiredState: 'shutdown', status: { ...task.status, State: 'shutdown', Timestamp: now, Message: 'task replaced' } }
        : task);
      const containerSpec = asObject(taskTemplate.ContainerSpec);
      const labels = stringMap(containerSpec.Labels);
      const globalService = isGlobalServiceSpec(service.spec);
      const loads = taskLoadsByNode(oldTasks);
      const tasks: StoredTask[] = [];
      for (let slot = 1; slot <= slots; slot += 1) {
        nextIndex += 1;
        const nodeId = globalService ? candidates[slot - 1] ?? '' : selectSchedulingNode(state, taskTemplate, loads);
        if (nodeId) {loads[nodeId] = (loads[nodeId] ?? 0) + 1;}
        const taskState = nodeId ? 'assigned' : 'pending';
        const id = newObjectId();
        const task: StoredTask = {
          id,
          version: nextIndex,
          createdAt: now,
          updatedAt: now,
          name: String(service.spec.Name) + '.' + slot + '.' + id.slice(0, 6),
          labels,
          spec: cloneJsonObject(taskTemplate),
          serviceId: service.id,
          slot,
          nodeId,
          attempt: 0,
          ...(isJobServiceSpec(service.spec) ? { jobIteration: service.jobIteration ?? service.version } : {}),
          status: {
            Timestamp: now,
            State: taskState,
            Message: nodeId ? 'task assigned to node ' + nodeId : 'no eligible node is available',
          },
          desiredState: 'running',
        };
        tasks.push(task);
      }
      await this.writeState({ ...state, index: nextIndex, tasks: [...oldTasks, ...tasks] });
      return tasks.map(taskApiObject);
    });
  }

  async reconcileTasks(now = Date.now()): Promise<readonly Record<string, unknown>[]> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      let nextIndex = state.index;
      let existingTasks = [...state.tasks];
      let changed = false;
      const created: StoredTask[] = [];
      const loads = taskLoadsByNode(existingTasks);
      for (const service of state.services) {
        if (isGlobalServiceSpec(service.spec)) {continue;}
        const template = asObject(service.spec.TaskTemplate);
        const pending = existingTasks.filter((task) => task.serviceId === service.id
          && task.desiredState === 'running' && task.status.State === 'pending');
        for (const task of pending) {
          const nodeId = selectSchedulingNode(state, template, loads);
          if (!nodeId) {continue;}
          nextIndex += 1;
          const timestamp = new Date(now).toISOString();
          const updated: StoredTask = {
            ...task,
            version: nextIndex,
            updatedAt: timestamp,
            nodeId,
            status: { Timestamp: timestamp, State: 'assigned', Message: 'task assigned to node ' + nodeId },
          };
          existingTasks = existingTasks.map((candidate) => candidate.id === task.id ? updated : candidate);
          loads[nodeId] = (loads[nodeId] ?? 0) + 1;
          changed = true;
        }
      }
      for (const service of state.services) {
        const template = asObject(service.spec.TaskTemplate);
        const eligibleNodes = schedulingNodeIds(state, template);
        const eligibleNodeCount = eligibleNodes.length;
        const slots = serviceTaskSlots(service.spec, eligibleNodeCount);
        const concurrency = serviceMaxConcurrent(service.spec, eligibleNodeCount);
        if (concurrency > 1000) {continue;}
        const policy = asObject(template.RestartPolicy);
        const isJob = isJobServiceSpec(service.spec);
        const currentIteration = (task: StoredTask): boolean => !isJob
          || (task.jobIteration ?? (service.jobIteration === undefined ? service.version : undefined)) === (service.jobIteration ?? service.version);
        if (isGlobalServiceSpec(service.spec)) {
          const retainedNodes = new Set(schedulingNodeIds(state, template, true));
          const timestamp = new Date(now).toISOString();
          existingTasks = existingTasks.map((task) => {
            if (task.serviceId !== service.id || task.desiredState !== 'running' || retainedNodes.has(task.nodeId)) {return task;}
            nextIndex += 1;
            changed = true;
            if (task.nodeId && !isTerminalTaskState(String(task.status.State))) {
              loads[task.nodeId] = Math.max(0, (loads[task.nodeId] ?? 0) - 1);
            }
            return { ...task, version: nextIndex, updatedAt: timestamp, desiredState: 'shutdown',
              status: isTerminalTaskState(String(task.status.State)) ? task.status
                : { ...task.status, State: 'shutdown', Timestamp: timestamp, Message: 'node is no longer eligible' } };
          });
          const serviceTasks = existingTasks.filter((task) => task.serviceId === service.id);
          let lastSlot = serviceTasks.reduce((highest, task) => Math.max(highest, task.slot), 0);
          for (const nodeId of eligibleNodes) {
            const nodeTasks = serviceTasks.filter((task) => task.nodeId === nodeId && task.desiredState !== 'shutdown' && currentIteration(task))
              .sort((left, right) => (right.attempt ?? 0) - (left.attempt ?? 0) || right.version - left.version);
            const latest = nodeTasks[0];
            if (latest && !['failed', 'rejected'].includes(String(latest.status.State))) {continue;}
            if (latest && !canRetrySwarmTask(nodeTasks, latest, policy, now)) {continue;}
            const previous = serviceTasks.find((task) => task.nodeId === nodeId);
            const slot = latest?.slot ?? previous?.slot ?? ++lastSlot;
            nextIndex += 1;
            created.push(newScheduledTask(state, service, slot, latest ? (latest.attempt ?? 0) + 1 : 0, nextIndex, now, !!latest, nodeId));
            loads[nodeId] = (loads[nodeId] ?? 0) + 1;
          }
          continue;
        }
        const history = existingTasks.filter((task) => task.serviceId === service.id && task.desiredState !== 'shutdown' && currentIteration(task));
        let activeSlots = 0;
        let completedSlots = 0;
        let terminalJobFailure = false;
        for (let slot = 1; slot <= slots; slot += 1) {
          const slotHistory = history.filter((task) => task.slot === slot);
          const latest = [...slotHistory].sort((left, right) => (right.attempt ?? 0) - (left.attempt ?? 0) || right.version - left.version)[0];
          const latestState = String(latest?.status.State ?? '');
          if (latestState === 'complete') {completedSlots += 1; continue;}
          if (latest && !['failed', 'rejected'].includes(latestState)) {activeSlots += 1; continue;}
          if (latest) {
            const canRetry = canRetrySwarmTask(slotHistory, latest, policy, now);
            if (canRetry && now - Date.parse(String(latest.status.Timestamp ?? latest.updatedAt))
              >= (typeof policy.Delay === 'number' ? policy.Delay / 1_000_000 : 0)
              && activeSlots < concurrency) {
              nextIndex += 1;
              const nodeId = selectSchedulingNode(state, template, loads);
              created.push(newScheduledTask(state, service, slot, (latest.attempt ?? 0) + 1, nextIndex, now, true, nodeId));
              if (nodeId) {loads[nodeId] = (loads[nodeId] ?? 0) + 1;}
              activeSlots += 1;
            } else if (!canRetry && isJob) {
              terminalJobFailure = true;
            }
            continue;
          }
          if (!latest && !terminalJobFailure && activeSlots < concurrency && completedSlots + activeSlots < slots) {
            nextIndex += 1;
            const nodeId = selectSchedulingNode(state, template, loads);
            created.push(newScheduledTask(state, service, slot, 0, nextIndex, now, false, nodeId));
            if (nodeId) {loads[nodeId] = (loads[nodeId] ?? 0) + 1;}
            activeSlots += 1;
          }
        }
      }
      if (created.length === 0 && !changed) {return [];}
      await this.writeState({ ...state, index: nextIndex, tasks: [...existingTasks, ...created] });
      return created.map(taskApiObject);
    });
  }

  async listTasks(filters: Readonly<Record<string, readonly string[]>>): Promise<readonly Record<string, unknown>[]> {
    validateResourceFilters(filters, ['id', 'desired-state', 'label', 'name', 'node', 'service', 'task-state']);
    const state = await this.requireState();
    return state.tasks.filter((task) => taskMatchesFilters(task, state.services, state.node, filters)).map(taskApiObject);
  }

  async inspectTask(reference: string): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    return taskApiObject(resolveTask(state.tasks, reference));
  }

  async claimTask(reference: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveTask(state.tasks, reference);
      if (current.desiredState !== 'running' || current.status.State !== 'assigned') {return false;}
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const updated: StoredTask = {
        ...current,
        version: nextIndex,
        updatedAt: now,
        status: { Timestamp: now, State: 'preparing', Message: 'task is preparing' },
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        tasks: state.tasks.map((task) => task.id === current.id ? updated : task),
      });
      return true;
    });
  }

  async taskContainerId(reference: string): Promise<string | undefined> {
    const state = await this.requireState();
    return resolveTask(state.tasks, reference).containerId;
  }

  async updateTaskRuntime(
    reference: string,
    value: Readonly<{
      state: string;
      message: string;
      containerId?: string;
      pid?: number;
      exitCode?: number;
      error?: string;
      desiredState?: string;
      portStatus?: Record<string, unknown>;
      networksAttachments?: Record<string, unknown>[];
    }>,
    expectedNodeId?: string,
  ): Promise<void> {
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      const current = resolveTask(state.tasks, reference);
      if (expectedNodeId !== undefined && current.nodeId !== expectedNodeId) {
        throw new ImageEngineError(403, 'The task is assigned to a different node');
      }
      if (expectedNodeId !== undefined && current.desiredState !== 'running') {
        throw new ImageEngineError(409, 'The task is no longer desired to run');
      }
      if (expectedNodeId !== undefined
        && taskStateProgress(value.state) < taskStateProgress(String(current.status.State))) {
        throw new ImageEngineError(409, 'The task status update is stale');
      }
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      const containerStatus = {
        ...(current.containerId || value.containerId ? { ContainerID: value.containerId ?? current.containerId } : {}),
        ...(value.pid !== undefined ? { PID: value.pid } : {}),
        ...(value.exitCode !== undefined ? { ExitCode: value.exitCode } : {}),
      };
      const updated: StoredTask = {
        ...current,
        version: nextIndex,
        updatedAt: now,
        ...(value.desiredState ? { desiredState: value.desiredState } : {}),
        ...(value.containerId ? { containerId: value.containerId } : {}),
        ...(value.networksAttachments !== undefined ? { networksAttachments: value.networksAttachments } : {}),
        status: {
          Timestamp: now,
          State: value.state,
          Message: value.message,
          ...(value.error ? { Err: value.error } : {}),
          ...(Object.keys(containerStatus).length > 0 ? { ContainerStatus: containerStatus } : {}),
          ...(value.portStatus !== undefined ? { PortStatus: value.portStatus }
            : current.status.PortStatus !== undefined ? { PortStatus: current.status.PortStatus } : {}),
        },
      };
      await this.writeState({
        ...state,
        index: nextIndex,
        tasks: state.tasks.map((task) => task.id === current.id ? updated : task),
      });
    });
  }

  async listNodes(filters: Readonly<Record<string, readonly string[]>>): Promise<readonly Record<string, unknown>[]> {
    validateResourceFilters(filters, ['id', 'label', 'membership', 'name', 'node.label', 'role']);
    const state = await this.requireState();
    if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can list nodes');}
    const roles = normalizeNodeEnumFilters(filters.role, ['manager', 'worker'], 'role');
    const memberships = normalizeNodeEnumFilters(filters.membership, ['accepted', 'pending'], 'membership');
    const local = this.nodeInfo(state);
    const nodeMatches = (node: Record<string, unknown>, nodeId: string, labels: Record<string, string>, engineLabels: Record<string, string>): boolean => {
      const spec = asObject(node.Spec);
      return (!filters.id?.length || filters.id.some((value) => nodeId.startsWith(value)))
        && (!filters.name?.length || filters.name.some((value) => typeof spec.Name === 'string' && spec.Name.startsWith(value)))
        && (!roles.length || roles.includes(String(spec.Role ?? '').toLowerCase()))
        && (!memberships.length || memberships.includes('accepted'))
        && (!filters.label?.length || filters.label.every((value) => labelMatches(engineLabels, value)))
        && (!filters['node.label']?.length || filters['node.label'].every((value) => labelMatches(labels, value)));
    };
    const localDescription = asObject(local.Description);
    const localEngine = asObject(localDescription.Engine);
    const result = nodeMatches(local, state.node.id, stringMap(asObject(local.Spec).Labels), stringMap(localEngine.Labels)) ? [local] : [];
    for (const remote of state.remoteNodes ?? []) {
      const node = remoteNodeInfo(state, remote, this.config.serverVersion);
      const description = asObject(node.Description);
      const engine = asObject(description.Engine);
      if (nodeMatches(node, remote.id, remote.labels, stringMap(engine.Labels))) {result.push(node);}
    }
    return result;
  }

  async inspectNode(reference: string): Promise<Record<string, unknown>> {
    const state = await this.requireState();
    if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can inspect nodes');}
    if (state.node.id.startsWith(reference) || state.node.spec.Name === reference) {return this.nodeInfo(state);}
    const remote = (state.remoteNodes ?? []).find((candidate) => candidate.id.startsWith(reference) || candidate.name === reference);
    if (!remote) {throw new ImageEngineError(404, 'node ' + reference + ' not found');}
    return remoteNodeInfo(state, remote, this.config.serverVersion);
  }

  async updateNode(reference: string, version: number, specValue: unknown): Promise<void> {
    if (!isJsonObject(specValue)) {throw new ImageEngineError(400, 'Node specification must be a JSON object');}
    await this.withWriteLock(async () => {
      const state = await this.requireState();
      if (state.node.spec.Role !== 'manager') {throw new ImageEngineError(503, 'Only swarm managers can update nodes');}
      const remote = (state.remoteNodes ?? []).find((candidate) => candidate.id.startsWith(reference) || candidate.name === reference);
      if (remote) {
        if (version !== remote.version) {throw new ImageEngineError(409, 'Node was modified since it was inspected');}
        const nodeSpec = { Name: remote.name, Labels: remote.labels, Role: remote.role, Availability: remote.availability, ...specValue };
        if (nodeSpec.Role !== 'manager' && nodeSpec.Role !== 'worker') {throw new ImageEngineError(400, 'Role must be manager or worker');}
        if (nodeSpec.Role !== remote.role) {throw new ImageEngineError(400, 'A joined node cannot change its role through this manager');}
        if (!['active', 'pause', 'drain'].includes(String(nodeSpec.Availability))) {
          throw new ImageEngineError(400, 'Availability must be active, pause, or drain');
        }
        if (typeof nodeSpec.Name !== 'string' || nodeSpec.Name.trim() === '') {throw new ImageEngineError(400, 'Name must be a non-empty string');}
        if (!isStringMap(nodeSpec.Labels)) {throw new ImageEngineError(400, 'Labels must be a map of strings');}
        const now = new Date().toISOString();
        const nextIndex = state.index + 1;
        const updated: StoredRemoteNode = {
          ...remote,
          name: nodeSpec.Name.trim(),
          labels: nodeSpec.Labels,
          availability: nodeSpec.Availability as StoredRemoteNode['availability'],
          version: nextIndex,
          updatedAt: now,
        };
        await this.writeState({ ...state, index: nextIndex, remoteNodes: (state.remoteNodes ?? []).map((node) => node.id === remote.id ? updated : node) });
        return;
      }
      if (!state.node.id.startsWith(reference) && state.node.spec.Name !== reference) {
        throw new ImageEngineError(404, 'node ' + reference + ' not found');
      }
      if (version !== state.node.version) {throw new ImageEngineError(409, 'Node was modified since it was inspected');}
      const nodeSpec = { ...state.node.spec, ...specValue };
      if (nodeSpec.Role !== 'manager' && nodeSpec.Role !== 'worker') {throw new ImageEngineError(400, 'Role must be manager or worker');}
      if (nodeSpec.Role !== 'manager') {throw new ImageEngineError(400, 'The only node in this swarm must remain a manager');}
      if (!['active', 'pause', 'drain'].includes(String(nodeSpec.Availability))) {
        throw new ImageEngineError(400, 'Availability must be active, pause, or drain');
      }
      if (typeof nodeSpec.Name !== 'string' || nodeSpec.Name.trim() === '') {throw new ImageEngineError(400, 'Name must be a non-empty string');}
      if (!isStringMap(nodeSpec.Labels)) {throw new ImageEngineError(400, 'Labels must be a map of strings');}
      const now = new Date().toISOString();
      const nextIndex = state.index + 1;
      await this.writeState({
        ...state,
        index: nextIndex,
        node: { ...state.node, version: nextIndex, updatedAt: now, spec: { ...nodeSpec, Name: nodeSpec.Name.trim() } },
      });
    });
  }

  async removeNode(reference: string, force: boolean): Promise<void> {
    const state = await this.requireState();
    if (state.node.spec.Role !== 'manager' && reference !== state.node.id && state.node.spec.Name !== reference) {
      throw new ImageEngineError(503, 'Only swarm managers can remove nodes');
    }
    const remote = (state.remoteNodes ?? []).find((candidate) => candidate.id.startsWith(reference) || candidate.name === reference);
    if (remote) {
      if (!force && remote.status === 'ready') {throw new ImageEngineError(409, 'Node is active. Use force to remove it');}
      await this.withWriteLock(async () => {
        const latest = await this.requireState();
        const nextIndex = latest.index + 1;
        const now = new Date().toISOString();
        const tasks = latest.tasks.map((task) => task.nodeId === remote.id && task.desiredState === 'running'
          && ['assigned', 'accepted', 'preparing', 'ready', 'starting', 'running'].includes(String(task.status.State))
          ? {
            ...task,
            version: nextIndex,
            updatedAt: now,
            status: { Timestamp: now, State: 'failed', Message: 'worker removed from swarm', Err: 'node was removed' },
          }
          : task);
        await this.writeState({
          ...latest,
          index: nextIndex,
          remoteNodes: (latest.remoteNodes ?? []).filter((node) => node.id !== remote.id),
          tasks,
        });
      });
      return;
    }
    if (!state.node.id.startsWith(reference) && state.node.spec.Name !== reference) {
      throw new ImageEngineError(404, 'node ' + reference + ' not found');
    }
    await this.leave(force);
  }

  private clusterInfo(state: SwarmState): Record<string, unknown> {
    return {
      ID: state.id,
      Version: { Index: state.version },
      CreatedAt: state.createdAt,
      UpdatedAt: state.updatedAt,
      Spec: state.spec,
      TLSInfo: tlsInfo(state.rootCACert),
      RootRotationInProgress: false,
      DataPathPort: state.dataPathPort,
      DefaultAddrPool: state.defaultAddrPool,
      SubnetSize: state.subnetSize,
    };
  }

  private nodeInfo(state: SwarmState): Record<string, unknown> {
    const host = addressHost(state.advertiseAddr);
    const managerAddress = state.advertiseAddr;
    const isManager = state.node.spec.Role === 'manager';
    const platformArch = arch() === 'x64' ? 'x86_64' : arch() === 'arm64' ? 'aarch64' : arch();
    return {
      ID: state.node.id,
      Version: { Index: state.node.version },
      CreatedAt: state.node.createdAt,
      UpdatedAt: state.node.updatedAt,
      Spec: state.node.spec,
      Description: {
        Hostname: hostname(),
        Platform: { Architecture: platformArch, OS: 'linux' },
        Resources: { NanoCPUs: Math.max(1, availableParallelism()) * 1_000_000_000, MemoryBytes: totalmem() },
        TLSInfo: tlsInfo(state.rootCACert),
        Engine: {
          EngineVersion: this.config.serverVersion,
          Labels: {},
          Plugins: [
            { Type: 'Network', Name: 'bridge' },
            { Type: 'Network', Name: 'host' },
            { Type: 'Network', Name: 'null' },
            { Type: 'Volume', Name: 'local' },
            { Type: 'Log', Name: 'json-file' },
          ],
        },
      },
      Status: { State: 'ready', Message: '', Addr: host },
      ...(isManager ? { ManagerStatus: { Leader: true, Reachability: 'reachable', Addr: managerAddress } } : {}),
    };
  }

  private async requireState(): Promise<SwarmState> {
    const state = await this.readState();
    if (!state) {
      if (this.locked) {throw new ImageEngineError(503, 'Swarm manager is locked; use POST /swarm/unlock');}
      throw new ImageEngineError(503, 'This node is not part of a swarm');
    }
    return state;
  }

  private async ensureSecurityMaterial(state: SwarmState): Promise<void> {
    if (state.node.spec.Role !== 'manager') {return;}
    let rootCACert = state.rootCACert;
    let rootCAKey = state.rootCAKey;
    let workerJoinToken = state.workerJoinToken;
    let managerJoinToken = state.managerJoinToken;
    if (!rootCACert || !rootCAKey) {
      const securityMaterial = await createRootCA();
      rootCACert = securityMaterial.rootCACert;
      rootCAKey = securityMaterial.rootCAKey;
      workerJoinToken = joinToken(rootCACert);
      managerJoinToken = joinToken(rootCACert);
    }
    let managerCertificate = state.managerCertificate;
    let managerPrivateKey = state.managerPrivateKey;
    if (state.node.spec.Role === 'manager' && (!managerCertificate || !managerPrivateKey || certificateExpiresSoon(managerCertificate))) {
      const identity = await createNodeIdentity(rootCACert, rootCAKey, state.id, state.node.id, 'manager');
      managerCertificate = identity.certificate;
      managerPrivateKey = identity.privateKey;
    }
    if (rootCACert === state.rootCACert && rootCAKey === state.rootCAKey
      && workerJoinToken === state.workerJoinToken && managerJoinToken === state.managerJoinToken
      && managerCertificate === state.managerCertificate && managerPrivateKey === state.managerPrivateKey) {return;}
    await this.writeState({
      ...state,
      rootCACert,
      rootCAKey,
      workerJoinToken,
      managerJoinToken,
      ...(managerCertificate ? { managerCertificate } : {}),
      ...(managerPrivateKey ? { managerPrivateKey } : {}),
    });
  }

  private async readState(): Promise<SwarmState | undefined> {
    if (this.unlockedState) {return this.unlockedState;}
    try {
      const value = JSON.parse(await readFile(this.statePath, 'utf8')) as unknown;
      if (isEncryptedSwarmState(value)) {
        this.locked = true;
        return undefined;
      }
      if (!isSwarmState(value)) {throw new ImageEngineError(500, 'Swarm metadata has an invalid shape');}
      const state = normalizeSwarmState(value);
      this.locked = false;
      this.unlockedState = state;
      return state;
    } catch (error) {
      if (isMissing(error)) {this.locked = false; return undefined;}
      throw error instanceof ImageEngineError ? error : new ImageEngineError(500, 'Could not read swarm metadata', { cause: error });
    }
  }

  private async writeState(state: SwarmState): Promise<void> {
    const boundedState = trimTaskHistory(state);
    await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temporary = this.statePath + '.tmp-' + process.pid + '-' + randomUUID();
    try {
      const contents = autoLockEnabled(boundedState)
        ? JSON.stringify(encryptSwarmState(boundedState))
        : JSON.stringify(boundedState);
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporary, this.statePath);
      this.unlockedState = boundedState;
      this.locked = false;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => {release = resolve;});
    await previous;
    try {return await operation();}
    finally {release();}
  }
}

function isSwarmState(value: unknown): value is SwarmState {
  if (!isJsonObject(value) || value.schema !== 1 || typeof value.id !== 'string'
    || typeof value.version !== 'number' || !Number.isSafeInteger(value.version)
    || (value.index !== undefined && (typeof value.index !== 'number' || !Number.isSafeInteger(value.index)))
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string'
    || !isJsonObject(value.spec) || !Array.isArray(value.defaultAddrPool)
    || !value.defaultAddrPool.every((item) => typeof item === 'string')
    || typeof value.subnetSize !== 'number' || typeof value.dataPathPort !== 'number'
    || typeof value.listenAddr !== 'string' || typeof value.advertiseAddr !== 'string'
    || typeof value.dataPathAddr !== 'string' || typeof value.workerJoinToken !== 'string'
    || typeof value.managerJoinToken !== 'string' || typeof value.unlockKey !== 'string'
    || (value.rootCACert !== undefined && typeof value.rootCACert !== 'string')
    || (value.rootCAKey !== undefined && typeof value.rootCAKey !== 'string')
    || (value.managerCertificate !== undefined && typeof value.managerCertificate !== 'string')
    || (value.managerPrivateKey !== undefined && typeof value.managerPrivateKey !== 'string')
    || (value.nodeCertificate !== undefined && typeof value.nodeCertificate !== 'string')
    || (value.nodePrivateKey !== undefined && typeof value.nodePrivateKey !== 'string')
    || (value.remoteAddrs !== undefined && (!Array.isArray(value.remoteAddrs) || !value.remoteAddrs.every((item) => typeof item === 'string')))
    || (value.secretKey !== undefined && (typeof value.secretKey !== 'string' || Buffer.from(value.secretKey, 'base64url').length !== 32))
    || (value.configs !== undefined && (!Array.isArray(value.configs) || !value.configs.every(isStoredConfig)))
    || (value.secrets !== undefined && (!Array.isArray(value.secrets) || !value.secrets.every(isStoredSecret)))
    || (value.services !== undefined && (!Array.isArray(value.services) || !value.services.every(isStoredService)))
    || (value.tasks !== undefined && (!Array.isArray(value.tasks) || !value.tasks.every(isStoredTask)))
    || (value.remoteNodes !== undefined && (!Array.isArray(value.remoteNodes) || !value.remoteNodes.every(isStoredRemoteNode)))
    || !isJsonObject(value.node)) {return false;}
  const node = value.node;
  return typeof node.id === 'string' && typeof node.version === 'number' && Number.isSafeInteger(node.version)
    && typeof node.createdAt === 'string' && typeof node.updatedAt === 'string' && isJsonObject(node.spec);
}

function normalizeSwarmState(value: unknown): SwarmState {
  if (!isJsonObject(value) || !isJsonObject(value.node)) {throw new ImageEngineError(500, 'Swarm metadata has an invalid shape');}
  const index = typeof value.index === 'number' && Number.isSafeInteger(value.index)
    ? value.index
    : Math.max(typeof value.version === 'number' ? value.version : 1,
      typeof value.node.version === 'number' ? value.node.version : 1);
  return {
    ...(value as unknown as SwarmState),
    rootCACert: typeof value.rootCACert === 'string' ? value.rootCACert : '',
    rootCAKey: typeof value.rootCAKey === 'string' ? value.rootCAKey : '',
    ...(typeof value.managerCertificate === 'string' ? { managerCertificate: value.managerCertificate } : {}),
    ...(typeof value.managerPrivateKey === 'string' ? { managerPrivateKey: value.managerPrivateKey } : {}),
    ...(typeof value.nodeCertificate === 'string' ? { nodeCertificate: value.nodeCertificate } : {}),
    ...(typeof value.nodePrivateKey === 'string' ? { nodePrivateKey: value.nodePrivateKey } : {}),
    remoteAddrs: Array.isArray(value.remoteAddrs) ? value.remoteAddrs as string[] : [],
    index,
    secretKey: typeof value.secretKey === 'string' ? value.secretKey : randomBytes(32).toString('base64url'),
    configs: Array.isArray(value.configs) ? value.configs as StoredConfig[] : [],
    secrets: Array.isArray(value.secrets) ? value.secrets as StoredSecret[] : [],
    services: Array.isArray(value.services) ? value.services as StoredService[] : [],
    tasks: Array.isArray(value.tasks)
      ? (value.tasks as StoredTask[]).map((task) => ({ ...task, attempt: task.attempt ?? 0 }))
      : [],
    remoteNodes: Array.isArray(value.remoteNodes) ? value.remoteNodes as StoredRemoteNode[] : [],
  };
}

function isStoredRemoteNode(value: unknown): value is StoredRemoteNode {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && (value.role === 'manager' || value.role === 'worker')
    && (value.availability === 'active' || value.availability === 'pause' || value.availability === 'drain')
    && typeof value.name === 'string'
    && isStringMap(value.labels)
    && typeof value.version === 'number' && Number.isSafeInteger(value.version)
    && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
    && typeof value.csr === 'string' && typeof value.certificate === 'string'
    && (value.status === 'ready' || value.status === 'down')
    && typeof value.address === 'string'
    && (value.description === undefined || isJsonObject(value.description));
}

function isStoredConfig(value: unknown): value is StoredConfig {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && typeof value.version === 'number'
    && Number.isSafeInteger(value.version)
    && typeof value.createdAt === 'string'
    && typeof value.updatedAt === 'string'
    && isJsonObject(value.spec)
    && typeof value.spec.Name === 'string'
    && isStringMap(value.spec.Labels)
    && typeof value.spec.Data === 'string'
    && (value.spec.Templating === undefined || isStoredDriver(value.spec.Templating));
}

function isStoredSecret(value: unknown): value is StoredSecret {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && typeof value.version === 'number'
    && Number.isSafeInteger(value.version)
    && typeof value.createdAt === 'string'
    && typeof value.updatedAt === 'string'
    && isJsonObject(value.spec)
    && typeof value.spec.Name === 'string'
    && isStringMap(value.spec.Labels)
    && (value.spec.Driver === undefined || isStoredDriver(value.spec.Driver))
    && (value.spec.Templating === undefined || isStoredDriver(value.spec.Templating))
    && isJsonObject(value.encryptedData)
    && typeof value.encryptedData.iv === 'string'
    && typeof value.encryptedData.tag === 'string'
    && typeof value.encryptedData.ciphertext === 'string';
}

function isStoredService(value: unknown): value is StoredService {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && typeof value.version === 'number' && Number.isSafeInteger(value.version)
    && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
    && isJsonObject(value.spec)
    && (value.previousSpec === undefined || isJsonObject(value.previousSpec))
    && (value.updateStatus === undefined || isJsonObject(value.updateStatus))
    && (value.jobIteration === undefined || (typeof value.jobIteration === 'number' && Number.isSafeInteger(value.jobIteration)))
    && (value.lastExecution === undefined || typeof value.lastExecution === 'string')
    && (value.allocatedEndpointPorts === undefined || (Array.isArray(value.allocatedEndpointPorts)
      && value.allocatedEndpointPorts.every(isJsonObject)))
    && (value.networkVirtualIPs === undefined || isServiceNetworkVirtualIPs(value.networkVirtualIPs));
}

function isStoredTask(value: unknown): value is StoredTask {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && typeof value.version === 'number' && Number.isSafeInteger(value.version)
    && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
    && typeof value.name === 'string'
    && isStringMap(value.labels)
    && isJsonObject(value.spec)
    && typeof value.serviceId === 'string'
    && typeof value.slot === 'number' && Number.isSafeInteger(value.slot)
    && typeof value.nodeId === 'string'
    && isJsonObject(value.status)
    && typeof value.desiredState === 'string'
    && (value.containerId === undefined || typeof value.containerId === 'string')
    && (value.networksAttachments === undefined || (Array.isArray(value.networksAttachments) && value.networksAttachments.every(isJsonObject)))
    && (value.networkReservations === undefined || isTaskNetworkReservations(value.networkReservations))
    && (value.attempt === undefined || (typeof value.attempt === 'number' && Number.isSafeInteger(value.attempt) && value.attempt >= 0))
    && (value.jobIteration === undefined || (typeof value.jobIteration === 'number' && Number.isSafeInteger(value.jobIteration)));
}

function isTaskNetworkReservations(value: unknown): value is Record<string, TaskNetworkReservation> {
  return isJsonObject(value) && Object.values(value).every((reservation) => isJsonObject(reservation)
    && (reservation.IPv4Address === undefined || (typeof reservation.IPv4Address === 'string' && isIP(reservation.IPv4Address) === 4))
    && (reservation.IPv6Address === undefined || (typeof reservation.IPv6Address === 'string' && isIP(reservation.IPv6Address) === 6))
    && (reservation.IPv4Addresses === undefined || (Array.isArray(reservation.IPv4Addresses)
      && reservation.IPv4Addresses.every((address) => typeof address === 'string' && isIP(address) === 4)))
    && (reservation.IPv6Addresses === undefined || (Array.isArray(reservation.IPv6Addresses)
      && reservation.IPv6Addresses.every((address) => typeof address === 'string' && isIP(address) === 6))));
}

function isServiceNetworkVirtualIPs(value: unknown): value is Record<string, ServiceNetworkVirtualIP> {
  return isJsonObject(value) && Object.values(value).every((reservation) => isJsonObject(reservation)
    && (reservation.IPv4Address === undefined || (typeof reservation.IPv4Address === 'string' && isIP(reservation.IPv4Address) === 4))
    && (reservation.IPv6Address === undefined || (typeof reservation.IPv6Address === 'string' && isIP(reservation.IPv6Address) === 6))
    && (reservation.IPv4PrefixLength === undefined || (typeof reservation.IPv4PrefixLength === 'number'
      && Number.isInteger(reservation.IPv4PrefixLength) && reservation.IPv4PrefixLength > 0 && reservation.IPv4PrefixLength <= 30))
    && (reservation.IPv6PrefixLength === undefined || (typeof reservation.IPv6PrefixLength === 'number'
      && Number.isInteger(reservation.IPv6PrefixLength) && reservation.IPv6PrefixLength > 0 && reservation.IPv6PrefixLength <= 127)));
}

function isStoredDriver(value: unknown): value is StoredDriver {
  return isJsonObject(value) && typeof value.Name === 'string' && isStringMap(value.Options);
}

function normalizeServiceSpec(value: unknown): Record<string, unknown> {
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Service specification must be a JSON object');}
  const name = normalizeResourceName(value.Name, 'Service');
  const labels = value.Labels === undefined ? {} : normalizeLabels(value.Labels);
  if (!isJsonObject(value.TaskTemplate)) {throw new ImageEngineError(400, 'TaskTemplate must be a JSON object');}
  const runtime = value.TaskTemplate.Runtime === undefined ? 'container' : value.TaskTemplate.Runtime;
  if (typeof runtime !== 'string' || runtime.length === 0) {
    throw new ImageEngineError(400, 'TaskTemplate.Runtime must be a non-empty string');
  }
  const containerSpecValue = value.TaskTemplate.ContainerSpec;
  if (runtime === 'plugin') {
    if (containerSpecValue !== undefined || value.TaskTemplate.NetworkAttachmentSpec !== undefined) {
      throw new ImageEngineError(400, 'PluginSpec, ContainerSpec, and NetworkAttachmentSpec are mutually exclusive');
    }
    if (!isJsonObject(value.TaskTemplate.PluginSpec)) {
      throw new ImageEngineError(400, 'TaskTemplate.PluginSpec must be an object when Runtime is plugin');
    }
    const pluginSpec = value.TaskTemplate.PluginSpec;
    if (typeof pluginSpec.Remote !== 'string' || pluginSpec.Remote.trim() === '') {
      throw new ImageEngineError(400, 'TaskTemplate.PluginSpec.Remote must be a non-empty string');
    }
    if (pluginSpec.Name !== undefined && typeof pluginSpec.Name !== 'string') {
      throw new ImageEngineError(400, 'TaskTemplate.PluginSpec.Name must be a string');
    }
    if (pluginSpec.Disabled !== undefined && typeof pluginSpec.Disabled !== 'boolean') {
      throw new ImageEngineError(400, 'TaskTemplate.PluginSpec.Disabled must be a boolean');
    }
    if (pluginSpec.PluginPrivilege !== undefined && (!Array.isArray(pluginSpec.PluginPrivilege)
      || !pluginSpec.PluginPrivilege.every((privilege) => isJsonObject(privilege)
        && typeof privilege.Name === 'string'
        && (privilege.Description === undefined || typeof privilege.Description === 'string')
        && Array.isArray(privilege.Value) && privilege.Value.every((item) => typeof item === 'string')))) {
      throw new ImageEngineError(400, 'TaskTemplate.PluginSpec.PluginPrivilege must be an array of plugin privileges');
    }
  } else if (runtime === 'container') {
    if (value.TaskTemplate.PluginSpec !== undefined || value.TaskTemplate.NetworkAttachmentSpec !== undefined) {
      throw new ImageEngineError(400, 'PluginSpec and NetworkAttachmentSpec require their matching task runtime');
    }
    if (!isJsonObject(containerSpecValue)) {
      throw new ImageEngineError(400, 'TaskTemplate.ContainerSpec must be an object when Runtime is container');
    }
    const containerSpec = containerSpecValue;
    if (typeof containerSpec.Image !== 'string' || containerSpec.Image.trim() === '') {
      throw new ImageEngineError(400, 'TaskTemplate.ContainerSpec.Image must be a non-empty string');
    }
    for (const field of ['Command', 'Args', 'Env', 'Groups', 'Hosts', 'CapabilityAdd', 'CapabilityDrop'] as const) {
      if (containerSpec[field] !== undefined && (!Array.isArray(containerSpec[field])
        || !(containerSpec[field] as unknown[]).every((item) => typeof item === 'string'))) {
        throw new ImageEngineError(400, 'TaskTemplate.ContainerSpec.' + field + ' must be an array of strings');
      }
    }
    if (containerSpec.Labels !== undefined) {normalizeLabels(containerSpec.Labels);}
  } else {
    throw new ImageEngineError(501, 'Swarm task runtime ' + runtime + ' is not available');
  }
  const mode = normalizeServiceMode(value.Mode);
  const endpoint = normalizeEndpointSpec(value.EndpointSpec);
  const taskTemplate = cloneJsonObject(value.TaskTemplate);
  if (Object.hasOwn(taskTemplate, 'Networks')) {
    taskTemplate.Networks = normalizeServiceNetworkAttachments(taskTemplate.Networks, 'TaskTemplate.Networks');
  }
  if (runtime === 'container') {
    const normalizedContainerSpec = asObject(taskTemplate.ContainerSpec);
    if (normalizedContainerSpec.Labels !== undefined) {normalizedContainerSpec.Labels = normalizeLabels(normalizedContainerSpec.Labels);}
    taskTemplate.ContainerSpec = normalizedContainerSpec;
  }
  taskTemplate.RestartPolicy = normalizeServiceRestartPolicy(taskTemplate.RestartPolicy);
  const networks = Object.hasOwn(value, 'Networks')
    ? normalizeServiceNetworkAttachments(value.Networks, 'Networks')
    : undefined;
  const spec = {
    ...cloneJsonObject(value),
    Name: name,
    Labels: labels,
    TaskTemplate: taskTemplate,
    Mode: mode,
    EndpointSpec: endpoint,
    ...(networks !== undefined ? { Networks: networks } : {}),
  };
  if (serviceInitialTaskSlots(spec) > 1000) {throw new ImageEngineError(400, 'A local service can schedule at most 1000 tasks at a time');}
  return spec;
}

function validateServiceResources(spec: Record<string, unknown>, state: SwarmState): void {
  const container = asObject(asObject(spec.TaskTemplate).ContainerSpec);
  for (const [kind, references, idField, nameField, resources] of [
    ['secret', container.Secrets, 'SecretID', 'SecretName', state.secrets],
    ['config', container.Configs, 'ConfigID', 'ConfigName', state.configs],
  ] as const) {
    if (references === undefined || references === null) {continue;}
    if (!Array.isArray(references)) {throw new ImageEngineError(400, kind + ' references must be an array');}
    for (const reference of references) {
      if (!isJsonObject(reference) || typeof reference[idField] !== 'string' || !reference[idField]
        || typeof reference[nameField] !== 'string' || !reference[nameField]) {
        throw new ImageEngineError(400, 'Malformed ' + kind + ' reference');
      }
      const resource = resources.find((item) => item.id === reference[idField]);
      if (!resource || resource.spec.Name !== reference[nameField]) {
        throw new ImageEngineError(400, 'No such ' + kind + ': ' + reference[nameField]);
      }
    }
  }
}

function normalizeServiceNetworkAttachments(value: unknown, field: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {throw new ImageEngineError(400, field + ' must be an array');}
  return value.map((attachment, index) => {
    const prefix = field + '[' + index + ']';
    if (!isJsonObject(attachment)) {throw new ImageEngineError(400, prefix + ' must be an object');}
    if (typeof attachment.Target !== 'string' || attachment.Target.trim() === '') {
      throw new ImageEngineError(400, prefix + '.Target must be a non-empty network name or ID');
    }
    if (attachment.Aliases !== undefined
      && (!Array.isArray(attachment.Aliases) || !attachment.Aliases.every((alias) => typeof alias === 'string'))) {
      throw new ImageEngineError(400, prefix + '.Aliases must be an array of strings');
    }
    if (attachment.DriverOpts !== undefined && (!isJsonObject(attachment.DriverOpts)
      || Object.values(attachment.DriverOpts).some((option) => typeof option !== 'string'))) {
      throw new ImageEngineError(400, prefix + '.DriverOpts must be a map of strings');
    }
    return { ...cloneJsonObject(attachment), Target: attachment.Target.trim() };
  });
}

function normalizeServiceMode(value: unknown): Record<string, unknown> {
  if (value === undefined) {return { Replicated: { Replicas: 1 } };}
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Mode must be a JSON object');}
  const keys = ['Replicated', 'Global', 'ReplicatedJob', 'GlobalJob'].filter((key) => Object.hasOwn(value, key));
  if (keys.length !== 1) {throw new ImageEngineError(400, 'Mode must specify exactly one supported service mode');}
  const key = keys[0]!;
  const mode = value[key];
  if (!isJsonObject(mode)) {throw new ImageEngineError(400, 'Mode.' + key + ' must be a JSON object');}
  if (key === 'Replicated') {
    const replicas = mode.Replicas === undefined ? 1 : mode.Replicas;
    if (typeof replicas !== 'number' || !Number.isSafeInteger(replicas) || replicas < 0) {
      throw new ImageEngineError(400, 'Mode.Replicated.Replicas must be a non-negative integer');
    }
    return { Replicated: { ...mode, Replicas: replicas } };
  }
  if (key === 'ReplicatedJob') {
    const maxConcurrent = mode.MaxConcurrent === undefined ? 1 : mode.MaxConcurrent;
    const totalCompletions = mode.TotalCompletions === undefined ? maxConcurrent : mode.TotalCompletions;
    if (typeof maxConcurrent !== 'number' || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1
      || typeof totalCompletions !== 'number' || !Number.isSafeInteger(totalCompletions) || totalCompletions < 0) {
      throw new ImageEngineError(400, 'Mode.ReplicatedJob limits must be non-negative integers and MaxConcurrent must be positive');
    }
    return { ReplicatedJob: { ...mode, MaxConcurrent: maxConcurrent, TotalCompletions: totalCompletions } };
  }
  return { [key]: { ...mode } };
}

function normalizeServiceRestartPolicy(value: unknown): Record<string, unknown> {
  if (value === undefined) {return { Condition: 'any', Delay: 5_000_000_000, MaxAttempts: 0, Window: 0 };}
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'TaskTemplate.RestartPolicy must be a JSON object');}
  const condition = value.Condition === undefined ? 'any' : value.Condition;
  if (condition !== 'none' && condition !== 'on-failure' && condition !== 'any') {
    throw new ImageEngineError(400, 'TaskTemplate.RestartPolicy.Condition must be none, on-failure, or any');
  }
  const result: Record<string, unknown> = { ...value, Condition: condition };
  for (const [field, fallback] of [['Delay', 5_000_000_000], ['MaxAttempts', 0], ['Window', 0]] as const) {
    const number = value[field] === undefined ? fallback : value[field];
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) {
      throw new ImageEngineError(400, 'TaskTemplate.RestartPolicy.' + field + ' must be a non-negative integer');
    }
    result[field] = number;
  }
  return result;
}

function normalizeEndpointSpec(value: unknown): Record<string, unknown> {
  if (value === undefined) {return { Mode: 'vip', Ports: [] };}
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'EndpointSpec must be a JSON object');}
  const mode = value.Mode === undefined ? 'vip' : value.Mode;
  if (mode !== 'vip' && mode !== 'dnsrr') {throw new ImageEngineError(400, 'EndpointSpec.Mode must be vip or dnsrr');}
  const ports = value.Ports === undefined ? [] : value.Ports;
  if (!Array.isArray(ports) || !ports.every(isJsonObject)) {throw new ImageEngineError(400, 'EndpointSpec.Ports must be an array of objects');}
  if (mode === 'dnsrr' && ports.length > 0) {throw new ImageEngineError(400, 'EndpointSpec.Ports require vip mode');}
  for (const [index, port] of ports.entries()) {
    if (typeof port.TargetPort !== 'number' || !Number.isSafeInteger(port.TargetPort) || port.TargetPort < 1 || port.TargetPort > 65535) {
      throw new ImageEngineError(400, 'EndpointSpec.Ports[' + index + '].TargetPort must be between 1 and 65535');
    }
    if (port.PublishedPort !== undefined && (typeof port.PublishedPort !== 'number' || !Number.isSafeInteger(port.PublishedPort)
      || port.PublishedPort < 0 || port.PublishedPort > 65535)) {
      throw new ImageEngineError(400, 'EndpointSpec.Ports[' + index + '].PublishedPort must be between 0 and 65535');
    }
    if (port.Protocol !== undefined && !['tcp', 'udp', 'sctp'].includes(String(port.Protocol))) {
      throw new ImageEngineError(400, 'EndpointSpec.Ports[' + index + '].Protocol must be tcp, udp, or sctp');
    }
    if (port.PublishMode !== undefined && port.PublishMode !== 'host' && port.PublishMode !== 'ingress') {
      throw new ImageEngineError(400, 'EndpointSpec.Ports[' + index + '].PublishMode must be host or ingress');
    }
  }
  return {
    ...cloneJsonObject(value),
    Mode: mode,
    Ports: ports.map((port) => ({
      ...port,
      Protocol: port.Protocol ?? 'tcp',
      PublishedPort: port.PublishedPort ?? 0,
      PublishMode: port.PublishMode ?? 'ingress',
    })),
  };
}

function allocateServiceEndpointPorts(
  spec: Readonly<Record<string, unknown>>,
  services: readonly StoredService[],
  excludedServiceId?: string,
  previousPorts: readonly Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  const endpoint = asObject(spec.EndpointSpec);
  const configuredPorts = Array.isArray(endpoint.Ports) ? endpoint.Ports.filter(isJsonObject) : [];
  const occupied = new Map<string, Set<number>>();
  const reserve = (protocol: string, port: number): boolean => {
    const ports = occupied.get(protocol) ?? new Set<number>();
    if (ports.has(port)) {return false;}
    ports.add(port);
    occupied.set(protocol, ports);
    return true;
  };
  for (const service of services) {
    if (service.id === excludedServiceId) {continue;}
    const existingSpec = asObject(service.spec.EndpointSpec);
    const existing = service.allocatedEndpointPorts
      ?? (Array.isArray(existingSpec.Ports) ? existingSpec.Ports.filter(isJsonObject) : []);
    for (const port of existing) {
      if ((port.PublishMode ?? 'ingress') !== 'ingress' || typeof port.PublishedPort !== 'number' || port.PublishedPort < 1) {continue;}
      reserve(typeof port.Protocol === 'string' ? port.Protocol : 'tcp', port.PublishedPort);
    }
  }

  const allocated: Record<string, unknown>[] = configuredPorts.map((port): Record<string, unknown> => ({
    ...port,
    Protocol: typeof port.Protocol === 'string' ? port.Protocol : 'tcp',
    PublishMode: port.PublishMode === 'host' ? 'host' : 'ingress',
    PublishedPort: typeof port.PublishedPort === 'number' ? port.PublishedPort : 0,
  }));
  for (const port of allocated) {
    if (port.PublishMode !== 'ingress' || Number(port.PublishedPort) === 0) {continue;}
    const protocol = String(port.Protocol);
    if (!reserve(protocol, Number(port.PublishedPort))) {
      throw new ImageEngineError(409, 'Published port ' + port.PublishedPort + '/' + protocol + ' is already allocated');
    }
  }

  for (const port of allocated) {
    if (port.PublishMode !== 'ingress' || Number(port.PublishedPort) !== 0) {continue;}
    const protocol = String(port.Protocol);
    const name = typeof port.Name === 'string' ? port.Name : '';
    const targetPort = Number(port.TargetPort);
    const prior = previousPorts.find((candidate) => candidate.PublishMode === 'ingress'
      && (typeof candidate.Name === 'string' ? candidate.Name : '') === name
      && candidate.Protocol === protocol && candidate.TargetPort === targetPort
      && typeof candidate.PublishedPort === 'number' && candidate.PublishedPort >= 1
      && !occupied.get(protocol)?.has(candidate.PublishedPort));
    let publishedPort = typeof prior?.PublishedPort === 'number' ? prior.PublishedPort : 0;
    if (!publishedPort) {
      for (let candidate = 30_000; candidate <= 32_767; candidate += 1) {
        if (!occupied.get(protocol)?.has(candidate)) {publishedPort = candidate; break;}
      }
    }
    if (!publishedPort) {throw new ImageEngineError(507, 'No dynamic published ports are available for protocol ' + protocol);}
    reserve(protocol, publishedPort);
    port.PublishedPort = publishedPort;
  }
  return allocated;
}

function serviceTaskSlots(spec: Readonly<Record<string, unknown>>, eligibleNodeCount = 1): number {
  const mode = asObject(spec.Mode);
  if (Object.hasOwn(mode, 'Global') || Object.hasOwn(mode, 'GlobalJob')) {return eligibleNodeCount;}
  if (isJsonObject(mode.Replicated)) {return mode.Replicated.Replicas as number;}
  if (isJsonObject(mode.ReplicatedJob)) {return mode.ReplicatedJob.TotalCompletions as number;}
  return 1;
}

function serviceInitialTaskSlots(spec: Readonly<Record<string, unknown>>, eligibleNodeCount = 1): number {
  if (Object.hasOwn(asObject(spec.Mode), 'Global')) {return eligibleNodeCount;}
  const replicatedJob = asObject(asObject(spec.Mode).ReplicatedJob);
  if (Object.keys(replicatedJob).length > 0) {
    return Math.min(serviceTaskSlots(spec, eligibleNodeCount), Number(replicatedJob.MaxConcurrent ?? 1));
  }
  return serviceTaskSlots(spec, eligibleNodeCount);
}

function serviceMaxConcurrent(spec: Readonly<Record<string, unknown>>, eligibleNodeCount = 1): number {
  if (Object.hasOwn(asObject(spec.Mode), 'Global')) {return eligibleNodeCount;}
  const replicatedJob = asObject(asObject(spec.Mode).ReplicatedJob);
  return Object.keys(replicatedJob).length > 0
    ? Math.min(serviceTaskSlots(spec, eligibleNodeCount), Number(replicatedJob.MaxConcurrent ?? 1))
    : serviceTaskSlots(spec, eligibleNodeCount);
}

function isJobServiceSpec(spec: Readonly<Record<string, unknown>>): boolean {
  const mode = asObject(spec.Mode);
  return Object.hasOwn(mode, 'ReplicatedJob') || Object.hasOwn(mode, 'GlobalJob');
}

type TaskNetworkAddressPool = Readonly<{
  subnet: string;
  gateway: string;
  ipRange?: string;
  auxiliaryAddresses: readonly string[];
}>;

function taskNetworkAttachmentAddresses(task: StoredTask, networkId: string): string[] {
  return taskNetworkAttachments(task).find((attachment) => attachment.networkId === networkId)?.addresses ?? [];
}

function taskNetworkAttachments(task: StoredTask): Array<Readonly<{ networkId: string; networkName: string; addresses: string[] }>> {
  const result: Array<Readonly<{ networkId: string; networkName: string; addresses: string[] }>> = [];
  for (const attachment of task.networksAttachments ?? []) {
    const network = asObject(attachment.Network);
    const networkId = typeof network.ID === 'string' ? network.ID : typeof network.Id === 'string' ? network.Id : '';
    if (!networkId) {continue;}
    const annotations = asObject(asObject(network.Spec).Annotations);
    const networkName = typeof annotations.Name === 'string' ? annotations.Name : typeof network.Name === 'string' ? network.Name : '';
    const addresses = Array.isArray(attachment.Addresses)
      ? attachment.Addresses.flatMap((value) => {
        if (typeof value !== 'string') {return [];}
        const address = value.split('/')[0] ?? '';
        return isIP(address) === 0 ? [] : [address];
      })
      : [];
    result.push({ networkId, networkName, addresses });
  }
  return result;
}

function taskNetworkAddressPools(network: Readonly<Record<string, unknown>>): Readonly<{
  ipv4: readonly TaskNetworkAddressPool[];
  ipv6: readonly TaskNetworkAddressPool[];
}> {
  const configs = asObject(network.IPAM).Config;
  if (!Array.isArray(configs)) {return { ipv4: [], ipv6: [] };}
  const ipv4: TaskNetworkAddressPool[] = [];
  const ipv6: TaskNetworkAddressPool[] = [];
  for (const value of configs) {
    if (!isJsonObject(value)) {continue;}
    const subnet = typeof value.Subnet === 'string' ? value.Subnet : '';
    const address = subnet.split('/')[0] ?? '';
    const auxiliaryAddresses = Object.values(asObject(value.AuxiliaryAddresses))
      .filter((address): address is string => typeof address === 'string' && isIP(address) !== 0);
    const pool = {
      subnet,
      gateway: typeof value.Gateway === 'string' ? value.Gateway : '',
      ...(typeof value.IPRange === 'string' && value.IPRange ? { ipRange: value.IPRange } : {}),
      auxiliaryAddresses,
    };
    if (isIP(address) === 4) {ipv4.push(pool);}
    if (isIP(address) === 6) {ipv6.push(pool);}
  }
  return { ipv4, ipv6 };
}

function reserveTaskAddress(
  pool: TaskNetworkAddressPool,
  previousAddresses: readonly string[],
  occupied: Set<string>,
  otherTaskAddresses: ReadonlySet<string>,
  networkName: string,
  family: 4 | 6,
): string {
  const previous = previousAddresses.find((address) => taskAddressInPool(address, pool, family) && !otherTaskAddresses.has(address));
  const address = previous ?? (family === 4
    ? allocateTaskIPv4Address(pool, occupied, networkName)
    : allocateTaskIPv6Address(pool, occupied, networkName));
  occupied.add(address);
  return address;
}

function taskAddressInPool(address: string, pool: TaskNetworkAddressPool, family: 4 | 6): boolean {
  const [subnetAddress, prefixText] = pool.subnet.split('/');
  const prefix = Number(prefixText);
  if (!subnetAddress || isIP(address) !== family || isIP(subnetAddress) !== family) {return false;}
  if (family === 4) {
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 30) {return false;}
    const toNumber = (value: string): number => value.split('.').reduce((result, part) => result * 256 + Number(part), 0);
    const blockSize = 2 ** (32 - prefix);
    const base = Math.floor(toNumber(subnetAddress) / blockSize) * blockSize;
    const candidate = toNumber(address);
    return candidate >= base && candidate < base + blockSize;
  }
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 127) {return false;}
  const baseAddress = ipv6TaskAddressToBigInt(subnetAddress);
  const hostBits = 128 - prefix;
  const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(hostBits)) - 1n);
  const base = baseAddress & mask;
  const candidate = ipv6TaskAddressToBigInt(address);
  return candidate >= base && candidate <= base + ((1n << BigInt(hostBits)) - 1n);
}

function cidrPrefixLength(subnet: string): number {
  const prefix = Number(subnet.split('/')[1]);
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 127) {
    throw new ImageEngineError(400, 'Swarm network has an invalid subnet prefix');
  }
  return prefix;
}

function allocateTaskIPv4Address(pool: TaskNetworkAddressPool, occupied: ReadonlySet<string>, networkName: string): string {
  const [networkAddressText, prefixText] = (pool.ipRange ?? pool.subnet).split('/');
  const prefix = Number(prefixText);
  if (!networkAddressText || isIP(networkAddressText) !== 4 || !Number.isInteger(prefix) || prefix < 1 || prefix > 32) {
    throw new ImageEngineError(400, 'Swarm network ' + networkName + ' has an invalid IPv4 subnet');
  }
  const addressToNumber = (address: string): number => address.split('.').reduce((result, part) => result * 256 + Number(part), 0);
  const networkAddress = addressToNumber(networkAddressText);
  const blockSize = 2 ** (32 - prefix);
  const base = Math.floor(networkAddress / blockSize) * blockSize;
  const last = base + blockSize - 1;
  const firstOffset = prefix <= 30 ? 1 : 0;
  const lastUsable = prefix <= 30 ? last - 1 : last;
  const unavailable = new Set(occupied);
  if (pool.gateway) {unavailable.add(pool.gateway);}
  for (const address of pool.auxiliaryAddresses) {unavailable.add(address);}
  for (let step = 0; step <= unavailable.size + 2; step += 1) {
    const candidate = base + firstOffset + step;
    if (candidate > lastUsable) {break;}
    const address = [24, 16, 8, 0].map((shift) => Math.floor(candidate / (2 ** shift)) % 256).join('.');
    if (!unavailable.has(address)) {return address;}
  }
  throw new ImageEngineError(507, 'Swarm network ' + networkName + ' has no free IPv4 addresses');
}

function allocateTaskIPv6Address(pool: TaskNetworkAddressPool, occupied: ReadonlySet<string>, networkName: string): string {
  const [networkAddressText, prefixText] = (pool.ipRange ?? pool.subnet).split('/');
  const prefix = Number(prefixText);
  if (!networkAddressText || isIP(networkAddressText) !== 6 || !Number.isInteger(prefix) || prefix < 1 || prefix > 128) {
    throw new ImageEngineError(400, 'Swarm network ' + networkName + ' has an invalid IPv6 subnet');
  }
  const addressToNumber = ipv6TaskAddressToBigInt(networkAddressText);
  const hostBits = 128 - prefix;
  const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(hostBits)) - 1n);
  const base = addressToNumber & mask;
  const last = base + ((1n << BigInt(hostBits)) - 1n);
  const firstOffset = prefix >= 127 ? 0n : 1n;
  const unavailable = new Set([...occupied].map((address) => isIP(address) === 6 ? ipv6TaskAddressToString(ipv6TaskAddressToBigInt(address)) : address));
  if (pool.gateway) {unavailable.add(ipv6TaskAddressToString(ipv6TaskAddressToBigInt(pool.gateway)));}
  for (const address of pool.auxiliaryAddresses) {unavailable.add(ipv6TaskAddressToString(ipv6TaskAddressToBigInt(address)));}
  for (let step = 0n; step <= BigInt(unavailable.size + 2); step += 1n) {
    const candidate = base + firstOffset + step;
    if (candidate > last) {break;}
    const address = ipv6TaskAddressToString(candidate);
    if (!unavailable.has(address)) {return address;}
  }
  throw new ImageEngineError(507, 'Swarm network ' + networkName + ' has no free IPv6 addresses');
}

function ipv6TaskAddressToBigInt(address: string): bigint {
  let value = address.toLowerCase();
  if (value.includes('.')) {
    const split = value.lastIndexOf(':');
    const ipv4 = value.slice(split + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new ImageEngineError(400, 'Swarm network has an invalid IPv6 address');
    }
    value = value.slice(0, split) + ':' + ((ipv4[0]! << 8) | ipv4[1]!).toString(16) + ':' + ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
  }
  const [leftText = '', rightText = ''] = value.split('::');
  const left = leftText ? leftText.split(':') : [];
  const right = rightText ? rightText.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (!value.includes('::') && missing !== 0)) {throw new ImageEngineError(400, 'Swarm network has an invalid IPv6 address');}
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  return groups.reduce((result, group) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {throw new ImageEngineError(400, 'Swarm network has an invalid IPv6 address');}
    return (result << 16n) | BigInt(parseInt(group, 16));
  }, 0n);
}

function ipv6TaskAddressToString(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, index) => Number((value >> BigInt((7 - index) * 16)) & 0xffffn).toString(16));
  let bestStart = -1;
  let bestLength = 1;
  for (let start = 0; start < groups.length;) {
    if (groups[start] !== '0') {start += 1; continue;}
    let end = start;
    while (end < groups.length && groups[end] === '0') {end += 1;}
    if (end - start > bestLength) {bestStart = start; bestLength = end - start;}
    start = end;
  }
  if (bestStart < 0) {return groups.join(':');}
  const left = groups.slice(0, bestStart).join(':');
  const right = groups.slice(bestStart + bestLength).join(':');
  return left + '::' + right;
}

function isTerminalTaskState(state: string): boolean {
  return ['complete', 'failed', 'rejected', 'shutdown', 'remove'].includes(state);
}

function isGlobalServiceSpec(spec: Readonly<Record<string, unknown>>): boolean {
  const mode = asObject(spec.Mode);
  return Object.hasOwn(mode, 'Global') || Object.hasOwn(mode, 'GlobalJob');
}

function newScheduledTask(
  state: SwarmState,
  service: StoredService,
  slot: number,
  attempt: number,
  version: number,
  now: number,
  replacement: boolean,
  nodeId: string,
): StoredTask {
  const template = asObject(service.spec.TaskTemplate);
  const containerSpec = asObject(template.ContainerSpec);
  const id = newObjectId();
  const timestamp = new Date(now).toISOString();
  return {
    id,
    version,
    createdAt: timestamp,
    updatedAt: timestamp,
    name: String(service.spec.Name) + '.' + slot + '.' + id.slice(0, 6),
    labels: stringMap(containerSpec.Labels),
    spec: cloneJsonObject(template),
    serviceId: service.id,
    slot,
    nodeId,
    attempt,
    ...(isJobServiceSpec(service.spec) ? { jobIteration: service.jobIteration ?? service.version } : {}),
    status: {
      Timestamp: timestamp,
      State: nodeId ? 'assigned' : 'pending',
      Message: nodeId
        ? (replacement ? 'replacement task assigned to node ' : 'task assigned to node ') + nodeId
        : 'no eligible node is available',
    },
    desiredState: 'running',
  };
}

function canRetrySwarmTask(
  history: readonly StoredTask[],
  task: StoredTask,
  policy: Readonly<Record<string, unknown>>,
  now: number,
): boolean {
  const condition = typeof policy.Condition === 'string' ? policy.Condition : 'any';
  if (condition === 'none') {return false;}
  const exitCode = asObject(task.status.ContainerStatus).ExitCode;
  if (condition === 'on-failure' && typeof exitCode === 'number' && exitCode === 0) {return false;}
  const maxAttempts = typeof policy.MaxAttempts === 'number' ? policy.MaxAttempts : 0;
  const windowMs = typeof policy.Window === 'number' ? policy.Window / 1_000_000 : 0;
  const failures = history.filter((item) => ['failed', 'rejected'].includes(String(item.status.State))
    && (windowMs === 0 || now - Date.parse(String(item.status.Timestamp ?? item.updatedAt)) <= windowMs)).length;
  if (maxAttempts > 0 && failures > maxAttempts) {return false;}
  const delayMs = typeof policy.Delay === 'number' ? policy.Delay / 1_000_000 : 0;
  return now - Date.parse(String(task.status.Timestamp ?? task.updatedAt)) >= delayMs;
}

function trimTaskHistory(state: SwarmState): SwarmState {
  const orchestration = asObject(state.spec.Orchestration);
  const configuredLimit = orchestration.TaskHistoryRetentionLimit;
  const retentionLimit = typeof configuredLimit === 'number' && Number.isFinite(configuredLimit)
    ? Math.max(0, Math.floor(configuredLimit))
    : 5;
  const keep = new Set<string>();
  const serviceById = new Map<string, StoredService>(state.services.map((service): [string, StoredService] => [service.id, service]));
  const tasksByService = new Map<string, StoredTask[]>();
  for (const task of state.tasks) {
    const tasks = tasksByService.get(task.serviceId) ?? [];
    tasks.push(task);
    tasksByService.set(task.serviceId, tasks);
  }

  for (const [serviceId, serviceTasks] of tasksByService) {
    const terminal = serviceTasks.filter((task) => isTerminalTaskState(String(task.status.State)))
      .sort((left, right) => right.version - left.version);
    for (const task of serviceTasks) {
      if (!isTerminalTaskState(String(task.status.State))) {keep.add(task.id);}
    }
    for (const task of terminal.slice(0, retentionLimit)) {keep.add(task.id);}

    const bySlot = new Map<number, StoredTask[]>();
    for (const task of serviceTasks) {
      const slotTasks = bySlot.get(task.slot) ?? [];
      slotTasks.push(task);
      bySlot.set(task.slot, slotTasks);
    }
    for (const slotTasks of bySlot.values()) {
      const ordered = slotTasks.sort((left, right) => right.version - left.version);
      const latest = ordered[0];
      if (latest && isTerminalTaskState(String(latest.status.State))) {keep.add(latest.id);}

      const failures = ordered.filter((task) => ['failed', 'rejected'].includes(String(task.status.State)));
      const policy = asObject(asObject(serviceById.get(serviceId)?.spec.TaskTemplate).RestartPolicy);
      const maxAttempts = typeof policy.MaxAttempts === 'number' ? Math.max(0, Math.floor(policy.MaxAttempts)) : 0;
      const windowMs = typeof policy.Window === 'number' ? policy.Window / 1_000_000 : 0;
      for (const task of failures.slice(0, maxAttempts > 0 ? maxAttempts + 1 : 0)) {keep.add(task.id);}
      if (windowMs > 0) {
        const now = Date.now();
        for (const task of failures) {
          if (now - Date.parse(String(task.status.Timestamp ?? task.updatedAt)) <= windowMs) {keep.add(task.id);}
        }
      }
    }
  }

  if (keep.size === state.tasks.length) {return state;}
  return { ...state, tasks: state.tasks.filter((task) => keep.has(task.id)) };
}

function serviceMatchesFilters(service: StoredService, filters: Readonly<Record<string, readonly string[]>>): boolean {
  const mode = Object.keys(asObject(service.spec.Mode))[0] ?? '';
  const modeLabel = mode.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  const labels = stringMap(service.spec.Labels);
  for (const [key, values] of Object.entries(filters)) {
    if (values.length === 0) {continue;}
    const match = values.some((value) => key === 'id' ? service.id.startsWith(value)
      : key === 'name' ? String(service.spec.Name).startsWith(value)
        : key === 'mode' ? value === modeLabel || value === mode.toLowerCase()
          : key === 'label' ? labelMatches(labels, value)
            : false);
    if (!match) {return false;}
  }
  return true;
}

function taskMatchesFilters(
  task: StoredTask,
  services: readonly StoredService[],
  node: SwarmState['node'],
  filters: Readonly<Record<string, readonly string[]>>,
): boolean {
  const service = services.find((item) => item.id === task.serviceId);
  for (const [key, values] of Object.entries(filters)) {
    if (values.length === 0) {continue;}
    const match = values.some((value) => key === 'id' ? task.id.startsWith(value)
      : key === 'desired-state' ? task.desiredState === value
        : key === 'task-state' ? task.status.State === value
          : key === 'label' ? labelMatches(task.labels, value)
            : key === 'name' ? task.name.startsWith(value)
              : key === 'node' ? Boolean(task.nodeId) && (task.nodeId.startsWith(value) || node.spec.Name === value)
                  : key === 'service' ? task.serviceId.startsWith(value)
                    || (service !== undefined && String(service.spec.Name).startsWith(value))
                  : false);
    if (!match) {return false;}
  }
  return true;
}

function resolveService(services: readonly StoredService[], reference: string): StoredService {
  const matches = services.filter((service) => service.id.startsWith(reference) || service.spec.Name === reference);
  if (matches.length === 0) {throw new ImageEngineError(404, 'No such service: ' + reference);}
  if (matches.length > 1) {throw new ImageEngineError(409, 'service identifier is ambiguous: ' + reference);}
  return matches[0]!;
}

function resolveTask(tasks: readonly StoredTask[], reference: string): StoredTask {
  const matches = tasks.filter((task) => task.id.startsWith(reference));
  if (matches.length === 0) {throw new ImageEngineError(404, 'No such task: ' + reference);}
  if (matches.length > 1) {throw new ImageEngineError(409, 'task identifier is ambiguous: ' + reference);}
  return matches[0]!;
}

function serviceApiObject(
  service: StoredService,
  tasks?: readonly StoredTask[],
  insertDefaults = false,
): Record<string, unknown> {
  const spec = insertDefaults ? serviceSpecWithDefaults(service.spec) : service.spec;
  const endpoint = asObject(spec.EndpointSpec);
  const virtualIPs = Object.entries(service.networkVirtualIPs ?? {}).flatMap(([networkId, reservation]) => [
    ...(reservation.IPv4Address && reservation.IPv4PrefixLength
      ? [{ NetworkID: networkId, Addr: reservation.IPv4Address + '/' + reservation.IPv4PrefixLength }] : []),
    ...(reservation.IPv6Address && reservation.IPv6PrefixLength
      ? [{ NetworkID: networkId, Addr: reservation.IPv6Address + '/' + reservation.IPv6PrefixLength }] : []),
  ]);
  const result: Record<string, unknown> = {
    ID: service.id,
    Version: { Index: service.version },
    CreatedAt: service.createdAt,
    UpdatedAt: service.updatedAt,
    Spec: spec,
    Endpoint: { Spec: endpoint, Ports: service.allocatedEndpointPorts ?? endpoint.Ports ?? [], VirtualIPs: virtualIPs },
  };
  if (service.updateStatus) {result.UpdateStatus = service.updateStatus;}
  if (isJobServiceSpec(service.spec)) {
    result.JobStatus = {
      JobIteration: { Index: service.jobIteration ?? service.version },
      LastExecution: service.lastExecution ?? service.createdAt,
    };
  }
  if (tasks) {
    result.ServiceStatus = {
      RunningTasks: tasks.filter((task) => task.status.State === 'running').length,
      DesiredTasks: isJobServiceSpec(service.spec)
        ? serviceTaskSlots(service.spec)
        : tasks.filter((task) => task.desiredState === 'running').length,
      CompletedTasks: tasks.filter((task) => task.status.State === 'complete').length,
    };
  }
  return result;
}

function serviceSpecWithDefaults(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const spec = cloneJsonObject(value);
  const taskTemplate = asObject(spec.TaskTemplate);
  taskTemplate.Resources ??= { Limits: {}, Reservations: {} };
  taskTemplate.RestartPolicy ??= { Condition: 'any', Delay: 5000000000, MaxAttempts: 0, Window: 0 };
  taskTemplate.Placement ??= { Constraints: [], Preferences: [], MaxReplicas: 0, Platforms: [] };
  taskTemplate.ForceUpdate ??= 0;
  spec.TaskTemplate = taskTemplate;
  spec.UpdateConfig ??= { Parallelism: 1, Delay: 0, FailureAction: 'pause', Monitor: 15000000000, MaxFailureRatio: 0, Order: 'stop-first' };
  spec.RollbackConfig ??= { Parallelism: 1, Delay: 0, FailureAction: 'pause', Monitor: 15000000000, MaxFailureRatio: 0, Order: 'stop-first' };
  return spec;
}

function taskApiObject(task: StoredTask): Record<string, unknown> {
  return {
    ID: task.id,
    Version: { Index: task.version },
    CreatedAt: task.createdAt,
    UpdatedAt: task.updatedAt,
    Name: task.name,
    Labels: task.labels,
    Spec: task.spec,
    ServiceID: task.serviceId,
    Slot: task.slot,
    ...(task.nodeId ? { NodeID: task.nodeId } : {}),
    ...(task.jobIteration !== undefined ? { JobIteration: { Index: task.jobIteration } } : {}),
    Status: task.status,
    DesiredState: task.desiredState,
    ...(task.networksAttachments ? { NetworksAttachments: task.networksAttachments } : {}),
  };
}

function localNodeMatchesConstraints(
  state: SwarmState,
  template: Readonly<Record<string, unknown>>,
): boolean {
  const placement = asObject(template.Placement);
  const platformArch = arch() === 'x64' ? 'x86_64' : arch() === 'arm64' ? 'aarch64' : arch();
  const nodeLabels = stringMap(state.node.spec.Labels);
  return placementConstraintsMatch(placement.Constraints, (key) => {
    const engineLabels: Record<string, string> = {};
    return key === 'node.id' ? state.node.id
      : key === 'node.hostname' ? String(state.node.spec.Name)
        : key === 'node.role' ? String(state.node.spec.Role)
          : key === 'node.platform.os' ? 'linux'
            : key === 'node.platform.arch' ? platformArch
              : key.startsWith('node.labels.') ? nodeLabels[key.slice('node.labels.'.length)]
                : key.startsWith('engine.labels.') ? engineLabels[key.slice('engine.labels.'.length)]
                  : undefined;
  });
}

function remoteNodeMatchesConstraints(
  node: StoredRemoteNode,
  template: Readonly<Record<string, unknown>>,
): boolean {
  const placement = asObject(template.Placement);
  const description = asObject(node.description);
  const platform = asObject(description.platform);
  const engine = asObject(description.engine);
  const engineLabels = stringMap(engine.labels);
  return placementConstraintsMatch(placement.Constraints, (key) => {
    return key === 'node.id' ? node.id
      : key === 'node.hostname' ? node.name
        : key === 'node.role' ? node.role
          : key === 'node.platform.os' ? (typeof platform.os === 'string' ? platform.os : undefined)
            : key === 'node.platform.arch' ? (typeof platform.architecture === 'string' ? platform.architecture : undefined)
              : key.startsWith('node.labels.') ? node.labels[key.slice('node.labels.'.length)]
                : key.startsWith('engine.labels.') ? engineLabels[key.slice('engine.labels.'.length)]
                  : undefined;
  });
}

function placementConstraintsMatch(
  value: unknown,
  resolve: (key: string) => string | undefined,
): boolean {
  if (value === undefined) {return true;}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {return false;}
  return value.every((expression) => {
    const match = /^(.+?)(==|!=)(.+)$/.exec(expression.trim());
    if (!match?.[1] || !match[2] || match[3] === undefined) {return false;}
    const key = match[1].trim();
    const expected = match[3].trim();
    const actual = resolve(key);
    if (actual === undefined) {return false;}
    return match[2] === '==' ? actual === expected : actual !== expected;
  });
}

function schedulingNodeIds(state: SwarmState, template: Readonly<Record<string, unknown>>, retainExisting = false): string[] {
  const result: string[] = [];
  if ((state.node.spec.Availability === 'active' || (retainExisting && state.node.spec.Availability === 'pause'))
    && localNodeMatchesConstraints(state, template)) {
    result.push(state.node.id);
  }
  for (const node of state.remoteNodes ?? []) {
    if (node.role !== 'worker' || (!retainExisting && node.status !== 'ready')
      || (node.availability !== 'active' && !(retainExisting && node.availability === 'pause'))) {continue;}
    if (remoteNodeMatchesConstraints(node, template)) {result.push(node.id);}
  }
  return result;
}

function selectSchedulingNode(
  state: SwarmState,
  template: Readonly<Record<string, unknown>>,
  loads: Readonly<Record<string, number>>,
): string {
  return schedulingNodeIds(state, template).sort((left, right) => (loads[left] ?? 0) - (loads[right] ?? 0))[0] ?? '';
}

function taskLoadsByNode(tasks: readonly StoredTask[]): Record<string, number> {
  const loads: Record<string, number> = {};
  for (const task of tasks) {
    if (!task.nodeId || task.desiredState !== 'running'
      || ['complete', 'failed', 'rejected', 'shutdown'].includes(String(task.status.State))) {continue;}
    loads[task.nodeId] = (loads[task.nodeId] ?? 0) + 1;
  }
  return loads;
}

function taskStateProgress(state: string): number {
  return ({
    new: 0,
    pending: 64,
    assigned: 192,
    accepted: 256,
    preparing: 320,
    ready: 384,
    starting: 448,
    running: 512,
    complete: 576,
    shutdown: 640,
    failed: 704,
    rejected: 768,
    remove: 800,
    orphaned: 832,
  } as Record<string, number>)[state.toLowerCase()] ?? -1;
}

function cloneJsonObject(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function normalizeSecretInput(value: unknown): Readonly<{ spec: StoredSecret['spec']; data: Buffer }> {
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Secret specification must be a JSON object');}
  const name = normalizeResourceName(value.Name, 'Secret');
  const labels = value.Labels === undefined ? {} : normalizeLabels(value.Labels);
  const data = decodeBase64Data(value.Data === undefined ? '' : value.Data, 500 * 1024, 'Secret Data');
  const driver = normalizeDriver(value.Driver, 'Driver');
  if (driver && data.length > 0) {throw new ImageEngineError(400, 'Secret Data must be empty when Driver is set');}
  if (!driver && data.length === 0) {throw new ImageEngineError(400, 'Secret Data must be non-empty');}
  const templating = normalizeDriver(value.Templating, 'Templating');
  return {
    spec: {
      Name: name,
      Labels: labels,
      ...(driver ? { Driver: driver } : {}),
      ...(templating ? { Templating: templating } : {}),
    },
    data,
  };
}

function normalizeConfigInput(value: unknown): StoredConfig['spec'] {
  if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Config specification must be a JSON object');}
  const name = normalizeResourceName(value.Name, 'Config');
  const labels = value.Labels === undefined ? {} : normalizeLabels(value.Labels);
  const data = decodeBase64Data(value.Data === undefined ? '' : value.Data, 1000 * 1024, 'Config Data');
  if (data.length === 0) {throw new ImageEngineError(400, 'Config Data must be non-empty');}
  const templating = normalizeDriver(value.Templating, 'Templating');
  return {
    Name: name,
    Labels: labels,
    Data: data.toString('base64'),
    ...(templating ? { Templating: templating } : {}),
  };
}

function normalizeResourceName(value: unknown, kind: string): string {
  if (kind === 'Service') {
    if (typeof value !== 'string' || value.length > 63 || !/^[A-Za-z0-9](?:[-_]*[A-Za-z0-9]+)*$/.test(value)) {
      throw new ImageEngineError(400, 'Service Name must be a DNS label of at most 63 characters');
    }
    return value;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > 64
    || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/.test(value)) {
    throw new ImageEngineError(400, kind + ' Name must be 1 to 64 letters, numbers, dots, dashes, or underscores and start and end with a letter or number');
  }
  return value;
}

function normalizeLabels(value: unknown): Record<string, string> {
  if (!isStringMap(value)) {throw new ImageEngineError(400, 'Labels must be a map of strings');}
  return { ...value };
}

function normalizeDriver(value: unknown, name: string): StoredDriver | undefined {
  if (value === undefined) {return undefined;}
  if (!isJsonObject(value) || typeof value.Name !== 'string' || value.Name.trim() === '') {
    throw new ImageEngineError(400, name + ' must contain a non-empty Name');
  }
  const options = value.Options === undefined ? {} : value.Options;
  if (!isStringMap(options)) {throw new ImageEngineError(400, name + '.Options must be a map of strings');}
  return { Name: value.Name, Options: { ...options } };
}

function decodeBase64Data(value: unknown, maximumBytes: number, name: string): Buffer {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new ImageEngineError(400, name + ' must be standard base64 data');
  }
  const data = Buffer.from(value, 'base64');
  if (data.length >= maximumBytes) {throw new ImageEngineError(400, name + ' must be less than ' + maximumBytes + ' bytes');}
  if (data.toString('base64') !== value) {throw new ImageEngineError(400, name + ' must be canonical base64 data');}
  return data;
}

function validateResourceFilters(
  filters: Readonly<Record<string, readonly string[]>>,
  supported: readonly string[],
): void {
  const known = new Set(supported);
  const unknown = Object.keys(filters).find((name) => !known.has(name));
  if (unknown) {throw new ImageEngineError(400, 'Unsupported resource filter: ' + unknown);}
}

function normalizeNodeEnumFilters(
  values: readonly string[] | undefined,
  allowed: readonly string[],
  name: 'role' | 'membership',
): string[] {
  const provided = (values ?? []).filter((value) => value !== '');
  const supported = new Set(allowed);
  const invalid = provided.find((value) => !supported.has(value.toLowerCase()));
  if (invalid !== undefined) {throw new ImageEngineError(400, 'Invalid ' + name + ' filter: ' + invalid);}
  return provided.map((value) => value.toLowerCase());
}

function resourceMatchesFilters(
  id: string,
  name: string,
  labels: Readonly<Record<string, string>>,
  filters: Readonly<Record<string, readonly string[]>>,
  supportsExactNames: boolean,
): boolean {
  for (const [key, values] of Object.entries(filters)) {
    if (values.length === 0) {continue;}
    const matches = values.some((value) => key === 'id' ? id.startsWith(value)
      : key === 'name' ? name.startsWith(value)
        : key === 'names' && supportsExactNames ? name === value
          : key === 'label' ? labelMatches(labels, value)
            : false);
    if (!matches) {return false;}
  }
  return true;
}

function resolveResource<T extends Readonly<{ id: string; spec: Readonly<{ Name: string }> }>>(
  resources: readonly T[],
  reference: string,
  kind: string,
): T {
  const matches = resources.filter((resource) => resource.id.startsWith(reference) || resource.spec.Name === reference);
  if (matches.length === 0) {throw new ImageEngineError(404, 'No such ' + kind + ': ' + reference);}
  if (matches.length > 1) {throw new ImageEngineError(409, kind + ' identifier is ambiguous: ' + reference);}
  return matches[0]!;
}

function assertImmutableResourceFields(
  request: Record<string, unknown>,
  current: Record<string, unknown>,
  immutableFields: readonly string[],
): void {
  for (const field of immutableFields) {
    if (!Object.hasOwn(request, field)) {continue;}
    let value = request[field];
    if (field === 'Data') {
      value = decodeBase64Data(value, 1000 * 1024, 'Config Data').toString('base64');
    } else if (field === 'Driver' || field === 'Templating') {
      value = normalizeDriver(value, field);
    }
    if (!isDeepStrictEqual(value, current[field])) {
      throw new ImageEngineError(400, 'Only Labels can be updated; ' + field + ' must remain unchanged');
    }
  }
}

function encryptResourceData(data: Buffer, id: string, secretKey: string): EncryptedResourceData {
  const key = Buffer.from(secretKey, 'base64url');
  if (key.length !== 32) {throw new ImageEngineError(500, 'Swarm secret encryption key has an invalid shape');}
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(id, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return {
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
}

function decryptResourceData(value: EncryptedResourceData, id: string, secretKey: string): Buffer {
  const key = Buffer.from(secretKey, 'base64url');
  if (key.length !== 32) {throw new ImageEngineError(500, 'Swarm secret encryption key has an invalid shape');}
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64url'));
    decipher.setAAD(Buffer.from(id, 'utf8'));
    decipher.setAuthTag(Buffer.from(value.tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(value.ciphertext, 'base64url')),
      decipher.final(),
    ]);
  } catch (error) {
    throw new ImageEngineError(500, 'Could not decrypt swarm secret data', { cause: error });
  }
}

function secretApiObject(value: StoredSecret): Record<string, unknown> {
  return {
    ID: value.id,
    Version: { Index: value.version },
    CreatedAt: value.createdAt,
    UpdatedAt: value.updatedAt,
    Spec: {
      Name: value.spec.Name,
      Labels: value.spec.Labels,
      ...(value.spec.Driver ? { Driver: value.spec.Driver } : {}),
      ...(value.spec.Templating ? { Templating: value.spec.Templating } : {}),
    },
  };
}

function configApiObject(value: StoredConfig): Record<string, unknown> {
  return {
    ID: value.id,
    Version: { Index: value.version },
    CreatedAt: value.createdAt,
    UpdatedAt: value.updatedAt,
    Spec: value.spec,
  };
}

function mergeSwarmSpec(value: Record<string, unknown>): Record<string, unknown> {
  const result = { ...defaultSwarmSpec, ...value };
  for (const key of ['Orchestration', 'Raft', 'Dispatcher', 'CAConfig', 'EncryptionConfig', 'TaskDefaults']) {
    const defaults = asObject(defaultSwarmSpec[key]);
    const provided = value[key];
    if (isJsonObject(provided)) {result[key] = { ...defaults, ...provided };}
  }
  if (typeof result.Name !== 'string' || result.Name.trim() === '') {throw new ImageEngineError(400, 'Swarm Name must be a non-empty string');}
  if (!isStringMap(result.Labels ?? {})) {throw new ImageEngineError(400, 'Swarm Labels must be a map of strings');}
  const encryption = asObject(result.EncryptionConfig);
  if (typeof encryption.AutoLockManagers !== 'boolean') {throw new ImageEngineError(400, 'EncryptionConfig.AutoLockManagers must be a boolean');}
  return result;
}

function autoLockEnabled(state: SwarmState): boolean {
  return asObject(state.spec.EncryptionConfig).AutoLockManagers === true;
}

function encryptSwarmState(state: SwarmState): EncryptedSwarmState {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveUnlockKey(state.unlockKey, salt.toString('base64url'), SWARM_KDF_ITERATIONS), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return {
    schema: 1,
    format: 'aes-256-gcm',
    kdf: 'pbkdf2-sha256',
    iterations: SWARM_KDF_ITERATIONS,
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
}

function deriveUnlockKey(unlockKeyValue: string, saltValue: string, iterations: number): Buffer {
  return pbkdf2Sync(unlockKeyValue, Buffer.from(saltValue, 'base64url'), iterations, 32, 'sha256');
}

function isEncryptedSwarmState(value: unknown): value is EncryptedSwarmState {
  return isJsonObject(value)
    && value.schema === 1
    && value.format === 'aes-256-gcm'
    && value.kdf === 'pbkdf2-sha256'
    && value.iterations === SWARM_KDF_ITERATIONS
    && typeof value.salt === 'string'
    && typeof value.iv === 'string'
    && typeof value.tag === 'string'
    && typeof value.ciphertext === 'string';
}

function normalizeAddress(value: unknown, name: string, fallback: string, defaultPort: number): string {
  const input = value === undefined || value === '' ? fallback : value;
  if (typeof input !== 'string') {throw new ImageEngineError(400, name + ' must be a string');}
  const address = input.trim();
  let host: string;
  let displayHost: string;
  let port: number;
  if (address.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(address);
    if (!match?.[1] || isIP(match[1]) !== 6) {throw new ImageEngineError(400, name + ' must contain a valid address or interface');}
    host = match[1];
    displayHost = '[' + host + ']';
    port = match[2] ? Number(match[2]) : defaultPort;
  } else {
    const separator = address.lastIndexOf(':');
    if (separator >= 0 && address.slice(0, separator).includes(':')) {
      throw new ImageEngineError(400, name + ' must bracket IPv6 addresses');
    }
    host = separator < 0 ? address : address.slice(0, separator);
    displayHost = host;
    port = separator < 0 ? defaultPort : Number(address.slice(separator + 1));
    if (!host || (isIP(host) === 0 && !/^[A-Za-z0-9_.-]+$/.test(host))) {
      throw new ImageEngineError(400, name + ' must contain a valid address or interface');
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ImageEngineError(400, name + ' must be an address with a valid port');
  }
  return displayHost + ':' + port;
}

function normalizeDataPathAddress(value: unknown, fallback: string): string {
  if (value === undefined || value === '') {return fallback;}
  if (typeof value !== 'string' || value.trim() === '') {throw new ImageEngineError(400, 'DataPathAddr must be a non-empty string');}
  const address = value.trim();
  if (isIP(address) === 0 && !/^[A-Za-z0-9_.-]+$/.test(address)) {
    throw new ImageEngineError(400, 'DataPathAddr must be an IP address or interface name');
  }
  return address;
}

function validateCidr(value: string, name: string): void {
  const separator = value.lastIndexOf('/');
  const address = separator < 0 ? '' : value.slice(0, separator);
  const prefix = separator < 0 ? Number.NaN : Number(value.slice(separator + 1));
  const family = isIP(address);
  const maximum = family === 4 ? 32 : family === 6 ? 128 : -1;
  if (maximum < 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > maximum) {
    throw new ImageEngineError(400, name + ' entries must be valid CIDR ranges');
  }
}

function detectAdvertiseAddress(port: number): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === 'IPv4') {return address.address + ':' + port;}
    }
  }
  return '127.0.0.1:' + port;
}

function addressHost(value: string): string {
  const separator = value.lastIndexOf(':');
  const host = value.slice(0, separator);
  if (host.startsWith('[') && host.endsWith(']')) {return host.slice(1, -1);}
  if (isIP(host) !== 0 || /^[A-Za-z0-9_.-]+$/.test(host)) {return host;}
  return host;
}

function addressPort(value: string): number {return Number(value.slice(value.lastIndexOf(':') + 1));}

function numberField(value: Record<string, unknown>, key: string, fallback: number): number {
  return value[key] === undefined ? fallback : typeof value[key] === 'number' ? value[key] : Number.NaN;
}

function stringArray(value: unknown, name: string): string[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, name + ' must be an array of strings');
  }
  return [...value];
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isJsonObject(value) && Object.values(value).every((item) => typeof item === 'string');
}

function stringMap(value: unknown): Record<string, string> {
  if (!isJsonObject(value)) {return {};}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function labelMatches(labels: Readonly<Record<string, string>>, filter: string): boolean {
  const separator = filter.indexOf('=');
  const key = separator < 0 ? filter : filter.slice(0, separator);
  return Object.hasOwn(labels, key) && (separator < 0 || labels[key] === filter.slice(separator + 1));
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function remoteNodeInfo(state: SwarmState, node: StoredRemoteNode, serverVersion: string): Record<string, unknown> {
  const sourceDescription = asObject(node.description);
  const platform = asObject(sourceDescription.platform);
  const resources = asObject(sourceDescription.resources);
  const engine = asObject(sourceDescription.engine);
  const plugins = Array.isArray(engine.plugins)
    ? engine.plugins.filter(isJsonObject).map((plugin) => ({ Type: plugin.type, Name: plugin.name }))
    : [];
  const address = node.address || (typeof sourceDescription.address === 'string' ? sourceDescription.address : '');
  return {
    ID: node.id,
    Version: { Index: node.version },
    CreatedAt: node.createdAt,
    UpdatedAt: node.updatedAt,
    Spec: { Name: node.name, Labels: node.labels, Role: node.role, Availability: node.availability },
    Description: {
      Hostname: node.name,
      Platform: {
        Architecture: typeof platform.architecture === 'string' ? platform.architecture : 'unknown',
        OS: typeof platform.os === 'string' ? platform.os : 'linux',
      },
      Resources: {
        NanoCPUs: numericField(resources, 'nanoCpus', Math.max(1, availableParallelism()) * 1_000_000_000),
        MemoryBytes: numericField(resources, 'memoryBytes', totalmem()),
      },
      TLSInfo: tlsInfo(state.rootCACert),
      Engine: {
        EngineVersion: typeof engine.engineVersion === 'string' ? engine.engineVersion : serverVersion,
        Labels: stringMap(engine.labels),
        Plugins: plugins,
      },
    },
    Status: { State: node.status, Message: '', Addr: address },
    ...(node.role === 'manager' ? {
      ManagerStatus: { Leader: false, Reachability: node.status === 'ready' ? 'reachable' : 'unreachable', Addr: address },
    } : {}),
  };
}

function numericField(value: Record<string, unknown>, name: string, fallback: number): number {
  const item = value[name];
  return typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : fallback;
}

function dataPathPeerAddress(value: string): string {
  if (isIP(value) !== 0) {return value;}
  const addresses = networkInterfaces()[value] ?? [];
  const selected = addresses.find((address) => !address.internal && address.family === 'IPv4')
    ?? addresses.find((address) => !address.internal);
  return selected?.address ?? '';
}

function certificateExpiresSoon(value: string): boolean {
  try {return Date.parse(new X509Certificate(value).validTo) < Date.now() + 30 * 24 * 60 * 60 * 1000;}
  catch {return true;}
}

function asObject(value: unknown): Record<string, unknown> {
  return isJsonObject(value) ? value : {};
}

function newObjectId(): string {
  return randomBytes(16).toString('hex').slice(0, 25);
}

type RootSecurityMaterial = Readonly<{ rootCACert: string; rootCAKey: string }>;

async function createRootCA(): Promise<RootSecurityMaterial> {
  const notBeforeDate = new Date(Date.now() - 60_000);
  const notAfterDate = new Date(notBeforeDate);
  notAfterDate.setUTCFullYear(notAfterDate.getUTCFullYear() + 20);
  const generated = await generateCertificate([{ name: 'commonName', value: 'swarm-ca' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    ],
  });
  return { rootCACert: generated.cert, rootCAKey: generated.private };
}

function joinToken(rootCACert: string): string {
  const digest = createHash('sha256').update(rootCACert, 'utf8').digest('hex');
  const digestBase36 = BigInt('0x' + digest).toString(36).padStart(50, '0');
  const secretBase36 = BigInt('0x' + randomBytes(16).toString('hex')).toString(36).padStart(25, '0');
  return 'SWMTKN-1-' + digestBase36 + '-' + secretBase36;
}

function tlsInfo(rootCACert: string): Record<string, string> {
  const certificate = new X509Certificate(rootCACert);
  const subjectPublicKeyInfo = certificate.publicKey.export({ type: 'spki', format: 'der' });
  const subject = certificateSubject(certificate.raw);
  return {
    TrustRoot: rootCACert,
    CertIssuerSubject: base64Url(subject),
    CertIssuerPublicKey: base64Url(Buffer.from(subjectPublicKeyInfo)),
  };
}

type DerElement = Readonly<{ tag: number; start: number; contentStart: number; end: number }>;

function certificateSubject(certificate: Buffer): Buffer {
  const outer = readDerElement(certificate, 0);
  if (outer.tag !== 0x30) {throw new Error('Invalid X.509 certificate sequence');}
  const tbs = readDerElement(certificate, outer.contentStart);
  if (tbs.tag !== 0x30 || tbs.end > outer.end) {throw new Error('Invalid X.509 certificate body');}
  const fields: DerElement[] = [];
  for (let offset = tbs.contentStart; offset < tbs.end;) {
    const field = readDerElement(certificate, offset);
    fields.push(field);
    offset = field.end;
  }
  const versionOffset = fields[0]?.tag === 0xa0 ? 1 : 0;
  const subject = fields[versionOffset + 4];
  const publicKey = fields[versionOffset + 5];
  if (!subject || subject.tag !== 0x30 || !publicKey || publicKey.tag !== 0x30) {
    throw new Error('Invalid X.509 certificate subject');
  }
  return certificate.subarray(subject.start, subject.end);
}

function readDerElement(data: Buffer, offset: number): DerElement {
  if (offset < 0 || offset + 2 > data.length) {throw new Error('Invalid DER element');}
  const tag = data[offset];
  if (tag === undefined || (tag & 0x1f) === 0x1f) {throw new Error('Unsupported DER tag');}
  let contentStart = offset + 1;
  const firstLength = data[contentStart];
  if (firstLength === undefined) {throw new Error('Invalid DER length');}
  contentStart += 1;
  let length = firstLength;
  if ((firstLength & 0x80) !== 0) {
    const byteCount = firstLength & 0x7f;
    if (byteCount === 0 || byteCount > 4 || contentStart + byteCount > data.length) {
      throw new Error('Invalid DER length');
    }
    length = 0;
    for (let index = 0; index < byteCount; index += 1) {
      length = length * 256 + data[contentStart + index]!;
    }
    contentStart += byteCount;
  }
  const end = contentStart + length;
  if (end > data.length) {throw new Error('DER element extends beyond input');}
  return { tag, start: offset, contentStart, end };
}

function base64Url(value: Buffer): string {
  return value.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
}

function unlockKey(): string {
  return 'SWMKEY-1-' + randomBytes(32).toString('base64url');
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
