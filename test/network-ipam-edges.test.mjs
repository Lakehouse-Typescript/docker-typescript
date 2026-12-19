import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-ipam-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  return networks;
}

test('IPAM allocates single-address ranges and reports exhausted pools', async (t) => {
  const networks = await fixture(t);
  const { Id } = await networks.createNetwork({ Name: 'ranges', EnableIPv6: true, IPAM: { Config: [
    { Subnet: '172.28.90.0/29', IPRange: '172.28.90.4/32', AuxiliaryAddresses: { reserved: '172.28.90.1' } },
    { Subnet: 'fd42:90::/64', IPRange: 'fd42:90::8/128', AuxiliaryAddresses: { reserved: 'fd42:90::1' } },
  ] } });
  const endpoint = await networks.allocateEndpoint(Id, 'eth0', {});
  assert.equal(endpoint.ipAddress, '172.28.90.4');
  assert.equal(endpoint.gateway, '172.28.90.2');
  assert.equal(endpoint.ipv6Address, 'fd42:90::8');
  assert.equal(endpoint.ipv6Gateway, 'fd42:90::2');
  await assert.rejects(networks.allocateEndpoint(Id, 'eth1', {}), { statusCode: 507 });
  await networks.releaseEndpoint(endpoint);
  const reused = await networks.allocateEndpoint(Id, 'eth0', {});
  assert.equal(reused.ipAddress, endpoint.ipAddress);
  await networks.releaseEndpoint(reused);
});

test('IPv6 point-to-point networks allocate and normalize both address forms', async (t) => {
  const networks = await fixture(t);
  const { Id } = await networks.createNetwork({ Name: 'point', EnableIPv4: false, EnableIPv6: true,
    IPAM: { Config: [{ Subnet: 'fd42:0091:0000:0000:0000:0000:0000:0000/127', Gateway: 'fd42:91::1' }] } });
  const endpoint = await networks.allocateEndpoint(Id, 'eth0', { IPAMConfig: { IPv6Address: 'fd42:0091:0:0:0:0:0:0' } });
  assert.equal(endpoint.ipv6Address, 'fd42:91::');
  assert.equal(endpoint.macAddress, '02:42:00:00:00:00');
  await assert.rejects(networks.allocateEndpoint(Id, 'eth1', {}), { statusCode: 507 });
  await networks.releaseEndpoint(endpoint);
  const automatic = await networks.createNetwork({ Name: 'automatic', EnableIPv4: false, EnableIPv6: true });
  const info = await networks.inspectNetwork(automatic.Id);
  assert.match(info.IPAM.Config[0].Subnet, /^fd[0-9a-f:]+\/64$/);
});
