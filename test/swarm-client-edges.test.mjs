import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import test from 'node:test';
import { swarmKitApi } from '../dist/swarm/proto.js';
import { createCertificateSigningRequest, createNodeIdentity, createRootCertificate, joinTokenDigestMatches, signCertificateRequest, validateCertificateRequest } from '../dist/swarm/certificates.js';
import { renewWorkerCertificate, requestJoinCertificate } from '../dist/swarm/client.js';
import { certificateAuthority, certificateWithoutCommonName } from './fixtures/certificates.mjs';

const NO_RESPONSE = Symbol('no RPC response');

async function createAuthority(commonName = 'swarm-ca') {
  return certificateAuthority(commonName);
}

function joinToken(certificate) {
  const digest = createHash('sha256').update(certificate).digest('hex');
  return 'SWMTKN-1-' + BigInt('0x' + digest).toString(36).padStart(50, '0') + '-' + '1'.repeat(25);
}

test('Certificate request signatures and malformed join-token data are rejected', async () => {
  const request = await createCertificateSigningRequest();
  const lines = request.csr.toString('utf8').trim().split('\n');
  const der = Buffer.from(lines.slice(1, -1).join(''), 'base64');
  der[der.length - 1] ^= 1;
  const signatureTampered = Buffer.from(lines[0] + '\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n' + lines.at(-1) + '\n');
  await assert.rejects(validateCertificateRequest(signatureTampered), /signature is invalid/);
  assert.equal(joinTokenDigestMatches('SWMTKN-1-' + 'a'.repeat(50) + '-' + 'b'.repeat(25), null), false);
});

function installRpcFakes(t, authority) {
  const v1 = swarmKitApi.docker.swarmkit.v1;
  const originalCA = Object.getOwnPropertyDescriptor(v1, 'CA');
  const originalNodeCA = Object.getOwnPropertyDescriptor(v1, 'NodeCA');
  const state = {
    rootCertificate: Buffer.from(authority.cert),
    rootHandler: undefined,
    issueHandler: undefined,
    statusHandler: undefined,
    missingRoot: false,
    missingIssue: false,
    missingStatus: false,
    fireRpcTimeouts: false,
    lateRpcTimeouts: 0,
    duplicateCallbacks: false,
    certificateNodeId: 'worker-node',
    reportedNodeId: undefined,
    role: 'worker',
    membership: 1,
    statusState: 3,
    statusSequence: [],
    statusCertificate: undefined,
    lastCertificate: undefined,
    closed: [],
    addresses: [],
    clock: [],
  };

  const deliver = (handler, request, callback, address) => {
    let result;
    try {result = handler(request, address);}
    catch (error) {callback(error); return;}
    if (result === NO_RESPONSE) {return;}
    Promise.resolve(result).then((response) => {
      callback(null, response);
      if (state.duplicateCallbacks) {callback(null, response);}
    }, (error) => callback(error));
  };

  class FakeCA {
    constructor(address) {
      this.address = address;
      state.addresses.push(address);
      if (!state.missingRoot) {
        this.getRootCaCertificate = (request, callback) => deliver(
          state.rootHandler ?? (() => ({ certificate: state.rootCertificate })), request, callback, address,
        );
      }
    }
    close() {state.closed.push('ca:' + this.address);}
  }

  class FakeNodeCA {
    constructor(address) {
      this.address = address;
      state.addresses.push(address);
      if (!state.missingIssue) {
        this.issueNodeCertificate = (request, callback) => deliver(
          state.issueHandler ?? (async (value) => {
            const csr = await validateCertificateRequest(value.csr);
            state.lastCertificate = Buffer.from(await signCertificateRequest(
              authority.cert, authority.private, 'cluster-one', state.certificateNodeId, state.role, csr,
            ));
            return { nodeId: state.reportedNodeId ?? state.certificateNodeId, nodeMembership: state.membership };
          }), request, callback, address,
        );
      }
      if (!state.missingStatus) {
        this.nodeCertificateStatus = (request, callback) => deliver(
          state.statusHandler ?? (() => {
            const stateValue = state.statusSequence.length ? state.statusSequence.shift() : state.statusState;
            if (stateValue instanceof Error) {throw stateValue;}
            return { certificate: {
              status: { state: stateValue, err: '' },
              certificate: state.statusCertificate ?? state.lastCertificate,
            } };
          }), request, callback, address,
        );
      }
    }
    close() {state.closed.push('node-ca:' + this.address);}
  }

  Object.defineProperty(v1, 'CA', { ...originalCA, value: FakeCA });
  Object.defineProperty(v1, 'NodeCA', { ...originalNodeCA, value: FakeNodeCA });
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const nativeNow = Date.now;
  const fakeTimers = new WeakSet();
  t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) => {
    if (milliseconds === 500 || (milliseconds === 10_000 && state.fireRpcTimeouts === true)) {
      queueMicrotask(() => callback(...args));
      const timer = { unref() {} };
      fakeTimers.add(timer);
      return timer;
    }
    if (milliseconds === 10_000 && state.fireRpcTimeouts === 'late' && state.lateRpcTimeouts > 0) {
      state.lateRpcTimeouts--;
      setImmediate(() => callback(...args));
      const timer = { unref() {} };
      fakeTimers.add(timer);
      return timer;
    }
    return nativeSetTimeout(callback, milliseconds, ...args);
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => {
    if (timer && typeof timer === 'object' && fakeTimers.has(timer)) {return;}
    nativeClearTimeout(timer);
  });
  t.mock.method(Date, 'now', () => state.clock.length ? state.clock.shift() : nativeNow());
  t.after(() => {
    Object.defineProperty(v1, 'CA', originalCA);
    Object.defineProperty(v1, 'NodeCA', originalNodeCA);
  });
  return state;
}

test('Swarm join RPC failures, retries and certificate validation are handled', async (t) => {
  const authority = await createAuthority();
  const rpc = installRpcFakes(t, authority);
  const token = joinToken(Buffer.from(authority.cert));
  const join = (addresses = ['manager-one:2377'], value = token) => requestJoinCertificate(addresses, value);

  await assert.rejects(join([]), { statusCode: 400 });

  rpc.rootCertificate = Buffer.from('another root');
  await assert.rejects(join(), { statusCode: 403 });
  const nonRootIdentity = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'not-a-root', 'worker');
  rpc.rootCertificate = Buffer.from(nonRootIdentity.certificate);
  await assert.rejects(join(['manager-one:2377'], joinToken(rpc.rootCertificate)), /self-signed root certificate/);
  rpc.rootCertificate = Buffer.from('not a certificate');
  await assert.rejects(join(['manager-one:2377'], joinToken(rpc.rootCertificate)), { statusCode: 403 });
  rpc.rootCertificate = Buffer.from(authority.cert);

  rpc.fireRpcTimeouts = 'late';
  rpc.lateRpcTimeouts = 1;
  await join();
  rpc.fireRpcTimeouts = false;

  rpc.missingRoot = true;
  await assert.rejects(join(), { statusCode: 501 });
  rpc.missingRoot = false;
  rpc.rootHandler = () => {throw new Error('bootstrap unavailable');};
  await assert.rejects(join(), /bootstrap unavailable/);
  rpc.rootHandler = () => NO_RESPONSE;
  rpc.fireRpcTimeouts = true;
  await assert.rejects(join(), /RPC timed out/);
  rpc.fireRpcTimeouts = false;
  rpc.rootHandler = undefined;

  rpc.missingIssue = true;
  await assert.rejects(join(), { statusCode: 501 });
  rpc.missingIssue = false;
  rpc.issueHandler = () => {throw new Error('issue failed');};
  await assert.rejects(join(), /issue failed/);
  rpc.issueHandler = () => NO_RESPONSE;
  rpc.fireRpcTimeouts = true;
  await assert.rejects(join(), /RPC timed out/);
  rpc.fireRpcTimeouts = false;
  rpc.issueHandler = undefined;
  rpc.membership = 0;
  await assert.rejects(join(), /did not accept this node/);
  rpc.membership = 1;

  rpc.statusState = 4;
  await assert.rejects(join(), /could not issue a certificate/);
  rpc.statusState = 3;

  rpc.rootHandler = (_request, address) => {
    if (address === 'manager-one:2377') {throw new Error('first manager unavailable');}
    return { certificate: Buffer.from(authority.cert) };
  };
  rpc.statusSequence = [1, 3];
  rpc.duplicateCallbacks = true;
  const joined = await join(['manager-one:2377', 'manager-two:2377']);
  assert.equal(joined.nodeId, 'worker-node');
  assert.equal(joined.clusterId, 'cluster-one');
  assert.ok(rpc.closed.includes('ca:manager-one:2377'));
  assert.ok(rpc.closed.includes('ca:manager-two:2377'));
  rpc.rootHandler = undefined;
  rpc.duplicateCallbacks = false;

  rpc.statusSequence = [];
  rpc.statusState = 1;
  rpc.clock = [100, 30_101];
  await assert.rejects(join(), /before the join timed out/);
  rpc.clock = [];
  rpc.statusState = 3;

  const otherAuthority = await createAuthority('other-ca');
  const foreignIdentity = await createNodeIdentity(otherAuthority.cert, otherAuthority.private, 'other-cluster', 'foreign', 'worker');
  rpc.statusCertificate = Buffer.from(foreignIdentity.certificate);
  await assert.rejects(join(), /invalid node certificate/);
  rpc.statusCertificate = undefined;

  const differentKey = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker');
  rpc.statusCertificate = Buffer.from(differentKey.certificate);
  await assert.rejects(join(), /different private key/);
  rpc.statusCertificate = undefined;

  rpc.role = 'manager';
  await assert.rejects(join(), /multi-manager consensus/);
  rpc.role = 'worker';

  rpc.reportedNodeId = 'reported-node';
  rpc.certificateNodeId = 'certificate-node';
  await assert.rejects(join(), /invalid identity/);
});

test('Worker certificate renewal maps RPC errors, deadlines and invalid certificates', async (t) => {
  const authority = await createAuthority();
  const rpc = installRpcFakes(t, authority);
  const worker = await createNodeIdentity(authority.cert, authority.private, 'cluster-one', 'worker-node', 'worker');
  const configuration = {
    nodeId: 'worker-node',
    rootCACert: authority.cert,
    certificate: worker.certificate,
    privateKey: worker.privateKey,
    remoteAddrs: ['manager-one:2377'],
  };
  const renew = (extra = {}) => renewWorkerCertificate({ ...configuration, ...extra });

  await assert.rejects(renew({ remoteAddrs: [] }), { statusCode: 503 });
  await assert.rejects(renew({ certificate: 'invalid' }), { statusCode: 400 });
  await assert.rejects(renew({ nodeId: 'different-node' }), { statusCode: 400 });

  const noSubjectIdentity = await certificateWithoutCommonName();
  await assert.rejects(renew({ nodeId: undefined, certificate: noSubjectIdentity.cert }), { statusCode: 400 });

  rpc.missingIssue = true;
  await assert.rejects(renew(), { statusCode: 501 });
  rpc.missingIssue = false;
  rpc.issueHandler = () => {throw new Error('renew issue failed');};
  await assert.rejects(renew(), /renew issue failed/);
  rpc.issueHandler = () => NO_RESPONSE;
  rpc.fireRpcTimeouts = true;
  await assert.rejects(renew(), /RPC timed out/);
  rpc.fireRpcTimeouts = false;
  rpc.issueHandler = undefined;
  rpc.reportedNodeId = 'different-node';
  await assert.rejects(renew(), /different node/);
  rpc.reportedNodeId = undefined;

  rpc.statusState = 4;
  await assert.rejects(renew(), /could not renew/);
  rpc.statusState = 3;

  rpc.statusSequence = [1, 3];
  rpc.duplicateCallbacks = true;
  const renewed = await renew();
  assert.equal(renewed.privateKey.length > 0, true);
  rpc.duplicateCallbacks = false;

  rpc.statusSequence = [];
  rpc.statusState = 1;
  rpc.clock = [100, 30_101];
  await assert.rejects(renew(), /before the request timed out/);
  rpc.clock = [];
  rpc.statusState = 3;

  rpc.certificateNodeId = 'different-node';
  rpc.reportedNodeId = 'worker-node';
  rpc.statusCertificate = undefined;
  await assert.rejects(renew(), /invalid renewed node certificate/);
});

test('The root certificate can only sign certificates and lasts twenty years', async () => {
  const { certificate, privateKey } = await createRootCertificate();
  const root = new X509Certificate(certificate);
  assert.deepEqual([root.subject, root.issuer, root.ca, root.verify(root.publicKey), root.checkPrivateKey(createPrivateKey(privateKey))],
    ['CN=swarm-ca', 'CN=swarm-ca', true, true, true]);
  assert.equal(new Date(root.validTo).getUTCFullYear() - new Date(root.validFrom).getUTCFullYear(), 20);
  const text = execFileSync('openssl', ['x509', '-noout', '-text'], { input: certificate, encoding: 'utf8' });
  assert.match(text, /Basic Constraints: critical\s+CA:TRUE/);
  assert.match(text, /Key Usage: critical\s+Certificate Sign, CRL Sign/);
  const node = new X509Certificate((await createNodeIdentity(certificate, privateKey, 'cluster', 'node', 'manager')).certificate);
  assert.equal(node.checkIssued(root) && node.verify(root.publicKey), true);
});
