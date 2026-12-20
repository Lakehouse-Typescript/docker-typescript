import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NetworkManager } from '../dist/containers/network.js';
import { ContainerStore } from '../dist/containers/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-network-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commandDirectory = join(root, 'commands');
  const commandLog = join(root, 'commands.log');
  await mkdir(commandDirectory, { recursive: true });
  for (const name of ['iptables', 'ip6tables']) {
    const commandPath = join(commandDirectory, name);
    await writeFile(commandPath, '#!/bin/sh\nprintf \'%s %s\\n\' "${0##*/}" "$*" >> "$NETWORK_COMMAND_LOG"\nexit 1\n');
    await chmod(commandPath, 0o700);
  }
  const previousPath = process.env.PATH;
  const previousLog = process.env.NETWORK_COMMAND_LOG;
  process.env.PATH = commandDirectory;
  process.env.NETWORK_COMMAND_LOG = commandLog;
  t.after(() => {
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
    if (previousLog === undefined) {delete process.env.NETWORK_COMMAND_LOG;} else {process.env.NETWORK_COMMAND_LOG = previousLog;}
  });
  const store = new ContainerStore(join(root, 'data'));
  await store.initialize();
  return { commandLog, networks: new NetworkManager(store, true), store };
}

test('Managed bridge forwarding is isolated and rebuilt from stored networks', async (t) => {
  t.mock.method(process, 'getuid', () => 0);
  const { commandLog, networks, store } = await fixture(t);
  await networks.initialize();
  await networks.createNetwork({ Name: 'front', EnableIPv6: true, Options: { 'com.docker.network.bridge.name': 'dtsfront' } });
  await networks.createNetwork({ Name: 'back', EnableIPv6: true, Options: { 'com.docker.network.bridge.name': 'dtsback' } });

  const startupNetworks = new NetworkManager(store, true);
  await startupNetworks.initialize();
  let commands = (await readFile(commandLog, 'utf8')).trim().split('\n');
  assert.ok(commands.includes('iptables -t filter -A DTS-NET-ISO -m conntrack --ctstate DNAT -j RETURN'));
  assert.ok(commands.includes('iptables -t filter -A DTS-NET-ISO -i dtsfront -o dtsback -j DROP'));
  assert.ok(commands.includes('iptables -t filter -A DTS-NET-ISO -i dtsback -o dtsfront -j DROP'));
  assert.ok(commands.includes('ip6tables -t filter -A DTS-NET-ISO -i dtsfront -o dtsback -j DROP'));
  assert.ok(commands.includes('iptables -t filter -I FORWARD 1 -j DTS-NET-ISO'));

  await startupNetworks.removeNetwork('back');
  commands = (await readFile(commandLog, 'utf8')).trim().split('\n');
  const lastIPv4Flush = commands.lastIndexOf('iptables -t filter -F DTS-NET-ISO');
  const currentIPv4Rules = commands.slice(lastIPv4Flush + 1, commands.findIndex((command, index) =>
    index > lastIPv4Flush && command === 'ip6tables -t filter -F DTS-NET-ISO'));
  assert.ok(currentIPv4Rules.includes('iptables -t filter -A DTS-NET-ISO -i dtsbr0 -o dtsfront -j DROP'));
  assert.ok(currentIPv4Rules.includes('iptables -t filter -A DTS-NET-ISO -i dtsfront -o dtsbr0 -j DROP'));
  assert.ok(currentIPv4Rules.every((command) => !command.includes('dtsback')));
});

test('Rootless network initialization leaves host firewall rules unchanged', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const { commandLog, networks } = await fixture(t);
  await networks.initialize();
  await assert.rejects(readFile(commandLog, 'utf8'), { code: 'ENOENT' });
});
