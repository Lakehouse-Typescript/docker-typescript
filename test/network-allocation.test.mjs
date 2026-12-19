import assert from 'node:assert/strict';
import test from 'node:test';
import { hostVethName } from '../dist/containers/network-hook.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';
import { defaultGatewayAttachment } from '../dist/containers/types.js';

test('bridge allocation uses distinct addresses and complete MAC addresses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-ipam-'));
  try {
    const store = new ContainerStore(root);
    await store.initialize();
    const networks = new NetworkManager(store);
    await networks.initialize();
    await networks.createNetwork({ Name: 'local', Driver: '', IPAM: { Driver: '', Config: [{ Subnet: '172.28.14.0/24' }] } });
    const first = await networks.allocateEndpoint('local', 'eth0', { IPAMConfig: { IPv4Address: '172.28.14.20' } });
    const second = await networks.allocateEndpoint('local', 'eth1', {});
    assert.equal(first.macAddress, '02:42:ac:1c:0e:14');
    assert.match(second.macAddress, /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/);
    assert.notEqual(first.ipAddress, second.ipAddress);
    await networks.releaseEndpoint(first);
    const reused = await networks.allocateEndpoint('local', 'eth0', { IPAMConfig: { IPv4Address: '172.28.14.20' } });
    assert.equal(reused.ipAddress, first.ipAddress);
    await networks.releaseEndpoint(second);
    await networks.releaseEndpoint(reused);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('internal networks do not supply a default gateway', () => {
  const internal = { endpointId: 'internal', networkName: 'internal', internal: true, gateway: '172.20.0.1' };
  const external = { endpointId: 'external', networkName: 'external', internal: false, gateway: '172.21.0.1' };
  assert.equal(defaultGatewayAttachment([internal], 4), undefined);
  assert.equal(defaultGatewayAttachment([internal, external], 4), external);
});
test('secondary interfaces cannot share the primary veth name', () => {
  const id = 'abcdef1234561' + '0'.repeat(51);
  const names = ['eth0', 'eth1', 'eth2', 'eth36'].map((name) => hostVethName(id, name));
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.every((name) => name.length <= 15));
});
