// @peculiar/x509 needs this from version 2 on, and it must come first.
import 'reflect-metadata';
import { createHash, createPrivateKey, randomBytes, webcrypto, X509Certificate } from 'node:crypto';
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  Pkcs10CertificateRequest,
  Pkcs10CertificateRequestGenerator,
  PublicKey,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509CertificateGenerator,
  cryptoProvider,
} from '@peculiar/x509';

const peculiarCrypto = webcrypto as unknown as Crypto;
cryptoProvider.set(peculiarCrypto);

export type SwarmNodeRole = 'manager' | 'worker';
export type NodeIdentity = Readonly<{ certificate: string; privateKey: string }>;
export type CertificateRequest = Readonly<{ csr: Buffer; publicKey: PublicKey }>;

/** Creates the certificate that signs the certificates of all nodes. It is valid for 20 years. */
export async function createRootCertificate(): Promise<NodeIdentity> {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = await PublicKey.create(await webcrypto.subtle.exportKey('spki', keys.publicKey), peculiarCrypto);
  const notBefore = new Date(Date.now() - 60_000);
  const notAfter = new Date(notBefore);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 20);
  const root = await X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name: 'CN=swarm-ca',
    keys: keys as unknown as CryptoKeyPair,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    notBefore,
    notAfter,
    extensions: [
      new BasicConstraintsExtension(true, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
      await SubjectKeyIdentifierExtension.create(publicKey, false, peculiarCrypto),
    ],
  }, peculiarCrypto);
  return { certificate: root.toString('pem'), privateKey: pem('PRIVATE KEY', Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))) };
}

export async function createNodeIdentity(
  rootCACertificate: string,
  rootCAPrivateKey: string,
  clusterId: string,
  nodeId: string,
  role: SwarmNodeRole,
): Promise<NodeIdentity> {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = await PublicKey.create(await webcrypto.subtle.exportKey('spki', keys.publicKey), peculiarCrypto);
  const certificate = await signNodeCertificate(rootCACertificate, rootCAPrivateKey, clusterId, nodeId, role, publicKey);
  const privateKey = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey);
  return { certificate, privateKey: pem('PRIVATE KEY', Buffer.from(privateKey)) };
}

export async function validateCertificateRequest(value: Buffer): Promise<CertificateRequest> {
  let request: Pkcs10CertificateRequest;
  const raw = new Uint8Array(value.byteLength);
  raw.set(value);
  try {
    const pemValue = value.toString('utf8');
    request = pemValue.startsWith('-----BEGIN')
      ? new Pkcs10CertificateRequest(pemValue)
      : new Pkcs10CertificateRequest(raw.buffer);
  }
  catch {throw new TypeError('The certificate request is not a valid PKCS#10 request');}
  if (!(await request.verify(peculiarCrypto))) {throw new TypeError('The certificate request signature is invalid');}
  return { csr: value, publicKey: request.publicKey };
}

export async function signCertificateRequest(
  rootCACertificate: string,
  rootCAPrivateKey: string,
  clusterId: string,
  nodeId: string,
  role: SwarmNodeRole,
  request: CertificateRequest,
): Promise<string> {
  return signNodeCertificate(rootCACertificate, rootCAPrivateKey, clusterId, nodeId, role, request.publicKey);
}

export async function createCertificateSigningRequest(): Promise<Readonly<{ csr: Buffer; privateKey: string }>> {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const request = await Pkcs10CertificateRequestGenerator.create({
    name: 'CN=swarm-node',
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    keys: keys as unknown as CryptoKeyPair,
  }, peculiarCrypto);
  const privateKey = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey);
  return {
    csr: Buffer.from(request.toString('pem')),
    privateKey: pem('PRIVATE KEY', Buffer.from(privateKey)),
  };
}

export function joinTokenDigestMatches(token: string, certificate: Buffer): boolean {
  const match = /^SWMTKN-1-([0-9a-z]{50})-([0-9a-z]{25})$/.exec(token);
  if (!match?.[1]) {return false;}
  try {
    const digest = Buffer.from(createHash('sha256').update(certificate).digest());
    const expected = Buffer.from(decodeBase36(match[1]).toString(16).padStart(64, '0'), 'hex');
    return digest.length === expected.length && digest.equals(expected);
  } catch {return false;}
}

async function signNodeCertificate(
  rootCACertificate: string,
  rootCAPrivateKey: string,
  clusterId: string,
  nodeId: string,
  role: SwarmNodeRole,
  publicKey: PublicKey,
): Promise<string> {
  const ca = new X509Certificate(rootCACertificate);
  const signingKey = await webcrypto.subtle.importKey(
    'pkcs8',
    new Uint8Array(privateKeyDer(rootCAPrivateKey)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const names = [{ type: 'dns' as const, value: role === 'manager' ? 'swarm-manager' : 'swarm-worker' }, { type: 'dns' as const, value: nodeId }];
  if (role === 'manager') {names.push({ type: 'dns' as const, value: 'swarm-ca' });}
  const now = Date.now();
  const leaf = await X509CertificateGenerator.create({
    serialNumber: randomSerial(),
    subject: 'CN=' + escapeName(nodeId) + ', OU=swarm-' + role + ', O=' + escapeName(clusterId),
    issuer: ca.subject,
    publicKey,
    signingKey: signingKey as unknown as CryptoKey,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 90 * 24 * 60 * 60 * 1000),
    extensions: [
      new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth, ExtendedKeyUsage.serverAuth]),
      new SubjectAlternativeNameExtension(names),
      await SubjectKeyIdentifierExtension.create(publicKey, false, peculiarCrypto),
      await AuthorityKeyIdentifierExtension.create(
        await PublicKey.create(ca.publicKey.export({ type: 'spki', format: 'der' }), peculiarCrypto),
        false,
        peculiarCrypto,
      ),
    ],
  }, peculiarCrypto);
  return leaf.toString('pem');
}

function privateKeyDer(privateKey: string): Buffer {
  return createPrivateKey(privateKey).export({ type: 'pkcs8', format: 'der' });
}

function pem(label: string, data: Buffer): string {
  const base64 = data.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return '-----BEGIN ' + label + '-----\n' + lines.join('\n') + '\n-----END ' + label + '-----\n';
}

function randomSerial(): string {
  return randomBytes(16).toString('hex').replace(/^0+/, '') || '01';
}

function decodeBase36(value: string): bigint {
  let result = 0n;
  for (const character of value) {
    const digit = parseInt(character, 36);
    if (!Number.isInteger(digit) || digit < 0 || digit >= 36) {throw new TypeError('Invalid base-36 digest');}
    result = result * 36n + BigInt(digit);
  }
  return result;
}

function escapeName(value: string): string {
  return value.replace(/[\\,+"<>;=]/g, '\\$&');
}
