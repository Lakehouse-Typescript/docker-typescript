import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { collectEngineSystemInfo } from '../dist/daemon/system-info.js';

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
    assert.equal(Object.hasOwn(info, 'CgroupVersion'), false);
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
