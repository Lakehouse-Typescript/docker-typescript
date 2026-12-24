import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { type Writable } from 'node:stream';
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { containerLogEventsPath, ContainerLogWriter } from './log-writer.js';
import { parseLogConfig } from './log-config.js';
import { type LogPluginClient, pluginCanRead, readPluginLogs, type PluginReadOptions } from './log-plugin.js';
import { driverLogPath, logAttributes } from './log-format.js';
import { logSegmentsDirectory } from './log-storage.js';
import { resolveCdiDeviceRequests } from './cdi.js';
import { ImageEngineError } from '../images/errors.js';
import { commandStartFailure } from './command-errors.js';
import { removeOwnershipFile } from '../images/root-ownership.js';
import { networkAttachments, type ContainerNetwork, type ContainerLink, type StoredContainer } from './types.js';
import { ContainerStore } from './store.js';
import { StartupOutput } from './startup-output.js';
import { settleBeforeTimeout } from './timeout.js';
import { answerNetworkDnsRequest, hasEmbeddedDns } from './network-dns.js';
import { RootlessNamespaceManager } from './rootless-namespace.js';
import { RootlessPortProxies } from './rootless-port-proxy.js';
import { defaultEnvironment, mergeEnvironment } from './environment.js';
import { findContainerOomEventPath, monitorOomEvents, waitForOomHook, type OomMonitor } from './oom-monitor.js';
import { OOM_HOOK_PID, OOM_HOOK_READY } from './oom-hook.js';
import { retainedOomSlice, SystemdOomTracker } from './systemd-oom.js';
import { linuxCapabilities, normalizeCapability } from './capabilities.js';
import { buildSeccomp, parseSecurityOptions } from './security-options.js';
import { resolveInitBinary } from './init-binary.js';
import { PublishedPorts } from './published-ports.js';
import {
  consoleBridgePaths,
  resizeConsoleBridge,
  startConsoleBridge,
  stopConsoleBridge,
  type ConsoleBridgePaths,
} from './console-bridge.js';

type OciSpec = Record<string, unknown>;
const OCI_RLIMIT_INFINITY_TOKEN = '__oci_rlimit_infinity__';
const OCI_RLIMIT_INFINITY_VALUE = '18446744073709551615';
export const DEFAULT_SHM_SIZE = 64 * 1024 * 1024;
const DEFAULT_CPU_PERIOD = 100_000;
const DEFAULT_MASKED_PATHS = [
  '/proc/acpi', '/proc/asound', '/proc/interrupts', '/proc/kcore', '/proc/keys', '/proc/latency_stats',
  '/proc/sched_debug', '/proc/scsi', '/proc/timer_list', '/proc/timer_stats',
  '/sys/devices/virtual/powercap', '/sys/firmware',
];
const TMPFS_BASE_FLAGS = new Set(['suid', 'nosuid', 'dev', 'nodev', 'exec', 'noexec', 'rw', 'ro']);
const DEFAULT_READONLY_PATHS = ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'];
type RuntimeOptions = Readonly<{ binary?: string; runtimeRoot?: string; cdiSpecDirs?: readonly string[]; initPath?: string }>;
type ChildExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;
type ChildRun = Readonly<{
  child: ChildProcess;
  stdin: Writable | undefined;
  consoleBridge: ChildProcess | undefined;
  consolePaths: ConsoleBridgePaths | undefined;
  exited: Promise<ChildExit>;
  handled: Promise<void>;
}>;

export function normalizeLinuxHostConfig(hostConfig: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...hostConfig };
  const shmSize = normalized.ShmSize;
  // Docker clients send 0 for the default size. A tmpfs mounted with size=0 has no limit.
  if (shmSize === undefined || shmSize === null || shmSize === 0) {normalized.ShmSize = DEFAULT_SHM_SIZE;}
  else if (typeof shmSize !== 'number' || !Number.isSafeInteger(shmSize) || shmSize < 0) {
    throw new ImageEngineError(400, 'HostConfig.ShmSize must be a non-negative safe integer number of bytes');
  }
  normalized.MaskedPaths = normalizePathList(normalized.MaskedPaths, 'HostConfig.MaskedPaths', DEFAULT_MASKED_PATHS);
  normalized.ReadonlyPaths = normalizePathList(normalized.ReadonlyPaths, 'HostConfig.ReadonlyPaths', DEFAULT_READONLY_PATHS);
  const oomScoreAdj = normalized.OomScoreAdj;
  if (oomScoreAdj === undefined || oomScoreAdj === null) {normalized.OomScoreAdj = 0;}
  else if (typeof oomScoreAdj !== 'number' || !Number.isInteger(oomScoreAdj) || oomScoreAdj < -1000 || oomScoreAdj > 1000) {
    throw new ImageEngineError(400, 'HostConfig.OomScoreAdj must be an integer from -1000 to 1000');
  }
  const umask = normalized.Umask;
  if (umask !== undefined && umask !== null
    && (typeof umask !== 'number' || !Number.isSafeInteger(umask) || umask < 0 || umask > 0xffff_ffff)) {
    throw new ImageEngineError(400, 'HostConfig.Umask must be an unsigned 32-bit integer');
  }
  if (umask === null) {delete normalized.Umask;}
  const cgroupParent = normalized.CgroupParent;
  if (cgroupParent === undefined || cgroupParent === null) {normalized.CgroupParent = '';}
  else if (typeof cgroupParent !== 'string' || cgroupParent.includes('\0') || cgroupParent.includes(':')
    || cgroupParent.split('/').includes('..')) {
    throw new ImageEngineError(400, 'HostConfig.CgroupParent must be a safe cgroup path');
  }
  const nanoCpus = normalized.NanoCpus;
  const swappiness = normalized.MemorySwappiness;
  if (swappiness !== undefined && swappiness !== null
    && (typeof swappiness !== 'number' || !Number.isSafeInteger(swappiness) || swappiness < -1 || swappiness > 100)) {
    throw new ImageEngineError(400, 'HostConfig.MemorySwappiness must be -1 or between 0 and 100');
  }
  if (nanoCpus === undefined || nanoCpus === null) {normalized.NanoCpus = 0;}
  else if (typeof nanoCpus !== 'number' || !Number.isSafeInteger(nanoCpus) || nanoCpus < 0) {
    throw new ImageEngineError(400, 'HostConfig.NanoCpus must be a non-negative safe integer');
  }
  for (const field of ['CpuPeriod', 'CpuQuota'] as const) {
    const value = normalized[field];
    if (value !== undefined && value !== null
      && (typeof value !== 'number' || !Number.isSafeInteger(value) || (field === 'CpuQuota' ? value < -1 : value < 0))) {
      throw new ImageEngineError(400, 'HostConfig.' + field + ' must be a valid integer');
    }
  }
  if (typeof normalized.NanoCpus === 'number' && normalized.NanoCpus > 0) {
    const period = typeof normalized.CpuPeriod === 'number' && normalized.CpuPeriod > 0
      ? normalized.CpuPeriod : DEFAULT_CPU_PERIOD;
    const quota = cpuQuotaForNanoCpus(normalized.NanoCpus, period);
    // Inspect reports the derived quota, so a matching value must stay valid when a container is recreated from it.
    if (normalized.CpuQuota && normalized.CpuQuota !== quota) {
      throw new ImageEngineError(400, 'Conflicting options: Nano CPUs and CPU Quota cannot both be set');
    }
    normalized.CpuPeriod = period;
    normalized.CpuQuota = quota;
  }
  const ipcMode = normalized.IpcMode;
  if (ipcMode === undefined || ipcMode === null || ipcMode === '') {normalized.IpcMode = 'private';}
  else if (typeof ipcMode !== 'string') {throw new ImageEngineError(400, 'HostConfig.IpcMode must be a string');}
  return normalized;
}

export class RuncRuntime {
  private readonly portProxies = new RootlessPortProxies();
  private readonly publishedPorts = new PublishedPorts();
  private logPlugins: LogPluginClient | undefined;

  setLogPluginClient(client: LogPluginClient): void {this.logPlugins = client;}

  async canReadPluginLogs(container: StoredContainer): Promise<boolean> {
    if (!this.logPlugins) {return false;}
    return pluginCanRead(this.logPlugins, parseLogConfig(container.hostConfig.LogConfig, true).driverName);
  }

  readPluginLogs(container: StoredContainer, options: PluginReadOptions) {
    if (!this.logPlugins) {throw new ImageEngineError(501, 'Logging plugins are unavailable');}
    return readPluginLogs(this.logPlugins, container, parseLogConfig(container.hostConfig.LogConfig, true), options);
  }

  private readonly rootlessNamespaces: RootlessNamespaceManager;
  private readonly binary: string;
  private readonly runtimeRoot: string;
  private readonly cdiSpecDirs: readonly string[];
  private readonly initPath: string | undefined;
  private readonly children = new Map<string, ChildRun>();
  private readonly starting = new Map<string, Promise<StoredContainer>>();
  private readonly stopRequested = new Set<string>();
  private readonly restartTimeouts = new Map<string, number>();
  private readonly restartDelays = new Map<string, AbortController>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly exits = new Map<string, Promise<void>>();
  private readonly oomMonitors = new Map<string, Promise<OomMonitor | undefined>>();
  private readonly systemdOom = new SystemdOomTracker();
  private shuttingDown = false;

  async reconcileUnsupervised(): Promise<void> {
    for (const container of await this.containers.list()) {
      if (this.shuttingDown) {return;}
      if (container.state.running && !this.children.has(container.id)) {
        await this.refreshState(container.id).then(async (current) => {
          if (current.state.running) {await this.publishedPorts.claim(current, true);}
        }).catch((error: unknown) => {
          console.error('Container state recovery failed:', container.id, errorMessage(error));
        });
      } else if (container.state.restarting && !this.children.has(container.id) && !this.restartDelays.has(container.id)) {
        const controller = new AbortController();
        this.restartDelays.set(container.id, controller);
        await this.restartAfterDelay(container.id, 0, container.state.exitCode, controller);
      }
    }
  }

  cancelPendingRestarts(): void {
    this.shuttingDown = true;
    for (const controller of this.restartDelays.values()) {controller.abort();}
    for (const monitor of this.oomMonitors.values()) {void monitor.then((current) => current?.close());}
    this.oomMonitors.clear();
  }

  async close(): Promise<void> {
    this.systemdOom.close();
    await this.publishedPorts.close();
  }

  async whenStartSettles(id: string): Promise<void> {
    await this.starting.get(id)?.catch(() => undefined);
  }

  async whenExitSettles(id: string): Promise<void> {
    await this.exits.get(id);
  }

  isStarting(id: string): boolean {
    return this.starting.has(id);
  }

  constructor(
    private readonly containers: ContainerStore,
    options: RuntimeOptions = {},
    private readonly onContainerExit?: (id: string) => Promise<void>,
    private readonly onContainerStart?: (id: string, automatic: boolean) => Promise<void>,
    private readonly onContainerSignal?: (container: StoredContainer, signal: number) => void,
    private readonly onContainerOom?: (container: StoredContainer) => void,
  ) {
    this.rootlessNamespaces = new RootlessNamespaceManager(containers.dataRoot);
    this.binary = options.binary ?? 'runc';
    this.runtimeRoot = options.runtimeRoot ?? join(containers.dataRoot, 'runc');
    this.cdiSpecDirs = options.cdiSpecDirs ?? ['/etc/cdi', '/var/run/cdi'];
    this.initPath = options.initPath;
  }

  async createBundle(container: StoredContainer): Promise<void> {
    const config = container.config;
    const imageConfig = getObject(container.imageConfig as unknown as Record<string, unknown>, 'config');
    const hostConfig = container.hostConfig;
    const initBinary = hostConfig.Init === true ? await resolveInitBinary(this.initPath) : undefined;
    const deviceConfig = await buildDeviceConfiguration(hostConfig, this.cdiSpecDirs);
    const namespaceConfig = await buildNamespaceConfiguration(hostConfig, container.network, this.containers);
    const sysctls = buildSysctls(hostConfig, container.network);
    const cgroupsPath = await buildCgroupsPath(hostConfig, container.id);
    const annotations = buildAnnotations(hostConfig);
    const privileged = booleanValue(hostConfig, 'Privileged', false);
    const security = parseSecurityOptions(hostConfig.SecurityOpt);
    const capabilities = defaultCapabilities(privileged, hostConfig);
    const seccomp = buildSeccomp(security, privileged, capabilities.bounding ?? []);
    const hostname = stringValue(config, 'Hostname') || container.id.slice(0, 12);
    const terminal = booleanValue(config, 'Tty', false);
    const resolvedUser = await resolveUser(
      stringValue(config, 'User') ?? stringValue(imageConfig, 'User') ?? '',
      container.rootfsPath,
      hostConfig.GroupAdd,
    );
    const cdiAdditionalGids = [...new Set([...resolvedUser.additionalGids, ...deviceConfig.additionalGids])];
    const processConfig = {
      terminal,
      ...(terminal ? { consoleSize: initialConsoleSize(hostConfig) } : {}),
      user: {
        ...resolvedUser,
        additionalGids: cdiAdditionalGids,
        ...(typeof hostConfig.Umask === 'number' ? { umask: hostConfig.Umask } : {}),
      },
      args: initBinary ? ['/dev/init', '--', container.path, ...container.args] : [container.path, ...container.args],
      env: mergeEnvironment(
        defaultEnvironment(hostname, terminal),
        [...await legacyLinkEnvironment(this.containers, container), ...stringArray(imageConfig, 'Env'),
          ...stringArray(config, 'Env'), ...deviceConfig.env],
      ),
      cwd: stringValue(config, 'WorkingDir') ?? stringValue(imageConfig, 'WorkingDir') ?? '/',
      capabilities,
      noNewPrivileges: security.noNewPrivileges ?? !privileged,
      ...(security.appArmorProfile && security.appArmorProfile !== 'unconfined' ? { apparmorProfile: security.appArmorProfile } : {}),
      ...((process.getuid?.() ?? 0) !== 0 && numberValue(hostConfig, 'OomScoreAdj') === 0
        ? {} : { oomScoreAdj: numberValue(hostConfig, 'OomScoreAdj') }),
      rlimits: buildRlimits(hostConfig),
    };
    const networkMode = container.network.mode;
    const processUid = process.getuid?.() ?? 0;
    const processGid = process.getgid?.() ?? 0;
    const linux: Record<string, unknown> = {
      namespaces: [
        ...(processUid === 0 ? [] : [container.network.rootlessNamespace
          ? { type: 'user', path: '/proc/' + container.network.rootlessNamespace.pid + '/ns/user' }
          : { type: 'user' }]),
        ...namespaceConfig.namespaces,
      ],
      ...(seccomp ? { seccomp } : {}),
      resources: await buildLinuxResources(hostConfig, deviceConfig.permissions),
      cgroupsPath,
      ...buildPathRestrictions(hostConfig),
      ...(deviceConfig.devices.length > 0 ? { devices: deviceConfig.devices } : {}),
      ...(deviceConfig.netDevices.length > 0 ? { netDevices: cdiNetDeviceMap(deviceConfig.netDevices) } : {}),
      ...(deviceConfig.intelRdt ? { intelRdt: deviceConfig.intelRdt } : {}),
    };
    if (processUid !== 0) {
      if (!container.network.rootlessNamespace) {
        linux.uidMappings = [{ containerID: 0, hostID: processUid, size: 1 }];
        linux.gidMappings = [{ containerID: 0, hostID: processGid, size: 1 }];
      }
      linux.sysctl = sysctls;
    } else if (Object.keys(sysctls).length > 0) {
      linux.sysctl = sysctls;
    }
    const spec: OciSpec = {
      ociVersion: '1.3.0',
      ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      process: processConfig,
      root: { path: container.snapshotter === 'containerd-native' ? await realpath(container.rootfsPath) : container.rootfsPath,
        readonly: booleanValue(hostConfig, 'ReadonlyRootfs', false) },
      ...(!namespaceConfig.useHostUts ? { hostname } : {}),
      mounts: mergeCdiMounts(buildMounts(container, namespaceConfig.shmSource, security.writableCgroups), [...deviceConfig.mounts,
        ...(initBinary ? [{ destination: '/dev/init', type: 'bind', source: initBinary, options: ['bind', 'ro', 'nosuid', 'nodev'] }] : [])]),
      linux,
    };
    await mkdir(container.bundlePath, { recursive: true, mode: 0o700 });
    const hooks: Record<string, readonly Record<string, unknown>[]> = { ...deviceConfig.hooks };
    if (networkMode === 'bridge' || networkMode === 'none') {
      const runtimeFilesPath = dirname(container.pidPath);
      const slirpPidPath = join(runtimeFilesPath, 'slirp.pid');
      const dnsStatePath = join(runtimeFilesPath, 'network-dns.json');
      const dnsPidPath = join(runtimeFilesPath, 'network-dns.pid');
      const networkPlanPath = join(container.bundlePath, 'network-plan.json');
      await writeFile(networkPlanPath, JSON.stringify({ ...container.network, containerId: container.id, slirpPidPath, dnsStatePath, dnsPidPath }), { mode: 0o600 });
      const hookPath = fileURLToPath(new URL('./network-hook.js', import.meta.url));
      const path = process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin';
      const hookPhase = container.network.rootlessNamespace ? 'createContainer' : 'createRuntime';
      hooks[hookPhase] = [...(hooks[hookPhase] ?? []), { path: process.execPath, args: [process.execPath, hookPath], env: ['PATH=' + path] }];
    }
    if (cgroupsPath.includes(':')) {
      const hookPath = fileURLToPath(new URL('./oom-hook.js', import.meta.url));
      hooks.createRuntime = [...(hooks.createRuntime ?? []), { path: process.execPath, args: [process.execPath, hookPath] }];
    }
    if (Object.keys(hooks).length > 0) {spec.hooks = hooks;}
    await writeFile(join(container.bundlePath, 'config.json'), serializeOciSpec(spec), { mode: 0o600 });
  }

  async updateNetworkPlan(container: StoredContainer, network: ContainerNetwork): Promise<void> {
    const path = join(container.bundlePath, 'network-plan.json');
    const runtimeFilesPath = dirname(container.pidPath);
    let slirpPidPath = join(runtimeFilesPath, 'slirp.pid');
    let dnsStatePath = join(runtimeFilesPath, 'network-dns.json');
    let dnsPidPath = join(runtimeFilesPath, 'network-dns.pid');
    try {
      const value: unknown = JSON.parse(await readFile(path, 'utf8')) as unknown;
      if (isRecord(value)) {
        if (typeof value.slirpPidPath === 'string') {slirpPidPath = value.slirpPidPath;}
        if (typeof value.dnsStatePath === 'string') {dnsStatePath = value.dnsStatePath;}
        if (typeof value.dnsPidPath === 'string') {dnsPidPath = value.dnsPidPath;}
      }
    } catch (error) {
      if (!isMissingFile(error)) {throw error;}
    }
    const temporaryPath = path + '.tmp-' + randomUUID();
    try {
      await writeFile(temporaryPath, JSON.stringify({ ...network, containerId: container.id, slirpPidPath, dnsStatePath, dnsPidPath }), { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }

  async start(container: StoredContainer, automatic = false): Promise<StoredContainer> {
    const exiting = this.exits.get(container.id);
    if (exiting) {
      await exiting;
      container = await this.containers.get(container.id);
    }
    if (this.starting.has(container.id)) {throw new ImageEngineError(304, 'Container is already starting');}
    const operation = this.startContainer(container, automatic);
    this.starting.set(container.id, operation);
    try {return await operation;}
    finally {if (this.starting.get(container.id) === operation) {this.starting.delete(container.id);}}
  }

  async shutdownRootlessNamespace(): Promise<void> {
    await this.rootlessNamespaces.shutdown();
  }

  async ensureRootlessTransport(namespace: NonNullable<ContainerNetwork['rootlessNamespace']>, ipv6: boolean): Promise<void> {
    const current = await this.rootlessNamespaces.ensure(ipv6);
    if (current.pid !== namespace.pid) {throw new Error('The rootless network namespace has changed');}
  }

  private async startContainer(container: StoredContainer, automatic: boolean): Promise<StoredContainer> {
    if (container.state.running || this.children.has(container.id)) {
      throw new ImageEngineError(304, 'Container is already running');
    }
    if (automatic && this.stopRequested.has(container.id)) {return this.containers.get(container.id);}
    if (!automatic) {
      this.stopRequested.delete(container.id);
      this.restartTimeouts.delete(container.id);
    }
    if ((process.getuid?.() ?? 0) !== 0 && (container.network.mode === 'none'
      || (container.network.mode === 'bridge' && container.network.rootless && container.network.bridgeName))) {
      const namespace = await this.rootlessNamespaces.ensure(
        networkAttachments(container.network, container.id).some((endpoint) => Boolean(endpoint.ipv6Address)),
        container.network.mode !== 'none',
      );
      if (container.network.rootlessNamespace?.pid !== namespace.pid) {
        container = { ...container, network: { ...container.network, rootless: true, rootlessNamespace: namespace } };
        await this.containers.save(container);
        await this.createBundle(container);
      }
    }
    await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
    await rm(container.pidPath, { force: true });
    await Promise.all([OOM_HOOK_PID, OOM_HOOK_READY].map((name) => rm(join(container.bundlePath, name), { force: true })));
    await this.deleteRuntimeState(container.id).catch(() => undefined);

    const logging = parseLogConfig(container.hostConfig.LogConfig, true);
    const attributes = logging.type === 'none' ? {} : logAttributes(logging.options, container);
    const logWriter = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, container.hostConfig.LogConfig, attributes, container.id.slice(0, 12),
      { container, ...(this.logPlugins ? { client: this.logPlugins } : {}) });
    const startedAt = new Date().toISOString();
    let runtimeLog: Awaited<ReturnType<typeof open>> | undefined;
    const terminal = booleanValue(container.config, 'Tty', false);
    const consolePaths = terminal ? consoleBridgePaths(this.containers.dataRoot, container.id) : undefined;
    let consoleBridge: ChildProcess | undefined;
    let child: ChildProcess;
    let childExited: ChildRun['exited'];
    const startupOutput = terminal ? undefined : new StartupOutput();
    try {
      await this.prepareOomSlice(container);
      await this.publishedPorts.claim(container);
      await this.portProxies.start(container);
      runtimeLog = await open(container.runtimeLogPath, 'w', 0o600);
      if (terminal && consolePaths) {
        consoleBridge = await startConsoleBridge(
          consolePaths,
          booleanValue(container.config, 'OpenStdin', false),
          'pipe',
          runtimeLog.fd,
          initialConsoleSize(container.hostConfig),
        );
        consoleBridge.stdout?.pipe(logWriter.stdout);
      }
      const runtimeArgs = [
        '--root', this.runtimeRoot,
        '--log', container.runtimeLogPath,
        '--log-format', 'json',
        'run', '--keep', '--pid-file', container.pidPath,
        ...(consolePaths ? ['--detach'] : []),
        ...(consolePaths ? ['--console-socket', consolePaths.consoleSocketPath] : []),
        '--bundle', container.bundlePath,
        container.id,
      ];
      const supervisor = fileURLToPath(new URL('./tty-supervisor.py', import.meta.url));
      child = spawn(consolePaths ? process.env.PYTHON ?? 'python3' : this.binary, consolePaths
        ? [supervisor, container.pidPath, this.binary, ...runtimeArgs] : runtimeArgs, {
        stdio: terminal
          ? ['ignore', 'ignore', runtimeLog.fd]
          : [booleanValue(container.config, 'OpenStdin', false) ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: process.env,
      });
      childExited = waitForExit(child);
      void childExited.catch(() => undefined);
      if (!terminal) {
        for (const name of ['stdout', 'stderr'] as const) {
          const source = child[name];
          const sink = logWriter[name];
          if (source) {startupOutput?.add(source, (chunk) => {sink.write(chunk);}, () => {source.pipe(sink);});}
        }
      }
    } catch (error) {
      await this.releaseOomSlice(container);
      await this.portProxies.stop(container.id);
      await this.publishedPorts.release(container.id);
      if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
      await logWriter.close().catch(() => undefined);
      throw error;
    } finally {
      await runtimeLog?.close();
    }

    const exited = childExited.then(async (result) => {
      if (consoleBridge) {await settleBeforeTimeout(waitForChild(consoleBridge), 1_000);}
      if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
      await startupOutput?.decided;
      await logWriter.close().catch(() => undefined);
      return result;
    }, async (error: unknown) => {
      if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
      await logWriter.close().catch(() => undefined);
      throw error;
    });
    let publishStart = (): void => undefined;
    const startPublished = new Promise<void>((resolve) => {publishStart = resolve;});
    const startupHooks = new AbortController();
    if (container.network.rootlessNamespace && hasEmbeddedDns(container.network, container.id)) {
      const runtimeFilesPath = dirname(container.pidPath);
      void answerNetworkDnsRequest(join(runtimeFilesPath, 'network-dns.json'), join(runtimeFilesPath, 'network-dns.pid'), startupHooks.signal)
        .catch((error: unknown) => {console.error('Container DNS service failed:', container.id, errorMessage(error));});
    }
    void waitForOomHook(container.bundlePath, (pid) => this.monitorContainerOom(container, pid, startedAt, startPublished), startupHooks.signal)
      .catch(() => undefined);
    const handled = exited.then(async ({ code, signal }) => {
      await startPublished;
      await this.onExit(container.id, code, signal, startedAt);
    }, () => undefined);
    const running: ChildRun = {
      child,
      stdin: terminal ? consoleBridge?.stdin ?? undefined : child.stdin ?? undefined,
      consoleBridge,
      consolePaths,
      exited,
      handled,
    };
    this.children.set(container.id, running);
    child.unref();

    let pid: number;
    try {
      pid = await this.waitForPid(container.pidPath, childExited);
      startupOutput?.release();
    } catch (error) {
      // The runtime error is part of the start failure, so it does not belong in the container log.
      startupOutput?.discard();
      publishStart();
      const monitor = await this.oomMonitors.get(container.id);
      this.oomMonitors.delete(container.id);
      monitor?.close();
      await this.releaseOomSlice(container);
      this.children.delete(container.id);
      await this.portProxies.stop(container.id);
      await this.publishedPorts.release(container.id);
      if (child.exitCode === null && child.signalCode === null) {child.kill('SIGKILL');}
      if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
      const details = await runtimeFailureMessage(container.runtimeLogPath);
      const failure = commandStartFailure(details ?? '');
      if (failure) {
        await this.containers.update(container.id, (saved) => ({
          ...saved, state: { ...saved.state, exitCode: failure.exitCode, error: details! },
        }));
        throw new ImageEngineError(400, details!, { cause: error });
      }
      if (details) {throw new ImageEngineError(500, details, { cause: error });}
      throw error;
    } finally {startupHooks.abort();}
    await this.monitorContainerOom(container, pid, startedAt, startPublished);
    try {
      const updated = await this.containers.update(container.id, (saved) => {
        if (!this.children.has(container.id)) {return saved;}
        const { restartAfterDaemonShutdown: _restartAfterDaemonShutdown, ...state } = saved.state;
        return {
          ...saved,
          state: {
            ...state,
            status: 'running' as const,
            running: true,
            paused: false,
            restarting: false,
            manuallyStopped: false,
            oomKilled: false,
            restartCount: automatic ? saved.state.restartCount ?? 0 : 0,
            pid,
            error: '',
            startedAt,
            finishedAt: '0001-01-01T00:00:00Z',
          },
        };
      });
      if (updated.state.running && this.onContainerStart) {
        await this.onContainerStart(container.id, automatic).catch(() => undefined);
      }
      return updated;
    } finally {
      publishStart();
    }
  }

  async stop(container: StoredContainer, signal = 'SIGTERM', timeoutSeconds = 10): Promise<StoredContainer> {
    const stopSignal = normalizeSignal(signal);
    const exiting = this.exits.get(container.id);
    if (exiting) {
      await exiting;
      container = await this.containers.get(container.id);
    }
    this.restartDelays.get(container.id)?.abort();
    const starting = this.starting.get(container.id);
    if (starting) {
      this.stopRequested.add(container.id);
      await starting.catch(() => undefined);
      container = await this.containers.get(container.id);
    }
    const childRun = this.children.get(container.id);
    if (!container.state.running && !childRun) {
      if (!container.state.restarting) {return container;}
      this.stopRequested.add(container.id);
      const current = await this.containers.get(container.id);
      const stopped = {
        ...current,
        state: {
          ...current.state,
          status: 'exited' as const,
          running: false,
          restarting: false,
          manuallyStopped: true,
          pid: 0,
          finishedAt: new Date().toISOString(),
        },
      };
      await this.containers.save(stopped);
      return stopped;
    }
    this.stopRequested.add(container.id);
    await this.containers.update(container.id, (current) => ({ ...current, state: { ...current.state, manuallyStopped: true } }));
    let signalFailed = false;
    try {await this.runRunc(['kill', container.id, stopSignal]);}
    catch {signalFailed = true;}
    if (!signalFailed) {
      if (container.state.paused) {await this.resumeAfterSignal(container);}
      this.onContainerSignal?.(container, signalNumber(stopSignal));
    }
    const waitSeconds = signalFailed && timeoutSeconds >= 0 ? 2 : timeoutSeconds;
    if (childRun) {
      const result = waitSeconds < 0
        ? await childRun.exited
        : await settleBeforeTimeout(childRun.exited, Math.max(0, waitSeconds) * 1000);
      if (result === null) {
        try {
          await this.runRunc(['kill', container.id, 'SIGKILL']);
          if (container.state.paused) {await this.resumeAfterSignal(container);}
          this.onContainerSignal?.(container, osConstants.signals.SIGKILL);
        } catch { /* The process may already be exiting. */ }
        if (await settleBeforeTimeout(childRun.handled, 10_000) === null) {
          throw new ImageEngineError(500, 'Container did not stop after receiving SIGKILL');
        }
      } else {
        await childRun.handled;
      }
    } else {
      const deadline = waitSeconds < 0 ? Infinity : Date.now() + Math.max(0, waitSeconds) * 1000;
      let killed = false;
      let killDeadline = Infinity;
      for (;;) {
        const state = await runtimeState(this.binary, this.runtimeRoot, container.id);
        if (state.status === 'stopped') {break;}
        if (!killed && Date.now() >= deadline) {
          await this.runRunc(['kill', container.id, 'SIGKILL']);
          if (container.state.paused) {await this.resumeAfterSignal(container);}
          this.onContainerSignal?.(container, osConstants.signals.SIGKILL);
          killed = true;
          killDeadline = Date.now() + 5_000;
        } else if (killed && Date.now() >= killDeadline) {
          throw new ImageEngineError(500, 'Container did not stop after receiving SIGKILL');
        }
        await delay(50);
      }
    }
    return this.refreshState(container.id);
  }

  async signal(container: StoredContainer, signal: string): Promise<void> {
    const normalized = normalizeSignal(signal);
    const exiting = this.exits.get(container.id);
    if (exiting) {
      await exiting;
      container = await this.containers.get(container.id);
    }
    if (!container.state.running && !container.state.restarting) {throw new ImageEngineError(409, 'Container is not running');}
    const configured = stringValue(container.config, 'StopSignal');
    const cancelRestart = signalNumber(normalized) === osConstants.signals.SIGKILL || !configured
      || signalNumber(normalized) === signalNumber(normalizeSignal(configured));
    if (cancelRestart) {
      this.stopRequested.add(container.id);
      this.restartDelays.get(container.id)?.abort();
    }
    await this.containers.update(container.id, (current) => ({ ...current, state: { ...current.state, manuallyStopped: true } }));
    if (container.state.restarting) {
      if (cancelRestart) {await this.stop(container, normalized, 0);}
      return;
    }
    try {await this.runRunc(['kill', container.id, normalized]);}
    catch (error) {
      if (cancelRestart) {this.stopRequested.delete(container.id);}
      throw error;
    }
    if (container.state.paused && cancelRestart) {await this.resumeAfterSignal(container);}
    this.onContainerSignal?.(container, signalNumber(normalized));
  }

  async waitAfterKill(id: string): Promise<void> {
    const exiting = this.exits.get(id);
    if (exiting) {await exiting; return;}
    const child = this.children.get(id);
    if (child) {
      if (await settleBeforeTimeout(child.handled, 10_000) === null) {throw new ImageEngineError(500, 'Container did not exit after receiving SIGKILL');}
    } else {
      const deadline = Date.now() + 10_000;
      while ((await this.refreshState(id).catch((error: unknown) => {
        if (error instanceof ImageEngineError && error.statusCode === 404) {return undefined;}
        throw error;
      }))?.state.running) {
        if (Date.now() >= deadline) {throw new ImageEngineError(500, 'Container did not exit after receiving SIGKILL');}
        await delay(50);
      }
    }
  }

  private async resumeAfterSignal(container: StoredContainer): Promise<void> {
    try {await this.runRunc(['resume', container.id]);}
    catch {return;}
    await this.containers.update(container.id, (current) => current.state.running && current.state.paused
      && current.state.startedAt === container.state.startedAt
      ? { ...current, state: { ...current.state, status: 'running', paused: false } } : current).catch(() => undefined);
  }

  async updateResources(container: StoredContainer, hostConfig: Record<string, unknown>, updatedFields: readonly string[]): Promise<void> {
    const configPath = join(container.bundlePath, 'config.json');
    let value: unknown;
    try {value = JSON.parse(await readFile(configPath, 'utf8')) as unknown;}
    catch (error) {throw new ImageEngineError(500, 'Could not read the container runtime configuration', { cause: error });}
    if (!isRecord(value) || !isRecord(value.linux)) {
      throw new ImageEngineError(500, 'Container runtime configuration has no Linux settings');
    }

    const deviceConfig = await buildDeviceConfiguration(hostConfig, this.cdiSpecDirs);
    const resources = await buildLinuxResources(hostConfig, deviceConfig.permissions);
    if (container.state.running) {
      const resourcesPath = join(container.bundlePath, '.resources-' + randomUUID() + '.json');
      try {
        await writeFile(resourcesPath, JSON.stringify(await buildLinuxResources(hostConfig, undefined, new Set(updatedFields))), { flag: 'wx', mode: 0o600 });
        await this.runRunc(['update', container.id, '--resources', resourcesPath]);
      } finally {
        await rm(resourcesPath, { force: true });
      }
    }

    const temporaryPath = configPath + '.tmp-' + randomUUID();
    try {
      await writeFile(temporaryPath, serializeOciSpec({ ...value, linux: { ...value.linux, resources } }), { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, configPath);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }

  stdin(id: string): Writable | undefined {
    const stdin = this.children.get(id)?.stdin;
    return stdin && !stdin.destroyed ? stdin : undefined;
  }

  async resize(container: StoredContainer, height: number, width: number): Promise<void> {
    if (!booleanValue(container.config, 'Tty', false)) {throw new ImageEngineError(409, 'Container does not have a TTY');}
    if (!container.state.running) {throw new ImageEngineError(409, 'Container is not running');}
    await resizeConsoleBridge(consoleBridgePaths(this.containers.dataRoot, container.id), { height, width });
  }

  async pause(container: StoredContainer): Promise<StoredContainer> {
    if (!container.state.running) {throw new ImageEngineError(409, 'Container is not running');}
    await this.runRunc(['pause', container.id]);
    return this.containers.update(container.id, (current) => current.state.running
      ? { ...current, state: { ...current.state, status: 'paused' as const, paused: true } } : current);
  }

  async resume(container: StoredContainer): Promise<StoredContainer> {
    if (!container.state.paused) {throw new ImageEngineError(409, 'Container is not paused');}
    await this.runRunc(['resume', container.id]);
    return this.containers.update(container.id, (current) => current.state.running
      ? { ...current, state: { ...current.state, status: 'running' as const, paused: false } } : current);
  }

  async remove(container: StoredContainer): Promise<void> {
    if (this.starting.has(container.id)) {throw new ImageEngineError(409, 'Container is starting');}
    await this.whenExitSettles(container.id);
    container = await this.containers.get(container.id);
    this.stopRequested.add(container.id);
    this.restartDelays.get(container.id)?.abort();
    if (container.state.running) {
      await this.stop(container, 'SIGKILL', 0);
    }
    await this.deleteRuntimeState(container.id).catch(() => undefined);
    await this.releaseOomSlice(container);
    const consolePaths = consoleBridgePaths(this.containers.dataRoot, container.id);
    await stopConsoleBridge(this.children.get(container.id)?.consoleBridge, consolePaths).catch(() => undefined);
    await Promise.all([
      rm(container.bundlePath, { recursive: true, force: true }),
      rm(container.rootfsPath, { recursive: true, force: true }),
      removeOwnershipFile(container.rootfsPath),
      rm(container.stdoutPath, { force: true }),
      rm(container.stderrPath, { force: true }),
      rm(containerLogEventsPath(container.stdoutPath), { force: true }),
      rm(logSegmentsDirectory(container.stdoutPath), { recursive: true, force: true }),
      rm(driverLogPath(container, 'json-file'), { force: true }),
      rm(driverLogPath(container, 'local'), { force: true }),
      rm(container.runtimeLogPath, { force: true }),
      rm(container.pidPath, { force: true }),
    ]);
    this.stopRequested.delete(container.id);
    this.restartTimeouts.delete(container.id);
  }

  async refreshState(reference: string): Promise<StoredContainer> {
    const container = await this.containers.get(reference);
    const exiting = this.exits.get(container.id);
    if (exiting) {
      await exiting;
      return this.containers.get(container.id);
    }
    const childRun = this.children.get(container.id);
    if (childRun) {
      const state = await runtimeState(this.binary, this.runtimeRoot, container.id).catch(() => undefined);
      if (state?.status === 'paused') {
        return this.updateObservedState(container, (current) => ({ ...current, status: 'paused', running: true, paused: true, pid: state.pid }));
      }
      if (state?.status === 'running' && !container.state.running) {
        return this.updateObservedState(container, (current) => ({ ...current, status: 'running', running: true, pid: state.pid }));
      }
      return container;
    }

    const state = await runtimeState(this.binary, this.runtimeRoot, container.id).catch(() => undefined);
    if (state?.status === 'running' || state?.status === 'paused') {
      const status = state.status;
      await this.monitorContainerOom(container, state.pid, container.state.startedAt, Promise.resolve());
      return this.updateObservedState(container, (current) => ({
          ...current,
          status,
          running: true,
          paused: status === 'paused',
          pid: state.pid,
      }));
    }
    if (state?.status === 'stopped' && container.state.running) {
      let recovery = this.recoveries.get(container.id);
      if (!recovery) {
        recovery = (async () => {
          const current = await this.containers.get(container.id);
          if (this.children.has(container.id) || !current.state.running || current.state.pid !== container.state.pid) {return;}
          await this.onExit(container.id, 255, null);
        })();
        this.recoveries.set(container.id, recovery);
      }
      try {await recovery;}
      finally {if (this.recoveries.get(container.id) === recovery) {this.recoveries.delete(container.id);}}
      return this.containers.get(container.id);
    }
    return container;
  }

  private async updateObservedState(
    observed: StoredContainer,
    update: (state: StoredContainer['state']) => StoredContainer['state'],
  ): Promise<StoredContainer> {
    return this.containers.update(observed.id, (current) => {
      if (current.state.startedAt !== observed.state.startedAt || current.state.pid !== observed.state.pid
        || current.state.status !== observed.state.status) {return current;}
      return { ...current, state: update(current.state) };
    });
  }

  async deleteRuntimeState(id: string): Promise<void> {
    await this.runRunc(['delete', '--force', id]);
  }

  private async waitForPid(pidPath: string, exited: ChildRun['exited']): Promise<number> {
    // The runtime reports its own failures by exiting, so this only ends a start that hangs. A busy host can need many seconds.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const value = Number((await readFile(pidPath, 'utf8')).trim());
        if (Number.isSafeInteger(value) && value > 0) {return value;}
      } catch (error) {
        if (!isMissingFile(error)) {throw error;}
      }
      const result = await settleBeforeTimeout(exited, 20);
      if (result !== null) {
        const reportedPid = (await readFile(pidPath, 'utf8').catch(() => '')).trim();
        const pid = Number(reportedPid);
        if (Number.isSafeInteger(pid) && pid > 0) {return pid;}
        throw new ImageEngineError(500, 'Container runtime exited before starting the container (exit code '
          + (result.code ?? result.signal ?? 'unknown') + (reportedPid ? ', reported PID ' + reportedPid : '') + ')');
      }
    }
    throw new ImageEngineError(500, 'Container runtime did not report a process ID');
  }

  private onExit(id: string, code: number | null, signal: NodeJS.Signals | null, startedAt?: string): Promise<void> {
    const existing = this.exits.get(id);
    if (existing) {return existing;}
    const operation = this.handleExit(id, code, signal, startedAt);
    this.exits.set(id, operation);
    void operation.finally(() => {
      if (this.exits.get(id) === operation) {this.exits.delete(id);}
    }).catch(() => undefined);
    return operation;
  }

  private monitorContainerOom(container: StoredContainer, pid: number, startedAt: string, ready: Promise<void>): Promise<void> {
    const { id } = container;
    const existing = this.oomMonitors.get(id);
    if (existing) {return existing.then(() => undefined);}
    const monitor = (async () => {
      const path = await findContainerOomEventPath(pid, id, container.bundlePath);
      if (!path) {return undefined;}
      let reported = false;
      const report = (): void => {
        if (reported) {return;}
        reported = true;
        void ready.then(() => this.recordContainerOom(id, startedAt)).catch(() => undefined);
      };
      const kernel = await monitorOomEvents(path, report);
      const unit = basename(dirname(path));
      const parent = basename(dirname(dirname(path)));
      const slice = path.endsWith('/memory.events') && retainedOomSlice(parent + ':docker:' + id, id);
      const retained = slice ? await monitorOomEvents(join(dirname(dirname(path)), 'memory.events'), report) : undefined;
      const scope = !retained && unit.endsWith('.scope') ? await this.systemdOom.open(unit) : undefined;
      const check = async (final = false): Promise<boolean> => {
        const killed = await kernel.check() || await retained?.check() || await scope?.check(final) || false;
        if (killed) {report();}
        return killed;
      };
      const timer = scope ? setInterval(() => {void check().catch(() => undefined);}, 5_000) : undefined;
      timer?.unref();
      return { check, close: () => {kernel.close(); retained?.close(); scope?.close(); if (timer) {clearInterval(timer);}} };
    })().catch(() => undefined);
    this.oomMonitors.set(id, monitor);
    return monitor.then(() => undefined);
  }

  private async prepareOomSlice(container: StoredContainer): Promise<void> {
    const group = await buildCgroupsPath(container.hostConfig, container.id);
    if (!group.includes(':')) {return;}
    const path = join(container.bundlePath, 'config.json');
    let content: string;
    try {content = await readFile(path, 'utf8');}
    catch (error) {if (isMissingFile(error)) {return;} throw error;}
    const spec: unknown = JSON.parse(content);
    if (!isRecord(spec) || !isRecord(spec.linux)) {throw new Error('Missing Linux configuration');}
    await this.releaseOomSlice(container);
    const prepared = await this.systemdOom.prepare(group, container.id);
    try {
      if (spec.linux.cgroupsPath === prepared) {return;}
      const temporary = path + '.tmp-' + randomUUID();
      try {
        await writeFile(temporary, serializeOciSpec({ ...spec, linux: { ...spec.linux, cgroupsPath: prepared } }),
          { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {await rm(temporary, { force: true });}
    } catch (error) {
      const slice = retainedOomSlice(prepared, container.id);
      if (slice) {await this.systemdOom.release(slice);}
      throw error;
    }
  }

  private async releaseOomSlice(container: StoredContainer): Promise<void> {
    try {
      const spec: unknown = JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8'));
      if (!isRecord(spec) || !isRecord(spec.linux) || typeof spec.linux.cgroupsPath !== 'string') {return;}
      const slice = retainedOomSlice(spec.linux.cgroupsPath, container.id);
      if (slice) {await this.systemdOom.release(slice);}
    } catch { /* The bundle may already have been removed. */ }
  }

  private async recordContainerOom(id: string, startedAt: string): Promise<void> {
    let changed = false;
    const container = await this.containers.update(id, (current) => {
      if (current.state.startedAt !== startedAt || current.state.oomKilled) {return current;}
      changed = true;
      return { ...current, state: { ...current.state, oomKilled: true } };
    });
    if (changed) {this.onContainerOom?.(container);}
  }

  private async handleExit(id: string, code: number | null, signal: NodeJS.Signals | null, startedAt?: string): Promise<void> {
    const childRun = this.children.get(id);
    this.children.delete(id);
    try {
      await this.portProxies.stop(id);
      if (childRun?.consoleBridge && childRun.consolePaths) {
        await settleBeforeTimeout(waitForChild(childRun.consoleBridge), 1_000);
        if (childRun.consoleBridge.exitCode === null && childRun.consoleBridge.signalCode === null) {
          childRun.consoleBridge.kill('SIGTERM');
        }
        await rm(childRun.consolePaths.directory, { recursive: true, force: true });
      }
      const container = await this.containers.get(id);
      const monitor = await this.oomMonitors.get(id);
      this.oomMonitors.delete(id);
      if (monitor) {
        const killed = await monitor.check(true);
        monitor.close();
        if (killed) {await this.recordContainerOom(id, startedAt ?? container.state.startedAt).catch(() => undefined);}
      }
      await this.releaseOomSlice(container);
      const exitCode = code ?? signalExitCode(signal);
      const elapsed = Date.now() - Date.parse(startedAt ?? container.state.startedAt);
      if (elapsed >= 10_000) {this.restartTimeouts.delete(id);}
      const shouldRestart = !this.stopRequested.has(id) && shouldApplyRestartPolicy(container, exitCode);
      if (!shouldRestart) {this.restartTimeouts.delete(id);}
      await this.containers.update(id, (current) => ({
        ...current,
        state: {
          ...current.state,
          status: shouldRestart ? 'restarting' as const : 'exited' as const,
          running: false,
          paused: false,
          restarting: shouldRestart,
          pid: 0,
          startedAt: startedAt ?? current.state.startedAt,
          exitCode,
          restartCount: (current.state.restartCount ?? 0) + (shouldRestart ? 1 : 0),
          finishedAt: new Date().toISOString(),
          error: '',
        },
      }));
      if (this.onContainerExit) {await this.onContainerExit(id).catch(() => undefined);}
      if (shouldRestart && !this.shuttingDown && !this.stopRequested.has(id)) {
        const previousTimeout = this.restartTimeouts.get(id) ?? 0;
        const timeout = Math.min(previousTimeout === 0 ? 100 : previousTimeout * 2, 60_000);
        this.restartTimeouts.set(id, timeout);
        const controller = new AbortController();
        this.restartDelays.set(id, controller);
        void this.restartAfterDelay(id, timeout, exitCode, controller).catch((error: unknown) => {
          console.error('Container restart reconciliation failed:', id, errorMessage(error));
        });
      }
    } catch {
      // The container may have been removed while its runtime process was exiting.
    } finally {await this.publishedPorts.release(id);}
  }

  private async restartAfterDelay(id: string, timeout: number, exitCode: number, controller: AbortController): Promise<void> {
    try {
      await delay(timeout, undefined, { signal: controller.signal, ref: false });
      if (this.stopRequested.has(id)) {return;}
      const latest = await this.containers.get(id).catch(() => undefined);
      if (!latest || !latest.state.restarting || this.stopRequested.has(id)) {return;}
      try {
        await this.start(latest, true);
      } catch (error) {
        await this.containers.update(id, (current) => ({
          ...current,
          state: {
            ...current.state, status: 'exited', running: false, restarting: false, pid: 0, exitCode,
            error: 'Container restart failed: ' + errorMessage(error),
          },
        })).catch(() => undefined);
      }
    } catch (error) {
      if (!controller.signal.aborted) {throw error;}
    } finally {
      if (this.restartDelays.get(id) === controller) {this.restartDelays.delete(id);}
    }
  }

  private async runRunc(args: readonly string[]): Promise<string> {
    await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
    return new Promise((resolveResult, reject) => {
      const child = spawn(this.binary, ['--root', this.runtimeRoot, '--log-format', 'json', ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
      child.once('error', (error) => reject(new ImageEngineError(500, 'Could not execute OCI runtime: ' + error.message, { cause: error })));
      child.once('close', (code) => {
        const message = Buffer.concat(stderr).toString('utf8').trim();
        if (code === 0) {resolveResult(Buffer.concat(stdout).toString('utf8'));}
        else {reject(new ImageEngineError(500, runtimeErrorMessage(message) || 'OCI runtime command failed with exit code ' + code));}
      });
    });
  }
}

function shouldApplyRestartPolicy(container: StoredContainer, exitCode: number): boolean {
  const policy = isRecord(container.hostConfig.RestartPolicy) ? container.hostConfig.RestartPolicy : {};
  const name = stringValue(policy, 'Name') ?? '';
  if (name === 'always') {return true;}
  if (name === 'unless-stopped') {return container.state.manuallyStopped !== true;}
  if (name === 'on-failure') {
    const maximumRetryCount = numberValue(policy, 'MaximumRetryCount');
    return exitCode !== 0 && (maximumRetryCount === 0 || (container.state.restartCount ?? 0) < maximumRetryCount);
  }
  return false;
}

async function runtimeFailureMessage(path: string): Promise<string | undefined> {
  const contents = await readFile(path, 'utf8').catch(() => '');
  for (const line of contents.trim().split('\n').reverse()) {
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && entry.level === 'error' && typeof entry.msg === 'string') {return entry.msg;}
    } catch { /* Runtime output can contain non-JSON diagnostics. */ }
  }
  return undefined;
}

function runtimeErrorMessage(message: string): string {
  for (const line of message.split('\n').reverse()) {
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && typeof entry.msg === 'string' && entry.level === 'error') {return entry.msg;}
    } catch { /* Keep looking for a runtime message. */ }
  }
  return message;
}

async function runtimeState(binary: string, root: string, id: string): Promise<Readonly<{ status: 'created' | 'running' | 'paused' | 'stopped'; pid: number }>> {
  const output = await runCommand(binary, ['--root', root, 'state', id]);
  const parsed: unknown = JSON.parse(output);
  if (!isRecord(parsed) || typeof parsed.status !== 'string') {
    throw new ImageEngineError(500, 'OCI runtime returned invalid state for container ' + id);
  }
  const status = parsed.status;
  if (!['created', 'running', 'paused', 'stopped'].includes(status)) {
    throw new ImageEngineError(500, 'OCI runtime returned an unknown state: ' + status);
  }
  return { status: status as 'created' | 'running' | 'paused' | 'stopped', pid: typeof parsed.pid === 'number' ? parsed.pid : 0 };
}

function runCommand(binary: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', (error) => reject(new ImageEngineError(500, 'Could not execute OCI runtime: ' + error.message, { cause: error })));
    child.once('close', (code) => code === 0
      ? resolveResult(Buffer.concat(stdout).toString('utf8'))
      : reject(new ImageEngineError(500, runtimeErrorMessage(Buffer.concat(stderr).toString('utf8').trim()) || 'OCI runtime command failed')));
  });
}

function waitForExit(child: ChildProcess): ChildRun['exited'] {
  return new Promise((resolveExit, reject) => {
    child.once('error', (error) => reject(new ImageEngineError(500, 'Could not execute OCI runtime: ' + error.message, { cause: error })));
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
}

async function buildNamespaceConfiguration(
  hostConfig: Record<string, unknown>,
  network: ContainerNetwork,
  containers: ContainerStore,
): Promise<Readonly<{ namespaces: readonly Record<string, unknown>[]; shmSource?: string; useHostUts: boolean }>> {
  const pidMode = stringValue(hostConfig, 'PidMode') ?? '';
  const ipcMode = stringValue(hostConfig, 'IpcMode') ?? '';
  const utsMode = stringValue(hostConfig, 'UTSMode') ?? '';
  const cgroupMode = stringValue(hostConfig, 'CgroupnsMode') ?? '';
  if (pidMode && pidMode !== 'private' && pidMode !== 'host' && !pidMode.startsWith('container:')) {
    throw new ImageEngineError(400, 'HostConfig.PidMode must be private, host, or container:<name>');
  }
  if (ipcMode && !['private', 'shareable', 'none', 'host'].includes(ipcMode) && !ipcMode.startsWith('container:')) {
    throw new ImageEngineError(400, 'HostConfig.IpcMode must be private, shareable, none, host, or container:<name>');
  }
  if (utsMode && utsMode !== 'host') {throw new ImageEngineError(400, 'HostConfig.UTSMode must be host or empty');}
  if (cgroupMode && cgroupMode !== 'host' && cgroupMode !== 'private') {
    throw new ImageEngineError(400, 'HostConfig.CgroupnsMode must be host or private');
  }
  if (cgroupMode === 'host' && (process.getuid?.() ?? 0) !== 0) {
    throw new ImageEngineError(501, 'Host cgroup namespaces require a rootful daemon');
  }

  const namespaces: Record<string, unknown>[] = [];
  let shmSource: string | undefined;
  if (pidMode === 'host') {
    if ((process.getuid?.() ?? 0) !== 0) {throw new ImageEngineError(501, 'Host PID namespaces require a rootful daemon');}
  } else if (pidMode.startsWith('container:')) {
    const target = await sharedNamespaceContainer(containers, pidMode.slice('container:'.length), 'PID');
    namespaces.push({ type: 'pid', path: '/proc/' + target.state.pid + '/ns/pid' });
  } else {
    namespaces.push({ type: 'pid' });
  }

  if (ipcMode === 'host') {
    if ((process.getuid?.() ?? 0) !== 0) {throw new ImageEngineError(501, 'Host IPC namespaces require a rootful daemon');}
    shmSource = '/dev/shm';
  } else if (ipcMode.startsWith('container:')) {
    const target = await sharedNamespaceContainer(containers, ipcMode.slice('container:'.length), 'IPC');
    if (stringValue(target.hostConfig, 'IpcMode') !== 'shareable') {
      throw new ImageEngineError(400, 'The target container must use shareable IPC mode');
    }
    namespaces.push({ type: 'ipc', path: '/proc/' + target.state.pid + '/ns/ipc' });
    shmSource = '/proc/' + target.state.pid + '/root/dev/shm';
  } else {
    namespaces.push({ type: 'ipc' });
  }

  if (utsMode !== 'host') {namespaces.push({ type: 'uts' });}
  if (cgroupMode !== 'host') {namespaces.push({ type: 'cgroup' });}
  if (network.mode === 'container') {namespaces.push({ type: 'network', path: network.namespacePath });}
  else if (network.mode !== 'host') {namespaces.push({ type: 'network' });}
  namespaces.push({ type: 'mount' });
  return { namespaces, ...(shmSource ? { shmSource } : {}), useHostUts: utsMode === 'host' };
}

async function sharedNamespaceContainer(containers: ContainerStore, reference: string, namespace: string): Promise<StoredContainer> {
  if (!reference) {throw new ImageEngineError(400, 'A container reference is required for shared ' + namespace + ' namespaces');}
  const target = await containers.get(reference);
  if (!target.state.running || target.state.pid < 1) {
    throw new ImageEngineError(400, 'The target container must be running to share its ' + namespace + ' namespace');
  }
  return target;
}

async function buildCgroupsPath(hostConfig: Record<string, unknown>, id: string): Promise<string> {
  const parent = stringValue(hostConfig, 'CgroupParent') ?? '';
  const systemd = await stat('/run/systemd/system').then((info) => info.isDirectory()).catch(() => false);
  if (systemd) {
    const defaultParent = (process.getuid?.() ?? 0) === 0 ? 'system.slice' : 'user.slice';
    return (parent || defaultParent) + ':docker:' + id;
  }
  return parent ? join(parent, id) : 'docker-typescript/' + id;
}

function buildSysctls(hostConfig: Record<string, unknown>, network: ContainerNetwork): Readonly<Record<string, string>> {
  const value = hostConfig.Sysctls;
  if (value === undefined || value === null) {return {};}
  if (!isRecord(value)) {throw new ImageEngineError(400, 'HostConfig.Sysctls must be an object of string values');}
  const result: Record<string, string> = {};
  for (const [key, setting] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_.]+$/.test(key) || key.includes('..')) {
      throw new ImageEngineError(400, 'Invalid sysctl name: ' + key);
    }
    if (typeof setting !== 'string' || setting.includes('\0')) {
      throw new ImageEngineError(400, 'Sysctl values must be strings without NUL bytes');
    }
    if (key.startsWith('net.')) {
      if (network.mode === 'host' || network.mode === 'container') {
        throw new ImageEngineError(400, 'Network sysctls require a private network namespace');
      }
    } else if (key === 'kernel.sem' || key.startsWith('kernel.msg') || key.startsWith('kernel.shm') || key.startsWith('fs.mqueue.')) {
      const ipcMode = stringValue(hostConfig, 'IpcMode') ?? '';
      if (ipcMode === 'host' || ipcMode.startsWith('container:')) {
        throw new ImageEngineError(400, 'IPC sysctls require a private IPC namespace');
      }
    } else {
      throw new ImageEngineError(400, 'Sysctl is not supported in a private container namespace: ' + key);
    }
    result[key] = setting;
  }
  return result;
}

function buildAnnotations(hostConfig: Record<string, unknown>): Readonly<Record<string, string>> {
  const value = hostConfig.Annotations;
  if (value === undefined || value === null) {return {};}
  if (!isRecord(value) || !Object.values(value).every((annotation) => typeof annotation === 'string')) {
    throw new ImageEngineError(400, 'HostConfig.Annotations must be an object with string values');
  }
  return value as Record<string, string>;
}

function normalizePathList(value: unknown, label: string, defaults: readonly string[]): readonly string[] {
  if (value === undefined || value === null) {return [...defaults];}
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new ImageEngineError(400, label + ' must be an array of absolute path strings');
  }
  const result = new Set<string>();
  for (const path of value) {
    if (!isAbsolute(path) || path.includes('\0') || path.split('/').includes('..')) {
      throw new ImageEngineError(400, label + ' entries must be safe absolute paths');
    }
    result.add(path);
  }
  return [...result];
}

export function cpuQuotaForNanoCpus(nanoCpus: number, period: number): number {
  if (!Number.isSafeInteger(nanoCpus) || nanoCpus <= 0 || !Number.isSafeInteger(period) || period <= 0) {
    throw new ImageEngineError(400, 'NanoCpus and CpuPeriod must be positive safe integers');
  }
  const quota = Number((BigInt(nanoCpus) * BigInt(period)) / 1_000_000_000n);
  if (!Number.isSafeInteger(quota) || quota < 1000) {
    throw new ImageEngineError(400, 'NanoCpus must provide at least 1000 microseconds of CPU quota per period');
  }
  return quota;
}

export function buildPathRestrictions(hostConfig: Record<string, unknown>): Readonly<{ maskedPaths: readonly string[]; readonlyPaths: readonly string[] }> {
  if (booleanValue(hostConfig, 'Privileged', false)) {return { maskedPaths: [], readonlyPaths: [] };}
  return {
    maskedPaths: normalizePathList(hostConfig.MaskedPaths, 'HostConfig.MaskedPaths', DEFAULT_MASKED_PATHS),
    readonlyPaths: normalizePathList(hostConfig.ReadonlyPaths, 'HostConfig.ReadonlyPaths', DEFAULT_READONLY_PATHS),
  };
}

function buildMounts(container: StoredContainer, ipcShmSource?: string, writableCgroups = false): readonly Record<string, unknown>[] {
  const privileged = booleanValue(container.hostConfig, 'Privileged', false);
  const ipcMode = stringValue(container.hostConfig, 'IpcMode') ?? 'private';
  const hasCustomDevMount = container.mounts.some((mount) => mount.destination === '/dev');
  const customDestinations = new Set(container.mounts.map((mount) => mount.destination));
  const defaultMounts: Record<string, unknown>[] = [
    { destination: '/proc', type: 'proc', source: 'proc', options: ['nosuid', 'noexec', 'nodev'] },
    privileged
      ? { destination: '/dev', type: 'bind', source: '/dev', options: ['rbind', 'rw'] }
      : { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=65536k'] },
    { destination: '/dev/pts', type: 'devpts', source: 'devpts', options: ['nosuid', 'noexec', 'newinstance', 'ptmxmode=0666', 'mode=0620'] },
    ...(ipcMode === 'none' ? [] : [ipcShmSource
      ? { destination: '/dev/shm', type: 'bind', source: ipcShmSource, options: ['rbind', 'rw'] }
      : {
        destination: '/dev/shm', type: 'tmpfs', source: 'shm',
        options: ['nosuid', 'noexec', 'nodev', 'mode=1777', 'size=' + String(numberValue(container.hostConfig, 'ShmSize', DEFAULT_SHM_SIZE))],
      }]),
    // Rootless host networking shares the host sysfs mount.
    (process.getuid?.() ?? 0) !== 0 && container.network.mode === 'host'
      ? { destination: '/sys', type: 'bind', source: '/sys', options: ['rbind', 'rprivate', 'nosuid', 'noexec', 'nodev', 'ro', 'rro'] }
      : { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', ...(privileged ? [] : ['ro'])] },
    { destination: '/sys/fs/cgroup', type: 'cgroup', source: 'cgroup',
      options: ['nosuid', 'noexec', 'nodev', 'relatime', ...(privileged || writableCgroups ? [] : ['ro'])] },
    { destination: '/dev/mqueue', type: 'mqueue', source: 'mqueue', options: ['nosuid', 'noexec', 'nodev'] },
  ];
  const mounts = defaultMounts.filter((mount) => {
    const destination = String(mount.destination);
    return !customDestinations.has(destination) && !(hasCustomDevMount && destination.startsWith('/dev/'));
  });
  for (const mount of container.mounts) {
    if (mount.type === 'tmpfs') {
      const options = tmpfsMountOptions(mount.tmpfsOptions, mount.readWrite);
      mounts.push({ destination: mount.destination, type: 'tmpfs', source: 'tmpfs', options });
    } else {
      mounts.push({
        destination: mount.destination,
        type: 'bind',
        source: mount.source,
        options: ['rbind', mount.propagation || 'rprivate', mount.readWrite ? 'rw' : 'ro'],
      });
    }
  }
  return mounts;
}

function tmpfsMountOptions(settings: Readonly<Record<string, unknown>> = {}, readWrite: boolean): readonly string[] {
  const enabled = (name: string): boolean => settings[name] === true;
  const options = [
    enabled('suid') ? 'suid' : 'nosuid',
    enabled('dev') ? 'dev' : 'nodev',
    enabled('exec') ? 'exec' : 'noexec',
    readWrite && !enabled('ro') ? 'rw' : 'ro',
  ];
  for (const [key, value] of Object.entries(settings)) {
    if (key === 'mode' && typeof value === 'number') {options.push('mode=' + value.toString(8));}
    else if (typeof value === 'number' || typeof value === 'string') {options.push(key + '=' + value);}
    else if (value === true && !TMPFS_BASE_FLAGS.has(key)) {options.push(key);}
  }
  return options;
}

function mergeCdiMounts(
  mounts: readonly Record<string, unknown>[],
  cdiMounts: readonly Readonly<Record<string, unknown>>[],
): readonly Record<string, unknown>[] {
  const result = [...mounts];
  for (const mount of cdiMounts) {
    const destination = mount.destination;
    if (typeof destination === 'string') {
      for (let index = result.length - 1; index >= 0; index -= 1) {
        if (result[index]?.destination === destination) {result.splice(index, 1);}
      }
    }
    result.push({ ...mount });
  }
  return result.sort((left, right) => {
    const leftPath = typeof left.destination === 'string' ? left.destination : '';
    const rightPath = typeof right.destination === 'string' ? right.destination : '';
    return leftPath.split('/').length - rightPath.split('/').length || leftPath.localeCompare(rightPath);
  });
}

function cdiNetDeviceMap(devices: readonly Readonly<Record<string, unknown>>[]): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const result: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const device of devices) {
    if (typeof device.hostInterfaceName === 'string' && typeof device.name === 'string') {
      result[device.hostInterfaceName] = { name: device.name };
    }
  }
  return result;
}

async function buildLinuxResources(
  hostConfig: Record<string, unknown>,
  deviceRules?: readonly Record<string, unknown>[],
  includeZeroFields: ReadonlySet<string> = new Set(),
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  if (deviceRules) {result.devices = deviceRules;}
  const memory: Record<string, unknown> = {};
  copyNumber(hostConfig, memory, 'Memory', 'limit', includeZeroFields);
  copyNumber(hostConfig, memory, 'MemoryReservation', 'reservation', includeZeroFields);
  if (hostConfig.Memory !== 0 || hostConfig.MemorySwap !== -1 || includeZeroFields.has('MemorySwap')) {
    copyNumber(hostConfig, memory, 'MemorySwap', 'swap', includeZeroFields);
  }
  const swappiness = hostConfig.MemorySwappiness;
  if (typeof swappiness === 'number' && Number.isSafeInteger(swappiness) && swappiness >= 0 && swappiness <= 100) {
    memory.swappiness = swappiness;
  }
  copyNumber(hostConfig, memory, 'KernelMemory', 'kernel', includeZeroFields);
  copyNumber(hostConfig, memory, 'KernelMemoryTCP', 'kernelTCP', includeZeroFields);
  copyBoolean(hostConfig, memory, 'OomKillDisable', 'disableOOMKiller', includeZeroFields);
  if (Object.keys(memory).length > 0) {result.memory = memory;}

  const cpu: Record<string, unknown> = {};
  copyNumber(hostConfig, cpu, 'CpuShares', 'shares', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuPeriod', 'period', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuQuota', 'quota', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuRealtimePeriod', 'realtimePeriod', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuRealtimeRuntime', 'realtimeRuntime', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuBurst', 'burst', includeZeroFields);
  copyNumber(hostConfig, cpu, 'CpuIdle', 'idle', includeZeroFields);
  copyString(hostConfig, cpu, 'CpusetCpus', 'cpus', includeZeroFields);
  copyString(hostConfig, cpu, 'CpusetMems', 'mems', includeZeroFields);
  if (Object.keys(cpu).length > 0) {result.cpu = cpu;}

  const blockIO: Record<string, unknown> = {};
  copyNumber(hostConfig, blockIO, 'BlkioWeight', 'weight', includeZeroFields);
  copyNumber(hostConfig, blockIO, 'BlkioLeafWeight', 'leafWeight', includeZeroFields);
  const weightDevices = await buildBlockIOWeightDevices(hostConfig.BlkioWeightDevice, includeZeroFields.has('BlkioWeightDevice'));
  if (weightDevices !== undefined) {blockIO.weightDevice = weightDevices;}
  for (const [hostField, ociField] of blockIOThrottleFields) {
    const throttleDevices = await buildBlockIOThrottleDevices(hostConfig[hostField], hostField, includeZeroFields.has(hostField));
    if (throttleDevices !== undefined) {blockIO[ociField] = throttleDevices;}
  }
  if (Object.keys(blockIO).length > 0) {result.blockIO = blockIO;}

  const pids: Record<string, unknown> = {};
  copyNumber(hostConfig, pids, 'PidsLimit', 'limit', includeZeroFields);
  if (Object.keys(pids).length > 0) {result.pids = pids;}
  return result;
}

const blockIOThrottleFields = [
  ['BlkioDeviceReadBps', 'throttleReadBpsDevice'],
  ['BlkioDeviceWriteBps', 'throttleWriteBpsDevice'],
  ['BlkioDeviceReadIOps', 'throttleReadIOPSDevice'],
  ['BlkioDeviceWriteIOps', 'throttleWriteIOPSDevice'],
] as const;

async function buildBlockIOWeightDevices(value: unknown, includeEmpty: boolean): Promise<readonly Record<string, unknown>[] | undefined> {
  if (value === undefined || value === null) {return includeEmpty ? [] : undefined;}
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'HostConfig.BlkioWeightDevice must be an array');}
  const result: Record<string, unknown>[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw) || typeof raw.Path !== 'string' || !raw.Path) {
      throw new ImageEngineError(400, 'HostConfig.BlkioWeightDevice[' + index + '] requires a Path');
    }
    const weight = raw.Weight;
    if (typeof weight !== 'number' || !Number.isSafeInteger(weight) || weight < 0 || (weight > 0 && weight < 10) || weight > 1000) {
      throw new ImageEngineError(400, 'HostConfig.BlkioWeightDevice[' + index + '].Weight must be 0 or between 10 and 1000');
    }
    const device = await blockDeviceNumbers(raw.Path, 'HostConfig.BlkioWeightDevice[' + index + '].Path');
    result.push({ ...device, weight });
  }
  return result;
}

async function buildBlockIOThrottleDevices(
  value: unknown,
  field: string,
  includeEmpty: boolean,
): Promise<readonly Record<string, unknown>[] | undefined> {
  if (value === undefined || value === null) {return includeEmpty ? [] : undefined;}
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'HostConfig.' + field + ' must be an array');}
  const result: Record<string, unknown>[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw) || typeof raw.Path !== 'string' || !raw.Path) {
      throw new ImageEngineError(400, 'HostConfig.' + field + '[' + index + '] requires a Path');
    }
    if (typeof raw.Rate !== 'number' || !Number.isSafeInteger(raw.Rate) || raw.Rate < 0) {
      throw new ImageEngineError(400, 'HostConfig.' + field + '[' + index + '].Rate must be a non-negative safe integer');
    }
    const device = await blockDeviceNumbers(raw.Path, 'HostConfig.' + field + '[' + index + '].Path');
    result.push({ ...device, rate: raw.Rate });
  }
  return result;
}

async function blockDeviceNumbers(path: string, label: string): Promise<Readonly<{ major: number; minor: number }>> {
  if (!isAbsolute(path)) {throw new ImageEngineError(400, label + ' must be an absolute block device path');}
  const info = await stat(path).catch((error: unknown) => {
    throw new ImageEngineError(400, label + ' does not exist: ' + path, { cause: error });
  });
  if (!info.isBlockDevice()) {throw new ImageEngineError(400, label + ' must identify a block device: ' + path);}
  return linuxDeviceNumbers(info.rdev);
}

async function buildDeviceConfiguration(hostConfig: Record<string, unknown>, cdiSpecDirs: readonly string[]): Promise<Readonly<{
  devices: readonly Record<string, unknown>[];
  permissions: readonly Record<string, unknown>[];
  env: readonly string[];
  mounts: readonly Readonly<Record<string, unknown>>[];
  hooks: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  additionalGids: readonly number[];
  netDevices: readonly Readonly<Record<string, unknown>>[];
  intelRdt?: Readonly<Record<string, unknown>>;
}>> {
  const privileged = booleanValue(hostConfig, 'Privileged', false);
  const permissions: Record<string, unknown>[] = privileged
    ? [{ allow: true, access: 'rwm' }]
    : [{ allow: false, access: 'rwm' }];
  const devices: Record<string, unknown>[] = [];

  const rawDevices = hostConfig.Devices;
  if (rawDevices !== undefined && rawDevices !== null && !Array.isArray(rawDevices)) {
    throw new ImageEngineError(400, 'HostConfig.Devices must be an array');
  }
  for (const [index, raw] of (Array.isArray(rawDevices) ? rawDevices : []).entries()) {
    if (!isRecord(raw)) {throw new ImageEngineError(400, 'HostConfig.Devices[' + index + '] must be an object');}
    const source = raw.PathOnHost;
    const rawDestination = raw.PathInContainer;
    const destination = rawDestination === undefined || rawDestination === '' ? source
      : typeof rawDestination === 'string' ? rawDestination : undefined;
    const requestedPermissions = raw.CgroupPermissions === undefined || raw.CgroupPermissions === '' ? 'rwm' : raw.CgroupPermissions;
    if (typeof source !== 'string' || !isAbsolute(source)) {
      throw new ImageEngineError(400, 'HostConfig.Devices[' + index + '].PathOnHost must be an absolute path');
    }
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.split('/').includes('..')) {
      throw new ImageEngineError(400, 'HostConfig.Devices[' + index + '].PathInContainer must be a safe absolute path');
    }
    if (typeof requestedPermissions !== 'string' || !/^[rwm]+$/.test(requestedPermissions)
      || new Set(requestedPermissions).size !== requestedPermissions.length) {
      throw new ImageEngineError(400, 'HostConfig.Devices[' + index + '].CgroupPermissions must contain r, w, and/or m once each');
    }
    if (privileged && source === destination && source.startsWith('/dev/')) {continue;}

    const info = await stat(source, { bigint: false }).catch((error: unknown) => {
      throw new ImageEngineError(400, 'Host device does not exist: ' + source, { cause: error });
    });
    const type = info.isCharacterDevice() ? 'c' : info.isBlockDevice() ? 'b' : undefined;
    if (!type) {throw new ImageEngineError(400, 'Host device must be a character or block device: ' + source);}
    const { major, minor } = linuxDeviceNumbers(info.rdev);
    devices.push({
      path: destination,
      type,
      major,
      minor,
      fileMode: info.mode & 0o7777,
      uid: info.uid,
      gid: info.gid,
    });
    if (!privileged) {
      permissions.push({ allow: true, type, major, minor, access: canonicalDevicePermissions(requestedPermissions) });
    }
  }

  const rawRules = hostConfig.DeviceCgroupRules;
  if (rawRules !== undefined && rawRules !== null && !Array.isArray(rawRules)) {
    throw new ImageEngineError(400, 'HostConfig.DeviceCgroupRules must be an array');
  }
  for (const [index, raw] of (Array.isArray(rawRules) ? rawRules : []).entries()) {
    if (typeof raw !== 'string') {throw new ImageEngineError(400, 'HostConfig.DeviceCgroupRules[' + index + '] must be a string');}
    const match = /^\s*([acb])\s+(\*|\d+):(\*|\d+)\s+([rwm]+)\s*$/.exec(raw);
    if (!match?.[1] || !match[2] || !match[3] || !match[4]
      || new Set(match[4]).size !== match[4].length) {
      throw new ImageEngineError(400, 'Invalid device cgroup rule: ' + raw);
    }
    const major = match[2] === '*' ? undefined : Number(match[2]);
    const minor = match[3] === '*' ? undefined : Number(match[3]);
    if ((major !== undefined && !Number.isSafeInteger(major)) || (minor !== undefined && !Number.isSafeInteger(minor))) {
      throw new ImageEngineError(400, 'Device cgroup rule numbers must be safe integers: ' + raw);
    }
    if (!privileged) {
      permissions.push({
        allow: true,
        type: match[1],
        ...(major !== undefined ? { major } : {}),
        ...(minor !== undefined ? { minor } : {}),
        access: canonicalDevicePermissions(match[4]),
      });
    }
  }

  const deviceRequests = hostConfig.DeviceRequests;
  if (deviceRequests !== undefined && deviceRequests !== null && !Array.isArray(deviceRequests)) {
    throw new ImageEngineError(400, 'HostConfig.DeviceRequests must be an array');
  }
  const cdi = await resolveCdiDeviceRequests(deviceRequests, cdiSpecDirs);
  for (const cdiDevice of cdi.devices) {
    const { permissions: cdiPermissions, ...device } = cdiDevice;
    const existingIndex = devices.findIndex((existing) => existing.path === device.path);
    if (existingIndex >= 0) {devices.splice(existingIndex, 1);}
    devices.push(device);
    if (!privileged && typeof cdiPermissions === 'string' && cdiPermissions !== 'none'
      && ['b', 'c', 'u'].includes(String(device.type))) {
      permissions.push({
        allow: true,
        type: device.type === 'u' ? 'c' : device.type,
        major: device.major,
        minor: device.minor,
        access: canonicalDevicePermissions(cdiPermissions),
      });
    }
  }
  if (!privileged) {permissions.push(...cdi.permissions);}
  return {
    devices,
    permissions,
    env: cdi.env,
    mounts: cdi.mounts,
    hooks: cdi.hooks,
    additionalGids: cdi.additionalGids,
    netDevices: cdi.netDevices,
    ...(cdi.intelRdt ? { intelRdt: cdi.intelRdt } : {}),
  };
}

function linuxDeviceNumbers(value: number): Readonly<{ major: number; minor: number }> {
  const device = BigInt(value);
  return {
    major: Number(((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n)),
    minor: Number((device & 0xffn) | ((device >> 12n) & 0xffffff00n)),
  };
}

function canonicalDevicePermissions(value: string): string {
  return ['r', 'w', 'm'].filter((permission) => value.includes(permission)).join('');
}

function copyNumber(source: Record<string, unknown>, target: Record<string, unknown>, sourceKey: string, targetKey: string, includeZeroFields: ReadonlySet<string>): void {
  const value = source[sourceKey];
  if (typeof value === 'number' && (value !== 0 || includeZeroFields.has(sourceKey))) {target[targetKey] = value;}
}

function copyString(source: Record<string, unknown>, target: Record<string, unknown>, sourceKey: string, targetKey: string, includeZeroFields: ReadonlySet<string>): void {
  const value = source[sourceKey];
  if (typeof value === 'string' && (value !== '' || includeZeroFields.has(sourceKey))) {target[targetKey] = value;}
}

function copyBoolean(source: Record<string, unknown>, target: Record<string, unknown>, sourceKey: string, targetKey: string, includeZeroFields: ReadonlySet<string>): void {
  const value = source[sourceKey];
  if (typeof value === 'boolean' && (value || includeZeroFields.has(sourceKey))) {target[targetKey] = value;}
}

function defaultCapabilities(privileged: boolean, hostConfig: Record<string, unknown>): Record<string, readonly string[]> {
  const allCapabilities = linuxCapabilities;
  const defaults = privileged ? allCapabilities : [
    'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FOWNER', 'CAP_FSETID', 'CAP_KILL', 'CAP_SETGID', 'CAP_SETUID', 'CAP_SETPCAP',
    'CAP_NET_BIND_SERVICE', 'CAP_NET_RAW', 'CAP_SYS_CHROOT', 'CAP_MKNOD', 'CAP_AUDIT_WRITE', 'CAP_SETFCAP',
  ];
  const additions = stringArray(hostConfig, 'CapAdd').map(normalizeCapability);
  const add = additions.includes('CAP_ALL') ? allCapabilities : additions;
  const drops = stringArray(hostConfig, 'CapDrop').map(normalizeCapability);
  const dropAll = drops.includes('CAP_ALL');
  const drop = new Set(drops);
  const capabilities = [...new Set([...(dropAll ? [] : defaults), ...add])]
    .filter((capability) => capability !== 'CAP_ALL' && !drop.has(capability));
  return { bounding: capabilities, effective: capabilities, inheritable: [], permitted: capabilities, ambient: [] };
}

async function resolveUser(value: string, rootfs: string, rawGroupAdd: unknown): Promise<Readonly<{ uid: number; gid: number; additionalGids: readonly number[] }>> {
  const [userName, groupName] = value.split(':', 2);
  const passwd = await readFile(join(rootfs, 'etc', 'passwd'), 'utf8').catch(() => '');
  const groups = await readFile(join(rootfs, 'etc', 'group'), 'utf8').catch(() => '');
  const userEntry = passwd.split('\n').find((line) => line.split(':')[0] === userName || line.split(':')[2] === userName);
  const userUid = userEntry ? Number(userEntry.split(':')[2]) : Number(userName);
  const userGid = userEntry ? Number(userEntry.split(':')[3]) : Number(userName);
  if (!Number.isSafeInteger(userUid) || userUid < 0 || !Number.isSafeInteger(userGid) || userGid < 0) {
    throw new ImageEngineError(400, 'Container user could not be resolved in the image: ' + value);
  }
  let gid = userGid;
  if (groupName) {
    const groupEntry = groups.split('\n').find((line) => line.split(':')[0] === groupName || line.split(':')[2] === groupName);
    gid = groupEntry ? Number(groupEntry.split(':')[2]) : Number(groupName);
    if (!Number.isSafeInteger(gid) || gid < 0) {throw new ImageEngineError(400, 'Container group could not be resolved in the image: ' + groupName);}
  }
  const resolvedUserName = userEntry?.split(':')[0] || userName || 'root';
  const additionalGids = resolveAdditionalGroups(rawGroupAdd, groups, resolvedUserName, gid);
  return { uid: userUid, gid, additionalGids };
}

function resolveAdditionalGroups(rawGroupAdd: unknown, groupFile: string, userName: string, primaryGid: number): readonly number[] {
  if (rawGroupAdd !== undefined && rawGroupAdd !== null
    && (!Array.isArray(rawGroupAdd) || !rawGroupAdd.every((item) => typeof item === 'string'))) {
    throw new ImageEngineError(400, 'HostConfig.GroupAdd must be an array of strings');
  }
  const entries = groupFile.split('\n').flatMap((line) => {
    const [name, , rawGid, members = ''] = line.split(':');
    const gid = Number(rawGid);
    return name && Number.isSafeInteger(gid) && gid >= 0 && gid <= 0xffffffff
      ? [{ name, gid, members: members.split(',').filter(Boolean) }]
      : [];
  });
  const gids = new Set<number>(entries.filter((entry) => entry.members.includes(userName)).map((entry) => entry.gid));
  for (const requested of Array.isArray(rawGroupAdd) ? rawGroupAdd as string[] : []) {
    if (!requested) {throw new ImageEngineError(400, 'HostConfig.GroupAdd entries must not be empty');}
    const entry = entries.find((candidate) => candidate.name === requested);
    const gid = /^\d+$/.test(requested) ? Number(requested) : entry?.gid;
    if (!Number.isSafeInteger(gid) || gid === undefined || gid < 0 || gid > 0xffffffff) {
      throw new ImageEngineError(400, 'Container group could not be resolved in the image: ' + requested);
    }
    gids.add(gid);
  }
  gids.delete(primaryGid);
  return [...gids];
}

export function buildRlimits(hostConfig: Record<string, unknown>): readonly Record<string, unknown>[] {
  const supported = new Set([
    'AS', 'CORE', 'CPU', 'DATA', 'FSIZE', 'LOCKS', 'MEMLOCK', 'MSGQUEUE', 'NICE', 'NOFILE', 'NPROC',
    'RSS', 'RTPRIO', 'RTTIME', 'SIGPENDING', 'STACK',
  ]);
  const limits = new Map<string, Record<string, unknown>>();
  const rawLimits = hostConfig.Ulimits;
  if (rawLimits !== undefined && rawLimits !== null && !Array.isArray(rawLimits)) {
    throw new ImageEngineError(400, 'HostConfig.Ulimits must be an array');
  }
  for (const [index, raw] of (Array.isArray(rawLimits) ? rawLimits : []).entries()) {
    if (!isRecord(raw) || typeof raw.Name !== 'string') {
      throw new ImageEngineError(400, 'HostConfig.Ulimits[' + index + '] must have a Name');
    }
    const name = raw.Name.toUpperCase();
    if (!supported.has(name)) {throw new ImageEngineError(400, 'Unsupported ulimit name: ' + raw.Name);}
    const soft = raw.Soft;
    const hard = raw.Hard;
    if (typeof soft !== 'number' || !Number.isSafeInteger(soft) || soft < -1
      || typeof hard !== 'number' || !Number.isSafeInteger(hard) || hard < -1) {
      throw new ImageEngineError(400, 'Ulimit Soft and Hard values must be integers greater than or equal to -1');
    }
    if (hard !== -1 && (soft === -1 || soft > hard)) {
      throw new ImageEngineError(400, 'Ulimit Soft must not exceed Hard');
    }
    const type = 'RLIMIT_' + name;
    limits.set(type, {
      type,
      soft: soft === -1 ? OCI_RLIMIT_INFINITY_TOKEN : soft,
      hard: hard === -1 ? OCI_RLIMIT_INFINITY_TOKEN : hard,
    });
  }
  return [...limits.values()];
}

function serializeOciSpec(value: unknown): string {
  const json = JSON.stringify(value, (key, item: unknown) => {
    if ((key === 'hard' || key === 'soft') && typeof item === 'number' && item > Number.MAX_SAFE_INTEGER) {
      return OCI_RLIMIT_INFINITY_TOKEN;
    }
    return item;
  }, 2);
  if (json === undefined) {throw new ImageEngineError(500, 'Could not serialize the OCI runtime configuration');}
  return json.replaceAll(JSON.stringify(OCI_RLIMIT_INFINITY_TOKEN), OCI_RLIMIT_INFINITY_VALUE);
}

async function legacyLinkEnvironment(containers: ContainerStore, container: StoredContainer): Promise<readonly string[]> {
  if (process.env.DOCKER_KEEP_DEPRECATED_LEGACY_LINKS_ENV_VARS !== '1' || container.links.length === 0) {return [];}
  if (!networkAttachments(container.network, container.id).some((endpoint) => endpoint.networkName === 'bridge')) {return [];}
  const result: string[] = [];
  for (const link of container.links) {
    const target = await containers.get(link.targetId).catch(() => undefined);
    const endpoint = target && networkAttachments(target.network, target.id).find((item) => item.networkName === 'bridge');
    if (!target || !endpoint || (!endpoint.ipAddress && !endpoint.ipv6Address)) {continue;}
    const ip = endpoint.ipAddress || endpoint.ipv6Address || '';
    const linkName = '/' + container.name + '/' + link.alias;
    const prefix = linkName.split('/').at(-1)!.toUpperCase().replaceAll('-', '_');
    const ports = Object.keys(isRecord(target.config.ExposedPorts) ? target.config.ExposedPorts : {})
      .flatMap((value) => {
        const [portText, rawProtocol = 'tcp'] = value.split('/');
        const port = Number(portText);
        const protocol = rawProtocol.toLowerCase();
        return Number.isSafeInteger(port) && port > 0 && port <= 65535 && ['tcp', 'udp', 'sctp'].includes(protocol)
          ? [{ port, protocol }]
          : [];
      })
      .sort((left, right) => left.protocol === right.protocol
        ? left.port - right.port
        : left.protocol === 'tcp' ? -1 : right.protocol === 'tcp' ? 1 : left.protocol.localeCompare(right.protocol));
    if (ports.length > 0) {
      result.push(prefix + '_PORT=' + ports[0]!.protocol + '://' + ip + ':' + ports[0]!.port);
    }
    for (const port of ports) {
      const portPrefix = prefix + '_PORT_' + port.port + '_' + port.protocol.toUpperCase();
      result.push(
        portPrefix + '=' + port.protocol + '://' + ip + ':' + port.port,
        portPrefix + '_ADDR=' + ip,
        portPrefix + '_PORT=' + port.port,
        portPrefix + '_PROTO=' + port.protocol,
      );
    }
    for (let index = 0; index < ports.length;) {
      const start = ports[index]!;
      let endIndex = index;
      while (endIndex + 1 < ports.length) {
        const next = ports[endIndex + 1]!;
        const previous = ports[endIndex]!;
        if (next.protocol !== start.protocol || next.port !== previous.port + 1) {break;}
        endIndex += 1;
      }
      if (endIndex > index) {
        const rangePrefix = prefix + '_PORT_' + start.port + '_' + start.protocol.toUpperCase();
        const end = ports[endIndex]!;
        result.push(
          rangePrefix + '_START=' + start.protocol + '://' + ip + ':' + start.port,
          rangePrefix + '_PORT_START=' + start.port,
          rangePrefix + '_END=' + end.protocol + '://' + ip + ':' + end.port,
          rangePrefix + '_PORT_END=' + end.port,
        );
      }
      index = endIndex + 1;
    }
    result.push(prefix + '_NAME=' + linkName);
    for (const environment of stringArray(target.config, 'Env')) {
      const separator = environment.indexOf('=');
      if (separator < 1) {continue;}
      const key = environment.slice(0, separator);
      if (key === 'HOME' || key === 'PATH') {continue;}
      result.push(prefix + '_ENV_' + key + '=' + environment.slice(separator + 1));
    }
  }
  return result;
}


export function normalizeSignal(signal: string): string {
  const normalized = signal.toUpperCase().replace(/^SIG/, '');
  const realtime = /^(RTMIN|RTMAX)(?:([+-])([0-9]+))?$/.exec(normalized);
  if (realtime) {
    const offset = realtime[3] === undefined ? 0 : Number(realtime[3]);
    if ((realtime[1] === 'RTMIN' && realtime[2] === '-' || realtime[1] === 'RTMAX' && realtime[2] === '+')
      || realtime[3] !== undefined && (offset < 1 || offset > (realtime[1] === 'RTMIN' ? 15 : 14))) {
      throw new ImageEngineError(400, 'Invalid signal: ' + signal);
    }
    return String(realtime[1] === 'RTMIN' ? 34 + offset : 64 - offset);
  }
  if (/^[0-9]+$/.test(normalized)) {
    const number = Number(normalized);
    if (!Object.values(osConstants.signals).includes(number) && !(number >= 34 && number <= 64)) {
      throw new ImageEngineError(400, 'Invalid signal: ' + signal);
    }
    return String(number);
  }
  if (!/^[A-Z][A-Z0-9]*$/.test(normalized)) {throw new ImageEngineError(400, 'Invalid signal: ' + signal);}
  const aliases: Record<string, string> = { CLD: 'CHLD', IOT: 'ABRT', POLL: 'IO' };
  const name = 'SIG' + (aliases[normalized] ?? normalized);
  if (!Object.hasOwn(osConstants.signals, name)) {throw new ImageEngineError(400, 'Invalid signal: ' + signal);}
  return name;
}

function signalNumber(signal: string): number {
  return /^[0-9]+$/.test(signal) ? Number(signal) : osConstants.signals[signal as NodeJS.Signals] ?? 0;
}

export function isKillSignal(signal: string): boolean {
  return signalNumber(normalizeSignal(signal)) === osConstants.signals.SIGKILL;
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  return signal ? 128 + (osSignals[signal] ?? 0) : 255;
}

const osSignals: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGSTOP: 19, SIGCONT: 18,
};

function waitForChild(child: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  if ((child.exitCode !== null || child.signalCode !== null)
    && (!child.stdout || child.stdout.readableEnded) && (!child.stderr || child.stderr.readableEnded)) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
}

function stringValue(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}

function stringArray(value: Record<string, unknown>, key: string): readonly string[] {
  const result = value[key];
  return Array.isArray(result) ? result.filter((item): item is string => typeof item === 'string') : [];
}

function numberValue(value: Record<string, unknown>, key: string, fallback = 0): number {
  const result = value[key];
  return typeof result === 'number' && Number.isFinite(result) ? result : fallback;
}

function booleanValue(value: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof value[key] === 'boolean' ? value[key] as boolean : fallback;
}

function initialConsoleSize(hostConfig: Record<string, unknown>): Readonly<{ height: number; width: number }> {
  const size = hostConfig.ConsoleSize;
  if (size === undefined || size === null) {return { height: 24, width: 80 };}
  if (!Array.isArray(size) || size.length !== 2
    || size.some((item) => typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || item > 65535)) {
    throw new ImageEngineError(400, 'HostConfig.ConsoleSize must be [height, width] integers from 0 to 65535');
  }
  return { height: size[0] as number, width: size[1] as number };
}

function getObject(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const result = value[key];
  return isRecord(result) ? result : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
