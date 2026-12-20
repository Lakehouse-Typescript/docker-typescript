import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configureContainerNetwork, connectContainerEndpoint, disconnectContainerEndpoint, slirpApi, startSlirp, stopRootlessNetwork } from '../dist/containers/network-hook.js';

test('Rootless transport starts, publishes ports and cleans up failed starts', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-slirp-'));
  const pidPath = join(root, 'slirp.pid');
  const previous = { PATH: process.env.PATH, SLIRP_LOG: process.env.SLIRP_LOG, SLIRP_MODE: process.env.SLIRP_MODE };
  const helper = `#!/usr/bin/python3
import json, os, socket, sys
if os.environ.get('SLIRP_MODE') == 'exit':
    print('transport unavailable', file=sys.stderr, flush=True)
    sys.exit(1)
path = next(arg.split('=', 1)[1] for arg in sys.argv if arg.startswith('--api-socket='))
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen()
os.write(3, b'1')
os.close(3)
while True:
    client, _ = server.accept()
    with client:
        data = b''
        while True:
            chunk = client.recv(4096)
            if not chunk: break
            data += chunk
        request = json.loads(data)
        with open(os.environ['SLIRP_LOG'], 'a') as log:
            log.write(json.dumps(request) + '\\n')
        if os.environ.get('SLIRP_MODE') == 'reject' and request['execute'] == 'add_hostfwd':
            reply = {'error': {'desc': 'port unavailable'}}
        else:
            reply = {'entries': []}
        client.sendall(json.dumps(reply).encode())
`;
  await writeFile(join(root, 'slirp4netns'), helper);
  await chmod(join(root, 'slirp4netns'), 0o700);
  await writeFile(join(root, 'nsenter'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SLIRP_LOG"\n');
  await chmod(join(root, 'nsenter'), 0o700);
  process.env.PATH = root + ':' + previous.PATH;
  process.env.SLIRP_LOG = join(root, 'commands');
  delete process.env.SLIRP_MODE;
  t.after(async () => {
    await stopRootlessNetwork(pidPath).catch(() => undefined);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
    }
    await rm(root, { recursive: true, force: true });
  });
  const plan = { ipAddress: '10.0.2.100', ipv6Address: 'fd00::100', ipv6Gateway: 'fd00::2', ipv6PrefixLength: 64,
    slirpPidPath: pidPath, ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }],
      '53/udp': [{ HostIp: '127.0.0.1', HostPort: '1053' }] } };
  await startSlirp(process.pid, plan);
  const socket = await readFile(pidPath + '.socket-path', 'utf8');
  assert.deepEqual(await slirpApi(socket, { execute: 'list_hostfwd' }), { entries: [] });
  await stopRootlessNetwork(pidPath, process.pid);
  await assert.rejects(lstat(pidPath), { code: 'ENOENT' });
  await assert.rejects(lstat(socket), { code: 'ENOENT' });
  const log = await readFile(process.env.SLIRP_LOG, 'utf8');
  assert.match(log, /"proto": "tcp"/);
  assert.match(log, /"proto": "udp"/);
  assert.match(log, /fd00::100\/64/);
  process.env.SLIRP_MODE = 'reject';
  await assert.rejects(startSlirp(process.pid, plan), /port unavailable/);
  await assert.rejects(lstat(pidPath), { code: 'ENOENT' });
  process.env.SLIRP_MODE = 'exit';
  await assert.rejects(startSlirp(process.pid, plan), /transport unavailable|exited before becoming ready/);
  await assert.rejects(lstat(pidPath + '.socket-path'), { code: 'ENOENT' });
  delete process.env.SLIRP_MODE;
  await assert.rejects(startSlirp(process.pid, { ...plan, ports: { '80/sctp': plan.ports['80/tcp'] } }), /publishes TCP and UDP/);
  await assert.rejects(startSlirp(process.pid, { ...plan, ports: { '80/tcp': [{ HostIp: '::', HostPort: '18080' }] } }), /requires an IPv4 HostIp/);
});

test('Rootless network hook and endpoint helpers use the slirp transport', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-slirp-hook-'));
  const pidPath = join(root, 'slirp.pid');
  const previous = { PATH: process.env.PATH, SLIRP_LOG: process.env.SLIRP_LOG, SLIRP_MODE: process.env.SLIRP_MODE };
  const helper = `#!/usr/bin/python3
import json, os, socket, sys
path = next(arg.split('=', 1)[1] for arg in sys.argv if arg.startswith('--api-socket='))
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen()
os.write(3, b'1')
os.close(3)
while True:
    client, _ = server.accept()
    with client:
        data = b''
        while True:
            chunk = client.recv(4096)
            if not chunk: break
            data += chunk
        client.sendall(json.dumps({'entries': []}).encode())
`;
  await writeFile(join(root, 'slirp4netns'), helper);
  await chmod(join(root, 'slirp4netns'), 0o700);
  await writeFile(join(root, 'nsenter'), '#!/bin/sh\nexit 0\n');
  await chmod(join(root, 'nsenter'), 0o700);
  process.env.PATH = root + ':' + previous.PATH;
  process.env.SLIRP_LOG = join(root, 'commands');
  delete process.env.SLIRP_MODE;
  t.after(async () => {
    await stopRootlessNetwork(pidPath).catch(() => undefined);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {delete process.env[key];} else {process.env[key] = value;}
    }
    await rm(root, { recursive: true, force: true });
  });
  const plan = { mode: 'bridge', rootless: true, containerId: 'rootless-network', ipAddress: '10.0.2.100',
    ipv6Address: '', ipv6Gateway: '', ports: {}, slirpPidPath: pidPath, networkName: 'bridge' };
  await configureContainerNetwork({ id: plan.containerId, pid: process.pid, bundle: root }, plan);
  await stopRootlessNetwork(pidPath, process.pid);

  const endpoint = { endpointId: 'endpoint', interfaceName: 'eth0', networkId: 'network', networkName: 'bridge',
    driver: 'bridge', rootless: true, ipAddress: '10.0.2.100', ports: {}, bridgeName: 'bridge' };
  await connectContainerEndpoint('container', process.pid, endpoint, true, true, pidPath);
  await disconnectContainerEndpoint(process.pid, endpoint, true, undefined, undefined, true, undefined, pidPath);
});
