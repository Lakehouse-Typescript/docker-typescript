import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
const { mkdtemp, rm, writeFile } = fs;
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeComponent, runtimeFeatures } from '../dist/daemon/components.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { collectEngineSystemInfo, engineInfo, engineVersion } from '../dist/daemon/system-info.js';
import { normalizeMemoryResources } from '../dist/containers/memory-resources.js';

function missing() {return Object.assign(new Error('missing'), { code: 'ENOENT' });}

async function withCgroups(t, files, rootless, systemd, operation) {
  const read = t.mock.method(fs, 'readFile', async (path) => {
    if (!Object.hasOwn(files, String(path))) {throw missing();}
    return files[String(path)];
  });
  const stat = t.mock.method(fs, 'stat', async (path) => {
    if (path === '/run/systemd/system' && systemd) {return { isDirectory: () => true };}
    throw missing();
  });
  const uid = t.mock.method(process, 'getuid', () => rootless ? 1000 : 0);
  syncBuiltinESMExports();
  try {await operation();}
  finally {read.mock.restore(); stat.mock.restore(); uid.mock.restore(); syncBuiltinESMExports();}
}

test('System info reports unified cgroup capabilities and API version fields', async (t) => {
  const files = {
    '/proc/self/mountinfo': '1 0 0:1 /parent /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0::/parent/child\n',
    '/sys/fs/cgroup/cgroup.controllers': 'cpu cpuset memory pids',
    '/sys/fs/cgroup/child/cgroup.controllers': 'cpu cpuset memory pids',
    '/sys/fs/cgroup/child/memory.swap.max': 'max',
    '/proc/sys/net/ipv4/ip_forward': '1\n',
    '/proc/sys/net/bridge/bridge-nf-call-iptables': '1\n',
    '/proc/sys/net/bridge/bridge-nf-call-ip6tables': '0\n',
  };
  await withCgroups(t, files, false, true, async () => {
    const legacy = await collectEngineSystemInfo('1.47', 3);
    assert.equal(legacy.CgroupVersion, '2');
    assert.equal(legacy.CgroupDriver, 'systemd');
    assert.equal(legacy.MemoryLimit, true);
    assert.equal(legacy.SwapLimit, true);
    assert.equal(legacy.CpuCfsQuota, true);
    assert.equal(legacy.CPUSet, true);
    assert.equal(legacy.PidsLimit, true);
    assert.equal(legacy.IPv4Forwarding, true);
    assert.equal(legacy.BridgeNfIptables, true);
    assert.equal(legacy.BridgeNfIp6tables, false);
    assert.equal(legacy.NEventsListener, 3);
    const current = await collectEngineSystemInfo('1.57', 0);
    assert.equal(Object.hasOwn(current, 'BridgeNfIptables'), false);
    assert.equal(Object.hasOwn(current, 'KernelMemory'), false);
  });
  await withCgroups(t, files, true, false, async () => {
    assert.equal((await collectEngineSystemInfo('1.57', 0)).CgroupDriver, 'none');
  });
});

test('Rootless capabilities follow the process cgroup and memory warnings match Docker', async (t) => {
  const files = {
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0::/restricted\n',
    '/sys/fs/cgroup/cgroup.controllers': 'cpu cpuset memory pids',
    '/sys/fs/cgroup/restricted/cgroup.controllers': 'cpu pids',
  };
  await withCgroups(t, files, true, true, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.equal(info.MemoryLimit, false);
    assert.equal(info.SwapLimit, false);
    assert.equal(info.CPUSet, false);
    assert.equal(info.CpuCfsQuota, true);
    assert.equal(info.PidsLimit, true);
    const resources = { Memory: 67_108_864, MemorySwap: 134_217_728, MemoryReservation: 33_554_432 };
    assert.deepEqual(await normalizeMemoryResources(resources), [
      'Your kernel does not support memory limit capabilities or the cgroup is not mounted. Limitation discarded.',
      'Your kernel does not support memory soft limit capabilities or the cgroup is not mounted. Limitation discarded.',
    ]);
    assert.deepEqual(resources, { Memory: 0, MemorySwap: -1, MemoryReservation: 0 });
  });
  await withCgroups(t, files, false, true, async () => {
    assert.equal((await collectEngineSystemInfo('1.57', 0)).MemoryLimit, true);
  });
});

test('Memory limits retain support and discard unavailable swap limits', async (t) => {
  const files = {
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0::/child\n',
    '/sys/fs/cgroup/child/cgroup.controllers': 'memory pids',
  };
  await withCgroups(t, files, true, false, async () => {
    const resources = { Memory: 67_108_864, MemoryReservation: 33_554_432 };
    assert.deepEqual(await normalizeMemoryResources(resources), [
      'Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.',
    ]);
    assert.deepEqual(resources, { Memory: 67_108_864, MemoryReservation: 33_554_432, MemorySwap: -1 });
    const unlimitedSwap = { Memory: 67_108_864, MemorySwap: -1 };
    assert.deepEqual(await normalizeMemoryResources(unlimitedSwap), []);
    const noLimits = {};
    assert.deepEqual(await normalizeMemoryResources(noLimits), []);
  });
});

test('Memory resources follow Docker minimums and validate related limits', async (t) => {
  const min = 6 * 1024 * 1024;
  for (const resources of [{ Memory: min - 1 }, { Memory: '8388608' }, { Memory: 1.5 },
    { MemoryReservation: -1 }, { MemorySwap: -2 }]) {
    await assert.rejects(normalizeMemoryResources(resources), { statusCode: 400 });
  }
  const files = {
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0::/child\n',
    '/sys/fs/cgroup/child/cgroup.controllers': 'memory pids',
    '/sys/fs/cgroup/child/memory.swap.max': 'max',
  };
  await withCgroups(t, files, true, false, async () => {
    assert.deepEqual(await normalizeMemoryResources({ Memory: min, MemoryReservation: min, MemorySwap: min }), []);
    const defaults = { Memory: min };
    assert.deepEqual(await normalizeMemoryResources(defaults), []);
    assert.equal(defaults.MemorySwap, min * 2);
    const update = { Memory: min };
    assert.deepEqual(await normalizeMemoryResources(update, true), []);
    assert.equal(update.MemorySwap, undefined);
    await assert.rejects(normalizeMemoryResources({ Memory: min, MemorySwap: min - 1 }), /memoryswap limit/);
    await assert.rejects(normalizeMemoryResources({ MemorySwap: min }), /always set the Memory limit/);
    assert.deepEqual(await normalizeMemoryResources({ MemorySwap: min }, true), []);
    await assert.rejects(normalizeMemoryResources({ MemoryReservation: min - 1 }), /reservation allowed is 6MB/);
    await assert.rejects(normalizeMemoryResources({ Memory: min, MemoryReservation: min + 1 }), /less than memory reservation/);
  });
});

test('System info reports legacy cgroup controllers and missing mounts', async (t) => {
  const files = {
    '/proc/self/mountinfo': [
      '1 0 0:1 / /cg/memory rw - cgroup cgroup rw,memory',
      '2 0 0:2 / /cg/cpu rw - cgroup cgroup rw,cpu,cpuacct',
      '3 0 0:3 / /cg/cpuset rw - cgroup cgroup rw,cpuset',
      '4 0 0:4 / /cg/pids rw - cgroup cgroup rw,pids',
    ].join('\n'),
    ...Object.fromEntries([
      '/cg/memory/memory.limit_in_bytes', '/cg/memory/memory.memsw.limit_in_bytes',
      '/cg/memory/memory.kmem.limit_in_bytes', '/cg/memory/memory.kmem.tcp.limit_in_bytes',
      '/cg/memory/memory.oom_control', '/cg/cpu/cpu.cfs_period_us', '/cg/cpu/cpu.cfs_quota_us',
      '/cg/cpu/cpu.shares', '/cg/cpuset/cpuset.cpus', '/cg/cpuset/cpuset.mems', '/cg/pids/pids.max',
    ].map((path) => [path, '1'])),
  };
  await withCgroups(t, files, false, false, async () => {
    const info = await collectEngineSystemInfo('1.40', 0);
    assert.equal(info.CgroupDriver, 'cgroupfs');
    for (const field of ['MemoryLimit', 'SwapLimit', 'KernelMemory', 'KernelMemoryTCP', 'CpuCfsPeriod', 'CPUShares', 'CPUSet', 'PidsLimit', 'OomKillDisable']) {
      assert.equal(info[field], true, field);
    }
    assert.equal(info.CgroupVersion, '1');
    assert.deepEqual(info.Warnings, ['read_bps', 'write_bps', 'read_iops', 'write_iops']
      .map((name) => 'WARNING: No blkio throttle.' + name + '_device support'));
  });
  await withCgroups(t, {}, false, false, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.equal(info.CgroupDriver, 'none');
    assert.equal(info.MemoryLimit, false);
  });
});

test('System info skips malformed cgroup entries and paths outside mount roots', async (t) => {
  await withCgroups(t, {
    '/proc/self/mountinfo': '1 0 0:1 /parent /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': 'malformed\n0::/outside\n',
  }, false, false, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.equal(info.CgroupVersion, '2');
    assert.equal(info.CgroupDriver, 'cgroupfs');
    assert.equal(info.MemoryLimit, false);
  });
  await withCgroups(t, {
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0:memory:/child\n',
  }, false, false, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.equal(info.CgroupVersion, '2');
    assert.equal(info.MemoryLimit, false);
  });
});

test('A hybrid hierarchy reports cgroup v1 when v2 is mounted under unified', async (t) => {
  const files = {
    '/proc/self/mountinfo': [
      '1 0 0:1 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory',
      '2 0 0:2 / /sys/fs/cgroup/cpu rw - cgroup cgroup rw,cpu,cpuacct',
      '3 0 0:3 / /sys/fs/cgroup/unified rw - cgroup2 cgroup rw',
    ].join('\n'),
    '/proc/self/cgroup': '0::/\n1:memory:/\n2:cpu,cpuacct:/',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': '1',
    '/sys/fs/cgroup/memory/memory.oom_control': '1',
    '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '1',
    '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '1',
    '/sys/fs/cgroup/unified/cgroup.controllers': '',
  };
  await withCgroups(t, files, false, false, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.equal(info.CgroupVersion, '1');
    assert.equal(info.MemoryLimit, true);
    assert.equal(info.CpuCfsQuota, true);
  });
});

test('A rootless daemon reports what systemd gives to the containers of its user', async (t) => {
  const user = '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/';
  const files = {
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/self/cgroup': '0::/user.slice/user-1000.slice/session-3.scope\n',
    '/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope/cgroup.controllers': 'pids',
    [user + 'cgroup.controllers']: 'cpu memory pids',
    [user + 'memory.swap.max']: 'max',
  };
  await withCgroups(t, files, true, true, async () => {
    const info = await collectEngineSystemInfo('1.57', 0);
    assert.deepEqual([info.CgroupDriver, info.MemoryLimit, info.SwapLimit, info.CpuCfsQuota, info.CPUSet], ['systemd', true, true, true, false]);
    assert.equal(info.IPv4Forwarding, true);
    assert.ok(info.SecurityOptions.includes('name=rootless'));
    assert.deepEqual(info.Warnings, ['cpuset', 'io.weight', 'io.weight (per device)', 'io.max (rbps)', 'io.max (wbps)', 'io.max (riops)', 'io.max (wiops)']
      .map((name) => 'WARNING: No ' + name + ' support'));
  });
  await withCgroups(t, files, true, false, async () => {
    assert.deepEqual((await collectEngineSystemInfo('1.57', 0)).Warnings,
      ['WARNING: Running in rootless-mode without cgroups. Systemd is required to enable cgroups in rootless-mode.']);
  });
});

test('Info and version follow the API version and list the installed programs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-info-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const program = async (name, body) => {
    await writeFile(join(root, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return join(root, name);
  };
  const config = { ...defaultEngineConfig(), insecureRegistries: ['registry.test:5000', '10.0.0.0/8'], cdiSpecDirs: ['/etc/cdi'],
    runcBinary: await program('runc', 'if [ "$1" = features ]; then echo "{ \\"ociVersionMin\\": \\"1.0.0\\" }"; else echo "runc version 1.2.3"; echo "commit: abc"; fi'),
    initPath: await program('init', 'echo "tini version 0.19.0 - git.de40ad0"') };
  const info = (apiVersion, containers = []) => engineInfo({ config, state: { id: 'id', dataRoot: root }, apiVersion, imageCount: 2, containers,
    swarm: { swarm: { LocalNodeState: 'inactive' }, cluster: null }, plugins: { Network: ['bridge'], Authorization: [] }, eventListeners: 1, cdiDevices: [] });

  const current = await info('1.57', [{ State: 'running' }, { State: 'paused' }, { State: 'created' }]);
  assert.deepEqual([current.Containers, current.ContainersRunning, current.ContainersPaused, current.ContainersStopped], [3, 1, 1, 1]);
  assert.deepEqual(current.RuncCommit, { ID: 'abc' });
  assert.deepEqual(current.InitCommit, { ID: 'de40ad0' });
  assert.deepEqual(current.ContainerdCommit, { ID: 'N/A' });
  assert.deepEqual(current.Runtimes.runc, { path: config.runcBinary, status: { 'org.opencontainers.runtime-spec.features': '{"ociVersionMin":"1.0.0"}' } });
  assert.deepEqual(current.RegistryConfig.InsecureRegistryCIDRs, ['10.0.0.0/8', '127.0.0.0/8', '::1/128']);
  assert.deepEqual(current.RegistryConfig.IndexConfigs['registry.test:5000'], { Name: 'registry.test:5000', Mirrors: [], Secure: false, Official: false });
  assert.deepEqual([current.Plugins.Authorization, current.Swarm.NodeID, 'DiscoveredDevices' in current], [null, '', false]);
  assert.match(current.SystemTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}(Z|[+-]\d\d:\d\d)$/);
  assert.ok(Math.abs(Date.parse(current.SystemTime) - Date.now()) < 60_000);

  const old = await info('1.40');
  assert.deepEqual(old.RuncCommit, { ID: 'abc', Expected: 'abc' });
  assert.deepEqual(old.Runtimes.runc, { path: config.runcBinary });
  assert.deepEqual(['FirewallBackend' in old, 'BridgeNfIptables' in old, old.RegistryConfig.AllowNondistributableArtifactsCIDRs], [false, true, null]);

  const version = await engineVersion(config);
  assert.deepEqual(version.Components.slice(0, 3).map((part) => [part.Name, part.Version]),
    [['Engine', config.serverVersion], ['runc', '1.2.3'], ['docker-init', '0.19.0']]);
  assert.equal(version.Components[1].Details.GitCommit, 'abc');
  assert.equal('Experimental' in version, false);

  const missing = await runtimeComponent(join(root, 'later'));
  assert.equal(missing, undefined);
  await program('later', 'echo "runc version 9"');
  assert.deepEqual(await runtimeComponent(join(root, 'later')), { name: 'runc', version: '9' }, 'a program that is installed later is found');
  assert.equal(await runtimeFeatures(join(root, 'later')), undefined);
});
