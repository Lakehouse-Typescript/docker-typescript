import 'reflect-metadata';
import { randomBytes, webcrypto } from 'node:crypto';
import { BasicConstraintsExtension, ExtendedKeyUsage, ExtendedKeyUsageExtension, KeyUsageFlags, KeyUsagesExtension,
  SubjectAlternativeNameExtension, X509CertificateGenerator } from '@peculiar/x509';

const DAY = 24 * 60 * 60 * 1000;

/** Creates a certificate that is signed with its own key, in PEM form. */
async function selfSigned(name, extensions = [], days = 365) {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const certificate = await X509CertificateGenerator.createSelfSigned({ serialNumber: '01' + randomBytes(8).toString('hex'), name, keys,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' }, notBefore: new Date(Date.now() - 60_000), notAfter: new Date(Date.now() + days * DAY), extensions }, webcrypto);
  const key = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64').match(/.{1,64}/g).join('\n');
  return { cert: certificate.toString('pem'), private: '-----BEGIN PRIVATE KEY-----\n' + key + '\n-----END PRIVATE KEY-----\n' };
}

export const certificateAuthority = (name = 'swarm-ca') => selfSigned('CN=' + name, [new BasicConstraintsExtension(true, undefined, true),
  new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true)]);

/** A certificate for a server and a client on 127.0.0.1 that is also its own authority. */
export const localhostCertificate = () => selfSigned('CN=localhost', [new BasicConstraintsExtension(true),
  new KeyUsagesExtension(KeyUsageFlags.digitalSignature | KeyUsageFlags.keyCertSign),
  new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth, ExtendedKeyUsage.clientAuth]),
  new SubjectAlternativeNameExtension([{ type: 'ip', value: '127.0.0.1' }])]);

export const expiringWorkerCertificate = () => selfSigned('CN=worker-node, OU=swarm-worker, O=cluster-one', [new BasicConstraintsExtension(false)], 10);

export const certificateWithoutCommonName = () => selfSigned('C=US');
