import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isKillSignal, normalizeLinuxHostConfig, normalizeSignal, RuncRuntime } from '../dist/containers/runtime.js';
import { consoleBridgePaths, stopConsoleBridge } from '../dist/containers/console-bridge.js';
import { initialContainerState } from '../dist/containers/types.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

function container(root, id, state = {}) {
  return { id, name: id, createdAt: new Date().toISOString(), imageReference: 'fixture:latest', imageId: 'image',
    imageConfig: {}, bundlePath: join(root, id, 'bundle'), rootfsPath: join(root, id, 'rootfs'),
    stdoutPath: join(root, id, 'stdout'), stderrPath: join(root, id, 'stderr'), runtimeLogPath: join(root, id, 'runtime'),
    pidPath: join(root, id, 'pid'), path: '/bin/sh', args: [], config: {},
    hostConfig: { LogConfig: { Type: 'example:latest', Config: {} } }, networkingConfig: {},
    network: { mode: 'host', ports: {} }, mounts: [], links: [], state: { ...initialContainerState(), ...state } };
}

async function fixture(t, values = []) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-runtime-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = new Map(values.map((value) => [value.id, value]));
  const store = {
    dataRoot: root,
    async list() {return [...records.values()];},
    async get(id) {return records.get(id);},
    async save(value) {records.set(value.id, value);},
    async update(id, update) {
      const value = update(records.get(id));
      records.set(id, value);
      return value;
    },
  };
  return { root, records, store, runtime: new RuncRuntime(store, { cdiSpecDirs: [] }) };
}

test('Linux host configuration applies null defaults and removes a null umask', () => {
  const config = normalizeLinuxHostConfig({ ShmSize: null, OomScoreAdj: null, Umask: null, CgroupParent: null,
    MemorySwappiness: null, NanoCpus: null, CpuPeriod: null, CpuQuota: null, IpcMode: null });
  assert.equal(config.ShmSize, 64 * 1024 * 1024);
  assert.equal(config.OomScoreAdj, 0);
  assert.equal(Object.hasOwn(config, 'Umask'), false);
  assert.equal(config.CgroupParent, '');
  assert.equal(config.NanoCpus, 0);
  assert.equal(config.IpcMode, 'private');
});

test('Runtime bundle creation applies terminal defaults and removes environment variables by name', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'terminal-defaults');
  item.config = { Tty: true, Env: ['', 'DROP', 'KEEP=container'] };
  item.imageConfig = { config: { Env: ['DROP=image', 'KEEP=image'] } };
  item.hostConfig = { LogConfig: { Type: 'none', Config: {} }, ConsoleSize: null };
  await mkdir(item.rootfsPath, { recursive: true });
  await runtime.createBundle(item);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.deepEqual(spec.process.consoleSize, { height: 24, width: 80 });
  assert.deepEqual(spec.process.env.filter((entry) => entry.startsWith('DROP=') || entry.startsWith('KEEP=')), ['KEEP=container']);

  item.hostConfig.ConsoleSize = [24, 80, 1];
  await assert.rejects(runtime.createBundle(item), { statusCode: 400 });
});

test('Runtime bundle resolves image users and validates block-device resource fields', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'resource-validation');
  await mkdir(join(item.rootfsPath, 'etc'), { recursive: true });
  await writeFile(join(item.rootfsPath, 'etc', 'passwd'), 'app:x:1000:1001::/:/bin/sh\n');
  await writeFile(join(item.rootfsPath, 'etc', 'group'), 'users:x:1001:\nextra:x:1002:app\n');
  item.config = { User: 'app:users' };
  item.hostConfig = { LogConfig: { Type: 'none', Config: {} }, GroupAdd: ['extra'] };
  await runtime.createBundle(item);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.deepEqual(spec.process.user, { uid: 1000, gid: 1001, additionalGids: [1001, 1002] });

  for (const [hostConfig, expected] of [
    [{ GroupAdd: 'extra' }, /GroupAdd must be an array/],
    [{ GroupAdd: ['unknown'] }, /unable to find group unknown: no matching entries in group file/],
    [{ BlkioWeightDevice: 'invalid' }, /BlkioWeightDevice must be an array/],
    [{ BlkioWeightDevice: [{ Path: 'relative', Weight: 100 }] }, /absolute block device path/],
    [{ BlkioWeightDevice: [{ Path: '/missing-device', Weight: 100 }] }, /does not exist/],
    [{ BlkioWeightDevice: [{ Path: '/dev/null', Weight: 100 }] }, /must identify a block device/],
    [{ BlkioDeviceReadBps: [{ Path: '/missing-device', Rate: 1 }] }, /does not exist/],
    [{ BlkioDeviceReadBps: [{ Path: '/dev/null', Rate: -1 }] }, /non-negative safe integer/],
  ]) {
    item.hostConfig = { LogConfig: { Type: 'none', Config: {} }, ...hostConfig };
    await assert.rejects(runtime.createBundle(item), expected);
  }
  item.config = { User: 'invalid-name' };
  item.hostConfig = { LogConfig: { Type: 'none', Config: {} } };
  await assert.rejects(runtime.createBundle(item), /unable to find user invalid-name: no matching entries in passwd file/);
});

test('Runtime bundle validates sysctls, device rules, namespace modes and ulimits', async (t) => {
  const { root, runtime } = await fixture(t);
  t.mock.method(process, 'getuid', () => 0);
  const item = container(root, 'runtime-config-validation');
  const cases = [
    [{ Annotations: [] }, /Annotations must be an object/],
    [{ Sysctls: [] }, /Sysctls must be an object/],
    [{ Sysctls: { 'bad key': 'value' } }, /Invalid sysctl name/],
    [{ Sysctls: { 'kernel.sem': 'bad\0value' } }, /without NUL bytes/],
    [{ Sysctls: { 'user.unsupported': 'value' } }, /not supported/],
    [{ Sysctls: { 'net.ipv4.ip_forward': '1' } }, /Network sysctls require/],
    [{ Sysctls: { 'kernel.sem': '1 2 3 4' }, IpcMode: 'host' }, /IPC sysctls require/],
    [{ DeviceCgroupRules: 'c 1:3 r' }, /DeviceCgroupRules must be an array/],
    [{ DeviceCgroupRules: [1] }, /must be a string/],
    [{ DeviceCgroupRules: ['q 8:0 rw'] }, /Invalid device cgroup rule/],
    [{ DeviceCgroupRules: ['c 8:0 rr'] }, /Invalid device cgroup rule/],
    [{ DeviceCgroupRules: ['c 999999999999999999999:0 r'] }, /must be safe integers/],
    [{ DeviceRequests: {} }, /DeviceRequests must be an array/],
    [{ Ulimits: {} }, /Ulimits must be an array/],
    [{ Ulimits: [{}] }, /must have a Name/],
    [{ Ulimits: [{ Name: 'UNSUPPORTED', Soft: 0, Hard: 1 }] }, /Unsupported ulimit/],
    [{ Ulimits: [{ Name: 'NOFILE', Soft: 1.5, Hard: 2 }] }, /must be integers/],
    [{ Ulimits: [{ Name: 'NOFILE', Soft: 2, Hard: 1 }] }, /must not exceed/],
    [{ PidMode: 'invalid' }, /PidMode must be/],
    [{ IpcMode: 'invalid' }, /IpcMode must be/],
    [{ UTSMode: 'invalid' }, /UTSMode must be/],
    [{ CgroupnsMode: 'invalid' }, /CgroupnsMode must be/],
  ];
  for (const [hostConfig, expected] of cases) {
    item.hostConfig = { LogConfig: { Type: 'none', Config: {} }, ...hostConfig };
    await assert.rejects(runtime.createBundle(item), expected);
  }

  item.hostConfig = {
    LogConfig: { Type: 'none', Config: {} },
    DeviceCgroupRules: ['c *:* rm'],
    Ulimits: [{ Name: 'NOFILE', Soft: -1, Hard: -1 }],
    CapAdd: ['net_admin'],
    CapDrop: ['setuid'],
  };
  await runtime.createBundle(item);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.ok(spec.linux.resources.devices.some((rule) => rule.allow && rule.type === 'c' && rule.access === 'rm'));
  const nofile = spec.process.rlimits.find((limit) => limit.type === 'RLIMIT_NOFILE');
  assert.equal(nofile.soft, 18446744073709551615);
  assert.equal(nofile.hard, 18446744073709551615);
  assert.ok(spec.process.capabilities.bounding.includes('CAP_NET_ADMIN'));
  assert.equal(spec.process.capabilities.bounding.includes('CAP_SETUID'), false);
});

test('Runtime bundle writes user-namespace mappings for an unprivileged daemon', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'unprivileged-bundle');
  item.hostConfig = { LogConfig: { Type: 'none', Config: {} }, Sysctls: { 'net.ipv4.ip_forward': '1' } };
  item.network = { mode: 'bridge', ports: {}, rootless: true };
  await mkdir(item.rootfsPath, { recursive: true });
  const originalGetuid = process.getuid;
  const originalGetgid = process.getgid;
  process.getuid = () => 1000;
  process.getgid = () => 1001;
  try {
    await runtime.createBundle(item);
  } finally {
    process.getuid = originalGetuid;
    process.getgid = originalGetgid;
  }
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.deepEqual(spec.linux.uidMappings, [{ containerID: 0, hostID: 1000, size: 1 }]);
  assert.deepEqual(spec.linux.gidMappings, [{ containerID: 0, hostID: 1001, size: 1 }]);
  assert.deepEqual(spec.linux.sysctl, { 'net.ipv4.ip_forward': '1' });
});

test('Runtime signals normalize aliases, numbers and real-time offsets', () => {
  assert.equal(normalizeSignal('sigterm'), 'SIGTERM');
  assert.equal(normalizeSignal('cld'), 'SIGCHLD');
  assert.equal(normalizeSignal('iot'), 'SIGABRT');
  assert.equal(normalizeSignal('poll'), 'SIGIO');
  assert.equal(normalizeSignal('9'), '9');
  assert.equal(normalizeSignal('RTMIN+2'), '36');
  assert.equal(normalizeSignal('RTMAX-2'), '62');
  assert.equal(isKillSignal('KILL'), true);
  assert.equal(isKillSignal('SIGTERM'), false);
  for (const signal of ['RTMIN-1', 'RTMAX+1', 'RTMIN+0', 'RTMAX-0', '999', 'SIG_NOT_REAL', 'NOTAREALSIGNAL']) {
    assert.throws(() => normalizeSignal(signal), { statusCode: 400 }, signal);
  }
});

test('Runtime state refresh ignores invalid OCI state and verifies rootless namespace identity', async (t) => {
  const { root, store } = await fixture(t);
  const item = container(root, 'invalid-runtime-state');
  await store.save(item);
  const binary = join(root, 'state-runc');
  await writeFile(binary, '#!/bin/sh\necho "{}"\n');
  await chmod(binary, 0o755);
  const refresh = new RuncRuntime(store, { binary, runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  assert.equal(await refresh.refreshState(item.id), item);
  await writeFile(binary, '#!/bin/sh\nprintf %s \'{"status":"unknown"}\'\n');
  assert.equal(await refresh.refreshState(item.id), item);
  refresh.rootlessNamespaces.ensure = async () => ({ pid: 41 });
  await assert.rejects(refresh.ensureRootlessTransport({ pid: 40 }, true), /namespace has changed/);
  refresh.rootlessNamespaces.ensure = async () => ({ pid: 40 });
  await refresh.ensureRootlessTransport({ pid: 40 }, false);
  let shutdowns = 0;
  refresh.rootlessNamespaces.shutdown = async () => {shutdowns += 1;};
  await refresh.shutdownRootlessNamespace();
  assert.equal(shutdowns, 1);
});

test('Runtime updates preserve explicit zero and empty resource values', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'empty-resource-values', { running: true, status: 'running' });
  await mkdir(item.bundlePath, { recursive: true });
  const configPath = join(item.bundlePath, 'config.json');
  await writeFile(configPath, JSON.stringify({ linux: {} }));
  const hostConfig = {
    Memory: 0, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: 0,
    KernelMemory: 0, KernelMemoryTCP: 0, OomKillDisable: false,
    CpuShares: 0, CpuPeriod: 0, CpuQuota: 0, CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0,
    CpuBurst: 0, CpuIdle: 0, CpusetCpus: '', CpusetMems: '',
    BlkioWeight: 0, BlkioLeafWeight: 0, BlkioWeightDevice: [],
    BlkioDeviceReadBps: [], BlkioDeviceWriteBps: [], BlkioDeviceReadIOps: [], BlkioDeviceWriteIOps: [], PidsLimit: 0,
  };
  const resources = [];
  runtime.runRunc = async (args) => {resources.push(JSON.parse(await readFile(args[3], 'utf8')));};
  await runtime.updateResources(item, hostConfig, Object.keys(hostConfig));
  assert.deepEqual(resources, [{
    memory: { limit: 0, reservation: 0, swap: 0, swappiness: 0, kernel: 0, kernelTCP: 0, disableOOMKiller: false },
    cpu: { shares: 0, period: 0, quota: 0, realtimePeriod: 0, realtimeRuntime: 0, burst: 0, idle: 0, cpus: '', mems: '' },
    blockIO: { weight: 0, leafWeight: 0, weightDevice: [], throttleReadBpsDevice: [], throttleWriteBpsDevice: [],
      throttleReadIOPSDevice: [], throttleWriteIOPSDevice: [] },
    pids: { limit: 0 },
  }]);
});

test('Runtime plugin log wrappers expose availability and preserve plugin configuration', async (t) => {
  const item = container('/tmp', 'plugin');
  const { runtime } = await fixture(t, [item]);
  assert.equal(await runtime.canReadPluginLogs(item), false);
  assert.throws(() => runtime.readPluginLogs(item, { tail: -1, follow: false }), { statusCode: 501 });

  const calls = [];
  runtime.setLogPluginClient({
    canonicalName: () => 'example:latest',
    socketPathForCapability: () => '/tmp/plugin.sock',
    loggingDirectoryForCapability: () => '/tmp/plugin-logs',
    async callForCapability(...args) {calls.push(args); return { Cap: { ReadLogs: true } };},
  });
  assert.equal(await runtime.canReadPluginLogs(item), true);
  const stream = runtime.readPluginLogs(item, { tail: Number.NaN, follow: false });
  assert.equal(typeof stream[Symbol.asyncIterator], 'function');
  assert.deepEqual(calls.map(([, capability, method]) => [capability, method]), [
    ['logdriver', 'LogDriver.Capabilities'],
  ]);
});

test('Runtime reconciles unsupervised containers and cancels pending restarts', async (t) => {
  const running = container('/tmp', 'running', { running: true, status: 'running' });
  const restarting = container('/tmp', 'restarting', { restarting: true, status: 'restarting', exitCode: 1 });
  const { runtime } = await fixture(t, [running, restarting]);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const refreshed = [];
  runtime.refreshState = async (id) => {refreshed.push(id); throw new Error('state unavailable');};
  let restart;
  runtime.restartAfterDelay = async (id, delay, exitCode, controller) => {restart = { id, delay, exitCode, controller };};

  await runtime.reconcileUnsupervised();
  assert.deepEqual(refreshed, ['running']);
  assert.equal(errors.length, 1);
  assert.deepEqual([restart.id, restart.delay, restart.exitCode], ['restarting', 0, 1]);
  assert.equal(runtime.isStarting('missing'), false);
  await runtime.whenStartSettles('missing');
  runtime.cancelPendingRestarts();
  assert.equal(restart.controller.signal.aborted, true);
  runtime.shuttingDown = true;
  await runtime.reconcileUnsupervised();
  assert.deepEqual(refreshed, ['running']);
});

test('Runtime waits for a start operation, rejects duplicate starts, and observes failed starts', async (t) => {
  const item = container('/tmp', 'starting');
  const { runtime } = await fixture(t, [item]);
  let resolveStart;
  runtime.startContainer = () => new Promise((resolve) => {resolveStart = resolve;});
  const starting = runtime.start(item);
  await Promise.resolve();
  assert.equal(runtime.isStarting(item.id), true);
  await assert.rejects(runtime.start(item), { statusCode: 304 });
  const settled = runtime.whenStartSettles(item.id);
  resolveStart(item);
  assert.equal(await starting, item);
  await settled;
  assert.equal(runtime.isStarting(item.id), false);

  runtime.starting.set('failed', Promise.reject(new Error('start failed')));
  await runtime.whenStartSettles('failed');
});

test('Runtime skips cancelled automatic starts and detects changed rootless namespaces', async (t) => {
  const item = container('/tmp', 'cancelled');
  const { runtime, records } = await fixture(t, [item]);
  runtime.stopRequested.add(item.id);
  assert.equal(await runtime.start(item, true), item);
  assert.equal(runtime.isStarting(item.id), false);

  runtime.rootlessNamespaces.ensure = async () => ({ pid: 44 });
  await assert.rejects(runtime.ensureRootlessTransport({ pid: 55 }, false), /namespace has changed/);
  assert.equal(records.get(item.id), item);
});

test('Runtime updates network plans with defaults and saved namespace paths', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'plan');
  await mkdir(item.bundlePath, { recursive: true });
  const planPath = join(item.bundlePath, 'network-plan.json');
  const network = { mode: 'bridge', networkId: 'network-id', rootless: true };

  await runtime.updateNetworkPlan(item, network);
  let plan = JSON.parse(await readFile(planPath, 'utf8'));
  assert.equal(plan.containerId, item.id);
  assert.equal(plan.slirpPidPath, join(root, item.id, 'slirp.pid'));

  await writeFile(planPath, JSON.stringify({ slirpPidPath: '/run/slirp.pid', dnsStatePath: '/run/dns.json', dnsPidPath: '/run/dns.pid' }));
  await runtime.updateNetworkPlan(item, network);
  plan = JSON.parse(await readFile(planPath, 'utf8'));
  assert.equal(plan.slirpPidPath, '/run/slirp.pid');
  assert.equal(plan.dnsStatePath, '/run/dns.json');
  assert.equal(plan.dnsPidPath, '/run/dns.pid');

  await writeFile(planPath, '{');
  await assert.rejects(runtime.updateNetworkPlan(item, network), SyntaxError);
});

test('Runtime starts a child, records its PID, and reports OCI command failures', async (t) => {
  const { root, records, store } = await fixture(t);
  const item = container(root, 'runtime-start');
  item.hostConfig = { LogConfig: { Type: 'json-file', Config: {} } };
  await mkdir(join(root, 'logs'), { recursive: true });
  item.stdoutPath = join(root, 'logs', 'stdout');
  item.stderrPath = join(root, 'logs', 'stderr');
  item.runtimeLogPath = join(root, 'logs', 'runtime');
  item.pidPath = join(root, 'logs', 'pid');
  records.set(item.id, item);

  const binary = join(root, 'fake-runc');
  await writeFile(binary, [
    '#!/bin/sh',
    'pid_file=',
    'should_fail=0',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    --pid-file) shift; pid_file="$1" ;;',
    '    fixture-failure) should_fail=1 ;;',
    '  esac',
    '  shift',
    'done',
    '[ "$should_fail" -eq 0 ] || exit 23',
    'if [ -n "$pid_file" ]; then printf "%s\\n" "$$" > "$pid_file"; sleep 0.3; fi',
  ].join('\n') + '\n');
  await chmod(binary, 0o755);

  const starts = [];
  const runtime = new RuncRuntime(store, { binary, runtimeRoot: join(root, 'runc') }, undefined,
    async (id) => starts.push(id));
  runtime.portProxies.start = async () => {};
  runtime.portProxies.stop = async () => {};
  const started = await runtime.start(item);
  assert.equal(started.state.running, true);
  assert.ok(started.state.pid > 0);
  assert.deepEqual(starts, [item.id]);

  const child = runtime.children.get(item.id);
  assert.ok(child);
  const keepAlive = setInterval(() => {}, 1000);
  try {await child.handled;}
  finally {clearInterval(keepAlive);}
  assert.equal((await store.get(item.id)).state.status, 'exited');
  assert.equal((await store.get(item.id)).state.exitCode, 0);
  await assert.rejects(runtime.runRunc(['fixture-failure']), /exit code 23/);

  const missing = new RuncRuntime(store, { binary: join(root, 'missing-runc'), runtimeRoot: join(root, 'missing-root') });
  await assert.rejects(missing.runRunc(['state', item.id]), /Could not execute OCI runtime/);
});

test('Runtime launch setup failures stop port proxies and close the log writer', async (t) => {
  const { root, store } = await fixture(t);
  const item = container(root, 'proxy-start-failure');
  item.hostConfig = { LogConfig: { Type: 'json-file', Config: {} } };
  await mkdir(item.bundlePath, { recursive: true });
  await mkdir(join(root, item.id), { recursive: true });
  const runtime = new RuncRuntime(store, { runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  const calls = [];
  runtime.deleteRuntimeState = async () => {};
  runtime.portProxies.start = async () => {calls.push('start'); throw new Error('proxy start failed');};
  runtime.portProxies.stop = async () => {calls.push('stop');};

  await assert.rejects(runtime.start(item), /proxy start failed/);
  assert.deepEqual(calls, ['start', 'stop']);
  assert.equal(runtime.isStarting(item.id), false);
});

test('Runtime releases resources when its child process cannot start', async (t) => {
  const { root, store } = await fixture(t);
  const item = container(root, 'runtime-spawn-failure');
  item.hostConfig = { LogConfig: { Type: 'json-file', Config: {} } };
  await mkdir(item.bundlePath, { recursive: true });
  await mkdir(join(root, item.id), { recursive: true });
  const runtime = new RuncRuntime(store, { binary: join(root, 'missing-runc'), runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  let stopped = 0;
  runtime.deleteRuntimeState = async () => {};
  runtime.portProxies.start = async () => {};
  runtime.portProxies.stop = async () => {stopped += 1;};

  await assert.rejects(runtime.start(item), /Could not execute OCI runtime/);
  assert.equal(stopped, 1);
  assert.equal(runtime.isStarting(item.id), false);
});

test('Runtime launch reports structured failures when runc exits before writing a PID', async (t) => {
  const { root, store } = await fixture(t);
  const item = container(root, 'runtime-log-failure');
  item.hostConfig = { LogConfig: { Type: 'json-file', Config: {} } };
  await mkdir(join(root, item.id), { recursive: true });
  const binary = join(root, 'failing-runc');
  await writeFile(binary, [
    '#!/bin/sh',
    'log_path=',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in --log) shift; log_path="$1" ;; esac',
    '  shift',
    'done',
    'printf "%s\\n" "not-json" "{\\"level\\":\\"error\\",\\"msg\\":\\"runc setup failed\\"}" > "$log_path"',
    'exit 23',
  ].join('\n') + '\n');
  await chmod(binary, 0o755);
  const runtime = new RuncRuntime(store, { binary, runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  const calls = [];
  runtime.deleteRuntimeState = async () => {};
  runtime.portProxies.start = async () => {calls.push('start');};
  runtime.portProxies.stop = async () => {calls.push('stop');};

  await assert.rejects(runtime.start(item), /runc setup failed/);
  await runtime.whenStartSettles(item.id);
  assert.equal(calls[0], 'start');
  assert.ok(calls.includes('stop'));
  assert.equal(runtime.children.has(item.id), false);
});

test('Runtime reports a launch timeout when no PID is published', async (t) => {
  const { root, runtime } = await fixture(t);
  let now = 0;
  t.mock.method(Date, 'now', () => {now += 11_000; return now;});
  await assert.rejects(runtime.waitForPid(join(root, 'missing-pid'), new Promise(() => {})), /did not report a process ID/);
});

test('Runtime stop handles restarting containers and failed stop signals', async (t) => {
  const { root, store, records, runtime } = await fixture(t);
  const stopped = container(root, 'already-stopped');
  assert.equal(await runtime.stop(stopped), stopped);

  const restarting = container(root, 'restarting', { restarting: true, status: 'restarting' });
  records.set(restarting.id, restarting);
  const cancelled = await runtime.stop(restarting);
  assert.equal(cancelled.state.restarting, false);
  assert.equal(cancelled.state.manuallyStopped, true);

  const running = container(root, 'failed-signal', { running: true, status: 'running' });
  records.set(running.id, running);
  runtime.children.set(running.id, { exited: Promise.resolve({ code: 0, signal: null }), handled: Promise.resolve() });
  runtime.runRunc = async () => {throw new Error('runc could not signal the process');};
  runtime.refreshState = async () => ({ ...running, state: { ...running.state, running: false, status: 'exited' } });
  const exited = await runtime.stop(running, 'SIGTERM', 0);
  assert.equal(exited.state.status, 'exited');
  assert.equal((await store.get(running.id)).state.manuallyStopped, true);

  const slowExit = container(root, 'slow-exit', { running: true, paused: true, status: 'paused' });
  records.set(slowExit.id, slowExit);
  runtime.children.set(slowExit.id, { exited: new Promise(() => {}), handled: Promise.resolve() });
  const signals = [];
  runtime.runRunc = async (args) => {signals.push(args.at(-1)); return '';};
  runtime.resumeAfterSignal = async () => {signals.push('resume');};
  runtime.refreshState = async () => ({ ...slowExit, state: { ...slowExit.state, running: false, paused: false, status: 'exited' } });
  await runtime.stop(slowExit, 'SIGTERM', 0);
  assert.deepEqual(signals, ['SIGTERM', 'resume', 'SIGKILL', 'resume']);
});

test('Runtime reconciles pending exits and protects lifecycle operations during startup', async (t) => {
  const original = container('/tmp', 'pending-runtime', { status: 'created' });
  const latest = { ...original, state: { ...original.state, error: 'refreshed' } };
  const { runtime, records } = await fixture(t, [original]);
  runtime.exits.set(original.id, Promise.resolve());
  records.set(original.id, latest);
  const starts = [];
  runtime.startContainer = async (...args) => {starts.push(args); return args[0];};
  assert.equal(await runtime.start(original), latest);
  assert.deepEqual(starts, [[latest, false]]);

  runtime.starting.set(original.id, Promise.resolve());
  assert.equal(await runtime.stop(original), latest);
  runtime.starting.delete(original.id);
  assert.equal(runtime.stopRequested.has(original.id), true);

  runtime.starting.set(original.id, Promise.resolve());
  await assert.rejects(runtime.remove(original), { statusCode: 409 });
  runtime.starting.delete(original.id);
  runtime.exits.set(original.id, Promise.resolve());
  await assert.rejects(runtime.signal(original, 'SIGTERM'), { statusCode: 409 });
  await runtime.waitAfterKill(original.id);
  assert.equal(await runtime.refreshState(original.id), latest);

  await assert.rejects(runtime.pause(latest), { statusCode: 409 });
  await assert.rejects(runtime.resume(latest), { statusCode: 500, message: 'Container ' + latest.id + ' is not paused' });
});

test('Runtime applies restart policies once and clears delayed restart state', async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const always = container('/tmp', 'restart-always', {
    running: true, status: 'running', startedAt: new Date(Date.now() - 11_000).toISOString(),
  });
  always.hostConfig = { RestartPolicy: { Name: 'always' } };
  const manual = container('/tmp', 'restart-manual', { running: true, status: 'running', manuallyStopped: true });
  manual.hostConfig = { RestartPolicy: { Name: 'unless-stopped' } };
  const { runtime, records } = await fixture(t, [always, manual]);
  runtime.portProxies.stop = async () => {};
  runtime.restartTimeouts.set(always.id, 5000);
  runtime.cancelPendingRestarts();
  const first = runtime.onExit(always.id, 0, null);
  assert.equal(runtime.onExit(always.id, 0, null), first);
  await first;
  assert.equal(records.get(always.id).state.restarting, true);
  assert.equal(runtime.restartTimeouts.has(always.id), false);

  await runtime.onExit(manual.id, 2, null);
  assert.equal(records.get(manual.id).state.restarting, false);
  assert.equal(records.get(manual.id).state.exitCode, 2);

  const controller = new AbortController();
  runtime.restartDelays.set(manual.id, controller);
  runtime.stopRequested.add(manual.id);
  await runtime.restartAfterDelay(manual.id, 0, 2, controller);
  assert.equal(runtime.restartDelays.has(manual.id), false);

  runtime.stopRequested.delete(manual.id);
  await runtime.restartAfterDelay(manual.id, 0, 2, new AbortController());
  assert.equal(records.get(manual.id).state.restarting, false);

  records.set(always.id, { ...records.get(always.id), state: { ...records.get(always.id).state, restarting: true } });
  runtime.start = async () => {throw new Error('restart launch failed');};
  const retry = new AbortController();
  runtime.restartDelays.set(always.id, retry);
  await runtime.restartAfterDelay(always.id, 0, 7, retry);
  assert.equal(records.get(always.id).state.status, 'exited');
  assert.match(records.get(always.id).state.error, /restart launch failed/);
  assert.equal(runtime.restartDelays.has(always.id), false);

  runtime.runRunc = async () => {throw new Error('resume unavailable');};
  await runtime.resumeAfterSignal(always);
});

test('Runtime leaves legacy link variables out when the container is off the bridge', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'host-network-links');
  item.links = [{ targetId: 'target', alias: 'web' }];
  await mkdir(item.rootfsPath, { recursive: true });
  const previous = process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS;
  process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS = '1';
  try {
    await runtime.createBundle(item);
  } finally {
    if (previous === undefined) {delete process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS;}
    else {process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS = previous;}
  }
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.equal(spec.process.env.some((entry) => entry.startsWith('WEB_')), false);
});

test('Runtime removal stops running containers and reports restart reconciliation failures', async (t) => {
  const { root, runtime, records } = await fixture(t);
  const running = container(root, 'remove-running', { running: true, status: 'running' });
  records.set(running.id, running);
  const stops = [];
  runtime.stop = async (...args) => {stops.push(args); return running;};
  runtime.deleteRuntimeState = async () => {};
  await runtime.remove(running);
  assert.deepEqual(stops, [[running, 'SIGKILL', 0]]);
  assert.equal(runtime.stopRequested.has(running.id), false);

  const restarting = container(root, 'restart-log', { running: true, status: 'running' });
  restarting.hostConfig = { RestartPolicy: { Name: 'always' } };
  await runtime.containers.save(restarting);
  const logged = [];
  t.mock.method(console, 'error', (...args) => {logged.push(args);});
  runtime.restartAfterDelay = async () => {throw new Error('restart reconciliation failed');};
  runtime.portProxies.stop = async () => {};
  await runtime.onExit(restarting.id, 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(logged[0][0], /restart reconciliation failed/);
});

test('Runtime establishes a rootless namespace before starting a container', async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const { root, records, store } = await fixture(t);
  const item = container(root, 'rootless-start');
  item.hostConfig = { LogConfig: { Type: 'json-file', Config: {} } };
  item.network = { mode: 'none', namespacePath: '', networkId: 'none' };
  const logs = join(root, 'logs');
  await mkdir(logs, { recursive: true });
  item.stdoutPath = join(logs, 'stdout');
  item.stderrPath = join(logs, 'stderr');
  item.runtimeLogPath = join(logs, 'runtime');
  item.pidPath = join(logs, 'pid');
  records.set(item.id, item);

  const binary = join(root, 'rootless-runc');
  await writeFile(binary, [
    '#!/bin/sh',
    'pid_file=',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in --pid-file) shift; pid_file="$1" ;; esac',
    '  shift',
    'done',
    'if [ -n "$pid_file" ]; then printf "%s\\n" "$$" > "$pid_file"; sleep 0.2; fi',
  ].join('\n') + '\n');
  await chmod(binary, 0o755);
  t.mock.method(process, 'getuid', () => 1000);
  t.mock.method(process, 'getgid', () => 1000);
  const runtime = new RuncRuntime(store, { binary, runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  const namespaces = [];
  runtime.rootlessNamespaces.ensure = async (...args) => {namespaces.push(args); return { pid: 44 };};
  runtime.portProxies.start = async () => {};
  runtime.portProxies.stop = async () => {};

  const started = await runtime.start(item);
  assert.equal(started.network.rootlessNamespace.pid, 44);
  assert.deepEqual(namespaces, [[false, false]]);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.equal(spec.linux.uidMappings, undefined);
  assert.equal(spec.linux.gidMappings, undefined);
  assert.ok(spec.linux.namespaces.some((namespace) => namespace.type === 'user'
    && namespace.path === '/proc/44/ns/user'));
  // Without a user namespace of its own, the daemon can only reach the container from a hook inside of it.
  assert.deepEqual(spec.hooks.createContainer.map((hook) => [hook.path, hook.args.at(-1)]), [['/bin/sh', join(logs, 'network-request')]]);
  assert.ok(!JSON.stringify(spec.hooks.createRuntime ?? []).includes('network-hook'));
  await runtime.children.get(item.id).handled;
});

test('Runtime writes rootful sysctls without user namespace mappings', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'rootful-sysctls');
  item.hostConfig = { Sysctls: { 'kernel.sem': '1 2 3 4' } };
  t.mock.method(process, 'getuid', () => 0);
  t.mock.method(process, 'getgid', () => 0);

  await runtime.createBundle(item);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.deepEqual(spec.linux.sysctl, { 'kernel.sem': '1 2 3 4' });
  assert.equal(spec.linux.uidMappings, undefined);
  assert.equal(spec.linux.gidMappings, undefined);
});

test('Runtime stops a pending restart and marks the container manually stopped', async (t) => {
  const item = container('/tmp', 'restart-stop', { restarting: true, status: 'restarting', exitCode: 2 });
  const { runtime, records } = await fixture(t, [item]);
  const controller = new AbortController();
  runtime.restartDelays.set(item.id, controller);

  const stopped = await runtime.stop(item);
  assert.equal(controller.signal.aborted, true);
  assert.equal(stopped.state.status, 'exited');
  assert.equal(stopped.state.running, false);
  assert.equal(stopped.state.restarting, false);
  assert.equal(stopped.state.manuallyStopped, true);
  assert.equal(records.get(item.id), stopped);
});

test('Runtime signals restarting containers and clears restart cancellation after a failed signal', async (t) => {
  const restarting = container('/tmp', 'restart-signal', { restarting: true, status: 'restarting' });
  restarting.config = { StopSignal: 'SIGTERM' };
  const { runtime } = await fixture(t, [restarting]);
  let stopped;
  runtime.stop = async (...args) => {stopped = args; return restarting;};
  await runtime.signal(restarting, 'SIGTERM');
  assert.deepEqual(stopped, [restarting, 'SIGTERM', 0]);
  assert.equal(runtime.stopRequested.has(restarting.id), true);

  const running = container('/tmp', 'signal-failure', { running: true, status: 'running' });
  running.config = { StopSignal: 'SIGTERM' };
  const second = await fixture(t, [running]);
  second.runtime.runRunc = async () => {throw new Error('signal failed');};
  await assert.rejects(second.runtime.signal(running, 'SIGTERM'), /signal failed/);
  assert.equal(second.runtime.stopRequested.has(running.id), false);
});

test('Runtime waits for a tracked child and ignores stale state observations', async (t) => {
  const item = container('/tmp', 'tracked-child', { running: true, status: 'running', pid: 17 });
  const { runtime, records } = await fixture(t, [item]);
  runtime.children.set(item.id, { handled: Promise.resolve() });
  await runtime.waitAfterKill(item.id);

  const observed = { ...item, state: { ...item.state } };
  const current = { ...item, state: { ...item.state, pid: 18 } };
  records.set(item.id, current);
  const result = await runtime.updateObservedState(observed, (state) => ({ ...state, status: 'paused' }));
  assert.equal(result.state.pid, 18);
  assert.equal(result.state.status, 'running');
});

test('Runtime resizes a running TTY through its control socket', async (t) => {
  const { root, runtime } = await fixture(t);
  const item = container(root, 'tty-resize', { running: true, status: 'running' });
  item.config = { Tty: true };
  const paths = consoleBridgePaths(root, item.id);
  await rm(paths.directory, { recursive: true, force: true });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  let request;
  const server = createServer((socket) => {
    let body = '';
    socket.on('data', (chunk) => {body += chunk.toString();});
    socket.on('end', () => {
      request = JSON.parse(body);
      socket.end(JSON.stringify({ ok: true }));
    });
  });
  server.listen(paths.controlSocketPath);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(paths.directory, { recursive: true, force: true });
  });

  await runtime.resize(item, 42, 120);
  assert.deepEqual(request, { type: 'resize', height: 42, width: 120 });
});

test('Runtime starts and collects output from a terminal child', { timeout: 15000 }, async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const { root, records, store } = await fixture(t);
  const item = container(root, 'tty-start');
  item.config = { Tty: true };
  item.hostConfig = { ConsoleSize: [24, 80], LogConfig: { Type: 'json-file', Config: {} } };
  await mkdir(item.bundlePath, { recursive: true });
  await mkdir(join(root, item.id), { recursive: true });
  records.set(item.id, item);
  const binary = join(root, 'tty-runc');
  await writeFile(binary, [
    '#!/usr/bin/env python3',
    'import array, os, pty, socket, sys, time',
    'args = sys.argv[1:]',
    'pid_path = args[args.index("--pid-file") + 1]',
    'console_path = args[args.index("--console-socket") + 1]',
    'master, slave = pty.openpty()',
    'connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
    'connection.connect(console_path)',
    'connection.sendmsg([b\'{"type":"terminal"}\\n\'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [master]))])',
    'connection.recv(4096)',
    'connection.close()',
    'with open(pid_path, "w", encoding="utf-8") as stream: stream.write(str(os.getpid()))',
    'os.write(slave, b"tty output\\n")',
    'time.sleep(0.1)',
    'os.close(slave)',
    'os.close(master)',
  ].join('\n') + '\n');
  await chmod(binary, 0o755);
  const previousPython = process.env.PYTHON;
  process.env.PYTHON = 'python3';
  const paths = consoleBridgePaths(root, item.id);
  t.after(async () => {
    if (previousPython === undefined) {delete process.env.PYTHON;}
    else {process.env.PYTHON = previousPython;}
    await stopConsoleBridge(undefined, paths);
  });
  const runtime = new RuncRuntime(store, { binary, runtimeRoot: join(root, 'runc'), cdiSpecDirs: [] });
  runtime.deleteRuntimeState = async () => {};
  runtime.portProxies.start = async () => {};
  runtime.portProxies.stop = async () => {};

  const started = await runtime.start(item);
  const child = runtime.children.get(item.id);
  assert.ok(child);
  await child.handled;
  assert.equal(started.state.running, true);
  assert.equal((await store.get(item.id)).state.status, 'exited');
  assert.match(Buffer.concat((await readLogBatch(item, [1])).map(({ content }) => content)).toString(), /tty output/);
});
