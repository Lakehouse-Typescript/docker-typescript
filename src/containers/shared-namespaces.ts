import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { ContainerDirectories, childPath } from './container-directories.js';
import { ensureRootfsDestination } from './rootfs.js';
import type { ContainerStore } from './store.js';
import type { JsonObject, StoredContainer } from './types.js';

/** Where to find what a container shares with other containers while it runs. */
export type JoinedNamespaces = Readonly<{
  network?: string;
  pid?: string;
  ipc?: string;
  /** The shared memory of the container whose IPC namespace is joined. */
  sharedMemory?: string;
}>;

const PREFIX = 'container:';
const NETWORK_FILES = ['hostname', 'hosts', 'resolv.conf'];

/** Returns the container that a mode such as `container:web` names. */
function joinedContainer(mode: unknown): string | undefined {
  return typeof mode === 'string' && mode.startsWith(PREFIX) ? mode.slice(PREFIX.length) : undefined;
}

/** Refuses settings that a container cannot have when its network or host name belongs to something else. */
export function validateNetworkMode(config: JsonObject, hostConfig: JsonObject): void {
  const given = (value: unknown): boolean => typeof value === 'object' && value !== null && Object.keys(value).length > 0;
  const refuse = (reason: string): never => {throw new ImageEngineError(400, 'conflicting options: ' + reason);};
  const target = joinedContainer(hostConfig.NetworkMode);
  if (target !== undefined) {
    if (!target) {throw new ImageEngineError(400, 'invalid network mode: invalid container format container:<name|id>');}
    if (config.Hostname) {refuse('hostname and the network mode');}
    if (given(hostConfig.Links)) {refuse("container type network can't be used with links. This would result in undefined behavior");}
    if (given(hostConfig.Dns)) {refuse('dns and the network mode');}
    if (given(hostConfig.ExtraHosts)) {refuse('custom host-to-IP mapping and the network mode');}
    if (given(hostConfig.PortBindings) || hostConfig.PublishAllPorts === true) {refuse('port publishing and the container type network mode');}
    if (given(config.ExposedPorts)) {refuse('port exposing and the container type network mode');}
  }
  if (hostConfig.UTSMode === 'host' && config.Hostname) {refuse('hostname and the UTS mode');}
  if (hostConfig.NetworkMode === 'host' && given(hostConfig.Links)) {
    refuse("host type networking can't be used with links. This would result in undefined behavior");
  }
}

/** Replaces the names of joined containers with their IDs, so that renaming one does not break the connection. */
export async function resolveJoinedContainers(hostConfig: JsonObject, containers: ContainerStore): Promise<void> {
  if (hostConfig.PidMode === PREFIX) {throw new ImageEngineError(400, 'invalid PID mode: ' + PREFIX);}
  for (const key of ['PidMode', 'IpcMode', 'NetworkMode']) {
    const reference = joinedContainer(hostConfig[key]);
    if (!reference) {continue;}
    try {hostConfig[key] = PREFIX + (await containers.get(reference)).id;}
    catch (error) {
      if (!isNotFound(error)) {throw error;}
      // A container can be created before the one whose network it joins.
      if (key !== 'NetworkMode') {throw new ImageEngineError(400, 'No such container: ' + reference, { cause: error });}
    }
  }
}

/**
 * Finds the namespaces that a container joins when it starts. They belong to the processes that run now, so the
 * container needs a new runtime configuration each time.
 */
export async function joinNamespaces(container: StoredContainer, containers: ContainerStore):
  Promise<Readonly<{ container: StoredContainer; namespaces: JoinedNamespaces }> | undefined> {
  const { NetworkMode, PidMode, IpcMode } = container.hostConfig;
  const [network, pid, ipc] = [joinedContainer(NetworkMode), joinedContainer(PidMode), joinedContainer(IpcMode)];
  if (network === undefined && pid === undefined && ipc === undefined) {return undefined;}
  const namespaces: { -readonly [Key in keyof JoinedNamespaces]: JoinedNamespaces[Key] } = {};
  let joined = container;
  if (network !== undefined) {
    const target = await networkContainer(container.id, network, containers);
    namespaces.network = '/proc/' + target.state.pid + '/ns/net';
    joined = {
      ...container,
      config: { ...container.config, Hostname: target.config.Hostname ?? '', Domainname: target.config.Domainname ?? '' },
      network: { ...target.network, mode: 'container', namespacePath: namespaces.network, ports: {} },
    };
    await shareNetworkFiles(target, container);
  }
  if (pid !== undefined) {
    const target = await runningContainer(pid, 'PID', containers);
    namespaces.pid = '/proc/' + target.state.pid + '/ns/pid';
  }
  if (ipc !== undefined) {
    const target = await runningContainer(ipc, 'IPC', containers);
    if (!mayMount() && target.hostConfig.IpcMode === 'shareable') {
      throw new ImageEngineError(501, 'failed to join IPC namespace: start the engine with dockerd-ts to share memory between containers');
    }
    if (!await isMounted(sharedMemoryPath(target))) {
      throw new ImageEngineError(400, 'failed to join IPC namespace: container ' + target.id
        + ': non-shareable IPC (hint: use IpcMode:shareable for the donor container)');
    }
    namespaces.ipc = '/proc/' + target.state.pid + '/ns/ipc';
    namespaces.sharedMemory = sharedMemoryPath(target);
  }
  return { container: joined, namespaces };
}

async function networkContainer(id: string, reference: string, containers: ContainerStore): Promise<StoredContainer> {
  const target = await containers.get(reference).catch((error: unknown) => {
    if (!isNotFound(error)) {throw error;}
    throw new ImageEngineError(500, 'joining network namespace of container: No such container: ' + reference, { cause: error });
  });
  if (target.id === id) {throw new ImageEngineError(500, 'cannot join own network namespace');}
  if (target.state.restarting) {throw restarting('cannot join network namespace of container: ', reference);}
  if (!target.state.running || target.state.pid < 1) {
    throw new ImageEngineError(409, 'cannot join network namespace of a non running container: container ' + target.name + ' is ' + target.state.status);
  }
  return target;
}

async function runningContainer(reference: string, namespace: 'PID' | 'IPC', containers: ContainerStore): Promise<StoredContainer> {
  const failure = 'failed to join ' + namespace + ' namespace: ';
  if (!reference) {throw new ImageEngineError(400, failure + 'invalid name or ID supplied: ""');}
  const target = await containers.get(reference).catch((error: unknown) => {
    if (!isNotFound(error)) {throw error;}
    throw new ImageEngineError(400, failure + 'No such container: ' + reference, { cause: error });
  });
  if (target.state.restarting) {throw restarting(failure, reference);}
  if (!target.state.running || target.state.pid < 1) {throw new ImageEngineError(409, failure + 'container ' + reference + ' is not running');}
  return target;
}

function restarting(failure: string, reference: string): ImageEngineError {
  return new ImageEngineError(409, failure + 'Container ' + reference + ' is restarting, wait until the container is running');
}

/** The files that a container has in common with the container whose network it joined. */
export function networkFileMounts(container: StoredContainer): readonly Record<string, unknown>[] {
  if (container.network.mode !== 'container') {return [];}
  const own = new Set(container.mounts.map((mount) => mount.destination));
  return NETWORK_FILES.filter((name) => !own.has('/etc/' + name)).map((name) => ({ destination: '/etc/' + name, type: 'bind', source: networkFile(container, name),
    options: ['rbind', 'rprivate', container.hostConfig.ReadonlyRootfs === true ? 'ro' : 'rw'] }));
}

function networkFile(container: StoredContainer, name: string): string {
  return join(dirname(container.pidPath), 'network-files', name);
}

/**
 * Gives a container the network files of another one. The processes of that container can change what lies at these
 * paths at any time, so a link to each file is made in a directory that no container can reach, and checked there.
 */
async function shareNetworkFiles(target: StoredContainer, container: StoredContainer): Promise<void> {
  await rm(dirname(networkFile(container, 'hosts')), { recursive: true, force: true });
  await mkdir(dirname(networkFile(container, 'hosts')), { mode: 0o700 });
  for (const name of NETWORK_FILES) {
    const destination = networkFile(container, name);
    if (target.network.mode === 'container') {await link(networkFile(target, name), destination).catch(ignoreMissing);}
    else {await new ContainerDirectories(target).use('/etc', (directory) => linkFile(childPath(directory, name), destination));}
    const info = await lstat(destination).catch(ignoreMissing);
    if (!info?.isFile()) {
      await rm(destination, { recursive: true, force: true });
      await writeFile(destination, '', { flag: 'wx', mode: 0o644 });
    }
    // The mounts are gone while the container is stopped, but clients can still read the files.
    await writeFile(await ensureRootfsDestination(container.rootfsPath, '/etc/' + name, false, false), await readFile(destination), { mode: 0o644 });
  }
}

async function linkFile(source: string, destination: string): Promise<void> {
  try {await link(source, destination);}
  catch (error) {
    const { code = '' } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') {return;}
    if (!['EXDEV', 'EPERM', 'EMLINK'].includes(code)) {throw error;}
    // A file on another disk cannot be shared. The container gets what it holds now.
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== 'ELOOP') {throw failure;}
    });
    if (!handle) {return;}
    try {
      if ((await handle.stat()).isFile()) {await writeFile(destination, await handle.readFile(), { flag: 'wx', mode: 0o644 });}
    } finally {await handle.close();}
  }
}

/** An engine that an ordinary user starts inside another program has no user namespace in which it could mount something. */
const mayMount = (): boolean => process.getuid?.() === 0;

/** Whether other containers may join the IPC namespace of this one. Its shared memory then lies outside of it. */
export function hasSharedMemory(container: StoredContainer, canMount = mayMount()): boolean {
  return canMount && container.hostConfig.IpcMode === 'shareable' && !container.mounts.some((mount) => mount.destination === '/dev/shm');
}

export function sharedMemoryPath(container: StoredContainer): string {
  return join(dirname(container.pidPath), 'shm');
}

export async function mountSharedMemory(container: StoredContainer, size: number): Promise<void> {
  const path = sharedMemoryPath(container);
  await unmountSharedMemory(container);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const failure = await run('mount', ['-t', 'tmpfs', '-o', 'nosuid,nodev,noexec,mode=1777,size=' + size, 'shm', path]);
  if (failure !== undefined) {throw new ImageEngineError(500, 'mounting shm tmpfs: ' + failure);}
}

export async function unmountSharedMemory(container: StoredContainer): Promise<void> {
  const path = sharedMemoryPath(container);
  while (await isMounted(path)) {
    const failure = await run('umount', ['--lazy', path]);
    if (failure !== undefined) {throw new ImageEngineError(500, 'unmounting shm tmpfs: ' + failure);}
  }
}

async function isMounted(path: string): Promise<boolean> {
  const encoded = path.replace(/[\\ \t\n]/g, (character) => '\\' + character.charCodeAt(0).toString(8).padStart(3, '0'));
  return (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').some((line) => line.split(' ')[4] === encoded);
}

/** Returns why a command failed, if it did. */
function run(command: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const errors: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve(code === 0 ? undefined : Buffer.concat(errors).toString('utf8').trim() || 'exit code ' + String(code)));
  });
}

function isNotFound(error: unknown): boolean {return error instanceof ImageEngineError && error.statusCode === 404;}

function ignoreMissing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
  return undefined;
}
