import type { SwarmNodeRole } from './certificates.js';

export const SWARM_LOCKED = 'Swarm is encrypted and needs to be unlocked before it can be used. Please use "docker swarm unlock" to unlock it.';

/** The addresses that the networks of a swarm get. They are apart from those that each node gives its own networks. */
export type SwarmAddressPools = Readonly<{ pools: readonly string[]; prefixLength: number }>;
export const DEFAULT_SWARM_POOLS: SwarmAddressPools = { pools: ['10.0.0.0/8'], prefixLength: 24 };

export type SwarmState = {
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
export type StoredRemoteNode = {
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
  /** Unknown until the node connects for the first time. */
  status: 'ready' | 'down' | 'unknown';
  address: string;
  description?: Record<string, unknown>;
};
export type StoredDriver = Readonly<{ Name: string; Options: Readonly<Record<string, string>> }>;
export type EncryptedResourceData = Readonly<{ iv: string; tag: string; ciphertext: string }>;
export type StoredConfig = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: { Name: string; Labels: Record<string, string>; Data: string; Templating?: StoredDriver };
};
export type StoredSecret = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  spec: { Name: string; Labels: Record<string, string>; Driver?: StoredDriver; Templating?: StoredDriver };
  encryptedData: EncryptedResourceData;
};
export type StoredService = {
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
  /** The rolling update that is in progress. */
  update?: Readonly<{ total: number; tasks: Readonly<Record<string, UpdateRecord>> }>;
  /** The registry credentials of the client, for the nodes that pull the image later. */
  registryAuth?: EncryptedResourceData;
  previousRegistryAuth?: EncryptedResourceData;
};
/** A task that a rolling update created, with times in milliseconds. */
export type UpdateRecord = { startedAt?: number; finishedAt?: number; failed?: true };
export type StoredTask = {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  name: string;
  labels: Record<string, string>;
  spec: Record<string, unknown>;
  serviceId: string;
  /** The number of the replica: from 1 for services and from 0 for jobs. Global services do not use it. */
  slot: number;
  nodeId: string;
  status: Record<string, unknown>;
  desiredState: string;
  containerId?: string;
  attempt?: number;
  jobIteration?: number;
  /** Identifies the service specification that the task runs. */
  digest?: string;
  /** A task with the desired state `ready` starts at this time, and when the tasks that it replaces are gone. */
  startAfter?: string;
  replaces?: readonly string[];
  stopRequestedAt?: string;
  /** The version of the service in which the restart policy did not allow a replacement. */
  notRestarted?: number;
  networksAttachments?: Record<string, unknown>[];
  networkReservations?: Record<string, TaskNetworkReservation>;
};
export type TaskNetworkReservation = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4Addresses?: readonly string[];
  IPv6Addresses?: readonly string[];
}>;
export type ServiceNetworkVirtualIP = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4PrefixLength?: number;
  IPv6PrefixLength?: number;
}>;
export type EncryptedSwarmState = Readonly<{
  schema: 1;
  format: 'aes-256-gcm';
  kdf: 'pbkdf2-sha256';
  iterations: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}>;
