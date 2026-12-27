import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cpuQuotaForNanoCpus, normalizeLinuxHostConfig, RuncRuntime } from '../dist/containers/runtime.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rootfsPath = join(root, 'rootfs');
  await mkdir(join(rootfsPath, 'etc'), { recursive: true });
  await writeFile(join(rootfsPath, 'etc', 'passwd'), 'app:x:123:456::/app:/bin/sh\n');
  await writeFile(join(rootfsPath, 'etc', 'group'), 'primary:x:456:app\nextra:x:789:app\nother:x:999:\n');
  const container = { id: 'abcdef1234567890', name: 'app', rootfsPath, bundlePath: join(root, 'bundle'),
    pidPath: join(root, 'run', 'pid'), path: '/app/start', args: ['--flag'], mounts: [], links: [],
    config: { User: 'app:primary', Env: ['A=container'], Hostname: 'app', WorkingDir: '/app' },
    imageConfig: { config: { Env: ['A=image', 'B=image'] } }, hostConfig: {},
    network: { mode: 'none', namespacePath: '', networkId: 'none' } };
  const store = { dataRoot: root, async get() {return { state: { running: true, pid: 1234 }, hostConfig: { IpcMode: 'shareable' } };} };
  const runtime = new RuncRuntime(store, { cdiSpecDirs: [join(root, 'cdi')] });
  const bundle = async (hostConfig = {}, extra = {}, joined = {}) => {
    await runtime.createBundle({ ...container, hostConfig, ...extra }, joined);
    return JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8'));
  };
  return { root, container, runtime, bundle };
}

test('Linux host configuration normalizes CPU quotas and validates resource settings', () => {
  const config = normalizeLinuxHostConfig({ NanoCpus: 1500000000, CpuPeriod: 100000, MaskedPaths: ['/one', '/one'], Umask: 7 });
  assert.equal(config.CpuQuota, 150000);
  assert.deepEqual(config.MaskedPaths, ['/one']);
  assert.equal(config.IpcMode, 'private');
  assert.equal(config.Umask, 7);
  assert.equal(cpuQuotaForNanoCpus(1000000000, 100000), 100000);
  assert.equal(cpuQuotaForNanoCpus(250000000, 400000), 100000);
  for (const value of [{ ShmSize: -1 }, { MaskedPaths: ['relative'] }, { ReadonlyPaths: ['/a/../b'] },
    { OomScoreAdj: 1001 }, { Umask: -1 }, { CgroupParent: '../bad' }, { NanoCpus: -1 },
    { CpuQuota: -2 }, { CpuPeriod: -1 }, { MemorySwappiness: 101 }, { IpcMode: 1 },
    { NanoCpus: 1000000000, CpuPeriod: 999 }]) {
    assert.throws(() => normalizeLinuxHostConfig(value), { statusCode: 400 });
  }
  assert.throws(() => cpuQuotaForNanoCpus(1, 100000), { statusCode: 400 });
  assert.throws(() => cpuQuotaForNanoCpus(1000000000, 0), { statusCode: 400 });
  assert.throws(() => cpuQuotaForNanoCpus(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), { statusCode: 400 });
});

test('OCI bundles apply security options, shared memory limits and terminal defaults', async (t) => {
  const { bundle } = await fixture(t);
  const ordinary = await bundle();
  assert.equal(ordinary.process.noNewPrivileges, true);
  assert.ok(ordinary.linux.seccomp);
  assert.ok(ordinary.mounts.find((mount) => mount.destination === '/dev/shm').options.includes('size=67108864'));
  assert.ok(!ordinary.process.env.some((entry) => entry.startsWith('TERM=')));
  const relaxed = await bundle({ SecurityOpt: ['no-new-privileges=false', 'seccomp=unconfined', 'writable-cgroups=true', 'apparmor=custom'] });
  assert.equal(relaxed.process.noNewPrivileges, false);
  assert.equal(relaxed.process.apparmorProfile, 'custom');
  assert.equal(relaxed.linux.seccomp, undefined);
  assert.ok(!relaxed.mounts.find((mount) => mount.destination === '/sys/fs/cgroup').options.includes('ro'));
  const privileged = await bundle({ Privileged: true });
  assert.equal(privileged.process.noNewPrivileges, false);
  assert.equal(privileged.linux.seccomp, undefined);
  const terminal = await bundle({}, { config: { Tty: true, Hostname: 'app', User: 'app' } });
  assert.ok(terminal.process.env.includes('TERM=xterm'));
  await assert.rejects(bundle({ SecurityOpt: ['seccomp=missing.json'] }), { statusCode: 400 });
});

test('OCI bundles mount the cgroup filesystem with the requested access', async (t) => {
  const { root, bundle } = await fixture(t);
  const mounts = (spec) => spec.mounts.filter((mount) => mount.destination === '/sys/fs/cgroup');
  const [ordinary] = mounts(await bundle());
  assert.equal(ordinary.type, 'cgroup');
  assert.ok(ordinary.options.includes('ro'));
  const [privileged] = mounts(await bundle({ Privileged: true }));
  assert.equal(privileged.type, 'cgroup');
  assert.ok(!privileged.options.includes('ro'));
  const custom = mounts(await bundle({}, { mounts: [
    { type: 'bind', source: root, destination: '/sys/fs/cgroup', readWrite: false },
  ] }));
  assert.equal(custom.length, 1);
  assert.equal(custom[0].source, root);
  assert.equal(custom[0].type, 'bind');
});

test('OCI bundles include user groups, resources, mounts and network plans', async (t) => {
  const { root, container, runtime, bundle } = await fixture(t);
  const spec = await bundle({ Memory: 1048576, MemoryReservation: 524288, MemorySwap: 2097152, MemorySwappiness: 10,
    CpuShares: 512, CpuPeriod: 100000, CpuQuota: 50000, CpusetCpus: '0-1', PidsLimit: 50, BlkioWeight: 300,
    GroupAdd: ['other', '456', '1000'], Ulimits: [{ Name: 'nofile', Soft: 1024, Hard: 2048 }, { Name: 'core', Soft: 0, Hard: -1 }],
    Devices: [{ PathOnHost: '/dev/null', PathInContainer: '/dev/example', CgroupPermissions: 'wr' }],
    DeviceCgroupRules: ['c 1:3 r', 'b *:* wm'], Annotations: { example: 'value' }, Sysctls: { 'net.ipv4.ip_forward': '0' },
    ReadonlyRootfs: true, Umask: 18 }, { mounts: [
    { type: 'tmpfs', destination: '/cache', readWrite: true, tmpfsOptions: { size: 4096, mode: 0o700 } },
    { type: 'bind', destination: '/data', source: root, readWrite: false, propagation: 'rprivate' },
  ], network: { mode: 'none', namespacePath: '', networkId: 'none' } });
  assert.equal(spec.ociVersion, '1.3.0');
  assert.equal(spec.root.readonly, true);
  assert.deepEqual(spec.process.user, { uid: 123, gid: 456, additionalGids: [456, 999, 1000], umask: 18 });
  assert.deepEqual(spec.process.env, ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOSTNAME=app', 'A=container', 'B=image']);
  assert.deepEqual(spec.linux.resources.memory, { limit: 1048576, reservation: 524288, swap: 2097152, swappiness: 10 });
  assert.deepEqual(spec.linux.resources.cpu, { shares: 512, period: 100000, quota: 50000, cpus: '0-1' });
  assert.deepEqual(spec.linux.resources.pids, { limit: 50 });
  assert.equal(spec.linux.devices[0].path, '/dev/example');
  assert.ok(spec.linux.resources.devices.some((rule) => rule.access === 'rw' && rule.allow));
  assert.ok(spec.process.rlimits.some((limit) => limit.type === 'RLIMIT_NOFILE' && limit.hard === 2048));
  assert.ok(spec.mounts.some((mount) => mount.destination === '/cache' && mount.options.includes('mode=700')));
  assert.deepEqual(spec.annotations, { example: 'value' });
  const plan = JSON.parse(await readFile(join(container.bundlePath, 'network-plan.json'), 'utf8'));
  assert.equal(plan.containerId, container.id);
  await runtime.updateNetworkPlan(container, { ...container.network, networkName: 'updated' });
  assert.equal(JSON.parse(await readFile(join(container.bundlePath, 'network-plan.json'), 'utf8')).networkName, 'updated');
});

test('OCI bundles respect image and container PATH settings', async (t) => {
  const { container, bundle } = await fixture(t);
  const imageConfig = { config: { Env: ['PATH=/image/bin'] } };
  for (const [env, expected] of [
    [[], 'PATH=/image/bin'],
    [['PATH=/custom/bin'], 'PATH=/custom/bin'],
    [['PATH='], 'PATH='],
    [['PATH'], undefined],
  ]) {
    const spec = await bundle({}, { imageConfig, config: { ...container.config, Env: env } });
    assert.equal(spec.process.env.find((entry) => entry.startsWith('PATH=')), expected);
  }
});

test('OCI bundles omit unlimited swap when the memory limit was discarded', async (t) => {
  const { bundle } = await fixture(t);
  const spec = await bundle({ Memory: 0, MemorySwap: -1 });
  assert.equal(spec.linux.resources.memory, undefined);
});

test('OCI bundle validation reports invalid namespaces, groups and resource options', async (t) => {
  const { bundle } = await fixture(t);
  for (const host of [{ PidMode: 'invalid' }, { IpcMode: 'invalid' }, { UTSMode: 'invalid' }, { CgroupnsMode: 'invalid' },
    { GroupAdd: ['missing'] }, { GroupAdd: 1 }, { Sysctls: { bad: '1' } }, { Annotations: { bad: 1 } },
    { Ulimits: [{ Name: 'nofile', Soft: 5, Hard: 4 }] }, { Ulimits: [{ Name: 'unknown', Soft: 1, Hard: 2 }] },
    { Devices: [{ PathOnHost: 'relative' }] }, { Devices: [{ PathOnHost: '/missing-device' }] },
    { DeviceCgroupRules: ['invalid'] }, { BlkioWeightDevice: [{ Path: '/missing', Weight: 1 }] },
    { BlkioDeviceReadBps: [{ Path: '/missing', Rate: -1 }] },
    { MaskedPaths: 'not-an-array' }, { ReadonlyPaths: ['/safe', 1] },
    { Annotations: [] }, { Sysctls: { 'net.ipv4.ip_forward': '1\0' } },
    { Sysctls: { 'unsupported.setting': '1' } },
    { GroupAdd: [''] }, { GroupAdd: ['4294967296'] },
    { Ulimits: {} }, { Ulimits: [null] }, { Ulimits: [{ Name: 'NOFILE', Soft: 1.5, Hard: 2 }] },
    { Ulimits: [{ Name: 'NOFILE', Soft: -1, Hard: 2 }] },
    { BlkioWeightDevice: {} }, { BlkioWeightDevice: [null] }, { BlkioWeightDevice: [{ Path: '/dev/null' }] },
    { BlkioWeightDevice: [{ Path: '/dev/null', Weight: 1 }] },
    { BlkioWeightDevice: [{ Path: '/dev/null', Weight: 1001 }] },
    { BlkioDeviceReadBps: {} }, { BlkioDeviceWriteBps: [{}] },
    { BlkioDeviceReadIOps: [{ Path: '/dev/null', Rate: -1 }] },
    { BlkioDeviceWriteIOps: [{ Path: 'relative', Rate: 10 }] },
  ]) {
    await assert.rejects(bundle(host), { statusCode: 400 }, JSON.stringify(host));
  }
  await assert.rejects(bundle({}, { config: { User: 'missing-user' } }), { statusCode: 400 });
  await assert.rejects(bundle({}, { config: { User: 'app:missing-group' } }), { statusCode: 400 });
  const infinite = await bundle({ Ulimits: [{ Name: 'nproc', Soft: -1, Hard: -1 }] });
  const processLimit = infinite.process.rlimits.find((limit) => limit.type === 'RLIMIT_NPROC');
  assert.equal(processLimit.soft, Number('18446744073709551615'));
  assert.equal(processLimit.hard, Number('18446744073709551615'));
  const spec = await bundle({ PidMode: 'container:other', IpcMode: 'container:other', UTSMode: 'host', CgroupnsMode: 'private' }, {},
    { pid: '/proc/1234/ns/pid', ipc: '/proc/1234/ns/ipc', sharedMemory: '/run/other/shm' });
  assert.ok(spec.linux.namespaces.some((ns) => ns.type === 'pid' && ns.path === '/proc/1234/ns/pid'));
  assert.equal(spec.hostname, undefined);
  assert.ok(spec.mounts.some((mount) => mount.destination === '/dev/shm' && mount.source === '/run/other/shm'));
  const sharedMemory = async () => (await bundle({ IpcMode: 'shareable' })).mounts.find((mount) => mount.destination === '/dev/shm').source;
  const uid = t.mock.method(process, 'getuid', () => 0);
  assert.match(await sharedMemory(), /run\/shm$/);
  uid.mock.mockImplementation(() => 1000);
  assert.equal(await sharedMemory(), 'shm', 'an ordinary user cannot mount memory outside of the container');
});

test('Rootless bundles let runc choose the cgroup when systemd and an explicit parent are absent', async (t) => {
  const { bundle, container } = await fixture(t);
  const uid = t.mock.method(process, 'getuid', () => 1000);
  const stat = fs.stat;
  let systemd = false;
  const check = t.mock.method(fs, 'stat', async (path, ...args) =>
    path === '/run/systemd/system' ? { isDirectory: () => systemd } : stat(path, ...args));
  syncBuiltinESMExports();
  try {
    assert.equal((await bundle()).linux.cgroupsPath, undefined);
    const limited = await bundle({ CgroupParent: 'jobs', PidsLimit: 32 });
    assert.equal(limited.linux.cgroupsPath, 'jobs/' + container.id);
    assert.equal(limited.linux.resources.pids.limit, 32);
    assert.equal((await bundle({ PidsLimit: 64 })).linux.resources.pids.limit, 64);
    systemd = true;
    assert.equal((await bundle()).linux.cgroupsPath, 'user.slice:docker:' + container.id);
    systemd = false;
    uid.mock.mockImplementation(() => 0);
    assert.equal((await bundle()).linux.cgroupsPath, 'docker-typescript/' + container.id);
  } finally {
    check.mock.restore();
    syncBuiltinESMExports();
  }
});

test('OCI bundles create unprivileged mappings and reject root-only host namespaces', async (t) => {
  const { bundle } = await fixture(t);
  t.mock.method(process, 'getuid', () => 1000);
  t.mock.method(process, 'getgid', () => 1000);
  const spec = await bundle({ Sysctls: { 'net.ipv4.ip_forward': '0' } });
  assert.deepEqual(spec.linux.uidMappings, [{ containerID: 0, hostID: 1000, size: 1 }]);
  assert.deepEqual(spec.linux.gidMappings, [{ containerID: 0, hostID: 1000, size: 1 }]);
  assert.deepEqual(spec.linux.sysctl, { 'net.ipv4.ip_forward': '0' });
  for (const hostConfig of [{ CgroupnsMode: 'host' }, { PidMode: 'host' }, { IpcMode: 'host' }]) {
    await assert.rejects(bundle(hostConfig), { statusCode: 501 }, JSON.stringify(hostConfig));
  }
});

test('OCI bundles honor shared namespaces and validate namespace-specific sysctls', async (t) => {
  const { bundle } = await fixture(t);
  const network = { mode: 'container', namespacePath: '/proc/1234/ns/net', networkId: 'shared' };
  const shared = await bundle({ PidMode: 'container:other', IpcMode: 'container:other' }, { network }, { network: network.namespacePath });
  assert.ok(shared.linux.namespaces.some((ns) => ns.type === 'network' && ns.path === network.namespacePath));
  const files = (spec) => spec.mounts.map((mount) => mount.destination).filter((path) => path.startsWith('/etc/'));
  assert.deepEqual(files(shared), ['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
  const own = { type: 'bind', name: '', source: '/tmp/hosts', destination: '/etc/hosts', readWrite: true };
  const mounted = await bundle({}, { network, mounts: [own] });
  assert.deepEqual(files(mounted).sort(), ['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
  assert.equal(mounted.mounts.find((mount) => mount.destination === '/etc/hosts').source, '/tmp/hosts');
  const noShm = await bundle({ IpcMode: 'none', Sysctls: { 'net.ipv4.ip_forward': '0', 'kernel.sem': '1 2 3 4', 'fs.mqueue.msg_max': '10' } });
  assert.ok(!noShm.mounts.some((mount) => mount.destination === '/dev/shm'));
  assert.equal(noShm.linux.sysctl['kernel.sem'], '1 2 3 4');
  for (const [host, extra] of [
    [{ Sysctls: [] }, {}], [{ Sysctls: { 'net..invalid': '1' } }, {}], [{ Sysctls: { 'net.ipv4.ip_forward': 1 } }, {}],
    [{ Sysctls: { 'net.ipv4.ip_forward': '1' } }, { network }],
    [{ IpcMode: 'container:other', Sysctls: { 'kernel.sem': '1' } }, {}],
  ]) {await assert.rejects(bundle(host, extra), { statusCode: 400 });}
  if (process.getuid?.() === 0) {
    const host = await bundle({ PidMode: 'host', IpcMode: 'host', UTSMode: 'host', CgroupnsMode: 'host' },
      { network: { mode: 'host', namespacePath: '', networkId: 'host' } });
    assert.deepEqual(host.linux.namespaces.map((ns) => ns.type), ['mount']);
    assert.ok(host.mounts.some((mount) => mount.destination === '/dev/shm' && mount.source === '/dev/shm'));
    await assert.rejects(bundle({ Sysctls: { 'net.ipv4.ip_forward': '1' } },
      { network: { mode: 'host', namespacePath: '', networkId: 'host' } }), /private network/);
    await assert.rejects(bundle({ IpcMode: 'host', Sysctls: { 'kernel.sem': '1' } }), /private IPC/);
  }
});

test('TTY bundles validate and preserve the requested initial console size', async (t) => {
  const { bundle } = await fixture(t);
  const ttyConfig = { Tty: true };
  const spec = await bundle({ ConsoleSize: [40, 120] }, { config: ttyConfig });
  assert.deepEqual(spec.process.consoleSize, { height: 40, width: 120 });
  for (const value of [[], [1], [1, '2'], [-1, 2], [2, 65536]]) {
    await assert.rejects(bundle({ ConsoleSize: value }, { config: ttyConfig }), { statusCode: 400 });
  }
});

test('Legacy link environment includes published port ranges and target variables', async (t) => {
  const { container, runtime, bundle } = await fixture(t);
  const previous = process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS;
  t.after(() => {
    if (previous === undefined) {delete process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS;}
    else {process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS = previous;}
  });
  const network = { ...container.network, mode: 'bridge', networkName: 'bridge', networkId: 'bridge', ipAddress: '172.18.0.2' };
  const target = {
    id: 'target',
    network: { ...network, ipAddress: '172.18.0.3' },
    config: { ExposedPorts: { '80/tcp': {}, '81/tcp': {}, '53/udp': {}, invalid: {} },
      Env: ['NAME=database', 'PATH=/bin', 'HOME=/root', 'INVALID'] },
  };
  runtime.containers.get = async (id) => {
    if (id === 'missing') {throw new Error('missing');}
    return target;
  };
  const extra = { network, links: [{ targetId: 'missing', alias: 'missing' }, { targetId: 'target', alias: 'db-main' }] };
  delete process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS;
  assert.ok(!(await bundle({}, extra)).process.env.some((entry) => entry.startsWith('DB_MAIN_')));
  process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS = '1';
  const env = (await bundle({}, extra)).process.env;
  for (const value of [
    'DB_MAIN_PORT=tcp://172.18.0.3:80',
    'DB_MAIN_PORT_80_TCP_ADDR=172.18.0.3',
    'DB_MAIN_PORT_80_TCP_END=tcp://172.18.0.3:81',
    'DB_MAIN_PORT_53_UDP_PROTO=udp',
    'DB_MAIN_NAME=/app/db-main',
    'DB_MAIN_ENV_NAME=database',
  ]) {assert.ok(env.includes(value), value);}
  assert.ok(!env.some((entry) => /DB_MAIN_ENV_(PATH|HOME|INVALID)/.test(entry)));
});

test('OCI bundles merge CDI device edits with explicit host devices', async (t) => {
  const { root, bundle } = await fixture(t);
  const directory = join(root, 'cdi');
  await mkdir(directory);
  await writeFile(join(directory, 'devices.json'), JSON.stringify({
    cdiVersion: '1.2.0', kind: 'example.com/device',
    containerEdits: { env: ['SHARED=yes'], additionalGids: [789],
      mounts: [{ hostPath: root, containerPath: '/shared', options: ['bind', 'ro'] }],
      hooks: [{ hookName: 'createRuntime', path: '/bin/true', args: ['true'] }],
      netDevices: [{ hostInterfaceName: 'fixture0', name: 'fixture1' }],
      intelRdt: { closID: 'fixture' } },
    devices: [{ name: 'one', containerEdits: { env: ['DEVICE=one'],
      deviceNodes: [{ path: '/dev/example', type: 'c', major: 1, minor: 5, permissions: 'wr' }] } }],
  }));
  const spec = await bundle({
    Devices: [{ PathOnHost: '/dev/null', PathInContainer: '/dev/example' }],
    DeviceCgroupRules: ['c 1:3 mr'],
    DeviceRequests: [{ Driver: 'cdi', DeviceIDs: ['example.com/device=one'] }],
  });
  assert.equal(spec.linux.devices.filter((device) => device.path === '/dev/example').length, 1);
  assert.equal(spec.linux.devices.find((device) => device.path === '/dev/example').minor, 5);
  assert.ok(spec.linux.resources.devices.some((rule) => rule.major === 1 && rule.minor === 5 && rule.access === 'rw'));
  assert.ok(spec.linux.resources.devices.some((rule) => rule.major === 1 && rule.minor === 3 && rule.access === 'rm'));
  assert.ok(spec.process.env.includes('SHARED=yes'));
  assert.ok(spec.process.env.includes('DEVICE=one'));
  assert.equal(spec.process.user.additionalGids.filter((gid) => gid === 789).length, 1);
  assert.ok(spec.mounts.some((mount) => mount.destination === '/shared' && mount.source === root));
  assert.equal(spec.hooks.createRuntime[0].path, '/bin/true');
  assert.deepEqual(spec.linux.netDevices.fixture0, { name: 'fixture1' });
  assert.equal(spec.linux.intelRdt.closID, 'fixture');
  const privileged = await bundle({ Privileged: true, Devices: [{ PathOnHost: '/dev/null' }],
    DeviceRequests: [{ Driver: 'cdi', DeviceIDs: ['example.com/device=one'] }] });
  assert.ok(privileged.linux.resources.devices.some((rule) => rule.allow && rule.access === 'rwm' && !rule.type));
  for (const host of [{ Devices: {} }, { Devices: [null] }, { Devices: [{ PathOnHost: '/dev/null', PathInContainer: 'relative' }] },
    { Devices: [{ PathOnHost: '/dev/null', CgroupPermissions: 'rr' }] }, { DeviceCgroupRules: {} },
    { DeviceCgroupRules: [null] }, { DeviceCgroupRules: ['c 1:3 rr'] }, { DeviceRequests: {} },
    { BlkioWeightDevice: [{ Path: '/dev/null', Weight: 100 }] }]) {
    await assert.rejects(bundle(host), { statusCode: 400 }, JSON.stringify(host));
  }
});
