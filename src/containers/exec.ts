import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type Socket } from 'node:net';
import { type Readable, type Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ImageEngineError } from '../images/errors.js';
import { ContainerStore, isJsonObject } from './store.js';
import { settleBeforeTimeout } from './timeout.js';
import { linuxCapabilities } from './capabilities.js';
import { commandStartFailure, runtimeErrorText } from './command-errors.js';
import { StartupOutput } from './startup-output.js';
import { defaultEnvironment, mergeEnvironment } from './environment.js';
import { type JsonObject, type StoredContainer } from './types.js';
import {
  consoleBridgePaths,
  resizeConsoleBridge,
  startConsoleBridge,
  stopConsoleBridge,
  type ConsoleBridgePaths,
} from './console-bridge.js';

type ExecRecord = Readonly<{
  id: string;
  containerId: string;
  createdAt: string;
  config: JsonObject;
  processSpec: JsonObject;
  processPath: string;
  pidPath: string;
  status: 'created' | 'running' | 'exited';
  running: boolean;
  pid: number;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string;
}>;

type ExecRuntimeOptions = Readonly<{ binary?: string; runtimeRoot?: string }>;
type ChildExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;
type DetachedExecStatus =
  | Readonly<{ state: 'running'; pid: number; supervisorPid: number }>
  | Readonly<{ state: 'exited'; exitCode: number }>
  | Readonly<{ state: 'failed'; message: string }>;
type StreamDestination = ServerResponse | Socket;
type ExecChild = Readonly<{
  process: ChildProcess;
  stdin: Writable | undefined;
  consoleBridge: ChildProcess | undefined;
  consolePaths: ConsoleBridgePaths | undefined;
}>;
type Creation = { pending: number; cancelled: boolean };

const MAX_RUNTIME_OUTPUT_LENGTH = 8_192;

export class ExecManager {
  private readonly recordsDirectory: string;
  private readonly processDirectory: string;
  private readonly pidDirectory: string;
  private readonly binary: string;
  private readonly runtimeRoot: string;
  private readonly children = new Map<string, ExecChild>();
  private readonly starting = new Set<string>();
  private readonly detachedStarts = new Set<string>();
  private readonly detachedOperations = new Map<string, Readonly<{ containerId: string; done: Promise<void> }>>();
  private readonly byContainer = new Map<string, Set<string>>();
  private readonly creations = new Map<string, Creation>();
  private readonly removingContainers = new Set<string>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly containers: ContainerStore,
    options: ExecRuntimeOptions = {},
    private readonly refreshContainer: (reference: string) => Promise<StoredContainer> = (reference) => containers.get(reference),
    private readonly onEvent: (action: string, containerId: string, attributes: Readonly<Record<string, string>>) => void = () => undefined,
  ) {
    const execRoot = join(containers.dataRoot, 'exec');
    this.recordsDirectory = join(execRoot, 'records');
    this.processDirectory = join(execRoot, 'process');
    this.pidDirectory = join(execRoot, 'pids');
    this.binary = options.binary ?? 'runc';
    this.runtimeRoot = options.runtimeRoot ?? join(containers.dataRoot, 'runc');
  }

  async initialize(retainedContainers?: ReadonlySet<string>): Promise<void> {
    await Promise.all([
      mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.processDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.pidDirectory, { recursive: true, mode: 0o700 }),
    ]);
    const files = (await readdir(this.recordsDirectory)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    for (let offset = 0; offset < files.length; offset += 32) {
      await Promise.all(files.slice(offset, offset + 32).map(async (name) => {
        const record = await this.get(name.slice(0, -5)).catch(() => undefined);
        if (record) {this.indexRecord(record);}
      }));
    }
    if (retainedContainers) {
      for (const id of this.byContainer.keys()) {
        if (!retainedContainers.has(id)) {await this.removeForContainer(id);}
      }
    }
  }

  async create(container: StoredContainer, body: unknown): Promise<Readonly<{ Id: string; Warnings: readonly string[] }>> {
    if (this.removingContainers.has(container.id)) {throw new ImageEngineError(409, 'Container is being removed');}
    const creation = this.creations.get(container.id) ?? { pending: 0, cancelled: false };
    this.creations.set(container.id, creation);
    creation.pending++;
    try {return await this.createRecord(container, body, creation);}
    finally {
      if (--creation.pending === 0 && this.creations.get(container.id) === creation) {this.creations.delete(container.id);}
    }
  }

  beginContainerRemoval(id: string): () => void {
    if (this.removingContainers.has(id)) {throw new ImageEngineError(409, 'Container is already being removed');}
    this.removingContainers.add(id);
    const creation = this.creations.get(id);
    if (creation) {creation.cancelled = true; this.creations.delete(id);}
    return () => {this.removingContainers.delete(id);};
  }

  async removeForContainer(id: string): Promise<void> {
    await Promise.all([...this.detachedOperations.values()].filter((operation) => operation.containerId === id)
      .map((operation) => operation.done.catch(() => undefined)));
    await this.withWriteLock(async () => {
      const records = this.byContainer.get(id);
      if (!records) {return;}
      for (const execId of records) {
        const pid = join(this.pidDirectory, execId + '.pid');
        await Promise.all([rm(join(this.processDirectory, execId + '.json'), { force: true }),
          rm(pid, { force: true }), rm(pid + '.status', { force: true })]);
        await rm(this.recordPath(execId), { force: true });
      }
      this.byContainer.delete(id);
    });
  }

  private async createRecord(container: StoredContainer, body: unknown, creation: Creation): Promise<Readonly<{ Id: string; Warnings: readonly string[] }>> {
    if (container.state.paused) {throw new ImageEngineError(409, 'Container is paused');}
    if (!container.state.running) {throw new ImageEngineError(409, 'Container is not running');}
    if (!isJsonObject(body)) {throw new ImageEngineError(400, 'Exec configuration must be a JSON object');}
    const command = stringArray(body, 'Cmd');
    if (command.length === 0) {throw new ImageEngineError(400, 'Exec configuration requires a non-empty Cmd');}
    const environment = stringArray(body, 'Env');
    const config = { ...body };
    for (const key of ['AttachStdin', 'AttachStdout', 'AttachStderr', 'Tty', 'Privileged'] as const) {
      if (config[key] !== undefined && typeof config[key] !== 'boolean') {throw new ImageEngineError(400, key + ' must be a boolean');}
    }
    for (const key of ['User', 'WorkingDir', 'DetachKeys'] as const) {
      if (config[key] !== undefined && typeof config[key] !== 'string') {throw new ImageEngineError(400, key + ' must be a string');}
    }
    const id = randomBytes(32).toString('hex');
    const processPath = join(this.processDirectory, id + '.json');
    const pidPath = join(this.pidDirectory, id + '.pid');
    const imageConfig = asObject(container.imageConfig.config);
    const user = stringValue(config, 'User') || stringValue(container.config, 'User') || stringValue(imageConfig, 'User') || '';
    const execEnv = mergeEnvironment(defaultEnvironment(
      stringValue(container.config, 'Hostname') || container.id.slice(0, 12), booleanValue(config, 'Tty', false),
    ), [
      ...stringArray(imageConfig, 'Env'), ...stringArray(container.config, 'Env'), ...environment,
    ]);
    const runtimeSpecValue: unknown = JSON.parse(await readFile(join(container.bundlePath, 'config.json'), 'utf8')) as unknown;
    const baseProcess = isJsonObject(runtimeSpecValue) && isJsonObject(runtimeSpecValue.process) ? runtimeSpecValue.process : {};
    const workingDirectory = stringValue(config, 'WorkingDir') || stringValue(container.config, 'WorkingDir') || stringValue(imageConfig, 'WorkingDir') || '/';
    if (!workingDirectory.startsWith('/')) {throw new ImageEngineError(400, 'Exec WorkingDir must be an absolute path');}
    const processConfig: JsonObject = {
      ...baseProcess,
      terminal: booleanValue(config, 'Tty', false),
      ...(booleanValue(config, 'Tty', false) ? { consoleSize: execConsoleSize(config.ConsoleSize) } : {}),
      user: await resolveUser(user, container.rootfsPath),
      args: command,
      env: execEnv,
      cwd: workingDirectory,
      ...(config.Privileged === true ? { capabilities: { bounding: linuxCapabilities, effective: linuxCapabilities,
        inheritable: [], permitted: linuxCapabilities, ambient: [] } } : {}),
    };
    const record: ExecRecord = {
      id,
      containerId: container.id,
      createdAt: new Date().toISOString(),
      config,
      processSpec: processConfig,
      processPath,
      pidPath,
      status: 'created',
      running: false,
      pid: 0,
      exitCode: null,
      startedAt: '0001-01-01T00:00:00Z',
      finishedAt: '0001-01-01T00:00:00Z',
    };
    await writeFile(processPath, JSON.stringify(processConfig), { flag: 'wx', mode: 0o600 });
    try {
      await this.save(record, creation);
    } catch (error) {
      await rm(processPath, { force: true });
      throw error;
    }
    this.emit('exec_create', record);
    return { Id: id, Warnings: [] };
  }

  private emit(action: 'exec_create' | 'exec_start' | 'exec_die', record: ExecRecord, exitCode?: number): void {
    const command = stringArray(record.config, 'Cmd').join(' ');
    this.onEvent(action === 'exec_die' ? action : action + ': ' + command, record.containerId,
      { execID: record.id, ...(exitCode === undefined ? {} : { exitCode: String(exitCode) }) });
  }

  async startHttp(reference: string, config: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const record = await this.get(reference);
    if (!isJsonObject(config)) {throw new ImageEngineError(400, 'Exec start configuration must be a JSON object');}
    if (booleanValue(record.config, 'AttachStdin', false)) {
      throw new ImageEngineError(400, 'Attached stdin requires an upgraded Engine API connection');
    }
    const detach = isJsonObject(config) && config.Detach === true;
    this.assertTerminalMatches(record, config);
    if (detach) {
      await this.startDetached(record);
      response.statusCode = 200;
      response.end();
      return;
    }
    await this.startAttached(record, request, response, Buffer.alloc(0), false);
  }

  async startHijacked(reference: string, config: unknown, socket: Socket, initialInput: Buffer): Promise<void> {
    const record = await this.get(reference);
    this.assertTerminalMatches(record, config);
    if (isJsonObject(config) && config.Detach === true) {
      await this.startDetached(record);
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    await this.startAttached(record, undefined, socket, initialInput, true);
  }

  async inspect(reference: string): Promise<Record<string, unknown>> {
    let record = await this.get(reference);
    const detached = record.status === 'running' ? await readDetachedStatus(record.pidPath + '.status') : undefined;
    if (detached?.state === 'exited') {
      record = await this.save({ ...record, status: 'exited', running: false, pid: 0,
        exitCode: detached.exitCode, finishedAt: new Date().toISOString() });
    } else if (detached?.state === 'failed' && record.pid === 0 && !this.detachedStarts.has(record.id)) {
      this.detachedStarts.add(record.id);
      try {
        await rm(record.pidPath + '.status', { force: true });
        record = await this.save({ ...record, status: 'created', running: false, exitCode: null });
      } finally {this.detachedStarts.delete(record.id);}
    } else if (detached?.state === 'running' && record.pid === 0) {
      record = await this.save({ ...record, pid: detached.pid });
    }
    if (record.status === 'running' && record.pid > 0 && !processIsAlive(record.pid)
      && (detached?.state !== 'running' || !processIsAlive(detached.supervisorPid))) {
      record = await this.save({
        ...record,
        status: 'exited',
        running: false,
        pid: 0,
        exitCode: record.exitCode ?? (detached ? 255 : 0),
        finishedAt: new Date().toISOString(),
      });
      const child = this.children.get(record.id);
      this.children.delete(record.id);
      if (child?.consoleBridge && child.consolePaths) {
        await stopConsoleBridge(child.consoleBridge, child.consolePaths).catch(() => undefined);
      }
    }
    const command = stringArray(record.config, 'Cmd');
    return {
      CanRemove: !record.running,
      DetachKeys: stringValue(record.config, 'DetachKeys') ?? '',
      ID: record.id,
      Running: record.running,
      ExitCode: record.exitCode,
      ProcessConfig: {
        privileged: booleanValue(record.config, 'Privileged', false),
        user: stringValue(record.config, 'User') ?? '',
        tty: booleanValue(record.config, 'Tty', false),
        entrypoint: command[0] ?? '',
        arguments: command.slice(1),
      },
      OpenStdin: booleanValue(record.config, 'AttachStdin', false),
      OpenStderr: booleanValue(record.config, 'AttachStderr', false),
      OpenStdout: booleanValue(record.config, 'AttachStdout', false),
      ContainerID: record.containerId,
      Pid: record.pid,
    };
  }

  async resize(reference: string, height: number, width: number): Promise<void> {
    const record = await this.get(reference);
    if (!booleanValue(record.config, 'Tty', false)) {throw new ImageEngineError(409, 'Exec instance does not have a TTY');}
    if (record.status !== 'running' || !record.running) {throw new ImageEngineError(409, 'Exec instance is not running');}
    await resizeConsoleBridge(consoleBridgePaths(this.containers.dataRoot, 'exec:' + record.id), { height, width });
  }

  private async startAttached(
    record: ExecRecord,
    request: IncomingMessage | undefined,
    destination: StreamDestination,
    initialInput: Buffer,
    hijacked: boolean,
  ): Promise<void> {
    if (this.removingContainers.has(record.containerId)) {throw new ImageEngineError(409, 'Container is being removed');}
    const container = await this.refreshContainer(record.containerId);
    if (container.state.paused) {throw new ImageEngineError(409, 'Container is paused');}
    if (!container.state.running) {throw new ImageEngineError(409, 'Container is not running');}
    const claimed = await this.claim(record);
    await rm(claimed.pidPath, { force: true });
    const tty = booleanValue(claimed.config, 'Tty', false);
    const consolePaths = tty ? consoleBridgePaths(this.containers.dataRoot, 'exec:' + claimed.id) : undefined;
    let consoleBridge: ChildProcess | undefined;
    let child: ChildProcess;
    try {
      if (consolePaths) {
        consoleBridge = await startConsoleBridge(
          consolePaths,
          booleanValue(claimed.config, 'AttachStdin', false),
          'pipe',
          'pipe',
          execConsoleSize(claimed.config.ConsoleSize),
        );
        consoleBridge.stderr?.resume();
      }
      const args = this.execArguments(claimed, tty, consolePaths);
      const supervisor = fileURLToPath(new URL('./tty-supervisor.py', import.meta.url));
      child = spawn(tty ? process.env.PYTHON ?? 'python3' : this.binary, tty
        ? [supervisor, claimed.pidPath, this.binary, ...args] : args, {
        stdio: tty ? ['ignore', 'ignore', 'pipe'] : ['pipe', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (error) {
      if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
      await this.resetAfterStartFailure(claimed);
      throw new ImageEngineError(500, 'Could not start exec process: ' + errorMessage(error), { cause: error });
    }
    let runtimeOutput = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (runtimeOutput.length < MAX_RUNTIME_OUTPUT_LENGTH) {runtimeOutput += chunk.toString('utf8');}
    });
    const childRun: ExecChild = {
      process: child,
      stdin: tty ? consoleBridge?.stdin ?? undefined : child.stdin ?? undefined,
      consoleBridge,
      consolePaths,
    };
    this.children.set(claimed.id, childRun);
    const exitPromise = waitForExit(child);
    const spawnPromise = waitForSpawn(child);
    try {
      await spawnPromise;
    } catch (error) {
      await exitPromise.catch(() => undefined);
      await this.resetAfterStartFailure(claimed, error);
      throw new ImageEngineError(500, 'Could not execute OCI runtime: ' + errorMessage(error), { cause: error });
    }
    child.once('error', (error) => {void this.resetAfterStartFailure(claimed, error);});
    this.emit('exec_start', claimed);

    if (hijacked) {
      const tty = booleanValue(claimed.config, 'Tty', false);
      destination.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.' + (tty ? 'raw-stream' : 'multiplexed-stream') + '\r\n\r\n');
    } else if (destination instanceof Object && 'setHeader' in destination) {
      destination.statusCode = 200;
      destination.setHeader('Content-Type', booleanValue(claimed.config, 'Tty', false)
        ? 'application/vnd.docker.raw-stream'
        : 'application/vnd.docker.multiplexed-stream');
      destination.setHeader('Transfer-Encoding', 'chunked');
    }

    const attachStdout = booleanValue(claimed.config, 'AttachStdout', true);
    const attachStderr = booleanValue(claimed.config, 'AttachStderr', true);
    // Startup output and live streams share one destination and one drain barrier.
    const sources: Readable[] = [];
    const queued: Buffer[] = [];
    let draining: Promise<void> | undefined;
    const send = (frame: Buffer): void => {
      if (destination.destroyed || ('writableEnded' in destination && destination.writableEnded)) {return;}
      if (destination.write(frame)) {return;}
      for (const source of sources) {source.pause();}
      draining = new Promise<void>((resolve) => {
        const ready = (): void => {
          destination.off('drain', ready);
          destination.off('close', closed);
          draining = undefined;
          while (!draining && queued.length) {send(queued.shift()!);}
          if (!draining) {for (const source of sources) {source.resume();}}
          resolve();
        };
        const closed = (): void => {queued.length = 0; ready();};
        destination.once('drain', ready);
        destination.once('close', closed);
      });
    };
    const writeOutput = (index: 1 | 2, chunk: Buffer): void => {
      const frame = tty ? chunk : multiplex(index, chunk);
      if (draining) {queued.push(frame);} else {send(frame);}
    };
    const output = (stream: Readable, index: 1 | 2, enabled: boolean): void => {
      if (!enabled) {stream.resume(); return;}
      sources.push(stream);
      stream.on('data', (chunk: Buffer) => {
        writeOutput(index, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      if (draining) {stream.pause();} else {stream.resume();}
    };
    const startupOutput = new StartupOutput();
    if (tty) {
      if (consoleBridge?.stdout) {output(consoleBridge.stdout, 1, attachStdout || attachStderr);}
    } else {
      for (const [stream, index, enabled] of [[child.stdout, 1, attachStdout], [child.stderr, 2, attachStderr]] as const) {
        if (!stream) {continue;}
        startupOutput.add(stream, (chunk) => {if (enabled) {writeOutput(index, chunk);}}, () => output(stream, index, enabled));
      }
    }

    const stdinAttached = booleanValue(claimed.config, 'AttachStdin', false);
    if (stdinAttached && hijacked && destination instanceof Object && 'on' in destination) {
      const writable = childRun.stdin;
      if (writable) {
        if (initialInput.length > 0) {writable.write(initialInput);}
        const inputSocket = destination as Socket;
        if (inputSocket.readableEnded) {
          writable.end();
        } else {
          inputSocket.on('data', (chunk: Buffer) => {if (!writable.destroyed) {writable.write(chunk);}});
          inputSocket.once('end', () => writable.end());
          inputSocket.once('close', () => {if (!writable.destroyed) {writable.end();}});
          inputSocket.resume();
        }
      }
    } else {
      child.stdin?.end();
      if (!stdinAttached) {consoleBridge?.stdin?.end();}
      if (hijacked && 'resume' in destination && typeof destination.resume === 'function') {destination.resume();}
    }

    void this.waitForPid(claimed.pidPath, exitPromise).then(async (pid) => {
      if (pid > 0) {startupOutput.release();}
      const current = await this.get(claimed.id).catch(() => undefined);
      if (current?.status === 'running' && this.children.get(claimed.id) === childRun) {
        await this.save({ ...current, pid });
      }
    }).catch(() => undefined);

    void exitPromise.then(async ({ code, signal }) => {
      this.children.delete(claimed.id);
      // Without a PID file the runtime never started the command, so its output is a runtime error.
      const started = await stat(claimed.pidPath).then(() => true, () => false);
      let failedExitCode: number | undefined;
      if (started || !code) {startupOutput.release();}
      else {
        startupOutput.discard();
        const failure = execFailure(runtimeOutput);
        failedExitCode = failure.exitCode;
        if (attachStdout || attachStderr) {writeOutput(attachStdout ? 1 : 2, Buffer.from(failure.message + '\r\n'));}
      }
      if (consoleBridge) {
        await settleBeforeTimeout(waitForChild(consoleBridge), 1_000);
        if (consoleBridge.exitCode === null && consoleBridge.signalCode === null) {consoleBridge.kill('SIGTERM');}
        if (consolePaths) {await rm(consolePaths.directory, { recursive: true, force: true });}
      }
      const current = await this.get(claimed.id).catch(() => undefined);
      if (current) {
        await this.save({
          ...current,
          status: 'exited',
          running: false,
          pid: 0,
          exitCode: failedExitCode ?? code ?? signalExitCode(signal),
          finishedAt: new Date().toISOString(),
        });
      }
      this.emit('exec_die', claimed, failedExitCode ?? code ?? signalExitCode(signal));
      while (draining) {await draining;}
      if (destination instanceof Object && 'end' in destination && !destination.destroyed) {destination.end();}
    }).catch(() => undefined);

    if (request && !hijacked) {request.resume();}
  }

  private async startDetached(record: ExecRecord): Promise<void> {
    if (this.removingContainers.has(record.containerId)) {throw new ImageEngineError(409, 'Container is being removed');}
    if (this.detachedStarts.has(record.id)) {throw new ImageEngineError(409, 'Exec instance is already starting');}
    this.detachedStarts.add(record.id);
    const done = this.startDetachedProcess(record);
    this.detachedOperations.set(record.id, { containerId: record.containerId, done });
    try {await done;}
    finally {this.detachedStarts.delete(record.id); this.detachedOperations.delete(record.id);}
  }

  private async startDetachedProcess(record: ExecRecord): Promise<void> {
    const container = await this.refreshContainer(record.containerId);
    if (container.state.paused) {throw new ImageEngineError(409, 'Container is paused');}
    if (!container.state.running) {throw new ImageEngineError(409, 'Container is not running');}
    const claimed = await this.claim(record);
    const statusPath = claimed.pidPath + '.status';
    await Promise.all([rm(claimed.pidPath, { force: true }), rm(statusPath, { force: true })]);
    const tty = booleanValue(claimed.config, 'Tty', false);
    const consolePaths = tty ? consoleBridgePaths(this.containers.dataRoot, 'exec:' + claimed.id) : undefined;
    let consoleBridge: ChildProcess | undefined;
    let started = false;
    try {
      if (consolePaths) {
        consoleBridge = await startConsoleBridge(consolePaths, false, 'ignore', 'ignore', execConsoleSize(claimed.config.ConsoleSize));
        consoleBridge.unref();
      }
      const supervisorPath = fileURLToPath(new URL('./detached-exec-supervisor.py', import.meta.url));
      const supervisor = spawn(process.env.PYTHON ?? 'python3', [supervisorPath, claimed.pidPath, statusPath,
        this.binary, ...this.execArguments(claimed, true, consolePaths)], { detached: true, stdio: 'ignore', env: process.env });
      await waitForSpawn(supervisor);
      supervisor.unref();
      let status: DetachedExecStatus | undefined;
      while (!(status = await readDetachedStatus(statusPath))) {
        if (supervisor.exitCode !== null || supervisor.signalCode !== null) {
          throw new ImageEngineError(500, 'Exec supervisor exited before reporting startup');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (status.state === 'failed') {
        const failure = commandStartFailure(status.message);
        if (!failure) {throw new ImageEngineError(500, execFailure(status.message).message);}
        started = true;
        if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
        await rm(statusPath, { force: true });
        await this.save({ ...claimed, status: 'exited', running: false, pid: 0, exitCode: failure.exitCode, finishedAt: new Date().toISOString() });
        throw new ImageEngineError(400, 'OCI runtime exec failed: exec failed: ' + failure.message);
      }
      started = true;
      await this.save(status.state === 'running' ? { ...claimed, pid: status.pid, running: true }
        : { ...claimed, status: 'exited', running: false, pid: 0, exitCode: status.exitCode, finishedAt: new Date().toISOString() });
      this.emit('exec_start', claimed);
      void this.reportDetachedExit(claimed, statusPath).catch(() => undefined);
    } catch (error) {
      if (!started) {
        if (consolePaths) {await stopConsoleBridge(consoleBridge, consolePaths).catch(() => undefined);}
        await this.resetAfterStartFailure(claimed, error);
        await rm(statusPath, { force: true }).catch(() => undefined);
      }
      throw error instanceof ImageEngineError ? error : new ImageEngineError(500, 'Could not start exec process: ' + errorMessage(error), { cause: error });
    }
  }

  private async reportDetachedExit(record: ExecRecord, statusPath: string): Promise<void> {
    for (let supervised = true; ;) {
      const status = await readDetachedStatus(statusPath);
      if (status?.state === 'exited') {this.emit('exec_die', record, status.exitCode); return;}
      if (status?.state !== 'running' || !supervised) {return;}
      // The supervisor writes the exit code just before it ends, so read the status once more after that.
      supervised = processIsAlive(status.supervisorPid);
      await new Promise((resolve) => {setTimeout(resolve, 200).unref();});
    }
  }

  private async claim(record: ExecRecord): Promise<ExecRecord> {
    if (this.starting.has(record.id)) {throw new ImageEngineError(409, 'Exec instance is already starting');}
    this.starting.add(record.id);
    try {
      const current = await this.get(record.id);
      if (current.status !== 'created') {throw new ImageEngineError(409, 'Exec instance has already been started');}
      return await this.save({
        ...current,
        status: 'running',
        running: true,
        pid: 0,
        exitCode: null,
        startedAt: new Date().toISOString(),
      });
    } finally {
      this.starting.delete(record.id);
    }
  }

  private async resetAfterStartFailure(record: ExecRecord, error?: unknown): Promise<void> {
    const child = this.children.get(record.id);
    this.children.delete(record.id);
    if (child?.consoleBridge && child.consolePaths) {
      await stopConsoleBridge(child.consoleBridge, child.consolePaths).catch(() => undefined);
    }
    const current = await this.get(record.id).catch(() => undefined);
    if (current?.status === 'running' && current.pid === 0) {
      await this.save({ ...current, status: 'created', running: false, exitCode: null });
    }
    if (error) {await rm(record.pidPath, { force: true }).catch(() => undefined);}
  }

  private execArguments(record: ExecRecord, detach: boolean, consolePaths?: ConsoleBridgePaths): string[] {
    const args = ['--root', this.runtimeRoot, 'exec'];
    if (consolePaths) {args.push('--console-socket', consolePaths.consoleSocketPath);}
    if (detach) {args.push('--detach');}
    args.push('--pid-file', record.pidPath);
    if (booleanValue(record.config, 'Tty', false)) {args.push('--tty');}
    args.push('--process', record.processPath, record.containerId);
    return args;
  }

  private async waitForPid(path: string, exited: Promise<ChildExit>): Promise<number> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const value = Number((await readFile(path, 'utf8')).trim());
        if (Number.isSafeInteger(value) && value > 0) {return value;}
      } catch (error) {
        if (!isMissingFile(error)) {throw error;}
      }
      const result = await settleBeforeTimeout(exited, 20);
      if (result !== null) {return 0;}
    }
    throw new ImageEngineError(500, 'OCI runtime did not report an exec process ID');
  }

  private async get(reference: string): Promise<ExecRecord> {
    const normalized = reference.trim();
    if (!/^[a-f0-9]{64}$/.test(normalized)) {throw new ImageEngineError(404, 'No such exec instance: ' + reference);}
    try {
      const value: unknown = JSON.parse(await readFile(this.recordPath(normalized), 'utf8')) as unknown;
      if (!isExecRecord(value)) {throw new ImageEngineError(500, 'Exec metadata has an invalid shape: ' + normalized);}
      return value;
    } catch (error) {
      if (isMissingFile(error)) {throw new ImageEngineError(404, 'No such exec instance: ' + reference);}
      throw error;
    }
  }

  private indexRecord(record: ExecRecord): void {
    const records = this.byContainer.get(record.containerId) ?? new Set<string>();
    records.add(record.id);
    this.byContainer.set(record.containerId, records);
  }

  private async save(record: ExecRecord, creation?: Creation): Promise<ExecRecord> {
    await this.withWriteLock(async () => {
      if (creation?.cancelled || (this.removingContainers.has(record.containerId) && (creation || record.status === 'running'))) {
        throw new ImageEngineError(409, 'Container is being removed');
      }
      const path = this.recordPath(record.id);
      if (!creation) {
        await stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {throw new ImageEngineError(404, 'No such exec instance: ' + record.id);} throw error;
        });
      }
      const temporaryPath = path + '.tmp-' + process.pid + '-' + randomUUID();
      try {
        await writeFile(temporaryPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
        await rename(temporaryPath, path);
        this.indexRecord(record);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    });
    return record;
  }

  private recordPath(id: string): string {
    return join(this.recordsDirectory, id + '.json');
  }

  private async withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => {release = resolve;});
    await previous;
    try {return await action();}
    finally {release();}
  }

  private assertTerminalMatches(record: ExecRecord, config: unknown): void {
    if (!isJsonObject(config)) {throw new ImageEngineError(400, 'Exec start configuration must be a JSON object');}
    if (config.Detach !== undefined && typeof config.Detach !== 'boolean') {throw new ImageEngineError(400, 'Detach must be a boolean');}
    if (config.Tty !== undefined && typeof config.Tty !== 'boolean') {throw new ImageEngineError(400, 'Tty must be a boolean');}
    if (isJsonObject(config) && typeof config.Tty === 'boolean'
      && config.Tty !== booleanValue(record.config, 'Tty', false)) {
      throw new ImageEngineError(400, 'Exec Tty setting must match the exec configuration');
    }
  }
}

function multiplex(stream: 1 | 2, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(8);
  header[0] = stream;
  header[1] = 0;
  header[2] = 0;
  header[3] = 0;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function resolveUser(value: string, rootfs: string): Promise<Readonly<{ uid: number; gid: number; additionalGids: readonly number[] }>> {
  if (!value) {return { uid: 0, gid: 0, additionalGids: [] };}
  const [userName, groupName] = value.split(':', 2);
  const passwd = await readFile(join(rootfs, 'etc', 'passwd'), 'utf8').catch(() => '');
  const groups = await readFile(join(rootfs, 'etc', 'group'), 'utf8').catch(() => '');
  const userEntry = passwd.split('\n').find((line) => line.split(':')[0] === userName || line.split(':')[2] === userName);
  const uid = userEntry ? Number(userEntry.split(':')[2]) : Number(userName);
  const defaultGid = userEntry ? Number(userEntry.split(':')[3]) : Number(userName);
  if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(defaultGid) || defaultGid < 0) {
    throw new ImageEngineError(400, 'Exec user could not be resolved in the image: ' + value);
  }
  let gid = defaultGid;
  if (groupName) {
    const groupEntry = groups.split('\n').find((line) => line.split(':')[0] === groupName || line.split(':')[2] === groupName);
    gid = groupEntry ? Number(groupEntry.split(':')[2]) : Number(groupName);
    if (!Number.isSafeInteger(gid) || gid < 0) {throw new ImageEngineError(400, 'Exec group could not be resolved in the image: ' + groupName);}
  }
  return { uid, gid, additionalGids: [] };
}


function stringArray(value: JsonObject, key: string): readonly string[] {
  const result = value[key];
  if (result === undefined || result === null) {return [];}
  if (!Array.isArray(result) || !result.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, key + ' must be an array of strings');
  }
  return result;
}

function stringValue(value: JsonObject, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] as string : undefined;
}

function booleanValue(value: JsonObject, key: string, fallback: boolean): boolean {
  return typeof value[key] === 'boolean' ? value[key] as boolean : fallback;
}

function asObject(value: unknown): JsonObject {return isJsonObject(value) ? value : {};}

function processIsAlive(pid: number): boolean {
  try {process.kill(pid, 0); return true;}
  catch (error) {return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'EPERM';}
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolveSpawn, reject) => {
    child.once('spawn', resolveSpawn);
    child.once('error', reject);
  });
}

function waitForExit(child: ChildProcess): Promise<ChildExit> {
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
}

function waitForChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {return Promise.resolve();}
  return new Promise((resolve) => child.once('close', () => resolve()));
}

function execConsoleSize(value: unknown): Readonly<{ height: number; width: number }> {
  if (value === undefined || value === null) {return { height: 24, width: 80 };}
  if (!Array.isArray(value) || value.length !== 2
    || value.some((item) => typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || item > 65535)) {
    throw new ImageEngineError(400, 'ConsoleSize must be [height, width] integers from 0 to 65535');
  }
  return { height: value[0] as number, width: value[1] as number };
}

async function readDetachedStatus(path: string): Promise<DetachedExecStatus | undefined> {
  let contents: string;
  try {contents = await readFile(path, 'utf8');}
  catch (error) {if (isMissingFile(error)) {return undefined;} throw error;}
  let value: unknown;
  try {value = JSON.parse(contents) as unknown;}
  catch {throw new ImageEngineError(500, 'Exec supervisor returned an invalid status');}
  if (isJsonObject(value)) {
    if (value.state === 'running' && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0
      && typeof value.supervisorPid === 'number' && Number.isSafeInteger(value.supervisorPid) && value.supervisorPid > 0) {
      return { state: 'running', pid: value.pid, supervisorPid: value.supervisorPid };
    }
    if (value.state === 'exited' && typeof value.exitCode === 'number' && Number.isSafeInteger(value.exitCode)
      && value.exitCode >= 0 && value.exitCode <= 255) {return { state: 'exited', exitCode: value.exitCode };}
    if (value.state === 'failed' && typeof value.message === 'string') {return { state: 'failed', message: value.message };}
  }
  throw new ImageEngineError(500, 'Exec supervisor returned an invalid status');
}

function isExecRecord(value: unknown): value is ExecRecord {
  return isJsonObject(value) && typeof value.id === 'string' && typeof value.containerId === 'string'
    && typeof value.createdAt === 'string' && isJsonObject(value.config) && isJsonObject(value.processSpec)
    && typeof value.processPath === 'string' && typeof value.pidPath === 'string'
    && (value.status === 'created' || value.status === 'running' || value.status === 'exited')
    && typeof value.running === 'boolean' && typeof value.pid === 'number'
    && (value.exitCode === null || typeof value.exitCode === 'number')
    && typeof value.startedAt === 'string' && typeof value.finishedAt === 'string';
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  const signals: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return signal ? 128 + (signals[signal] ?? 0) : 255;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function execFailure(output: string): Readonly<{ exitCode: 126 | 127; message: string }> {
  const text = runtimeErrorText(output) || 'the OCI runtime did not report a reason';
  return {
    exitCode: commandStartFailure(output)?.exitCode ?? (/executable file not found|no such file or directory/.test(text) ? 127 : 126),
    message: 'OCI runtime exec failed: ' + (text.startsWith('exec failed') ? '' : 'exec failed: ') + text,
  };
}
