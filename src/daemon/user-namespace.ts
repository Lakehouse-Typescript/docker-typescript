import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readRuntimeState } from '../containers/runtime-state.js';
import { USER_NAMESPACE_VARIABLE } from '../engine/privileges.js';
import { lockDataRoot } from './data-root-lock.js';

type IdRange = Readonly<{ start: number; count: number }>;
type NamespaceRecord = Readonly<{ pid: number; startTime: string; namespace: string; singleId?: true }>;
type CommandResult = Readonly<{ code: number; stdout: string; stderr: string }>;

const recordName = 'user-namespace.json';
const systemPath = [process.env.PATH, '/usr/sbin', '/usr/bin', '/sbin', '/bin'].filter(Boolean).join(delimiter);

/** Parses the entries of one user from /etc/subuid or /etc/subgid. */
export function parseSubordinateRanges(content: string, name: string, uid: number): readonly IdRange[] {
  const ranges: IdRange[] = [];
  for (const line of content.split('\n')) {
    const [owner, startText, countText, extra] = line.trim().split(':');
    if ((owner !== name && owner !== String(uid)) || extra !== undefined) {continue;}
    const start = Number(startText || Number.NaN);
    const count = Number(countText || Number.NaN);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(count) && start > 0 && count > 0) {ranges.push({ start, count });}
  }
  return ranges;
}

/** Builds newuidmap arguments that map root to the daemon user and all following IDs to subordinate IDs. */
export function idMapArguments(hostId: number, ranges: readonly IdRange[]): readonly string[] {
  const args = ['0', String(hostId), '1'];
  let next = 1;
  for (const range of ranges) {
    args.push(String(next), String(range.start), String(range.count));
    next += range.count;
  }
  return args;
}

/**
 * Restarts the current command inside a user namespace that maps the daemon user to root, and with
 * `subordinateIds` also the subordinate IDs of the user. Replaces the process on success. Returns the reason when
 * the host cannot provide such a namespace.
 */
export async function enterUserNamespace(dataRoot: string, scriptArguments: readonly string[], subordinateIds: boolean): Promise<string> {
  const uid = process.getuid!();
  // The lock also rejects a second daemon before it can touch the namespace of the first one.
  const lock = await lockDataRoot(dataRoot);
  let holder: NamespaceRecord;
  let nsenter: string;
  try {
    const record = await readRecord(dataRoot);
    const reusable = record && !record.singleId === subordinateIds
      && (await isHolder(record) || (await namespaceMembers(record.namespace)).length > 0) ? record : undefined;
    // Containers outlive a daemon that was killed. Only a daemon in the same namespace can manage them.
    if (!reusable && await hasRunningContainers(dataRoot)) {
      return 'containers of an earlier daemon are still running. Stop them and restart the daemon';
    }
    nsenter = await requireCommand('nsenter');
    if (record && !reusable && await isHolder(record)) {process.kill(record.pid, 'SIGTERM');}
    try {holder = await ensureHolder(dataRoot, uid, subordinateIds, reusable);}
    catch (error) {
      // The number of a namespace can belong to that of another program later, which the daemon cannot enter.
      if (!reusable || await isHolder(reusable) || await hasRunningContainers(dataRoot)) {throw error;}
      holder = await ensureHolder(dataRoot, uid, subordinateIds);
    }
  } catch (error) {return error instanceof Error ? error.message : String(error);}
  finally {await lock.close();}

  const args = ['nsenter', ...enterArguments(holder.pid), process.execPath, ...process.execArgv, ...scriptArguments];
  return process.execve!(nsenter, args, { ...process.env, [USER_NAMESPACE_VARIABLE]: JSON.stringify({ directory: process.cwd() }) });
}

/** Restores the working directory, which entering a mount namespace resets. Relative options depend on it. */
export function restoreWorkingDirectory(): void {
  try {
    const value: unknown = JSON.parse(process.env[USER_NAMESPACE_VARIABLE] ?? '{}');
    const directory = typeof value === 'object' && value !== null ? (value as Record<string, unknown>).directory : undefined;
    if (typeof directory === 'string') {process.chdir(directory);}
  } catch (error) {throw new Error('Could not return to the working directory of the daemon', { cause: error });}
}

/** Ends the namespace of a daemon that stops, unless a process that the daemon could not stop still uses it. */
export async function releaseUserNamespace(dataRoot: string, timeout = 5000): Promise<void> {
  const record = await readRecord(dataRoot);
  if (!record || !await isHolder(record)) {return;}
  // Helpers and container processes that were just stopped can take a moment to exit.
  for (const deadline = Date.now() + timeout; await hasOtherMembers(record);) {
    if (Date.now() >= deadline) {return;}
    await delay(50);
  }
  try {process.kill(record.pid, 'SIGTERM');}
  catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {throw error;}}
  await rm(join(dataRoot, recordName), { force: true });
}

async function hasOtherMembers(record: NamespaceRecord): Promise<boolean> {
  for (const pid of await namespaceMembers(record.namespace)) {
    if (pid !== record.pid && pid !== process.pid && await parentOf(pid) !== process.pid) {return true;}
  }
  return false;
}

const enterArguments = (pid: number): string[] => ['--target', String(pid), '--user', '--mount', '--preserve-credentials', '--'];

async function ensureHolder(dataRoot: string, uid: number, subordinateIds: boolean, record?: NamespaceRecord): Promise<NamespaceRecord> {
  if (record && await isHolder(record)) {return record;}
  const member = record ? (await namespaceMembers(record.namespace))[0] : undefined;
  const holder = member !== undefined ? await startHolder(['nsenter', '--target', String(member),
    '--user', '--preserve-credentials', '--', 'unshare', '--mount', '--propagation', 'unchanged'], record!.namespace)
    : await createNamespace(uid, subordinateIds);
  try {
    // Changing the propagation proves that the namespace grants capabilities, which a security module can deny.
    const mounted = await run('nsenter', [...enterArguments(holder.pid), 'mount', '--make-rslave', '/']);
    if (mounted.code !== 0) {throw new Error('the host does not allow mounts in a user namespace: ' + mounted.stderr.trim());}
    const path = join(dataRoot, recordName);
    await writeFile(path + '.tmp', JSON.stringify({ ...holder, ...(subordinateIds ? {} : { singleId: true }) }), { mode: 0o600 });
    await rename(path + '.tmp', path);
    return holder;
  } catch (error) {
    process.kill(holder.pid, 'SIGTERM');
    throw error;
  }
}

async function createNamespace(uid: number, subordinateIds: boolean): Promise<NamespaceRecord> {
  const { username, gid } = userInfo();
  const [uids, gids] = subordinateIds
    ? await Promise.all([subordinateRanges('/etc/subuid', username, uid), subordinateRanges('/etc/subgid', username, uid)]) : [[], []];
  if (subordinateIds && (!uids.length || !gids.length)) {
    throw new Error('no subordinate IDs are assigned to ' + username + ' in /etc/subuid and /etc/subgid');
  }
  // These commands can map a user even where a security module does not let the user do that.
  const available = await Promise.all(['newuidmap', 'newgidmap'].map(requireCommand)).then(() => true, (error: unknown) => {
    if (subordinateIds) {throw error;}
    return false;
  });
  if (!available) {return await startHolder(['unshare', '--user', '--map-root-user', '--mount', '--propagation', 'unchanged']);}
  const holder = await startHolder(['unshare', '--user', '--mount', '--propagation', 'unchanged']);
  try {
    for (const [command, id, ranges] of [['newuidmap', uid, uids], ['newgidmap', gid, gids]] as const) {
      const result = await run(command, [String(holder.pid), ...idMapArguments(id, ranges)]);
      if (result.code !== 0) {throw new Error(command + ' failed: ' + result.stderr.trim());}
    }
    return holder;
  } catch (error) {
    process.kill(holder.pid, 'SIGTERM');
    throw error;
  }
}

/** Starts the idle process that keeps the namespace available while no daemon runs. */
async function startHolder(command: readonly string[], expectedNamespace?: string): Promise<NamespaceRecord> {
  const own = await readlink('/proc/self/ns/user');
  const child = spawn(command[0]!, [...command.slice(1), 'sleep', 'infinity'],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe'], cwd: '/', env: { PATH: systemPath } });
  let diagnostic = '';
  child.stderr!.on('data', (chunk: Buffer) => {if (diagnostic.length < 4096) {diagnostic += chunk.toString();}});
  const failed = new Promise<never>((_resolve, reject) => {child.once('error', reject);});
  failed.catch(() => undefined);
  const started = (async () => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (child.exitCode !== null || child.signalCode !== null) {break;}
      const pid = child.pid!;
      const [namespace, commandLine, startTime] = await Promise.all([
        readlink('/proc/' + pid + '/ns/user').catch(() => own), readCommandLine(pid), processStartTime(pid)]);
      // The namespace accepts an ID mapping once the holder has replaced the command that created it.
      if (namespace !== own && commandLine === 'sleep infinity' && startTime) {
        if (expectedNamespace && namespace !== expectedNamespace) {break;}
        return { pid, startTime, namespace };
      }
      await delay(25);
    }
    child.kill('SIGKILL');
    throw new Error('could not create a user namespace' + (diagnostic ? ': ' + diagnostic.trim() : ''));
  })();
  try {return await Promise.race([started, failed]);}
  finally {child.stderr!.destroy(); child.unref();}
}

async function subordinateRanges(path: string, name: string, uid: number): Promise<readonly IdRange[]> {
  const ranges = parseSubordinateRanges(await readFile(path, 'utf8').catch(() => ''), name, uid);
  if (ranges.length) {return ranges;}
  // Directory services assign ranges without listing them in the files.
  const result = await run('getsubids', [...(path.endsWith('gid') ? ['-g'] : []), name]).catch(() => undefined);
  return result?.code === 0 ? parseSubordinateRanges(result.stdout.replace(/^\s*\d+:\s*(\S+)\s+(\d+)\s+(\d+)/gm, '$1:$2:$3'), name, uid) : [];
}

async function hasRunningContainers(dataRoot: string): Promise<boolean> {
  const directory = join(dataRoot, 'containers', 'records');
  for (const name of await readdir(directory).catch(() => [])) {
    if (!name.endsWith('.json')) {continue;}
    const record: unknown = await readFile(join(directory, name), 'utf8').then(JSON.parse).catch(() => undefined);
    const state = (record as { state?: { running?: unknown; pid?: unknown } } | undefined)?.state;
    if (state?.running !== true || typeof state.pid !== 'number' || state.pid <= 1) {continue;}
    // After a restart of the host, the process ID can belong to any other process.
    const known = await readRuntimeState(join(dataRoot, 'runc'), name.slice(0, -'.json'.length));
    if (known ? known.status !== 'stopped' : await processStartTime(state.pid)) {return true;}
  }
  return false;
}

async function readRecord(dataRoot: string): Promise<NamespaceRecord | undefined> {
  const value: unknown = await readFile(join(dataRoot, recordName), 'utf8').then(JSON.parse).catch(() => undefined);
  if (typeof value !== 'object' || value === null) {return undefined;}
  const { pid, startTime, namespace, singleId } = value as Record<string, unknown>;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && typeof startTime === 'string'
    && typeof namespace === 'string' && /^user:\[\d+\]$/.test(namespace) ? { pid, startTime, namespace, ...(singleId === true ? { singleId } : {}) } : undefined;
}

/** Compares the start time too, because the kernel reuses process IDs. */
async function isHolder(record: NamespaceRecord): Promise<boolean> {
  return await processStartTime(record.pid) === record.startTime
    && await readlink('/proc/' + record.pid + '/ns/user').catch(() => '') === record.namespace;
}

async function namespaceMembers(namespace: string): Promise<readonly number[]> {
  const members = await Promise.all((await readdir('/proc')).filter((name) => /^\d+$/.test(name)).map(async (name) =>
    await readlink('/proc/' + name + '/ns/user').catch(() => '') === namespace ? Number(name) : 0));
  return members.filter((pid) => pid > 1);
}

async function processStat(pid: number): Promise<readonly string[]> {
  const content = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
  return content.slice(content.lastIndexOf(')') + 2).split(' ');
}

const processStartTime = async (pid: number): Promise<string> => (await processStat(pid))[19] ?? '';
const parentOf = async (pid: number): Promise<number> => Number((await processStat(pid))[1] ?? 0);

async function readCommandLine(pid: number): Promise<string> {
  return (await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '')).replaceAll('\0', ' ').trim();
}

async function requireCommand(name: string): Promise<string> {
  for (const directory of systemPath.split(delimiter)) {
    const path = join(directory, name);
    if (await access(path, constants.X_OK).then(() => true, () => false)) {return path;}
  }
  throw new Error('the ' + name + ' command is not installed');
}

async function run(command: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: systemPath } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {stdout += chunk.toString();});
    child.stderr.on('data', (chunk: Buffer) => {stderr += chunk.toString();});
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}
