import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { ImageEngineError } from '../dist/images/errors.js';
import { SwarmControlServer } from '../dist/swarm/control-server.js';
import { SwarmEngine } from '../dist/swarm/engine.js';

test('Manager propagates network state and reserves addresses for task assignments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-control-networks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const swarm = new SwarmEngine(root, defaultEngineConfig());
  await swarm.initialize();
  const nodeId = await swarm.init({ AdvertiseAddr: '127.0.0.1:2377' });
  const network = { Id: 'app-network', Name: 'app', Scope: 'swarm', Driver: 'overlay',
    IPAM: { Config: [{ Subnet: '172.28.70.0/24', Gateway: '172.28.70.1' }] } };
  const ingress = { ...network, Id: 'ingress-id', Name: 'ingress',
    IPAM: { Config: [{ Subnet: '172.28.71.0/24', Gateway: '172.28.71.1' }] } };
  const local = { Id: 'local', Scope: 'local', Driver: 'bridge' };
  const ignored = { Id: 'other', Scope: 'swarm', Driver: 'other' };
  const imports = [];
  const updates = [];
  const containers = {
    async listNetworks() {return [network, ingress, local, ignored];},
    async inspectNetwork(id) {
      if (id === 'broken') {throw new Error('network unavailable');}
      const match = [network, ingress, local, ignored].find((item) => item.Id === id || item.Name === id);
      if (!match) {throw new ImageEngineError(404, 'network not found');}
      return match;
    },
    async importSwarmNetwork(value, port, node) {imports.push({ value, port, node });},
    async networkOccupiedAddresses(id) {return id === network.Id ? ['172.28.70.3'] : [];},
    async updateSwarmNetworkReservations(id, addresses) {updates.push({ id, addresses });},
  };
  const control = new SwarmControlServer(swarm, containers);
  const { ID } = await swarm.createService({ Name: 'web', TaskTemplate: { ContainerSpec: { Image: 'example' } },
    Networks: [{ Target: network.Id }], Mode: { Replicated: { Replicas: 1 } } });
  await swarm.reserveServiceNetworkVirtualIPs(ID, [network]);
  const [task] = await swarm.scheduleService(ID);
  await control.refreshNetworkPeers();
  assert.deepEqual(imports.map(({ value }) => value.Id), [network.Id, ingress.Id]);
  assert.ok(imports.every(({ port, node }) => port === 4789 && node === nodeId));
  assert.ok(imports[0].value.DNSRecords.some((record) => record.name === 'web'));
  const state = await swarm.dispatcherNetworkPeers();
  const envelope = (await swarm.dispatcherAssignments(nodeId))[0];
  const assigned = await control.assignmentEnvelope(envelope, state, imports.map(({ value }) => value));
  assert.equal(assigned.task.ID, task.ID);
  assert.equal(assigned.networks.length, 1);
  assert.equal(assigned.networks[0].Id, network.Id);
  assert.notEqual(assigned.task.NetworkReservations[network.Id].IPv4Address, '172.28.70.3');
  assert.ok(updates.some(({ id, addresses }) => id === network.Id && addresses.length >= 2));
  const withTargets = (targets) => ({ task: { Spec: { Networks: targets } }, service: {} });
  assert.equal((await control.assignmentEnvelope(withTargets([]), state, [])).networks[0].Id, ingress.Id);
  assert.deepEqual((await control.assignmentEnvelope(withTargets([{ Target: 'host' }, { Target: 'missing' },
    { Target: 'local' }, { Target: 'other' }]), state, [])).networks, []);
  assert.deepEqual((await control.assignmentEnvelope({ task: { Spec: { Runtime: 'plugin' } } }, state, [])).networks, []);
  await assert.rejects(control.assignmentEnvelope(withTargets([{ Target: 'broken' }]), state, []), /network unavailable/);
});
