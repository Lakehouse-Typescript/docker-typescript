import { readdir, readFile } from 'node:fs/promises';
import { arch, availableParallelism, hostname, machine, platform, release, totalmem } from 'node:os';
import { compareApiVersions, ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from '../engine/api-version.js';
import { isRootless } from '../engine/privileges.js';
import { detectCgroups, type CgroupInfo } from '../containers/cgroup-capabilities.js';
import { containerdComponent, engineComponents, initComponent, runtimeComponent, runtimeFeatures, type Component } from './components.js';
import type { EngineConfig } from './config.js';
import type { EngineState } from './state.js';

export type EngineInfoSources = Readonly<{
  config: EngineConfig;
  state: EngineState;
  apiVersion: string;
  imageCount: number;
  /** Containers as in the list of containers. */
  containers: readonly Readonly<Record<string, unknown>>[];
  swarm: Readonly<{ swarm: Record<string, unknown>; cluster: Record<string, unknown> | null }>;
  plugins: Readonly<Record<string, readonly string[]>>;
  eventListeners: number;
  cdiDevices: ReadonlyArray<Readonly<{ Source: 'cdi'; ID: string }>>;
}>;

/** What `GET /info` returns. */
export async function engineInfo(sources: EngineInfoSources): Promise<Record<string, unknown>> {
  const { config, state, apiVersion, containers, swarm, cdiDevices } = sources;
  const [system, operatingSystem, runc, features, init, containerd] = await Promise.all([
    collectEngineSystemInfo(apiVersion, sources.eventListeners), readOperatingSystem(),
    runtimeComponent(config.runcBinary), runtimeFeatures(config.runcBinary), initComponent(config.initPath), containerdComponent(config)]);
  const since = (version: string): boolean => compareApiVersions(apiVersion, version) >= 0;
  const inState = (name: string): number => containers.filter((container) => container.State === name).length;
  const [running, paused] = [inState('running'), inState('paused')];
  const runtime = { path: config.runcBinary,
    ...(since('1.44') && features ? { status: { 'org.opencontainers.runtime-spec.features': features } } : {}) };
  return {
    ID: state.id,
    Containers: containers.length,
    ContainersRunning: running,
    ContainersPaused: paused,
    ContainersStopped: containers.length - running - paused,
    Images: sources.imageCount,
    Driver: config.containerd ? 'native' : 'vfs',
    DriverStatus: config.containerd ? [['driver-type', 'io.containerd.snapshotter.v1'], ['snapshotter', 'native']] : [],
    Plugins: { ...sources.plugins, Authorization: sources.plugins.Authorization?.length ? sources.plugins.Authorization : null },
    ...system,
    SystemTime: localTime(new Date()),
    LoggingDriver: config.logConfig?.Type || 'json-file',
    KernelVersion: release(),
    ...operatingSystem,
    OSType: platform(),
    Architecture: machine(),
    IndexServerAddress: 'https://index.docker.io/v1/',
    RegistryConfig: registryConfig(config.insecureRegistries, !since('1.47')),
    NCPU: availableParallelism(),
    MemTotal: totalmem(),
    GenericResources: null,
    DockerRootDir: state.dataRoot,
    HttpProxy: '',
    HttpsProxy: '',
    NoProxy: '',
    Name: hostname(),
    Labels: [],
    ExperimentalBuild: false,
    ServerVersion: config.serverVersion,
    Runtimes: { 'io.containerd.runc.v2': runtime, runc: runtime },
    DefaultRuntime: 'runc',
    Swarm: { NodeID: '', NodeAddr: '', ...swarm.swarm, ...(swarm.cluster ? { Cluster: swarm.cluster } : {}) },
    LiveRestoreEnabled: false,
    Isolation: '',
    InitBinary: config.initPath ?? 'docker-init',
    ContainerdCommit: commit(containerd, since('1.49')),
    RuncCommit: commit(runc, since('1.49')),
    InitCommit: commit(init, since('1.49')),
    ...(config.containerd && since('1.46') ? { Containerd: { Address: config.containerd.address } } : {}),
    ...(since('1.49') ? { FirewallBackend: { Driver: 'iptables' } } : {}),
    CDISpecDirs: config.cdiSpecDirs,
    ...(since('1.50') && cdiDevices.length ? { DiscoveredDevices: cdiDevices } : {}),
  };
}

/** What `GET /version` returns. */
export async function engineVersion(config: EngineConfig): Promise<Record<string, unknown>> {
  const engine = {
    ApiVersion: ENGINE_API_VERSION,
    Arch: goArchitecture(),
    BuildTime: config.buildTime,
    GitCommit: config.gitCommit,
    GoVersion: 'TypeScript / Node.js ' + process.versions.node,
    KernelVersion: release(),
    MinAPIVersion: MIN_ENGINE_API_VERSION,
    Os: platform(),
  };
  return {
    Platform: { Name: 'Docker TypeScript Engine' },
    Components: [
      { Name: 'Engine', Version: config.serverVersion, Details: { ...engine, Experimental: 'false' } },
      ...(await engineComponents(config)).map(({ name, version, commit: revision }) =>
        ({ Name: name, Version: version, Details: { GitCommit: revision ?? '' } })),
    ],
    Version: config.serverVersion,
    ...engine,
  };
}

/** The part of `GET /info` about what the kernel supports. */
export async function collectEngineSystemInfo(apiVersion: string, eventListeners: number): Promise<Record<string, unknown>> {
  const [cgroups, forwarding, bridgeIptables, bridgeIp6tables, securityOptions, descriptors] = await Promise.all([
    detectCgroups(),
    readSwitch('/proc/sys/net/ipv4/ip_forward'),
    readSwitch('/proc/sys/net/bridge/bridge-nf-call-iptables'),
    readSwitch('/proc/sys/net/bridge/bridge-nf-call-ip6tables'),
    readSecurityOptions(),
    readdir('/proc/self/fd').catch(() => []),
  ]);
  const before = (version: string): boolean => compareApiVersions(apiVersion, version) < 0;
  const warnings = cgroupWarnings(cgroups);
  return {
    MemoryLimit: cgroups.memoryLimit,
    SwapLimit: cgroups.swapLimit,
    CpuCfsPeriod: cgroups.cpuCfs,
    CpuCfsQuota: cgroups.cpuCfs,
    CPUShares: cgroups.cpuShares,
    CPUSet: cgroups.cpuSet,
    PidsLimit: cgroups.pidsLimit,
    // A rootless daemon has its own network namespace, and turns forwarding on there.
    IPv4Forwarding: isRootless() || forwarding,
    Debug: false,
    NFd: descriptors.length,
    OomKillDisable: cgroups.oomKillDisable,
    // Node has no goroutines. Its open handles and running operations come closest.
    NGoroutines: process.getActiveResourcesInfo().length,
    CgroupDriver: cgroups.driver,
    ...(cgroups.version ? { CgroupVersion: cgroups.version } : {}),
    NEventsListener: eventListeners,
    SecurityOptions: securityOptions,
    Warnings: warnings.length ? warnings : null,
    ...(before('1.50') ? { BridgeNfIptables: before('1.48') && bridgeIptables, BridgeNfIp6tables: before('1.48') && bridgeIp6tables } : {}),
    ...(before('1.57') && cgroups.kernelMemory ? { KernelMemory: true } : {}),
    ...(before('1.52') && cgroups.kernelMemoryTCP ? { KernelMemoryTCP: true } : {}),
  };
}

/** Says which limits do not work here, in the words of Docker. Clients print this below the other information. */
function cgroupWarnings(cgroups: CgroupInfo): string[] {
  if (cgroups.driver === 'none') {
    return ['WARNING: Running in rootless-mode without cgroups. ' + (cgroups.version === '2'
      ? 'Systemd is required to enable cgroups in rootless-mode.'
      : 'To enable cgroups in rootless-mode, you need to boot the system in cgroup v2 mode.')];
  }
  const unified = cgroups.version === '2';
  const checks: ReadonlyArray<readonly [boolean, string]> = [
    [cgroups.memoryLimit, 'memory limit'],
    [cgroups.swapLimit, 'swap limit'],
    [cgroups.kernelMemoryTCP || unified, 'kernel memory TCP limit'],
    [cgroups.oomKillDisable || unified, 'oom kill disable'],
    [cgroups.cpuCfs, 'cpu cfs quota'],
    [cgroups.cpuCfs, 'cpu cfs period'],
    [cgroups.cpuShares, 'cpu shares'],
    [cgroups.cpuSet, 'cpuset'],
    [cgroups.io || !unified, 'io.weight'],
    [cgroups.io || !unified, 'io.weight (per device)'],
    [cgroups.io, unified ? 'io.max (rbps)' : 'blkio throttle.read_bps_device'],
    [cgroups.io, unified ? 'io.max (wbps)' : 'blkio throttle.write_bps_device'],
    [cgroups.io, unified ? 'io.max (riops)' : 'blkio throttle.read_iops_device'],
    [cgroups.io, unified ? 'io.max (wiops)' : 'blkio throttle.write_iops_device'],
  ];
  return checks.filter(([supported]) => !supported).map(([, name]) => 'WARNING: No ' + name + ' support');
}

async function readSecurityOptions(): Promise<string[]> {
  const cgroupNamespaces = await readdir('/proc/self/ns').then((names) => names.includes('cgroup'), () => false);
  return ['name=seccomp,profile=builtin', ...(isRootless() ? ['name=rootless'] : []), ...(cgroupNamespaces ? ['name=cgroupns'] : [])];
}

async function readOperatingSystem(): Promise<Readonly<{ OperatingSystem: string; OSVersion: string }>> {
  const text = await readFile('/etc/os-release', 'utf8').catch(() => readFile('/usr/lib/os-release', 'utf8')).catch(() => '');
  const value = (name: string): string | undefined =>
    new RegExp('^' + name + '=(["\']?)(.*)\\1\\s*$', 'm').exec(text)?.[2]?.replace(/\\(.)/g, '$1') || undefined;
  return { OperatingSystem: value('PRETTY_NAME') ?? (platform() === 'linux' ? 'Linux' : platform()), OSVersion: value('VERSION_ID') ?? '' };
}

function registryConfig(insecureRegistries: readonly string[], legacy: boolean): Record<string, unknown> {
  const isRange = (value: string): boolean => /^[0-9a-fA-F.:]+\/\d+$/.test(value);
  const index = (name: string, secure: boolean, official: boolean): readonly [string, unknown] =>
    [name, { Name: name, Mirrors: [], Secure: secure, Official: official }];
  return {
    ...(legacy ? { AllowNondistributableArtifactsCIDRs: null, AllowNondistributableArtifactsHostnames: null } : {}),
    InsecureRegistryCIDRs: [...insecureRegistries.filter(isRange), '127.0.0.0/8', '::1/128'],
    IndexConfigs: Object.fromEntries([...insecureRegistries.filter((value) => !isRange(value)).map((name) => index(name, false, false)),
      index('docker.io', true, true)]),
    Mirrors: [],
  };
}

/** Before API 1.49, clients warned when these two values differed. */
function commit(component: Component | undefined, current: boolean): Readonly<{ ID: string; Expected?: string }> {
  const id = component?.commit ?? 'N/A';
  return { ID: id, ...(current ? {} : { Expected: id }) };
}

/** Formats a time in the time zone of the host, such as `2026-01-31T09:05:00.123+01:00`. */
function localTime(time: Date): string {
  const offset = -time.getTimezoneOffset();
  const pad = (value: number): string => String(Math.floor(value)).padStart(2, '0');
  const local = new Date(time.getTime() + offset * 60_000).toISOString().slice(0, -1);
  return local + (offset === 0 ? 'Z' : (offset < 0 ? '-' : '+') + pad(Math.abs(offset) / 60) + ':' + pad(Math.abs(offset) % 60));
}

function goArchitecture(): string {
  const names: Readonly<Record<string, string>> = { x64: 'amd64', ia32: '386', ppc64: 'ppc64le' };
  return names[arch()] ?? arch();
}

async function readSwitch(path: string): Promise<boolean> {
  return readFile(path, 'utf8').then((text) => text.trim() === '1', () => false);
}
