import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-connections-'));
  const previousPath = process.env.PATH;
  const previousUid = process.getuid;
  const previousLog = process.env.CONNECTION_COMMANDS;
  t.after(async () => {
    process.getuid = previousUid;
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
    if (previousLog === undefined) {delete process.env.CONNECTION_COMMANDS;} else {process.env.CONNECTION_COMMANDS = previousLog;}
    await rm(root, { recursive: true, force: true });
  });
  const imageRoot = join(root, 'image');
  await mkdir(imageRoot);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: imageRoot, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const commands = join(root, 'commands');
  await mkdir(commands);
  await symlink('/usr/bin/tar', join(commands, 'tar'));
  await symlink('/usr/bin/python3', join(commands, 'python3'));
  await symlink('/usr/bin/cp', join(commands, 'cp'));
  const fakeCommand = '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$CONNECTION_COMMANDS"\n'
    + 'case "$*" in "link show dev "*) exit 1 ;; esac\nexit 0\n';
  for (const name of ['ip', 'nsenter', 'iptables', 'ip6tables', 'sysctl', 'bridge']) {
    const path = join(commands, name);
    await writeFile(path, fakeCommand);
    await chmod(path, 0o700);
  }
  process.env.PATH = commands;
  process.env.CONNECTION_COMMANDS = join(root, 'commands.log');
  process.getuid = () => 0;
  const store = new ContainerStore(join(root, 'data'));
  await store.initialize();
  const engine = new ContainerEngine(images, store);
  await engine.networks.initialize();
  await engine.volumes.initialize();
  engine.networkDns.refreshAll = async () => {};
  engine.runtime.refreshState = (id) => store.get(id);
  const create = (name, mode) => engine.create({ Image: 'fixture', HostConfig: { NetworkMode: mode } }, name);
  return { engine, store, create, commands: () => readFile(process.env.CONNECTION_COMMANDS, 'utf8') };
}

test('Network connections update container records and preserve leases across failures', async (t) => {
  const { engine, store, create, commands } = await fixture(t);
  const first = await engine.createNetwork({ Name: 'first', IPAM: { Config: [{ Subnet: '172.29.91.0/24' }] } });
  const second = await engine.createNetwork({ Name: 'second', IPAM: { Config: [{ Subnet: '172.29.92.0/24' }] } });
  const { Id } = await create('worker', 'none');
  for (const body of [null, {}, { Container: Id, EndpointConfig: [] }]) {
    await assert.rejects(engine.connectNetwork(first.Id, body), { statusCode: 400 });
  }
  for (const body of [null, {}, { Container: Id, Force: 'yes' }]) {
    await assert.rejects(engine.disconnectNetwork(first.Id, body), { statusCode: 400 });
  }
  const host = await create('hosted', 'host');
  await assert.rejects(engine.connectNetwork(first.Id, { Container: host.Id }), { statusCode: 400, message: /cannot be connected to any other network/ });
  const inspect = engine.networks.inspectNetwork.bind(engine.networks);
  engine.networks.inspectNetwork = (reference) => reference === 'restricted'
    ? Promise.resolve({ Id: 'restricted', Scope: 'swarm', Attachable: false }) : inspect(reference);
  await assert.rejects(engine.connectNetwork('restricted', { Container: Id }), { statusCode: 403 });
  for (const [network, Force] of [[first.Id, false], [first.Id, true], ['first', true]]) {
    await assert.rejects(engine.disconnectNetwork(network, { Container: Id, Force }), { statusCode: 500, message: /is not connected to the network first/ });
  }
  await assert.rejects(engine.disconnectNetwork('unknown', { Container: Id }), { statusCode: 500, message: /is not connected to the network unknown/ });

  await store.update(Id, (current) => ({ ...current, state: { ...current.state, running: true, status: 'running', pid: 12345 } }));
  const update = engine.runtime.updateNetworkPlan.bind(engine.runtime);
  let fail = true;
  engine.runtime.updateNetworkPlan = async (...args) => {
    if (fail) {fail = false; throw new Error('plan failed');}
    return update(...args);
  };
  const config = { Container: Id, EndpointConfig: { Aliases: ['worker'], IPAMConfig: { IPv4Address: '172.29.91.20' } } };
  await assert.rejects(engine.connectNetwork(first.Id, config), /plan failed/);
  assert.equal((await store.get(Id)).network.mode, 'none');
  await engine.connectNetwork(first.Id, config);
  await assert.rejects(engine.connectNetwork(first.Id, config), { statusCode: 403 });
  await engine.connectNetwork(second.Id, { Container: Id, EndpointConfig: { GwPriority: 2 } });
  let current = await store.get(Id);
  assert.equal(current.network.networkId, first.Id);
  assert.equal(current.network.secondaryEndpoints[0].interfaceName, 'eth1');
  assert.deepEqual(current.networkingConfig.EndpointsConfig.first.Aliases, ['worker']);
  assert.match(await commands(), /nsenter --target 12345 --net ip -batch -/);

  fail = true;
  await assert.rejects(engine.disconnectNetwork(first.Id, { Container: Id }), /plan failed/);
  assert.equal((await store.get(Id)).network.networkId, first.Id);
  await engine.disconnectNetwork(first.Id, { Container: Id });
  current = await store.get(Id);
  assert.equal(current.network.networkId, second.Id);
  assert.equal(current.network.secondaryEndpoints.length, 0);
  assert.equal(current.networkingConfig.EndpointsConfig.first, undefined);
  await engine.disconnectNetwork(second.Id, { Container: Id });
  assert.equal((await store.get(Id)).network.mode, 'none');
  await engine.connectNetwork(first.Id, config);
  await engine.disconnectNetwork(first.Id, { Container: Id });
});

test('A stopped container can leave a network that was removed, and joins its successor', async (t) => {
  const { engine, store, create } = await fixture(t);
  engine.runtime.start = async (container) => container;
  engine.syncPluginNetworkPlan = async (container) => container;
  const network = (Name, third) => engine.createNetwork({ Name, IPAM: { Config: [{ Subnet: '172.29.' + third + '.0/24' }] } });
  const names = async (id) => {
    const { network: current } = await store.get(id);
    return current.mode === 'bridge' ? [current.networkName, ...(current.secondaryEndpoints ?? []).map((endpoint) => endpoint.networkName)] : [];
  };
  await network('lost', 93);
  const other = await network('other', 94);
  const { Id: leaving } = await create('leaving', 'lost');
  const { Id: staying } = await create('staying', 'lost');
  const { Id: rejoining } = await create('rejoining', 'lost');
  await engine.removeNetwork('lost');
  await assert.rejects(engine.start(leaving), { statusCode: 404, message: 'failed to set up container networking: network lost not found' });

  await engine.connectNetwork(other.Id, { Container: leaving });
  await assert.rejects(engine.start(leaving), { statusCode: 404 });
  await engine.disconnectNetwork('lost', { Container: leaving, Force: true });
  assert.deepEqual(await names(leaving), ['other']);
  await engine.start(leaving);

  const successor = await network('lost', 95);
  await engine.start(staying);
  const { network: restored } = await store.get(staying);
  assert.equal(restored.networkId, successor.Id);
  assert.match(restored.ipAddress, /^172\.29\.95\./);
  await engine.connectNetwork('lost', { Container: rejoining });
  assert.deepEqual(await names(rejoining), ['lost'], 'the new endpoint takes the place of the old one');
  assert.equal((await store.get(rejoining)).network.networkId, successor.Id);
});

test('Network leases follow the durable record across save and linked hosts failures', async (t) => {
  const { engine, store, create } = await fixture(t);
  const network = await engine.createNetwork({ Name: 'first', IPAM: { Config: [{ Subnet: '172.29.91.0/24' }] } });
  const { Id } = await create('worker', 'none');
  const body = { Container: Id };
  const release = t.mock.method(engine.networks, 'releaseEndpoint');
  t.mock.method(engine, 'refreshLinkedHostFiles', async () => {throw new Error('hosts unavailable');});
  const log = t.mock.method(console, 'error', () => {});
  await engine.connectNetwork(network.Id, body);
  assert.equal(release.mock.callCount(), 0);
  const save = t.mock.method(store, 'update', async () => {throw new Error('save failed');});
  await assert.rejects(engine.disconnectNetwork(network.Id, body), /save failed/);
  save.mock.restore();
  assert.equal(release.mock.callCount(), 0);
  assert.equal((await store.get(Id)).network.networkId, network.Id);
  await engine.disconnectNetwork(network.Id, body);
  assert.equal(release.mock.callCount(), 1);
  assert.equal((await store.get(Id)).network.mode, 'none');
  assert.equal(log.mock.callCount(), 2);
});
