import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { defaultEngineConfig, startEngine } from '../dist/index.js';

const run = promisify(execFile);
const enabled = process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST === '1';

function engineApi(root, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ socketPath: join(root, 'engine.sock'), method, path: '/v1.57' + path,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end(data);
  });
}

async function withEngine(action, ipv6 = false) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-rootless-test-'));
  const host = 'unix://' + join(root, 'engine.sock');
  const docker = async (...args) => (await run('docker', ['--host', host, ...args], { timeout: 30_000 })).stdout.trim();
  let engine;
  try {
    engine = await startEngine({ ...defaultEngineConfig(), host, ipv6, dataRoot: join(root, 'data') });
    const image = join(root, 'image');
    await mkdir(image);
    await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(image, 'busybox'));
    await writeFile(join(image, 'index.html'), 'rootless networking works');
    await run('tar', ['-cf', join(root, 'image.tar'), '-C', image, '.']);
    await docker('import', join(root, 'image.tar'), 'network-test:latest');
    const legacyBuild = async (...args) => (await run('docker', ['--host', host, ...args], {
      timeout: 60_000, env: { ...process.env, DOCKER_BUILDKIT: '0', COMPOSE_DOCKER_CLI_BUILD: '0' },
    })).stdout.trim();
    await action(docker, root, legacyBuild);
  } finally {
    if (engine) {await engine.close();}
    await rm(root, { recursive: true, force: true });
  }
}

test('classic builds apply ulimits to each RUN', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker, root, legacyBuild) => {
    const context = join(root, 'build-context');
    await mkdir(context);
    const command = ['/busybox', 'sh', '-c', '[ "$(ulimit -Sn)" = 1024 ] && [ "$(ulimit -Hn)" = 2048 ]'];
    await writeFile(join(context, 'Dockerfile'), 'FROM network-test\nRUN ' + JSON.stringify(command)
      + '\nRUN ' + JSON.stringify(command) + '\n');
    const output = await legacyBuild('build', '--no-cache', '--network', 'none', '--ulimit', 'nofile=1024:2048',
      '-t', 'limit-test', context);
    assert.match(output, /Successfully built/);
    const config = JSON.parse(await docker('image', 'inspect', '-f', '{{json .Config}}', 'limit-test'));
    assert.equal(config.Ulimits, undefined);
  });
});

test('rootless bridge DNS, publishing, live attachments and restart', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('network', 'create', 'first');
    await docker('network', 'create', 'second');
    await docker('run', '-d', '--name', 'server', '--network', 'first', '--network-alias', 'web',
      '-p', '127.0.0.1::8080', 'network-test', '/busybox', 'httpd', '-f', '-p', '8080', '-h', '/');
    await docker('run', '-d', '--name', 'client', '--network', 'first', 'network-test', '/busybox', 'sleep', '120');
    const hostService = createServer((_request, response) => response.end('host loopback'));
    hostService.listen(0, '127.0.0.1');
    await once(hostService, 'listening');
    try {
      await assert.rejects(docker('exec', 'client', '/busybox', 'wget', '-q', '-T', '2', '-O', '-',
        'http://10.0.2.2:' + hostService.address().port));
    } finally {await new Promise((resolve) => hostService.close(resolve));}
    const fetchPeer = (name) => docker('exec', 'client', '/busybox', 'wget', '-qO-', 'http://' + name + ':8080/index.html');
    assert.equal(await fetchPeer('web'), 'rootless networking works');
    const port = (await docker('port', 'server', '8080/tcp')).split(':').at(-1);
    const fetchPublished = async () => (await fetch('http://127.0.0.1:' + port + '/index.html')).text();
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('network', 'connect', '--alias', 'web-two', 'second', 'server');
    await docker('network', 'connect', 'second', 'client');
    assert.equal(await fetchPeer('web-two'), 'rootless networking works');
    await docker('network', 'disconnect', 'first', 'server');
    assert.equal(await fetchPeer('web-two'), 'rootless networking works');
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('restart', 'server');
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('network', 'disconnect', 'second', 'server');
    await docker('network', 'connect', '--alias', 'web', 'first', 'server');
    assert.equal(await fetchPeer('web'), 'rootless networking works');
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('run', '-d', '--name', 'isolated', '--network', 'none', 'network-test', '/busybox', 'sleep', '120');
    await docker('network', 'connect', 'first', 'isolated');
    assert.equal(await docker('exec', 'isolated', '/busybox', 'wget', '-qO-', 'http://web:8080/index.html'), 'rootless networking works');
    await docker('network', 'disconnect', 'first', 'isolated');
    await docker('rm', '-f', 'server', 'client', 'isolated');
    await docker('network', 'rm', 'first', 'second');
  });
});

test('rootless IPv6 bridge carries peer traffic', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('network', 'create', '--ipv6', '--subnet', 'fd42:1234:5678::/64', 'dual');
    await docker('run', '-d', '--name', 'server', '--network', 'dual',
      'network-test', '/busybox', 'httpd', '-f', '-p', '8080', '-h', '/');
    await docker('run', '-d', '--name', 'client', '--network', 'dual', 'network-test', '/busybox', 'sleep', '120');
    const address = await docker('inspect', '-f', '{{(index .NetworkSettings.Networks "dual").GlobalIPv6Address}}', 'server');
    assert.ok(address);
    assert.equal(await docker('exec', 'client', '/busybox', 'wget', '-qO-', 'http://[' + address + ']:8080/index.html'),
      'rootless networking works');
    await docker('rm', '-f', 'server', 'client');
    await docker('network', 'rm', 'dual');
  }, true);
});

test('rootless IPv6-only bridge carries peer traffic', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('network', 'create', '--ipv4=false', '--ipv6', '--subnet', 'fd42:1234:5679::/64', 'v6');
    await docker('run', '-d', '--name', 'server', '--network', 'v6',
      'network-test', '/busybox', 'httpd', '-f', '-p', '8080', '-h', '/');
    await docker('run', '-d', '--name', 'client', '--network', 'v6', 'network-test', '/busybox', 'sleep', '120');
    const address = await docker('inspect', '-f', '{{(index .NetworkSettings.Networks "v6").GlobalIPv6Address}}', 'server');
    assert.ok(address);
    assert.equal(await docker('exec', 'client', '/busybox', 'wget', '-qO-', 'http://[' + address + ']:8080/index.html'),
      'rootless networking works');
    await docker('rm', '-f', 'server', 'client');
    await docker('network', 'rm', 'v6');
  }, true);
});

test('rootless IPv6 host ports reach an IPv4 bridge across reconnects', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('network', 'create', 'first');
    await docker('network', 'create', 'second');
    await docker('run', '-d', '--name', 'server', '--network', 'first',
      '-p', '[::1]::8080', 'network-test', '/busybox', 'httpd', '-f', '-p', '8080', '-h', '/');
    const port = await docker('inspect', '-f', '{{(index (index .NetworkSettings.Ports "8080/tcp") 0).HostPort}}', 'server');
    const fetchPublished = async () => (await fetch('http://[::1]:' + port + '/index.html')).text();
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('network', 'connect', 'second', 'server');
    await docker('network', 'disconnect', 'first', 'server');
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('restart', 'server');
    assert.equal(await fetchPublished(), 'rootless networking works');
    await docker('rm', '-f', 'server');
    await docker('network', 'rm', 'first', 'second');
  });
});

test('rootless IPv6 UDP publishing forwards replies', {
  skip: !enabled || process.env.DOCKER_TYPESCRIPT_UDP_TEST !== '1',
}, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker, root) => {
    const source = join(root, 'echo.c');
    const image = join(root, 'udp-image');
    await mkdir(image);
    await writeFile(source, `#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>
int main(void) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(5353), .sin_addr.s_addr = INADDR_ANY };
  if (fd < 0 || bind(fd, (struct sockaddr *)&addr, sizeof(addr))) return 1;
  for (;;) {
    char data[2048];
    socklen_t len = sizeof(addr);
    ssize_t n = recvfrom(fd, data, sizeof(data), 0, (struct sockaddr *)&addr, &len);
    if (n >= 0) sendto(fd, data, n, 0, (struct sockaddr *)&addr, len);
  }
}
`);
    await run('cc', ['-static', '-O2', source, '-o', join(image, 'echo')]);
    await run('tar', ['-cf', join(root, 'udp.tar'), '-C', image, '.']);
    await docker('import', join(root, 'udp.tar'), 'udp-test:latest');
    await docker('run', '-d', '--name', 'udp', '-p', '127.0.0.1::5353/udp', '-p', '[::1]::5353/udp', 'udp-test', '/echo');
    const bindings = JSON.parse(await docker('inspect', '-f', '{{json .NetworkSettings.Ports}}', 'udp'))['5353/udp'];
    for (const [address, family] of [['127.0.0.1', 'udp4'], ['::1', 'udp6']]) {
      const port = Number(bindings.find((binding) => binding.HostIp === address).HostPort);
      const client = createSocket(family);
      const send = () => client.send('hello', port, address, () => undefined);
      const retry = setInterval(send, 250);
      try {
        const reply = once(client, 'message', { signal: AbortSignal.timeout(8_000) });
        send();
        assert.equal((await reply)[0].toString(), 'hello');
      } finally {clearInterval(retry); client.close();}
    }
    await docker('rm', '-f', 'udp');
  });
});

test('Compose starts and removes a rootless application', {
  skip: !enabled || process.env.DOCKER_TYPESCRIPT_COMPOSE_TEST !== '1',
}, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker, root) => {
    await docker('tag', 'network-test:latest', 'network-test:fixture');
    const file = join(root, 'compose.yaml');
    await writeFile(file, `services:
  web:
    image: network-test:fixture
    command: ["/busybox", "httpd", "-f", "-p", "8080", "-h", "/"]
    ports: ["127.0.0.1::8080"]
  client:
    image: network-test:fixture
    command: ["/busybox", "sleep", "120"]
`);
    const compose = (...args) => docker('compose', '-f', file, '-p', 'rootlesstest', ...args);
    try {
      await compose('up', '-d', '--no-build');
      assert.equal(await compose('exec', '-T', 'client', '/busybox', 'wget', '-qO-', 'http://web:8080/index.html'),
        'rootless networking works');
      const address = await compose('port', 'web', '8080');
      if (!/^127\.0\.0\.1:[1-9][0-9]*$/.test(address)) {
        const summary = await docker('ps', '-a', '--format', '{{json .}}');
        const inspect = await compose('ps', '-q', 'web');
        assert.fail('Unexpected published address ' + address + ' for ' + inspect + '\n' + summary);
      }
      assert.equal(await (await fetch('http://' + address + '/index.html')).text(), 'rootless networking works');
    } finally {
      await compose('down');
    }
  });
});

test('rootless detached exec retains its exit status', { skip: !enabled, timeout: 60000 }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker, root) => {
    await docker('run', '-d', '--name', 'exec-host', '--network', 'none', 'network-test', '/busybox', 'sleep', '120');
    for (const tty of [false, true]) {
      const created = await engineApi(root, 'POST', '/containers/exec-host/exec', {
        Cmd: ['/busybox', 'sh', '-c', '/busybox sleep 1; exit 7'], Tty: tty,
      });
      assert.equal(created.status, 201, created.body);
      const id = JSON.parse(created.body).Id;
      const started = await engineApi(root, 'POST', '/exec/' + id + '/start', { Detach: true, Tty: tty });
      assert.equal(started.status, 200, started.body);
      if (tty) {
        const resized = await engineApi(root, 'POST', '/exec/' + id + '/resize?h=42&w=120');
        assert.equal(resized.status, 200, resized.body);
      }
      let status;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const response = await engineApi(root, 'GET', '/exec/' + id + '/json');
        assert.equal(response.status, 200, response.body);
        status = JSON.parse(response.body);
        if (!status.Running) {break;}
        await delay(50);
      }
      assert.equal(status.Running, false);
      assert.equal(status.ExitCode, 7);
    }
    await docker('rm', '-f', 'exec-host');
  });
});

test('rootless TTY containers retain output and exit status', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('create', '-t', '--name', 'terminal', '--network', 'none',
      'network-test', '/busybox', 'sh', '-c', 'printf tty-output; exit 7');
    await docker('start', 'terminal');
    assert.equal(await docker('wait', 'terminal'), '7');
    assert.equal(await docker('logs', 'terminal'), 'tty-output');
    assert.notEqual(await docker('inspect', '-f', '{{.State.StartedAt}}', 'terminal'), '0001-01-01T00:00:00Z');
    await docker('rm', 'terminal');
    await docker('run', '-d', '--name', 'running', '--network', 'none', 'network-test', '/busybox', 'sleep', '120');
    assert.equal(await docker('exec', '-t', 'running', '/busybox', 'sh', '-c', 'printf exec-output'), 'exec-output');
    await docker('rm', '-f', 'running');
  });
});

test('container signals respect the configured stop signal and restart policy', { skip: !enabled }, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker) => {
    await docker('run', '-d', '--name', 'signals', '--network', 'none', '--restart', 'always',
      '--stop-signal', 'SIGUSR1', 'network-test', '/busybox', 'sh', '-c',
      'trap "exit 12" USR1; trap "exit 13" USR2; echo ready; while :; do /busybox sleep 1; done');
    const state = async () => JSON.parse(await docker('inspect', '-f', '{{json .}}', 'signals'));
    const waitFor = async (predicate) => {
      const deadline = Date.now() + 15_000;
      let current;
      do {
        current = await state();
        if (predicate(current)) {return current;}
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.fail('Unexpected container state: ' + JSON.stringify(current.State));
    };
    const waitForReady = async (starts) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await docker('logs', 'signals')).split('ready').length > starts) {return;}
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail('Container did not become ready');
    };
    await waitForReady(1);
    await docker('kill', '--signal', 'SIGRTMIN+3', 'signals');
    await docker('kill', '--signal', 'SIGUSR2', 'signals');
    await waitFor((current) => current.RestartCount === 1 && current.State.Running);
    await waitForReady(2);
    await docker('kill', '--signal', 'SIGUSR1', 'signals');
    await waitFor((current) => !current.State.Running && !current.State.Restarting);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopped = await state();
    assert.equal(stopped.RestartCount, 1);
    assert.equal(stopped.State.Running, false);
    await docker('start', 'signals');
    assert.equal((await state()).RestartCount, 0);
    await docker('kill', 'signals');
    await waitFor((current) => !current.State.Running && !current.State.Restarting);
    await docker('rm', 'signals');
  });
});

test('Compose builds a local image with the TypeScript builder', {
  skip: !enabled || process.env.DOCKER_TYPESCRIPT_COMPOSE_TEST !== '1',
}, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  await withEngine(async (docker, root, legacyBuild) => {
    await docker('tag', 'network-test:latest', 'network-test:fixture');
    const context = join(root, 'context');
    await mkdir(context);
    await writeFile(join(context, 'Dockerfile'), 'FROM network-test:fixture\nRUN ["/busybox","echo","built"]\nCOPY message /message\n');
    await writeFile(join(context, 'message'), 'built message\n');
    const file = join(root, 'compose.yaml');
    await writeFile(file, `services:
  web:
    image: rootless-build:fixture
    build: ./context
    command: ["/busybox", "cat", "/message"]
`);
    const args = ['compose', '-f', file, '-p', 'rootlessbuild'];
    try {
      await legacyBuild(...args, 'build');
      await docker(...args, 'up', '--no-build', '--abort-on-container-exit');
      assert.match(await docker(...args, 'logs', '--no-color'), /built message/);
    } finally {
      await docker(...args, 'down');
    }
  });
});
