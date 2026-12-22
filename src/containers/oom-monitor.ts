import { constants, watch, type FSWatcher } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OOM_HOOK_PID, OOM_HOOK_READY } from './oom-hook.js';
import { containerCgroupPaths, type CgroupPaths } from './stats.js';

export type OomMonitor = Readonly<{ check(final?: boolean): Promise<boolean>; close(): void }>;

export async function waitForOomHook(bundle: string, attach: (pid: number) => Promise<void>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const pid = Number((await readFile(join(bundle, OOM_HOOK_PID), 'utf8').catch(() => '')).trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {await attach(pid);}
      finally {await writeFile(join(bundle, OOM_HOOK_READY), '', { mode: 0o600 });}
      return;
    }
    await delay(10, undefined, { signal }).catch(() => undefined);
  }
}

export function containerOomEventPath(paths: CgroupPaths, id: string): string | undefined {
  const directory = paths.controllers.memory ?? paths.unified;
  if (!directory || !id || !basename(directory).includes(id)) {return undefined;}
  return join(directory, paths.controllers.memory ? 'memory.oom_control' : 'memory.events');
}

export async function findContainerOomEventPath(pid: number, id: string, bundle: string): Promise<string | undefined> {
  const direct = containerOomEventPath(await containerCgroupPaths(pid), id);
  if (direct) {return direct;}

  // A short-lived process may exit before its /proc entry can be read. The
  // runtime keeps its cgroup until the container is deleted.
  let group: unknown;
  try {
    const spec = JSON.parse(await readFile(join(bundle, 'config.json'), 'utf8')) as { linux?: { cgroupsPath?: unknown } };
    group = spec.linux?.cgroupsPath;
  } catch {return undefined;}
  if (typeof group !== 'string' || !group.includes(id) || group.split('/').includes('..') || group.includes('\0')) {return undefined;}
  const own = await containerCgroupPaths(process.pid);
  const directory = own.controllers.memory ?? own.unified;
  if (!directory) {return undefined;}
  const ancestors: string[] = [];
  for (let current = directory; ancestors.length < 32; current = dirname(current)) {
    try {await access(join(current, 'cgroup.procs'), constants.R_OK);} catch {break;}
    ancestors.push(current);
    if (dirname(current) === current) {break;}
  }
  const file = own.controllers.memory ? 'memory.oom_control' : 'memory.events';
  const parts = group.split(':');
  const candidates: string[] = [];
  if (parts.length === 3 && /^([A-Za-z0-9_.@-]+\.slice|-)$/.test(parts[0]!)
    && parts.slice(1).every((part) => /^[A-Za-z0-9_.-]+$/.test(part))) {
    const slice = parts[0]!, prefix = parts[1]!, name = parts[2]!;
    const segments = slice === '-' ? [] : slice.slice(0, -6).split('-');
    const slices = segments.map((_, index) => segments.slice(0, index + 1).join('-') + '.slice');
    const unit = name.endsWith('.slice') ? name : prefix + '-' + name + '.scope';
    for (const ancestor of ancestors) {candidates.push(join(ancestor, ...slices, unit, file));}
  }
  if (group.startsWith('/')) {
    const root = ancestors.at(-1);
    if (root) {candidates.push(join(root, group.slice(1), file));}
  } else {
    for (const ancestor of ancestors) {candidates.push(join(ancestor, group, file));}
  }
  for (const candidate of candidates) {
    if (!basename(dirname(candidate)).includes(id)) {continue;}
    try {await access(candidate, constants.R_OK); return candidate;} catch { /* Try the next cgroup path. */ }
  }
  return undefined;
}

export function oomKillCount(content: string): number | undefined {
  const match = /^oom_kill[\t ]+(\d+)[\t ]*$/m.exec(content);
  if (!match?.[1]) {return undefined;}
  const count = Number(match[1]);
  return Number.isSafeInteger(count) ? count : undefined;
}

export async function monitorOomEvents(path: string, onOom: () => void): Promise<OomMonitor> {
  let observed = false, closed = false;
  let watcher: FSWatcher | undefined;
  let checking: Promise<boolean> | undefined;
  let timer: NodeJS.Timeout | undefined;

  const stopWatching = (): void => {
    watcher?.close();
    watcher = undefined;
    if (timer) {clearInterval(timer); timer = undefined;}
  };
  const check = (): Promise<boolean> => {
    if (observed) {return Promise.resolve(true);}
    if (checking) {return checking;}
    const current = readFile(path, 'utf8').then((content) => {
      if ((oomKillCount(content) ?? 0) > 0) {
        observed = true;
        stopWatching();
        if (!closed) {onOom();}
      }
      return observed;
    }, () => observed);
    checking = current;
    void current.finally(() => {if (checking === current) {checking = undefined;}}).catch(() => undefined);
    return current;
  };
  try {
    watcher = watch(path, { persistent: false }, () => {void check().catch(() => undefined);});
    watcher.on('error', () => {watcher?.close(); watcher = undefined;});
  } catch { /* Some cgroup filesystems only support polling. */ }
  timer = setInterval(() => {void check().catch(() => undefined);}, 5_000);
  timer.unref();
  await check();
  return { check, close: () => {closed = true; stopWatching();} };
}
