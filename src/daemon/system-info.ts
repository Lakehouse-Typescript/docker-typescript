import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { compareApiVersions } from '../engine/api-version.js';

type CgroupMount = Readonly<{
  version: '1' | '2';
  root: string;
  point: string;
  controllers: ReadonlySet<string>;
}>;

type CgroupInfo = Readonly<{
  version?: '1' | '2';
  driver: 'cgroupfs' | 'systemd' | 'none';
  memoryLimit: boolean;
  swapLimit: boolean;
  kernelMemory: boolean;
  kernelMemoryTCP: boolean;
  cpuCfs: boolean;
  cpuShares: boolean;
  cpuSet: boolean;
  pidsLimit: boolean;
  oomKillDisable: boolean;
}>;

export async function collectEngineSystemInfo(apiVersion: string, eventListeners: number): Promise<Record<string, unknown>> {
  const [cgroups, forwarding, bridgeIptables, bridgeIp6tables] = await Promise.all([
    detectCgroups(),
    readFile('/proc/sys/net/ipv4/ip_forward', 'utf8').catch(() => ''),
    readFile('/proc/sys/net/bridge/bridge-nf-call-iptables', 'utf8').catch(() => ''),
    readFile('/proc/sys/net/bridge/bridge-nf-call-ip6tables', 'utf8').catch(() => ''),
  ]);
  const info: Record<string, unknown> = {
    MemoryLimit: cgroups.memoryLimit,
    SwapLimit: cgroups.swapLimit,
    CpuCfsPeriod: cgroups.cpuCfs,
    CpuCfsQuota: cgroups.cpuCfs,
    CPUShares: cgroups.cpuShares,
    CPUSet: cgroups.cpuSet,
    PidsLimit: cgroups.pidsLimit,
    IPv4Forwarding: forwarding.trim() === '1',
    Debug: false,
    NFd: 0,
    OomKillDisable: cgroups.oomKillDisable,
    NGoroutines: 0,
    CgroupDriver: cgroups.driver,
    NEventsListener: eventListeners,
  };

  if (cgroups.version && compareApiVersions(apiVersion, '1.41') >= 0) {
    info.CgroupVersion = cgroups.version;
  }
  if (compareApiVersions(apiVersion, '1.50') < 0) {
    const legacyBridgeFields = compareApiVersions(apiVersion, '1.48') < 0;
    info.BridgeNfIptables = legacyBridgeFields && bridgeIptables.trim() === '1';
    info.BridgeNfIp6tables = legacyBridgeFields && bridgeIp6tables.trim() === '1';
  }
  if (compareApiVersions(apiVersion, '1.57') < 0 && cgroups.kernelMemory) {
    info.KernelMemory = true;
  }
  if (compareApiVersions(apiVersion, '1.52') < 0 && cgroups.kernelMemoryTCP) {
    info.KernelMemoryTCP = true;
  }
  return info;
}

async function detectCgroups(): Promise<CgroupInfo> {
  const [mountInfo, processCgroup] = await Promise.all([
    readFile('/proc/self/mountinfo', 'utf8').catch(() => ''),
    readFile('/proc/self/cgroup', 'utf8').catch(() => ''),
  ]);
  const mounts = parseCgroupMounts(mountInfo);
  const unified = mounts.find((mount) => mount.version === '2');
  const rootless = (process.getuid?.() ?? 0) !== 0;
  if (unified) {
    const processGroup = cgroupPath(unified, processCgroupPath(processCgroup, new Set()));
    const controllersText = await readFile(joinPath(unified.point, 'cgroup.controllers'), 'utf8').catch(() => '');
    const controllers = new Set(controllersText.trim().split(/\s+/).filter(Boolean));
    const memoryLimit = controllers.has('memory');
    const pidsLimit = controllers.has('pids');
    return {
      version: '2',
      driver: await cgroupDriver(rootless),
      memoryLimit,
      swapLimit: memoryLimit && processGroup !== undefined
        && await fileExists(joinPath(processGroup, 'memory.swap.max')),
      kernelMemory: false,
      kernelMemoryTCP: false,
      cpuCfs: controllers.has('cpu'),
      cpuShares: controllers.has('cpu'),
      cpuSet: controllers.has('cpuset'),
      pidsLimit,
      oomKillDisable: false,
    };
  }

  const cgroupV1 = mounts.filter((mount) => mount.version === '1');
  if (cgroupV1.length === 0) {
    return {
      driver: 'none', memoryLimit: false, swapLimit: false, kernelMemory: false, kernelMemoryTCP: false,
      cpuCfs: false, cpuShares: false, cpuSet: false, pidsLimit: false, oomKillDisable: false,
    };
  }
  const controllerMount = (name: string): string | undefined => cgroupV1
    .find((mount) => mount.controllers.has(name))?.point;
  const memory = controllerMount('memory');
  const cpu = controllerMount('cpu');
  const cpuset = controllerMount('cpuset');
  const pids = controllerMount('pids');
  const [memoryLimit, swapLimit, kernelMemory, kernelMemoryTCP, oomKillDisable,
    cpuPeriod, cpuQuota, cpuShares, cpuSet, pidsLimit] = await Promise.all([
    hasControllerFile(memory, 'memory.limit_in_bytes'),
    hasControllerFile(memory, 'memory.memsw.limit_in_bytes'),
    hasControllerFile(memory, 'memory.kmem.limit_in_bytes'),
    hasControllerFile(memory, 'memory.kmem.tcp.limit_in_bytes'),
    hasControllerFile(memory, 'memory.oom_control'),
    hasControllerFile(cpu, 'cpu.cfs_period_us'),
    hasControllerFile(cpu, 'cpu.cfs_quota_us'),
    hasControllerFile(cpu, 'cpu.shares'),
    await hasControllerFile(cpuset, 'cpuset.cpus') && await hasControllerFile(cpuset, 'cpuset.mems'),
    hasControllerFile(pids, 'pids.max'),
  ]);
  return {
    version: '1',
    driver: await cgroupDriver(rootless),
    memoryLimit,
    swapLimit,
    kernelMemory,
    kernelMemoryTCP,
    cpuCfs: cpuPeriod && cpuQuota,
    cpuShares,
    cpuSet,
    pidsLimit,
    oomKillDisable,
  };
}

function parseCgroupMounts(content: string): CgroupMount[] {
  const mounts: CgroupMount[] = [];
  for (const line of content.split(/\r?\n/)) {
    const separator = line.indexOf(' - ');
    if (separator < 0) {continue;}
    const mountFields = line.slice(0, separator).split(' ');
    const filesystemFields = line.slice(separator + 3).split(' ');
    const version = filesystemFields[0] === 'cgroup2' ? '2' : filesystemFields[0] === 'cgroup' ? '1' : undefined;
    const root = decodeMountPath(mountFields[3] ?? '');
    const point = decodeMountPath(mountFields[4] ?? '');
    if (!version || !isAbsolute(root) || !isAbsolute(point)) {continue;}
    const controllers = version === '2'
      ? new Set<string>()
      : new Set((filesystemFields[2] ?? '').split(',').filter((option) => !genericMountOptions.has(option)));
    mounts.push({ version, root, point, controllers });
  }
  return mounts;
}

function processCgroupPath(content: string, controllers: ReadonlySet<string>): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const first = line.indexOf(':');
    const second = first < 0 ? -1 : line.indexOf(':', first + 1);
    if (second < 0) {continue;}
    const controllerNames = line.slice(first + 1, second);
    const names = new Set(controllerNames.split(','));
    if (controllers.size === 0 ? controllerNames === '' : [...controllers].every((controller) => names.has(controller))) {
      const path = line.slice(second + 1);
      if (path.startsWith('/')) {return path;}
    }
  }
  return undefined;
}

function cgroupPath(mount: CgroupMount, processPath: string | undefined): string | undefined {
  if (!processPath) {return undefined;}
  const root = mount.root === '/' ? '' : mount.root;
  if (root && processPath !== root && !processPath.startsWith(root + '/')) {return undefined;}
  const rest = root ? processPath.slice(root.length) : processPath;
  const path = resolve(mount.point, '.' + rest);
  const fromMount = relative(mount.point, path);
  return fromMount === '' || (fromMount !== '..' && !fromMount.startsWith('..' + sep)) ? path : undefined;
}

async function cgroupDriver(rootless: boolean): Promise<CgroupInfo['driver']> {
  if (rootless) {return 'none';}
  const systemd = await stat('/run/systemd/system').then((info) => info.isDirectory()).catch(() => false);
  return systemd ? 'systemd' : 'cgroupfs';
}

async function hasControllerFile(directory: string | undefined, file: string): Promise<boolean> {
  return directory !== undefined && fileExists(joinPath(directory, file));
}

async function fileExists(path: string): Promise<boolean> {
  return readFile(path).then(() => true, () => false);
}

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function joinPath(directory: string, file: string): string {
  return resolve(directory, file);
}

const genericMountOptions = new Set([
  'rw', 'ro', 'relatime', 'nosuid', 'nodev', 'noexec', 'seclabel', 'noprefix', 'release_agent', 'clone_children',
]);
