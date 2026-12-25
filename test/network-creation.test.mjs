import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NetworkManager } from '../dist/containers/network.js';
import { removeNetwork, servicesByNetwork } from '../dist/daemon/swarm-networks.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ContainerStore(root);
  await store.initialize();
  const networks = new NetworkManager(store, true);
  await networks.initialize();
  return networks;
}

test('Network creation validates settings and inherits configuration', async (t) => {
  const networks = await fixture(t);
  for (const [options, status] of [
    [{ ConfigOnly: 'yes' }, 400], [{ ConfigFrom: 'other' }, 400], [{ ConfigFrom: { Network: 1 } }, 400],
    [{ EnableIPv4: 1 }, 400], [{ EnableIPv6: 'yes' }, 400], [{ Internal: 1 }, 400],
    [{ Attachable: 1 }, 400], [{ Ingress: 1 }, 400], [{ Scope: 1 }, 400], [{ Scope: 'unknown' }, 400],
    [{ ConfigOnly: true, Scope: 'local' }, 403], [{ ConfigOnly: true, Internal: true }, 403],
    [{ ConfigOnly: true, Attachable: true }, 403], [{ ConfigOnly: true, Ingress: true }, 403],
    [{ Ingress: true }, 400], [{ IPAM: { Driver: 'other' } }, 501],
    [{ IPAM: { Config: [null] } }, 400],
    [{ Options: { 'com.docker.network.bridge.name': 'a bridge' } }, 400],
  ]) {
    await assert.rejects(networks.createNetwork({ Name: 'example', ...options }), { statusCode: status }, JSON.stringify(options));
  }
  await networks.createNetwork({ Name: 'settings', ConfigOnly: true,
    IPAM: { Options: { key: 'value' }, Config: [{ Subnet: '172.26.20.0/24' }] }, Labels: { group: 'app' } });
  for (const options of [{ EnableIPv4: false }, { EnableIPv6: true }, { Labels: { a: 'b' } }, { Options: { a: 'b' } },
    { IPAM: { Options: { a: 'b' } } }, { IPAM: { Config: [{ Subnet: '172.26.21.0/24' }] } }]) {
    await assert.rejects(networks.createNetwork({ Name: 'conflict', ConfigFrom: { Network: 'settings' }, ...options }), { statusCode: 403 });
  }
  const result = await networks.createNetwork({ Name: 'app', ConfigFrom: { Network: 'settings' } });
  const app = await networks.inspectNetwork(result.Id);
  assert.deepEqual(app.IPAM.Options, { key: 'value' });
  assert.deepEqual(app.Labels, { group: 'app' });
  assert.equal(app.IPAM.Config[0].Subnet, '172.26.20.0/24');
  const bridge = await networks.createNetwork({ Name: 'bridge-name', Options: { 'com.docker.network.bridge.name': 'bridge-test' } });
  assert.ok(bridge.Id);
  await assert.rejects(networks.createNetwork({ Name: 'duplicate-bridge', Options: { 'com.docker.network.bridge.name': 'bridge-test' } }), { statusCode: 409 });
});

test('Swarm network creation respects scope, addressing and ingress settings', async (t) => {
  const networks = await fixture(t);
  const originalUid = process.getuid;
  process.getuid = () => 0;
  t.after(() => {process.getuid = originalUid;});
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay' }, 'locked'), { statusCode: 503 });
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay', Scope: 'local' }, 'active'), { statusCode: 403 });
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay', EnableIPv6: true }, 'active'), { statusCode: 501 });
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay', Options: { encrypted: 'true' } }, 'active'), { statusCode: 501 });
  await assert.rejects(networks.createNetwork({ Name: 'overlay', Driver: 'overlay', Ingress: true, Attachable: true }, 'active'), { statusCode: 400 });
  const ingress = await networks.createNetwork({ Name: 'ingress', Driver: 'overlay', Ingress: true,
    IPAM: { Config: [{ Subnet: '172.26.22.0/24' }] } }, 'active', 4790);
  const info = await networks.inspectNetwork(ingress.Id);
  assert.equal(info.Scope, 'swarm');
  assert.equal(info.Ingress, true);
  assert.ok(info.Options['com.docker.network.driver.overlay.vxlanid_list']);
  await assert.rejects(networks.createNetwork({ Name: 'second', Driver: 'overlay', Ingress: true }, 'active'), { statusCode: 409 });
  process.getuid = () => 1000;
  await assert.rejects(networks.createNetwork({ Name: 'rootless-ingress', Driver: 'overlay', Ingress: true }, 'active'), { statusCode: 501 });
  const rootless = await networks.createNetwork({ Name: 'rootless-overlay', Driver: 'overlay', Attachable: true }, 'active');
  assert.equal((await networks.inspectNetwork(rootless.Id)).Scope, 'swarm');
  await assert.rejects(networks.createNetwork({ Name: 'transport', IPAM: { Config: [{ Subnet: '10.0.2.0/24' }] } }), { statusCode: 409 });
});

test('Network plugin creation rolls back when persistence fails', async (t) => {
  const networks = await fixture(t);
  const calls = [];
  networks.setPluginClient({
    canonicalName: (name) => name,
    async callForCapability(_driver, _capability, method, payload) {
      calls.push([method, payload]);
      return method === 'NetworkDriver.GetCapabilities' ? { Scope: 'global', ConnectivityScope: 'global', GwAllocChecker: true } : {};
    },
  });
  networks.writeNetwork = async () => {throw new Error('storage unavailable');};
  await assert.rejects(networks.createNetwork({ Name: 'plugin', Driver: 'example' }, 'active'), /storage unavailable/);
  assert.deepEqual(calls.map(([method]) => method), ['NetworkDriver.GetCapabilities', 'NetworkDriver.GwAllocCheck',
    'NetworkDriver.CreateNetwork', 'NetworkDriver.DeleteNetwork']);
  assert.equal(calls[2][1].NetworkID, calls[3][1].NetworkID);
});

test('A network of the swarm goes when no service uses it and the last tasks have left it', async () => {
  const removed = [];
  let state = 'active';
  let services = [{ ID: 'web', Spec: { TaskTemplate: { Networks: [{ Target: 'net-id' }] } } }, { ID: 'old', Spec: { Networks: [{ Target: 'by-name' }] } }];
  let stopping = 2;
  const swarm = { async info() {return { swarm: { LocalNodeState: state, ControlAvailable: state === 'active' } };}, async listServices() {return services;} };
  const containers = {
    async inspectNetwork(reference) {
      return reference === 'local' ? { Id: 'local-id', Name: 'local', Scope: 'local' }
        : reference === 'by-name' ? { Id: 'other-id', Name: 'by-name', Scope: 'swarm' } : { Id: 'net-id', Name: 'net', Scope: 'swarm' };
    },
    async list(query) {
      assert.deepEqual(JSON.parse(query.get('filters')), { network: ['net-id'], label: ['com.docker.swarm.task.id'] });
      return stopping-- > 0 ? [{ Id: 'task' }] : [];
    },
    async removeNetwork(id) {removed.push(id);},
  };
  await assert.rejects(removeNetwork('net', swarm, containers),
    { statusCode: 400, message: 'rpc error: code = FailedPrecondition desc = network net-id is in use by service web' });
  await assert.rejects(removeNetwork('by-name', swarm, containers), /network other-id is in use by service old/);
  await removeNetwork('local', swarm, containers);
  assert.deepEqual([...await servicesByNetwork(swarm)], [['net-id', 'web'], ['by-name', 'old']]);
  services = [];
  await removeNetwork('net', swarm, containers);
  assert.equal(stopping, -1);
  // The network itself tells why it cannot go when the tasks take too long.
  stopping = 1000;
  await removeNetwork('net', swarm, containers, 1);
  state = 'inactive';
  swarm.listServices = async () => {throw new Error('not in a swarm');};
  stopping = 0;
  await removeNetwork('net', swarm, containers);
  assert.deepEqual(removed, ['local-id', 'net-id', 'net-id', 'net-id']);
});
