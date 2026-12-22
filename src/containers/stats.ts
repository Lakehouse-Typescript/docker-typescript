import { totalmem } from 'node:os';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { type StoredContainer } from './types.js';

type CpuStats = Readonly<Record<string, unknown>>;
export type ContainerCpuSample = Readonly<{ read: string; cpu_stats: CpuStats }>;
export type CgroupPaths = Readonly<{ unified?: string; controllers: Readonly<Record<string, string>> }>;

export async function containerStats(container: StoredContainer, previous?: ContainerCpuSample): Promise<Record<string, unknown>> {
  const pid = container.state.running ? container.state.pid : 0;
  const paths = pid > 0 ? await containerCgroupPaths(pid) : { controllers: {} };
  const managedNetwork = container.network.mode === 'bridge'
    || (container.network.mode === 'container' && !['host', 'none'].includes(container.network.networkId));
  const interfaces = managedNetwork
    ? [container.network.interfaceName ?? 'eth0', ...(container.network.secondaryEndpoints ?? []).map((endpoint) => endpoint.interfaceName)] : [];
  const [metrics, system, network] = await Promise.all([
    readCgroupMetrics(paths),
    systemCpuUsage(),
    pid > 0 && interfaces.length ? readNetworkStats(pid, interfaces) : Promise.resolve(undefined),
  ]);
  const cpuStats = { ...metrics.cpu, system_cpu_usage: system.usage, online_cpus: system.cpus };
  return {
    id: container.id, name: '/' + container.name, os_type: 'linux', read: new Date().toISOString(),
    cpu_stats: cpuStats, precpu_stats: previous?.cpu_stats ?? {},
    ...(previous ? { preread: previous.read } : {}),
    memory_stats: metrics.memory, pids_stats: metrics.pids, blkio_stats: metrics.io,
    ...(network ? { networks: network } : {}),
  };
}

export async function previousCpuStats(container: StoredContainer): Promise<ContainerCpuSample> {
  const paths = container.state.running && container.state.pid > 0
    ? await containerCgroupPaths(container.state.pid) : { controllers: {} };
  const [cpu, system] = await Promise.all([readCpuStats(paths), systemCpuUsage()]);
  return { read: new Date().toISOString(), cpu_stats: { ...cpu, system_cpu_usage: system.usage, online_cpus: system.cpus } };
}

export async function containerCgroupPaths(pid: number): Promise<CgroupPaths> {
  const [membership, mounts] = await Promise.all([readText('/proc/' + pid + '/cgroup'), readText('/proc/self/mountinfo')]);
  return resolveCgroupPaths(membership, mounts);
}

// Mount roots can be subtrees, including in a cgroup namespace.
export function resolveCgroupPaths(membership: string, mountinfo: string): CgroupPaths {
  const groups = new Map<string, string>();
  let unifiedGroup: string | undefined;
  for (const line of membership.split('\n')) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line);
    if (!match || !match[2] || match[2].split('/').includes('..')) {continue;}
    if (!match[1]) {unifiedGroup = match[2];}
    else {for (const controller of match[1].split(',')) {groups.set(controller, match[2]);}}
  }
  const controllers: Record<string, string> = {};
  const roots = new Map<string, number>();
  let unified: string | undefined, unifiedRoot = -1;
  const unescape = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  for (const line of mountinfo.split('\n')) {
    const [left, right] = line.split(' - ');
    if (!left || !right) {continue;}
    const fields = left.split(' '), fs = right.split(' ');
    if (!fields[3] || !fields[4] || !fs[0] || !fs[2] || !['cgroup', 'cgroup2'].includes(fs[0])) {continue;}
    const root = unescape(fields[3]), mount = unescape(fields[4]);
    const location = (group: string | undefined): string | undefined => {
      if (!group || !root.startsWith('/') || !mount.startsWith('/')) {return undefined;}
      const suffix = posix.relative(root, group);
      if (suffix === '..' || suffix.startsWith('../') || posix.isAbsolute(suffix)) {return undefined;}
      return posix.join(mount, suffix);
    };
    if (fs[0] === 'cgroup2') {
      const path = location(unifiedGroup);
      if (path && root.length > unifiedRoot) {unified = path; unifiedRoot = root.length;}
    } else {
      for (const controller of fs[2].split(',')) {
        const path = location(groups.get(controller));
        if (path && root.length > (roots.get(controller) ?? -1)) {controllers[controller] = path; roots.set(controller, root.length);}
      }
    }
  }
  return { ...(unified ? { unified } : {}), controllers };
}

export async function readCgroupMetrics(paths: CgroupPaths): Promise<{
  cpu: Record<string, unknown>; memory: Record<string, unknown>; pids: Record<string, number>; io: Record<string, unknown>;
}> {
  const [cpu, memory, pids, io] = await Promise.all([
    readCpuStats(paths), readMemoryStats(paths), readPidsStats(paths), readIoStats(paths),
  ]);
  return { cpu, memory, pids, io };
}

async function readCpuStats(paths: CgroupPaths): Promise<Record<string, unknown>> {
  const acct = paths.controllers.cpuacct;
  const cpu = paths.controllers.cpu;
  if (acct) {
    const [total, perCpu, usage, throttle] = await Promise.all([
      readNumber(acct, 'cpuacct.usage'), readText(acct + '/cpuacct.usage_percpu'),
      readKeyValues(acct + '/cpuacct.stat'), readKeyValues(cpu ? cpu + '/cpu.stat' : undefined),
    ]);
    const perCpuValues = perCpu.trim().split(/\s+/).filter((v) => /^\d+$/.test(v)).map(Number);
    return { cpu_usage: { total_usage: total ?? 0, usage_in_kernelmode: (usage.system ?? 0) * 10_000_000,
      usage_in_usermode: (usage.user ?? 0) * 10_000_000, ...(perCpuValues.length ? { percpu_usage: perCpuValues } : {}) },
    throttling_data: { periods: throttle.nr_periods ?? 0, throttled_periods: throttle.nr_throttled ?? 0,
      throttled_time: throttle.throttled_time ?? 0 } };
  }
  const values = await readKeyValues(paths.unified ? paths.unified + '/cpu.stat' : undefined);
  return { cpu_usage: { total_usage: (values.usage_usec ?? 0) * 1000,
    usage_in_kernelmode: (values.system_usec ?? 0) * 1000, usage_in_usermode: (values.user_usec ?? 0) * 1000 },
  throttling_data: { periods: values.nr_periods ?? 0, throttled_periods: values.nr_throttled ?? 0,
    throttled_time: (values.throttled_usec ?? 0) * 1000 } };
}

async function readMemoryStats(paths: CgroupPaths): Promise<Record<string, unknown>> {
  const legacy = paths.controllers.memory;
  const dir = legacy ?? paths.unified;
  if (!dir) {return { usage: 0, limit: 0, stats: {} };}
  const [usage, limit, stats, extra, fail] = await Promise.all([
    readNumber(dir, legacy ? 'memory.usage_in_bytes' : 'memory.current'),
    readNumber(dir, legacy ? 'memory.limit_in_bytes' : 'memory.max'),
    readKeyValues(dir + '/memory.stat'),
    legacy ? readNumber(dir, 'memory.max_usage_in_bytes') : Promise.resolve(undefined),
    legacy ? readNumber(dir, 'memory.failcnt') : readKeyValues(dir + '/memory.events').then((v) => v.oom),
  ]);
  return { usage: usage ?? 0, limit: Math.min(limit ?? totalmem(), totalmem()), stats,
    ...(legacy && extra !== undefined ? { max_usage: extra } : {}),
    ...(fail !== undefined ? { failcnt: fail } : {}) };
}

async function readPidsStats(paths: CgroupPaths): Promise<Record<string, number>> {
  const dir = paths.controllers.pids ?? paths.unified;
  const [current, limit] = await Promise.all([readNumber(dir, 'pids.current'), readNumber(dir, 'pids.max')]);
  return { current: current ?? 0, limit: limit ?? 0 };
}

function parseBlockEntries(content: string): Array<Record<string, number | string>> {
  const entries: Array<Record<string, number | string>> = [];
  for (const line of content.split('\n')) {
    const match = /^(\d+):(\d+)\s+(?:(\S+)\s+)?(\d+)\s*$/.exec(line.trim());
    if (match) {entries.push({ major: Number(match[1]), minor: Number(match[2]), op: match[3] ?? '', value: Number(match[4]) });}
  }
  return entries;
}

async function readIoStats(paths: CgroupPaths): Promise<Record<string, unknown>> {
  const legacy = paths.controllers.blkio;
  if (legacy) {
    const names = {
      io_service_bytes_recursive: 'io_service_bytes_recursive', io_serviced_recursive: 'io_serviced_recursive',
      io_queue_recursive: 'io_queued_recursive', io_service_time_recursive: 'io_service_time_recursive',
      io_wait_time_recursive: 'io_wait_time_recursive', io_merged_recursive: 'io_merged_recursive',
      io_time_recursive: 'time_recursive', sectors_recursive: 'sectors_recursive',
    };
    const result: Record<string, unknown> = {};
    for (const [key, file] of Object.entries(names)) {
      const content = await readText(legacy + '/blkio.' + file);
      if (content) {result[key] = parseBlockEntries(content);}
    }
    const bytes = result.io_service_bytes_recursive as unknown[] | undefined;
    const ops = result.io_serviced_recursive as unknown[] | undefined;
    if (!bytes?.length && !ops?.length) {
      for (const [key, file] of [['io_service_bytes_recursive', 'io_service_bytes'], ['io_serviced_recursive', 'io_serviced']] as const) {
        const content = await readText(legacy + '/blkio.throttle.' + file);
        if (content) {result[key] = parseBlockEntries(content);}
      }
    }
    return result;
  }
  const content = await readText(paths.unified ? paths.unified + '/io.stat' : undefined);
  const bytes: Array<Record<string, number | string>> = [];
  for (const line of content.split('\n')) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device || !/^\d+:\d+$/.test(device)) {continue;}
    const [major, minor] = device.split(':').map(Number);
    const values = new Map(fields.map((field) => {
      const [key, value] = field.split('=');
      return [key ?? '', numeric(value ?? '') ?? 0] as const;
    }));
    bytes.push({ major: major!, minor: minor!, op: 'read', value: values.get('rbytes') ?? 0 },
      { major: major!, minor: minor!, op: 'write', value: values.get('wbytes') ?? 0 });
  }
  return { io_service_bytes_recursive: bytes };
}

async function readNetworkStats(pid: number, interfaces: readonly string[]): Promise<Record<string, unknown> | undefined> {
  const content = await readText('/proc/' + pid + '/net/dev');
  if (!content) {return undefined;}
  return parseNetworkStats(content, interfaces);
}

export function parseNetworkStats(content: string, interfaces: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const line of content.split(/\r?\n/).slice(2)) {
    const separator = line.indexOf(':');
    if (separator < 0) {continue;}
    const name = line.slice(0, separator).trim();
    const values = line.slice(separator + 1).trim().split(/\s+/).map(Number);
    if (!interfaces.includes(name) || values.length < 16) {continue;}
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

export function parseSystemCpuUsage(content: string): { usage: number; cpus: number } {
  const lines = content.split('\n');
  const fields = (lines[0] ?? '').trim().split(/\s+/);
  const ticks = fields[0] === 'cpu' ? fields.slice(1, 8).map(Number).filter(Number.isFinite).reduce((sum, n) => sum + n, 0) : 0;
  let cpus = 0;
  for (const line of lines.slice(1)) {
    if (/^cpu\d+\s/.test(line)) {cpus++;}
    else {break;}
  }
  return { usage: ticks * 10_000_000, cpus };
}

async function systemCpuUsage(): Promise<{ usage: number; cpus: number }> {
  return parseSystemCpuUsage(await readText('/proc/stat'));
}

async function readKeyValues(path: string | undefined): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const line of (await readText(path)).split('\n')) {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (match?.[1] && match[2]) {result[match[1]] = Number(match[2]);}
  }
  return result;
}

async function readNumber(dir: string | undefined, file: string): Promise<number | undefined> {
  return numeric(await readText(dir ? dir + '/' + file : undefined));
}

async function readText(path: string | undefined): Promise<string> {
  if (!path) {return '';}
  try {return await readFile(path, 'utf8');}
  catch {return '';}
}

function numeric(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {return undefined;}
  const result = Number(text);
  return Number.isFinite(result) ? result : undefined;
}
