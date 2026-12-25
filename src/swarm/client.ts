import { credentials, Client, type ChannelCredentials } from '@grpc/grpc-js';
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { ImageEngineError } from '../images/errors.js';
import { createCertificateSigningRequest, joinTokenDigestMatches } from './certificates.js';
import { swarmKitApi } from './proto.js';

type RpcObject = Record<string, unknown>;
type DynamicClient = Client & Record<string, (...args: any[]) => any>;
type JoinedIdentity = Readonly<{
  clusterId: string;
  nodeId: string;
  role: 'worker';
  rootCACert: string;
  certificate: string;
  privateKey: string;
}>;

export const MANAGER_JOIN_REFUSED = 'Manager node joins are unavailable until multi-manager consensus is supported';
type NodeAvailability = 'active' | 'pause' | 'drain';

export async function requestJoinCertificate(
  remoteAddresses: readonly string[],
  token: string,
  availability: NodeAvailability = 'active',
): Promise<JoinedIdentity> {
  if (remoteAddresses.length === 0) {throw new ImageEngineError(400, 'RemoteAddrs must contain at least one manager address');}
  let lastError: unknown;
  for (const remoteAddress of remoteAddresses) {
    try {return await requestJoinCertificateFromAddress(remoteAddress, token, availability);}
    catch (error) {lastError = error;}
  }
  throw lastError ?? new ImageEngineError(503, 'No remote manager accepted the join request');
}

async function requestJoinCertificateFromAddress(remoteAddress: string, token: string, availability: NodeAvailability): Promise<JoinedIdentity> {
  const caService = (swarmKitApi.docker.swarmkit.v1 as unknown as Record<string, unknown>).CA as unknown as new (
    address: string,
    credentials: ChannelCredentials,
    options: Record<string, unknown>,
  ) => DynamicClient;
  const bootstrapClient = new caService(remoteAddress, credentials.createSsl(null, null, null, { rejectUnauthorized: false }), serverNameOptions());
  let rootCACert: Buffer;
  try {
    const response = await invoke<RpcObject>(bootstrapClient, 'getRootCaCertificate', {});
    rootCACert = asBuffer(response.certificate);
  } finally {bootstrapClient.close();}
  if (rootCACert.length === 0 || !joinTokenDigestMatches(token, rootCACert)) {
    throw new ImageEngineError(403, 'The manager certificate does not match the join token');
  }
  const root = parseRootCertificate(rootCACert);
  const request = await createCertificateSigningRequest();
  const nodeCAService = (swarmKitApi.docker.swarmkit.v1 as unknown as Record<string, unknown>).NodeCA as unknown as new (
    address: string,
    credentials: ChannelCredentials,
    options: Record<string, unknown>,
  ) => DynamicClient;
  const nodeCredentials = credentials.createSsl(rootCACert, null, null, { rejectUnauthorized: true });
  const nodeCAClient = new nodeCAService(remoteAddress, nodeCredentials, serverNameOptions());
  let nodeId = '';
  let certificateResponse: RpcObject | undefined;
  try {
    const issued = await invoke<RpcObject>(nodeCAClient, 'issueNodeCertificate', {
      csr: request.csr,
      token,
      availability: ['active', 'pause', 'drain'].indexOf(availability),
    });
    nodeId = typeof issued.nodeId === 'string' ? issued.nodeId : '';
    if (!nodeId || issued.nodeMembership !== 1) {throw new ImageEngineError(503, 'The manager did not accept this node into the swarm');}
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const status = await invoke<RpcObject>(nodeCAClient, 'nodeCertificateStatus', { nodeId });
      const certificateState = asObject(asObject(status.certificate).status).state;
      if (certificateState === 3) {certificateResponse = asObject(status.certificate); break;}
      if (certificateState === 4) {throw new ImageEngineError(503, 'The manager could not issue a certificate for this node');}
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {nodeCAClient.close();}
  if (!certificateResponse) {throw new ImageEngineError(503, 'The manager did not issue a node certificate before the join timed out');}
  const certificateBytes = asBuffer(certificateResponse.certificate);
  const certificate = new X509Certificate(certificateBytes);
  if (!certificate.checkIssued(root) || !certificate.verify(root.publicKey)
    || Date.now() < Date.parse(certificate.validFrom) || Date.now() > Date.parse(certificate.validTo)) {
    throw new ImageEngineError(503, 'The manager returned an invalid node certificate');
  }
  const privateKey = createPrivateKey(request.privateKey);
  const publicKey = createPublicKey(privateKey);
  if (!certificate.publicKey.export({ type: 'spki', format: 'der' }).equals(publicKey.export({ type: 'spki', format: 'der' }))) {
    throw new ImageEngineError(503, 'The manager returned a certificate for a different private key');
  }
  const role = certificateField(certificate.subject, 'OU');
  if (role !== 'swarm-worker') {throw new ImageEngineError(400, MANAGER_JOIN_REFUSED);}
  const certificateClusterId = certificateField(certificate.subject, 'O');
  if (!certificateClusterId || certificateField(certificate.subject, 'CN') !== nodeId) {
    throw new ImageEngineError(503, 'The manager returned a node certificate with an invalid identity');
  }
  return {
    clusterId: certificateClusterId,
    nodeId,
    role: 'worker',
    rootCACert: rootCACert.toString('utf8'),
    certificate: certificateBytes.toString('utf8'),
    privateKey: request.privateKey,
  };
}

export async function renewWorkerCertificate(configuration: Readonly<{
  nodeId: string;
  rootCACert: string;
  certificate: string;
  privateKey: string;
  remoteAddrs: readonly string[];
}>): Promise<Readonly<{ certificate: string; privateKey: string }>> {
  const remoteAddress = configuration.remoteAddrs[0];
  if (!remoteAddress) {throw new ImageEngineError(503, 'No swarm manager address is available for certificate renewal');}
  let currentCertificate: X509Certificate;
  try {currentCertificate = new X509Certificate(configuration.certificate);}
  catch (error) {throw new ImageEngineError(400, 'The worker certificate is invalid', { cause: error });}
  if (certificateField(currentCertificate.subject, 'CN') !== configuration.nodeId
    || certificateField(currentCertificate.subject, 'OU') !== 'swarm-worker') {
    throw new ImageEngineError(400, 'The worker certificate does not match the configured node identity');
  }
  const nodeCAService = (swarmKitApi.docker.swarmkit.v1 as unknown as Record<string, unknown>).NodeCA as unknown as new (
    address: string,
    credentials: ChannelCredentials,
    options: Record<string, unknown>,
  ) => DynamicClient;
  const rootCACert = Buffer.from(configuration.rootCACert);
  const clientCredentials = credentials.createSsl(
    rootCACert,
    Buffer.from(configuration.privateKey),
    Buffer.from(configuration.certificate),
    { rejectUnauthorized: true },
  );
  const client = new nodeCAService(remoteAddress, clientCredentials, serverNameOptions());
  const request = await createCertificateSigningRequest();
  let certificateResponse: RpcObject | undefined;
  try {
    const issued = await invoke<RpcObject>(client, 'issueNodeCertificate', { csr: request.csr, token: '', availability: 0 });
    if (issued.nodeId !== configuration.nodeId) {throw new ImageEngineError(503, 'The manager returned a certificate for a different node');}
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const status = await invoke<RpcObject>(client, 'nodeCertificateStatus', { nodeId: configuration.nodeId });
      const candidate = asObject(status.certificate);
      const certificateState = asObject(candidate.status).state;
      if (certificateState === 3) {certificateResponse = candidate; break;}
      if (certificateState === 4) {throw new ImageEngineError(503, 'The manager could not renew this node certificate');}
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {client.close();}
  if (!certificateResponse) {throw new ImageEngineError(503, 'The manager did not renew the node certificate before the request timed out');}
  const certificateBytes = asBuffer(certificateResponse.certificate);
  const certificate = new X509Certificate(certificateBytes);
  const root = parseRootCertificate(rootCACert);
  const publicKey = createPublicKey(createPrivateKey(request.privateKey));
  if (!certificate.checkIssued(root) || !certificate.verify(root.publicKey)
    || Date.now() < Date.parse(certificate.validFrom) || Date.now() > Date.parse(certificate.validTo)
    || certificateField(certificate.subject, 'CN') !== configuration.nodeId
    || certificateField(certificate.subject, 'OU') !== 'swarm-worker'
    || !certificate.publicKey.export({ type: 'spki', format: 'der' }).equals(publicKey.export({ type: 'spki', format: 'der' }))) {
    throw new ImageEngineError(503, 'The manager returned an invalid renewed node certificate');
  }
  return { certificate: certificateBytes.toString('utf8'), privateKey: request.privateKey };
}

function parseRootCertificate(value: Buffer): X509Certificate {
  try {
    const certificate = new X509Certificate(value);
    if (!certificate.ca || !certificate.checkIssued(certificate) || !certificate.verify(certificate.publicKey)) {
      throw new Error('The manager did not provide a self-signed root certificate');
    }
    return certificate;
  } catch (error) {
    throw new ImageEngineError(403, error instanceof Error ? error.message : 'The manager root certificate is invalid');
  }
}

function invoke<T>(client: DynamicClient, methodName: string, request: RpcObject): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) {return;}
      settled = true;
      reject(new ImageEngineError(503, 'Swarm manager RPC timed out'));
    }, 10_000);
    const method = client[methodName];
    if (!method) {
      clearTimeout(timeout);
      reject(new ImageEngineError(501, 'The remote manager does not support the requested Swarm RPC'));
      return;
    }
    method.call(client, request, (error: Error | null, response: T): void => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timeout);
      if (error) {reject(new ImageEngineError(503, error.message.replace(/^\d+ [A-Z_]+: /, ''))); return;}
      resolve(response);
    });
  });
}

function serverNameOptions(): Record<string, unknown> {
  return { 'grpc.ssl_target_name_override': 'swarm-ca', 'grpc.default_authority': 'swarm-ca' };
}

function asBuffer(value: unknown): Buffer {
  return Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : Buffer.alloc(0);
}

function asObject(value: unknown): RpcObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RpcObject : {};
}

function certificateField(subject: string, name: string): string | undefined {
  for (const line of subject.split(/[\n,]\s*/)) {
    const separator = line.indexOf('=');
    if (separator >= 0 && line.slice(0, separator).trim() === name) {return line.slice(separator + 1).trim();}
  }
  return undefined;
}
