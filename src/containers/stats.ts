import { availableParallelism, totalmem } from 'node:os';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { type StoredContainer } from './types.js';

type CpuStats = Readonly<Record<string, unknown>>;

export async function containerStats(container: StoredContainer, previous?: CpuStats): Promise<Record<string, unknown>> {
  const pid = container.state.running ? container.state.pid : 0;
  const cgroup = pid > 0 ? await cgroupV2Path(pid) : undefined;
  const [cpu, memory, processes, io, network] = await Promise.all([
    readCpuStats(cgroup),
    readMemoryStats(cgroup),
    readPidsStats(cgroup),
    readIoStats(cgroup),
    pid > 0 && container.network.mode !== 'none' ? readNetworkStats(pid) : Promise.resolve(undefined),
  ]);
  const cpuStats: CpuStats = {
    cpu_usage: cpu.usage,
    system_cpu_usage: await systemCpuUsage(),
    online_cpus: availableParallelism(),
    throttling_data: cpu.throttling,
  };
  return {
    id: container.id,
    name: container.name,
    os_type: 'linux',
    read: new Date().toISOString(),
    cpu_stats: cpuStats,
    precpu_stats: previous ?? cpuStats,
    memory_stats: memory,
    pids_stats: processes,
    blkio_stats: io,
    ...(network ? { networks: network } : {}),
  };
}

export async function previousCpuStats(container: StoredContainer): Promise<CpuStats> {
  const cgroup = container.state.running ? await cgroupV2Path(container.state.pid) : undefined;
  const cpu = await readCpuStats(cgroup);
  return {
    cpu_usage: cpu.usage,
    system_cpu_usage: await systemCpuUsage(),
    online_cpus: availableParallelism(),
    throttling_data: cpu.throttling,
  };
}

async function cgroupV2Path(pid: number): Promise<string | undefined> {
  const content = await readText('/proc/' + pid + '/cgroup');
  const unified = content.split(/\r?\n/).map((line) => /^0::(.+)$/.exec(line)?.[1]).find(Boolean);
  if (!unified) {return undefined;}
  const path = resolve('/sys/fs/cgroup', unified.replace(/^\/+/, ''));
  return path === '/sys/fs/cgroup' || path.startsWith('/sys/fs/cgroup' + sep) ? path : undefined;
}

async function readCpuStats(cgroup: string | undefined): Promise<Readonly<{
  usage: Readonly<Record<string, unknown>>;
  throttling: Readonly<Record<string, number>>;
}>> {
  const values = await readKeyValues(cgroup ? cgroup + '/cpu.stat' : undefined);
  return {
    usage: {
      total_usage: (values.get('usage_usec') ?? 0) * 1_000,
      usage_in_kernelmode: (values.get('system_usec') ?? 0) * 1_000,
      usage_in_usermode: (values.get('user_usec') ?? 0) * 1_000,
    },
    throttling: {
      periods: values.get('nr_periods') ?? 0,
      throttled_periods: values.get('nr_throttled') ?? 0,
      throttled_time: (values.get('throttled_usec') ?? 0) * 1_000,
    },
  };
}

async function readMemoryStats(cgroup: string | undefined): Promise<Record<string, unknown>> {
  const [usageText, limitText, statsText] = await Promise.all([
    readText(cgroup ? cgroup + '/memory.current' : undefined),
    readText(cgroup ? cgroup + '/memory.max' : undefined),
    readText(cgroup ? cgroup + '/memory.stat' : undefined),
  ]);
  const usage = numeric(usageText) ?? 0;
  const limit = numeric(limitText) ?? totalmem();
  const stats: Record<string, number> = {};
  for (const line of statsText.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (match?.[1] && match[2]) {stats[match[1]] = Number(match[2]);}
  }
  return { usage, limit, stats };
}

async function readPidsStats(cgroup: string | undefined): Promise<Record<string, number>> {
  const [currentText, limitText] = await Promise.all([
    readText(cgroup ? cgroup + '/pids.current' : undefined),
    readText(cgroup ? cgroup + '/pids.max' : undefined),
  ]);
  return { current: numeric(currentText) ?? 0, limit: numeric(limitText) ?? 0 };
}

async function readIoStats(cgroup: string | undefined): Promise<Record<string, unknown>> {
  const content = await readText(cgroup ? cgroup + '/io.stat' : undefined);
  const bytes: Array<Record<string, number | string>> = [];
  const operations: Array<Record<string, number | string>> = [];
  for (const line of content.split(/\r?\n/)) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device || !/^\d+:\d+$/.test(device)) {continue;}
    const [major, minor] = device.split(':').map(Number);
    const values = new Map(fields.map((field) => {
      const [key, value] = field.split('=');
      return [key ?? '', Number(value)] as const;
    }));
    for (const [operation, key] of [['Read', 'rbytes'], ['Write', 'wbytes']] as const) {
      const value = values.get(key);
      if (value !== undefined) {bytes.push({ major: major!, minor: minor!, op: operation, value });}
    }
    for (const [operation, key] of [['Read', 'rios'], ['Write', 'wios']] as const) {
      const value = values.get(key);
      if (value !== undefined) {operations.push({ major: major!, minor: minor!, op: operation, value });}
    }
  }
  return { io_service_bytes_recursive: bytes, io_serviced_recursive: operations };
}

async function readNetworkStats(pid: number): Promise<Record<string, unknown> | undefined> {
  const content = await readText('/proc/' + pid + '/net/dev');
  if (!content) {return undefined;}
  const result: Record<string, unknown> = {};
  for (const line of content.split(/\r?\n/).slice(2)) {
    const separator = line.indexOf(':');
    if (separator < 0) {continue;}
    const name = line.slice(0, separator).trim();
    const values = line.slice(separator + 1).trim().split(/\s+/).map(Number);
    if (!name || values.length < 16) {continue;}
    result[name] = {
      rx_bytes: values[0],
      rx_packets: values[1],
      rx_errors: values[2],
      rx_dropped: values[3],
      tx_bytes: values[8],
      tx_packets: values[9],
      tx_errors: values[10],
      tx_dropped: values[11],
    };
  }
  return result;
}

async function systemCpuUsage(): Promise<number> {
  const firstLine = (await readText('/proc/stat')).split(/\r?\n/, 1)[0] ?? '';
  const values = firstLine.trim().split(/\s+/).slice(1).map(Number).filter(Number.isFinite);
  return values.reduce((sum, value) => sum + value, 0) * 10_000_000;
}

async function readKeyValues(path: string | undefined): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const content = await readText(path);
  for (const line of content.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (match?.[1] && match[2]) {result.set(match[1], Number(match[2]));}
  }
  return result;
}

async function readText(path: string | undefined): Promise<string> {
  if (!path) {return '';}
  try {return await readFile(path, 'utf8');}
  catch {return '';}
}

function numeric(value: string): number | undefined {
  const result = Number(value.trim());
  return Number.isFinite(result) && result >= 0 ? result : undefined;
}
