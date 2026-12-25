import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { containerCgroupPaths } from './stats.js';

export type RuntimeState = Readonly<{ status: 'created' | 'running' | 'paused' | 'stopped'; pid: number }>;

/**
 * Finds the state of a container from the files that runc keeps, by the same rules as `runc state`. The daemon
 * asks for the state on almost every request, and a new process each time would slow down all other requests.
 * Returns undefined when the files do not say, for example with another OCI runtime.
 */
export async function readRuntimeState(root: string, id: string): Promise<RuntimeState | undefined> {
  const directory = join(root, id);
  let pid: unknown, startTime: unknown;
  try {
    const record = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as Record<string, unknown> | null;
    pid = record?.init_process_pid;
    startTime = record?.init_process_start;
  } catch {return undefined;}
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || typeof startTime !== 'number') {return undefined;}
  // The frozen state comes from the process, so read both before deciding.
  const [initProcess, frozen, created] = await Promise.all([
    processStart(pid), isFrozen(pid), access(join(directory, 'exec.fifo')).then(() => true, () => false),
  ]);
  if (initProcess !== startTime) {return { status: 'stopped', pid: 0 };}
  return { status: frozen ? 'paused' : created ? 'created' : 'running', pid };
}

/** The start time tells a process from a later one with the same PID. A process that has ended has none. */
async function processStart(pid: number): Promise<number | undefined> {
  const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return !stat || ['Z', 'X', 'x'].includes(fields[0] ?? '') ? undefined : Number(fields[19]);
}

/** Finds out later whether a process still runs. */
export function watchProcess(pid: number): () => Promise<boolean> {
  const started = processStart(pid);
  return async () => {
    const start = await started;
    return start !== undefined && await processStart(pid) === start;
  };
}

async function isFrozen(pid: number): Promise<boolean> {
  const paths = await containerCgroupPaths(pid);
  const freezer = paths.controllers.freezer;
  const read = async (path: string): Promise<string> => (await readFile(path, 'utf8').catch(() => '')).trim();
  if (freezer) {return await read(join(freezer, 'freezer.state')) === 'FROZEN';}
  return paths.unified !== undefined && await read(join(paths.unified, 'cgroup.freeze')) === '1';
}
