import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';

test('Starting a container synchronizes plugin interface and gateway details from its network plan', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-plugin-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const network = {
    mode: 'bridge', driver: 'custom', endpointId: 'primary', interfaceName: 'eth0',
    networkId: 'net', networkName: 'custom-net', internal: false, ipAddress: '192.0.2.2',
    gateway: '', prefixLength: 24, macAddress: '02:42:00:00:00:02', bridgeName: '',
    subnet: '192.0.2.0/24', rootless: false, namespacePath: '', ports: {},
  };
  let current = { id: 'container', bundlePath: root, network, links: [], mounts: [], state: { running: false } };
  let updates = 0;
  const dns = [];
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
    containers: {
      async get() {return current;},
      async update(_id, update) {updates++; current = update(current); return current;},
    },
    runtime: { async start() {return current;} },
    networks: { async missingEndpoints() {return [];} },
    volumes: { async mountLocalVolumes() {} },
    networkDns: { async refreshAll(id) {dns.push(id);} },
  });
  await engine.start('container');
  assert.equal(updates, 0);
  const planPath = join(root, 'network-plan.json');
  await writeFile(planPath, '[]');
  await engine.start('container');
  assert.equal(updates, 0);
  const secondary = { ...network, endpointId: 'secondary', networkId: 'other', networkName: 'other',
    interfaceName: 'eth1', gatewayPriority: 0, aliases: [], links: [] };
  current = { ...current, network: { ...network, secondaryEndpoints: [secondary] } };
  await writeFile(planPath, JSON.stringify({ ...current.network, interfaceName: 'eth2',
    gateway: '192.0.2.1', ipv6Gateway: 'fd42::1', secondaryEndpoints: [{ ...secondary, interfaceName: 'eth3',
      gateway: '198.51.100.1' }] }));
  await engine.start('container');
  assert.equal(current.network.interfaceName, 'eth2');
  assert.equal(current.network.gateway, '192.0.2.1');
  assert.equal(current.network.ipv6Gateway, 'fd42::1');
  assert.equal(current.network.secondaryEndpoints[0].interfaceName, 'eth3');
  assert.equal(updates, 1);
  await engine.start('container');
  assert.equal(updates, 1);
  assert.deepEqual(dns, ['container', undefined, 'container', undefined, 'container', undefined, 'container', undefined]);
  await writeFile(planPath, '{');
  await assert.rejects(engine.start('container'), SyntaxError);
});

test('Starting a container refreshes DNS after a runtime failure', async () => {
  const calls = [];
  const container = { id: 'container', links: [], mounts: [], network: { mode: 'none' }, hostConfig: {}, state: { running: false } };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
    containers: { async get() {return container;} },
    runtime: { async start() {throw new Error('runtime failed');} },
    networks: { async missingEndpoints() {return [];} },
    volumes: { async mountLocalVolumes() {} },
    networkDns: { async refreshAll(id) {calls.push(id); if (!id) {throw new Error('DNS unavailable');}} },
  });
  await assert.rejects(engine.start('container'), /runtime failed/);
  assert.deepEqual(calls, ['container', undefined]);
});
