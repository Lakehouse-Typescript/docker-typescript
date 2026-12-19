import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { containerStats, parseNetworkStats, parseSystemCpuUsage, previousCpuStats, readCgroupMetrics, resolveCgroupPaths } from '../dist/containers/stats.js';

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-stats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, value);
  }
  return root;
}

test('Cgroup mount roots and escaped paths resolve controller memberships', () => {
  const mounts = [
    '10 1 0:1 / /cg/unified rw - cgroup2 cgroup rw',
    '11 1 0:2 /tenant /cg/cpu\\040acct rw - cgroup cgroup rw,cpu,cpuacct',
    '12 1 0:3 / /cg/memory rw - cgroup cgroup rw,memory',
    '13 1 0:4 /other /cg/other rw - cgroup cgroup rw,memory',
  ].join('\n');
  assert.deepEqual(resolveCgroupPaths('0::/unified/a\n2:cpu,cpuacct:/tenant/a\n3:memory:/tenant/a\n', mounts), {
    unified: '/cg/unified/unified/a',
    controllers: { cpu: '/cg/cpu acct/a', cpuacct: '/cg/cpu acct/a', memory: '/cg/memory/tenant/a' },
  });
  assert.deepEqual(resolveCgroupPaths('2:cpu:/tenant-other/a\n0::/../escape\n', mounts), { controllers: {} });
});

test('Cgroup v1 metrics preserve CPU, memory and recursive block I/O', async (t) => {
  const root = await fixture(t, {
    'acct/cpuacct.usage': '987654321\n', 'acct/cpuacct.usage_percpu': '123 456 789\n',
    'acct/cpuacct.stat': 'user 12\nsystem 3\n', 'cpu/cpu.stat': 'nr_periods 9\nnr_throttled 2\nthrottled_time 1234\n',
    'memory/memory.usage_in_bytes': '9000', 'memory/memory.limit_in_bytes': '10000',
    'memory/memory.max_usage_in_bytes': '9500', 'memory/memory.failcnt': '4',
    'memory/memory.stat': 'cache 2000\ntotal_inactive_file 123\n',
    'pids/pids.current': '5', 'pids/pids.max': '30',
    'blk/blkio.throttle.io_service_bytes': '8:0 Read 123\n8:0 Write 456\nTotal 579\n',
    'blk/blkio.throttle.io_serviced': '8:0 Read 2\n8:0 Write 3\n',
  });
  const metrics = await readCgroupMetrics({ unified: join(root, 'unused'), controllers: {
    cpuacct: join(root, 'acct'), cpu: join(root, 'cpu'), memory: join(root, 'memory'),
    pids: join(root, 'pids'), blkio: join(root, 'blk'),
  } });
  assert.deepEqual(metrics.cpu.cpu_usage, { total_usage: 987654321, percpu_usage: [123, 456, 789],
    usage_in_kernelmode: 30000000, usage_in_usermode: 120000000 });
  assert.deepEqual(metrics.cpu.throttling_data, { periods: 9, throttled_periods: 2, throttled_time: 1234 });
  assert.deepEqual(metrics.memory, { usage: 9000, limit: 10000, max_usage: 9500, failcnt: 4,
    stats: { cache: 2000, total_inactive_file: 123 } });
  assert.deepEqual(metrics.pids, { current: 5, limit: 30 });
  assert.deepEqual(metrics.io.io_service_bytes_recursive, [
    { major: 8, minor: 0, op: 'Read', value: 123 }, { major: 8, minor: 0, op: 'Write', value: 456 },
  ]);
  assert.equal(metrics.io.io_serviced_recursive.length, 2);
});

test('Cgroup v2 metrics use microseconds, unlimited limits and byte-only I/O', async (t) => {
  const root = await fixture(t, {
    'cpu.stat': 'usage_usec 99\nuser_usec 60\nsystem_usec 39\nnr_periods 7\nnr_throttled 1\nthrottled_usec 3\n',
    'memory.current': '12345', 'memory.max': 'max', 'memory.stat': 'anon 100\ninactive_file 200\n',
    'memory.events': 'oom 2\noom_kill 1\n', 'pids.current': '4', 'pids.max': 'max',
    'io.stat': '8:1 rbytes=10 wbytes=20 rios=1 wios=2\n',
  });
  const metrics = await readCgroupMetrics({ unified: root, controllers: {} });
  assert.deepEqual(metrics.cpu.cpu_usage, { total_usage: 99000, usage_in_kernelmode: 39000, usage_in_usermode: 60000 });
  assert.equal(metrics.cpu.throttling_data.throttled_time, 3000);
  assert.equal(metrics.memory.usage, 12345);
  assert.ok(metrics.memory.limit > 0);
  assert.equal(metrics.memory.failcnt, 2);
  assert.deepEqual(metrics.pids, { current: 4, limit: 0 });
  assert.deepEqual(metrics.io, { io_service_bytes_recursive: [
    { major: 8, minor: 1, op: 'read', value: 10 }, { major: 8, minor: 1, op: 'write', value: 20 },
  ] });
});

test('System CPU usage counts online CPUs and excludes guest and steal ticks', () => {
  assert.deepEqual(parseSystemCpuUsage('cpu 1 2 3 4 5 6 7 8 9 10\ncpu0 1\ncpu1 1\nintr 2\n'),
    { usage: 280000000, cpus: 2 });
});

test('Network statistics include only managed interfaces', () => {
  const counters = '1 2 3 4 0 0 0 0 9 10 11 12 0 0 0 0';
  const content = 'Inter-| Receive | Transmit\n face |bytes packets\n'
    + ['lo', 'eth0', 'eth1', 'host0'].map((name) => ' ' + name + ': ' + counters).join('\n');
  const expected = { rx_bytes: 1, rx_packets: 2, rx_errors: 3, rx_dropped: 4,
    tx_bytes: 9, tx_packets: 10, tx_errors: 11, tx_dropped: 12 };
  assert.deepEqual(parseNetworkStats(content, ['eth0', 'eth1']), { eth0: expected, eth1: expected });
  assert.deepEqual(parseNetworkStats(content, []), {});
});

test('Container statistics read live process counters and preserve the previous sample', async () => {
  const container = { id: 'example', name: 'example', state: { running: true, pid: process.pid },
    network: { mode: 'bridge', interfaceName: 'lo', secondaryEndpoints: [] } };
  const previous = await previousCpuStats(container);
  const current = await containerStats(container, previous);
  assert.equal(current.id, 'example');
  assert.equal(current.name, '/example');
  assert.equal(current.preread, previous.read);
  assert.deepEqual(current.precpu_stats, previous.cpu_stats);
  assert.ok(current.cpu_stats.online_cpus > 0);
  assert.ok(current.cpu_stats.system_cpu_usage > 0);
  assert.ok(current.networks.lo.rx_bytes >= 0);
  const host = await containerStats({ ...container, network: { mode: 'host' } });
  assert.equal(host.networks, undefined);
  const stopped = await containerStats({ ...container, state: { running: false, pid: process.pid } });
  assert.equal(stopped.networks, undefined);
  assert.equal(stopped.cpu_stats.cpu_usage.total_usage, 0);
  const missing = await containerStats({ ...container, state: { running: true, pid: 2147483647 } });
  assert.equal(missing.networks, undefined);
});
