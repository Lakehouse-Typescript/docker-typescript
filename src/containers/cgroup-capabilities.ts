import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { daemonHostUid, isRootless } from '../engine/privileges.js';

type CgroupMount = Readonly<{
  version: '1' | '2';
  root: string;
  point: string;
  controllers: ReadonlySet<string>;
}>;

export type CgroupInfo = Readonly<{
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
  /** Weights and limits for block devices. */
  io: boolean;
}>;

export async function detectCgroups(): Promise<CgroupInfo> {
  const [mountInfo, processCgroup] = await Promise.all([
    readFile('/proc/self/mountinfo', 'utf8').catch(() => ''),
    readFile('/proc/self/cgroup', 'utf8').catch(() => ''),
  ]);
  const mounts = parseCgroupMounts(mountInfo);
  // A hybrid hierarchy also mounts cgroup2 below /sys/fs/cgroup/unified.
  // The runtime uses the hierarchy mounted at /sys/fs/cgroup itself.
  const unified = mounts.find((mount) => mount.version === '2' && mount.point === '/sys/fs/cgroup');
  const rootless = isRootless();
  if (unified) {
    const processGroup = cgroupPath(unified, processCgroupPath(processCgroup, new Set()));
    const driver = rootless && !await runsSystemd() ? 'none' : await cgroupDriver();
    // systemd puts the containers of a user below this group, wherever the daemon itself runs.
    const userGroup = driver === 'systemd' ? 'user.slice/user-' + daemonHostUid() + '.slice/user@' + daemonHostUid() + '.service' : undefined;
    const candidates = !rootless ? [unified.point] : [...(userGroup ? [joinPath(unified.point, userGroup)] : []), ...(processGroup ? [processGroup] : [])];
    let controllersText = '';
    let limitedGroup = processGroup;
    for (const group of candidates) {
      controllersText = await readFile(joinPath(group, 'cgroup.controllers'), 'utf8').catch(() => '');
      if (!controllersText) {continue;}
      // The root of the hierarchy has no limits of its own.
      if (rootless) {limitedGroup = group;}
      break;
    }
    const controllers = new Set(controllersText.trim().split(/\s+/).filter(Boolean));
    const memoryLimit = controllers.has('memory');
    const pidsLimit = controllers.has('pids');
    return {
      version: '2',
      driver,
      memoryLimit,
      swapLimit: memoryLimit && limitedGroup !== undefined
        && await fileExists(joinPath(limitedGroup, 'memory.swap.max')),
      kernelMemory: false,
      kernelMemoryTCP: false,
      cpuCfs: controllers.has('cpu'),
      cpuShares: controllers.has('cpu'),
      cpuSet: controllers.has('cpuset'),
      pidsLimit,
      oomKillDisable: false,
      io: controllers.has('io'),
    };
  }

  const cgroupV1 = mounts.filter((mount) => mount.version === '1');
  if (cgroupV1.length === 0) {
    return {
      driver: 'none', memoryLimit: false, swapLimit: false, kernelMemory: false, kernelMemoryTCP: false,
      cpuCfs: false, cpuShares: false, cpuSet: false, pidsLimit: false, oomKillDisable: false, io: false,
    };
  }
  const controllerMount = (name: string): string | undefined => cgroupV1
    .find((mount) => mount.controllers.has(name))?.point;
  const memory = controllerMount('memory');
  const cpu = controllerMount('cpu');
  const cpuset = controllerMount('cpuset');
  const pids = controllerMount('pids');
  const [memoryLimit, swapLimit, kernelMemory, kernelMemoryTCP, oomKillDisable,
    cpuPeriod, cpuQuota, cpuShares, cpuSet, pidsLimit, io] = await Promise.all([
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
    hasControllerFile(controllerMount('blkio'), 'blkio.throttle.read_bps_device'),
  ]);
  return {
    version: '1',
    driver: rootless ? 'none' : await cgroupDriver(),
    memoryLimit,
    swapLimit,
    kernelMemory,
    kernelMemoryTCP,
    cpuCfs: cpuPeriod && cpuQuota,
    cpuShares,
    cpuSet,
    pidsLimit,
    oomKillDisable,
    io,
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

export async function runsSystemd(): Promise<boolean> {
  return stat('/run/systemd/system').then((info) => info.isDirectory(), () => false);
}

async function cgroupDriver(): Promise<CgroupInfo['driver']> {
  return await runsSystemd() ? 'systemd' : 'cgroupfs';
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
