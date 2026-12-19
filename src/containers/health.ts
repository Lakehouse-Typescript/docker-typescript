import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type EngineEventBus } from '../engine/events.js';
import { type ContainerStore, isJsonObject } from './store.js';
import { type ContainerHealth, type ContainerHealthStatus, type StoredContainer } from './types.js';
import { settleBeforeTimeout } from './timeout.js';

const MAX_HEALTH_LOG_ENTRIES = 5;
const MAX_HEALTH_OUTPUT_BYTES = 4096;
const MAX_EXEC_START_WAIT_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_START_INTERVAL_MS = 5_000;
const DEFAULT_RETRIES = 3;

export type EffectiveHealthcheck = Readonly<{
  test: readonly string[];
  intervalMs: number;
  timeoutMs: number;
  retries: number;
  startPeriodMs: number;
  startIntervalMs: number;
}>;

type HealthManagerOptions = Readonly<{ binary?: string; runtimeRoot?: string }>;
type ProbeExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
type ProbeResult = Readonly<{ exitCode: number; output: string }>;
type HealthMonitor = {
  healthcheck: EffectiveHealthcheck;
  startedAt: number;
  startPeriodEndsAt: number;
  probeSucceeded: boolean;
  timer?: NodeJS.Timeout;
  child?: ChildProcess;
  pidPath?: string;
  exited?: Promise<ProbeExit>;
};

export class HealthcheckManager {
  private readonly binary: string;
  private readonly runtimeRoot: string;
  private readonly healthRoot: string;
  private readonly monitors = new Map<string, HealthMonitor>();

  constructor(
    private readonly containers: ContainerStore,
    options: HealthManagerOptions = {},
    private readonly events?: EngineEventBus,
  ) {
    this.binary = options.binary ?? 'runc';
    this.runtimeRoot = options.runtimeRoot ?? join(containers.dataRoot, 'runc');
    this.healthRoot = join(containers.dataRoot, 'health');
  }

  async initialize(): Promise<void> {
    await mkdir(this.healthRoot, { recursive: true, mode: 0o700 });
  }

  async start(reference: string, restore = false): Promise<void> {
    await this.stop(reference);
    const container = await this.containers.get(reference);
    const healthcheck = effectiveHealthcheck(container);
    if (!healthcheck || !container.state.running) {return;}

    const current = await this.containers.update(container.id, (latest) => {
      if (!latest.state.running || (restore && latest.state.health)) {return latest;}
      const health = {
        status: 'starting' as const,
        failingStreak: 0,
        log: latest.state.health?.log ?? [],
        probeSucceeded: false,
      };
      return { ...latest, state: { ...latest.state, health } };
    });
    if (!current.state.running) {return;}
    const health = current.state.health ?? {
      status: 'starting' as const,
      failingStreak: 0,
      log: [],
      probeSucceeded: false,
    };
    const startedAt = validTimestamp(current.state.startedAt) ?? Date.now();
    const monitor: HealthMonitor = {
      healthcheck,
      startedAt,
      startPeriodEndsAt: startedAt + healthcheck.startPeriodMs,
      probeSucceeded: health.probeSucceeded ?? (health.status === 'healthy' || health.log.some((result) => result.exitCode === 0)),
    };
    this.monitors.set(container.id, monitor);
    this.schedule(container.id, monitor, this.nextInterval(monitor));
  }

  async pause(reference: string): Promise<void> {
    await this.stop(reference);
  }

  async resume(reference: string): Promise<void> {
    await this.start(reference, true);
  }

  async stop(reference: string): Promise<void> {
    const container = await this.containers.get(reference).catch(() => undefined);
    const id = container?.id ?? reference;
    const monitor = this.monitors.get(id);
    if (!monitor) {return;}
    this.monitors.delete(id);
    if (monitor.timer) {clearTimeout(monitor.timer);}
    await this.terminateProbe(monitor);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.monitors.keys()].map((id) => this.stop(id)));
  }

  async remove(reference: string): Promise<void> {
    const container = await this.containers.get(reference).catch(() => undefined);
    const id = container?.id ?? reference;
    await this.stop(id);
    await rm(join(this.healthRoot, id), { recursive: true, force: true });
  }

  private schedule(id: string, monitor: HealthMonitor, waitMs: number): void {
    if (this.monitors.get(id) !== monitor) {return;}
    const target = Date.now() + Math.max(0, waitMs);
    const wake = (): void => {
      if (this.monitors.get(id) !== monitor) {return;}
      const remaining = target - Date.now();
      if (remaining > 0) {
        monitor.timer = setTimeout(wake, Math.min(remaining, MAX_TIMER_DELAY_MS));
        monitor.timer.unref();
        return;
      }
      delete monitor.timer;
      void this.runProbe(id, monitor).catch(() => this.schedule(id, monitor, this.nextInterval(monitor)));
    };
    monitor.timer = setTimeout(wake, Math.min(Math.max(0, waitMs), MAX_TIMER_DELAY_MS));
    monitor.timer.unref();
  }

  private nextInterval(monitor: HealthMonitor): number {
    if (!monitor.probeSucceeded && Date.now() < monitor.startPeriodEndsAt) {
      return Math.min(monitor.healthcheck.startIntervalMs, monitor.startPeriodEndsAt - Date.now());
    }
    return monitor.healthcheck.intervalMs;
  }

  private async runProbe(id: string, monitor: HealthMonitor): Promise<void> {
    if (this.monitors.get(id) !== monitor) {return;}
    let container = await this.containers.get(id).catch(() => undefined);
    if (!container || !container.state.running) {await this.stop(id); return;}

    const started = new Date().toISOString();
    const result = await this.executeProbe(container, monitor);
    const ended = new Date().toISOString();
    if (this.monitors.get(id) !== monitor) {return;}

    container = await this.containers.get(id).catch(() => undefined);
    if (!container || !container.state.running) {await this.stop(id); return;}

    const passed = result.exitCode === 0;
    if (passed) {monitor.probeSucceeded = true;}
    const inStartPeriod = !monitor.probeSucceeded && Date.parse(started) < monitor.startPeriodEndsAt;
    let previousStatus: ContainerHealthStatus | undefined;
    let currentStatus: ContainerHealthStatus | undefined;
    const updated = await this.containers.update(id, (latest) => {
      if (!latest.state.running) {return latest;}
      const previous = latest.state.health ?? initialHealth();
      const failingStreak = passed ? 0 : inStartPeriod ? previous.failingStreak : previous.failingStreak + 1;
      const health: ContainerHealth = {
        status: passed
          ? 'healthy'
          : inStartPeriod
            ? 'starting'
            : failingStreak >= monitor.healthcheck.retries
              ? 'unhealthy'
              : previous.status,
        failingStreak,
        log: [...previous.log, { start: started, end: ended, exitCode: result.exitCode, output: result.output }].slice(-MAX_HEALTH_LOG_ENTRIES),
        probeSucceeded: monitor.probeSucceeded,
      };
      previousStatus = previous.status;
      currentStatus = health.status;
      return { ...latest, state: { ...latest.state, health } };
    });
    if (!updated.state.running) {await this.stop(id); return;}
    if (previousStatus !== undefined && currentStatus !== undefined && previousStatus !== currentStatus) {
      this.events?.emit('container', 'health_status: ' + currentStatus, id, {
        ...Object.fromEntries(Object.entries(asObject(updated.config.Labels))
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        name: updated.name,
        image: updated.imageReference,
      });
    }
    if (this.monitors.get(id) === monitor) {this.schedule(id, monitor, this.nextInterval(monitor));}
  }

  private async executeProbe(container: StoredContainer, monitor: HealthMonitor): Promise<ProbeResult> {
    const directory = join(this.healthRoot, container.id);
    const processPath = join(directory, randomUUID() + '.json');
    const pidPath = join(directory, randomUUID() + '.pid');

    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const bundle: unknown = JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8')) as unknown;
      const processConfig = isJsonObject(bundle) && isJsonObject(bundle.process) ? { ...bundle.process } : {};
      processConfig.terminal = false;
      delete processConfig.consoleSize;
      processConfig.args = healthcheckArguments(container, monitor.healthcheck.test);
      await writeFile(processPath, JSON.stringify(processConfig), { flag: 'wx', mode: 0o600 });
      if (this.monitors.get(container.id) !== monitor) {return { exitCode: 255, output: '' };}

      const child = spawn(this.binary, [
        '--root', this.runtimeRoot,
        'exec', '--pid-file', pidPath,
        '--process', processPath,
        container.id,
      ], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      monitor.child = child;
      monitor.pidPath = pidPath;

      const output: Buffer[] = [];
      let outputBytes = 0;
      const collect = (chunk: Buffer): void => {
        if (outputBytes >= MAX_HEALTH_OUTPUT_BYTES) {return;}
        const bytes = Buffer.from(chunk).subarray(0, MAX_HEALTH_OUTPUT_BYTES - outputBytes);
        output.push(bytes);
        outputBytes += bytes.length;
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      let spawnError: Error | undefined;
      let childFinished = false;
      const exited = new Promise<ProbeExit>((resolveExit) => {
        child.once('error', (error) => {spawnError = error;});
        child.once('close', (code, signal) => {
          childFinished = true;
          resolveExit({ code, signal, ...(spawnError ? { error: spawnError } : {}) });
        });
      });
      monitor.exited = exited;

      const execPid = await waitForExecPid(pidPath, () => childFinished, MAX_EXEC_START_WAIT_MS);
      if (execPid === undefined) {
        if (childFinished) {return probeResult(await exited, Buffer.concat(output));}
        await this.terminateProbe(monitor);
        return { exitCode: -1, output: appendHealthOutput(Buffer.concat(output).toString('utf8'), 'Timed out starting health check') };
      }

      const timeoutHandle: { current?: NodeJS.Timeout } = {};
      const timeout = await Promise.race([
        exited.then((exit) => ({ exit })),
        new Promise<{ timedOut: true }>((resolveTimeout) => {
          timeoutHandle.current = setTimeout(() => resolveTimeout({ timedOut: true }), monitor.healthcheck.timeoutMs);
          timeoutHandle.current.unref();
        }),
      ]);
      if (timeoutHandle.current) {clearTimeout(timeoutHandle.current);}
      if ('timedOut' in timeout) {
        await this.terminateProbe(monitor);
        const bytes = Buffer.concat(output).subarray(0, MAX_HEALTH_OUTPUT_BYTES);
        const commandOutput = bytes.toString('utf8');
        const timeoutOutput = 'Health check exceeded timeout (' + monitor.healthcheck.timeoutMs + 'ms)';
        return { exitCode: -1, output: appendHealthOutput(commandOutput, timeoutOutput) };
      }

      return probeResult(timeout.exit, Buffer.concat(output));
    } catch (error) {
      return { exitCode: -1, output: truncateHealthOutput(error instanceof Error ? error.message : String(error)) };
    } finally {
      delete monitor.child;
      delete monitor.pidPath;
      delete monitor.exited;
      await Promise.all([rm(processPath, { force: true }), rm(pidPath, { force: true })]);
    }
  }

  private async terminateProbe(monitor: HealthMonitor): Promise<void> {
    const child = monitor.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {return;}
    const pid = monitor.pidPath ? await readExecPid(monitor.pidPath, 25, 10) : undefined;
    if (pid !== undefined) {
      try {process.kill(pid, 'SIGKILL');}
      catch (error) {if (!isMissingProcess(error)) {throw error;}}
    }
    if (monitor.exited) {await settleBeforeTimeout(monitor.exited, 250);}
    if (child.exitCode === null && child.signalCode === null) {child.kill('SIGKILL');}
    if (monitor.exited) {await settleBeforeTimeout(monitor.exited, 1_000);}
  }
}

export function mergeHealthcheckConfig(requestedValue: unknown, inheritedValue: unknown): Record<string, unknown> | undefined {
  const inherited = asObject(inheritedValue);
  if (requestedValue === undefined) {return Object.keys(inherited).length > 0 ? { ...inherited } : undefined;}
  if (!isJsonObject(requestedValue)) {throw new Error('Healthcheck must be a JSON object');}

  const requested = requestedValue;
  let test: readonly string[] = [];
  const inheritedTest = stringArray(inherited, 'Test');
  if (requested.Test !== undefined) {
    if (!Array.isArray(requested.Test) || requested.Test.some((item) => typeof item !== 'string')) {
      throw new Error('Healthcheck.Test must be an array of strings');
    }
    const requestedTest = requested.Test as string[];
    test = requestedTest.length === 0 ? inheritedTest : requestedTest;
  } else {
    test = inheritedTest;
  }
  if (test[0] === 'NONE' && test.length !== 1) {throw new Error('Healthcheck.Test with NONE cannot include other commands');}
  if (test[0] === 'CMD' && test.length < 2) {throw new Error('Healthcheck.Test CMD requires a command');}
  if (test[0] === 'CMD-SHELL' && (test.length !== 2 || !test[1])) {throw new Error('Healthcheck.Test CMD-SHELL requires a command');}
  if (test.length > 0 && !['NONE', 'CMD', 'CMD-SHELL'].includes(test[0]!)) {throw new Error('Healthcheck.Test must begin with NONE, CMD, or CMD-SHELL');}

  const result: Record<string, unknown> = {};
  if (test.length > 0) {result.Test = [...test];}
  for (const key of ['Interval', 'Timeout', 'Retries', 'StartPeriod', 'StartInterval'] as const) {
    const value = requested[key];
    const inheritedField = inherited[key];
    const isDuration = key !== 'Retries';
    const validate = (candidate: unknown): number | undefined => {
      if (candidate === undefined) {return undefined;}
      if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
        throw new Error('Healthcheck.' + key + ' must be a non-negative integer');
      }
      if (isDuration && candidate !== 0 && candidate < 1_000_000) {
        throw new Error('Healthcheck.' + key + ' must be 0 or at least 1000000 nanoseconds');
      }
      return candidate;
    };
    const requestedNumber = validate(value);
    const inheritedNumber = validate(inheritedField);
    const selected = requestedNumber && requestedNumber > 0 ? requestedNumber
      : inheritedNumber && inheritedNumber > 0 ? inheritedNumber
        : undefined;
    if (selected !== undefined) {result[key] = selected;}
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function effectiveHealthcheck(container: StoredContainer): EffectiveHealthcheck | undefined {
  const configured = asObject(container.config.Healthcheck);
  const inherited = asObject(container.imageConfig.config?.Healthcheck);
  const test = stringArray(configured, 'Test').length > 0 ? stringArray(configured, 'Test') : stringArray(inherited, 'Test');
  if (test.length === 0 || test[0] === 'NONE') {return undefined;}
  const duration = (key: string, fallback: number): number => {
    const value = numericValue(configured, key) || numericValue(inherited, key);
    return value > 0 ? Math.max(1, Math.ceil(value / 1_000_000)) : fallback;
  };
  const retries = numericValue(configured, 'Retries') || numericValue(inherited, 'Retries') || DEFAULT_RETRIES;
  return {
    test,
    intervalMs: duration('Interval', DEFAULT_INTERVAL_MS),
    timeoutMs: duration('Timeout', DEFAULT_TIMEOUT_MS),
    retries,
    startPeriodMs: duration('StartPeriod', 0),
    startIntervalMs: duration('StartInterval', DEFAULT_START_INTERVAL_MS),
  };
}

export function containerHealthStatus(container: StoredContainer): ContainerHealthStatus | 'none' {
  if (!container.state.running || !effectiveHealthcheck(container)) {return 'none';}
  return container.state.health?.status ?? 'starting';
}

export function containerHealthSummary(container: StoredContainer): Readonly<{ Status: string; FailingStreak: number }> {
  return {
    Status: containerHealthStatus(container),
    FailingStreak: container.state.health?.failingStreak ?? 0,
  };
}

export function containerHealthInspect(container: StoredContainer): Record<string, unknown> | null {
  if (!effectiveHealthcheck(container) || !container.state.health) {return null;}
  const health = container.state.health;
  return {
    Status: health.status,
    FailingStreak: health.failingStreak,
    Log: health.log.map((result) => ({ Start: result.start, End: result.end, ExitCode: result.exitCode, Output: result.output })),
  };
}

function initialHealth(): ContainerHealth {
  return { status: 'starting', failingStreak: 0, log: [], probeSucceeded: false };
}

function healthcheckArguments(container: StoredContainer, test: readonly string[]): readonly string[] {
  if (test[0] === 'CMD') {return test.slice(1);}
  const command = test[0] === 'CMD-SHELL' ? test[1] : '';
  const imageConfig = asObject(container.imageConfig.config);
  const shell = stringArray(container.config, 'Shell').length > 0
    ? stringArray(container.config, 'Shell')
    : stringArray(imageConfig, 'Shell');
  return [...(shell.length > 0 ? shell : ['/bin/sh', '-c']), command ?? ''];
}

function appendHealthOutput(existing: string, extra: string): string {
  if (!existing) {return truncateHealthOutput(extra);}
  if (Buffer.byteLength(existing) >= MAX_HEALTH_OUTPUT_BYTES) {return truncateHealthOutput(existing);}
  return truncateHealthOutput(existing + (existing.endsWith('\n') ? '' : '\n') + extra);
}

function truncateHealthOutput(value: string): string {
  return Buffer.from(value).subarray(0, MAX_HEALTH_OUTPUT_BYTES).toString('utf8');
}

function probeResult(exit: ProbeExit, output: Buffer): ProbeResult {
  const commandOutput = output.subarray(0, MAX_HEALTH_OUTPUT_BYTES).toString('utf8');
  return exit.error
    ? { exitCode: -1, output: appendHealthOutput(commandOutput, exit.error.message) }
    : { exitCode: exit.code ?? signalExitCode(exit.signal), output: commandOutput };
}

function asObject(value: unknown): Record<string, unknown> {
  return isJsonObject(value) ? value : {};
}

function stringArray(value: Record<string, unknown>, key: string): readonly string[] {
  const candidate = value[key];
  return Array.isArray(candidate) ? candidate.filter((item): item is string => typeof item === 'string') : [];
}

function numericValue(value: Record<string, unknown>, key: string): number {
  const candidate = value[key];
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : 0;
}

function validTimestamp(value: string): number | undefined {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

async function readExecPid(path: string, attempts: number, delayMs: number): Promise<number | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const value = Number((await readFile(path, 'utf8')).trim());
      if (Number.isSafeInteger(value) && value > 0) {return value;}
    } catch (error) {
      if (!isMissingFile(error)) {throw error;}
    }
    await delay(delayMs);
  }
  return undefined;
}

async function waitForExecPid(path: string, isComplete: () => boolean, timeoutMs: number): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = await readExecPid(path, 1, 0);
    if (pid !== undefined) {return pid;}
    if (isComplete()) {return undefined;}
    const remaining = deadline - Date.now();
    if (remaining > 0) {await delay(Math.min(20, remaining));}
  }
  return undefined;
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  const values: Partial<Record<NodeJS.Signals, number>> = { SIGTERM: 15, SIGKILL: 9, SIGINT: 2, SIGHUP: 1, SIGQUIT: 3 };
  return signal ? 128 + (values[signal] ?? 0) : 255;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && ['ESRCH', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code));
}
