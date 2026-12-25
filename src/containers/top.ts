import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ImageEngineError } from '../images/errors.js';
import { containerCgroupPaths, type CgroupPaths } from './stats.js';

const runCommand = promisify(execFile);

export type ProcessList = Readonly<{ Titles: readonly string[]; Processes: readonly (readonly string[])[] }>;

/** Lists the processes of a container as the host sees them, with the options of the ps command. */
export async function containerProcessList(initPid: number, psArgs: string): Promise<ProcessList> {
  // A title that starts with PID could hide the real PID column.
  for (const [, field, title] of (' ' + psArgs).matchAll(/\s+(\S*)=\s*(PID\S*)/g)) {
    if (field !== 'pid') {throw new ImageEngineError(400, 'specifying "' + field + '=' + title + '" is not allowed');}
  }
  const pids = await containerProcessIds(initPid);
  const args = psArgs.trim().split(/\s+/).filter(Boolean);
  let output: string;
  try {output = await runPs([...args, '-q', pids.join(',')]);}
  catch (error) {
    if (isCommandMissing(error)) {return readProcessList(pids, psArgs);}
    // Some options, such as f, do not work together with a list of processes.
    try {output = await runPs(args);}
    catch (failure) {
      const reason = (failure as { stderr?: unknown }).stderr;
      const line = typeof reason === 'string' ? reason.split('\n').find((text) => text.trim()) : undefined;
      throw new ImageEngineError(500, 'ps: ' + (line?.replace(/^ps: /, '') ?? 'could not list the processes'), { cause: failure });
    }
  }
  return parseProcessList(output, new Set(pids));
}

async function runPs(args: readonly string[]): Promise<string> {
  const { stdout } = await runCommand('ps', args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  return stdout;
}

function isCommandMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function parseProcessList(output: string, pids: ReadonlySet<number>): ProcessList {
  const [header = '', ...lines] = output.split('\n');
  const titles = header.trim().split(/[ \t]+/);
  const pidColumn = titles.indexOf('PID');
  if (pidColumn < 0) {throw new ImageEngineError(500, "Couldn't find PID field in ps output");}
  const processes: string[][] = [];
  let included = false;
  for (const line of lines) {
    const fields = line.trim().split(/[ \t]+/);
    if (!fields[0]) {continue;}
    // With threads, ps prints "-" as the PID on the lines that follow their process.
    if (fields[pidColumn] !== '-') {included = pids.has(Number(fields[pidColumn]));}
    if (included) {processes.push([...fields.slice(0, titles.length - 1), fields.slice(titles.length - 1).join(' ')]);}
  }
  return { Titles: titles, Processes: processes };
}

async function containerProcessIds(initPid: number): Promise<readonly number[]> {
  const [own, container] = await Promise.all([containerCgroupPaths(process.pid), containerCgroupPaths(initPid)]);
  const directory = cgroupDirectory(container);
  // Without a cgroup of its own, the container has the cgroup of the daemon.
  const pids = directory && directory !== cgroupDirectory(own) ? await cgroupProcesses(directory) : await namespaceProcesses(initPid);
  if (pids.length === 0) {throw new ImageEngineError(409, 'Container is not running');}
  return pids.sort((left, right) => left - right);
}

function cgroupDirectory(paths: CgroupPaths): string | undefined {
  return paths.unified ?? paths.controllers.pids ?? paths.controllers.memory;
}

async function cgroupProcesses(directory: string): Promise<number[]> {
  const [contents, children] = await Promise.all([
    readFile(join(directory, 'cgroup.procs'), 'utf8').catch(() => ''),
    readdir(directory, { withFileTypes: true }).catch(() => []),
  ]);
  const nested = await Promise.all(children.filter((child) => child.isDirectory()).map((child) => cgroupProcesses(join(directory, child.name))));
  return [...contents.split('\n').map(Number).filter((pid) => pid > 0), ...nested.flat()];
}

async function namespaceProcesses(initPid: number): Promise<number[]> {
  const namespace = await readlink('/proc/' + initPid + '/ns/pid').catch(() => undefined);
  if (!namespace || namespace === await readlink('/proc/self/ns/pid').catch(() => undefined)) {return [initPid];}
  const entries = (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  const members = await Promise.all(entries.map(async (entry) =>
    await readlink('/proc/' + entry + '/ns/pid').catch(() => undefined) === namespace ? [Number(entry)] : []));
  return members.flat();
}

/** Reads the same columns from /proc, for a host that has no ps command. */
export async function readProcessList(pids: readonly number[], psArgs: string): Promise<ProcessList> {
  const [bootTime, uptime, memoryInfo] = await Promise.all([readBootTime('/proc'), readUptime('/proc'), readTotalMemory('/proc')]);
  const rows = await Promise.all(pids.map((pid) => readTopProcess('/proc', String(pid), bootTime, uptime, memoryInfo)));
  const columns = topColumns(psArgs);
  return {
    Titles: columns.map((column) => column.title),
    Processes: rows.filter((row): row is TopProcess => row !== undefined)
      .map((process) => columns.map((column) => topValue(process, column.field))),
  };
}

type TopProcess = Readonly<{
  pid: string;
  ppid: string;
  uid: string;
  comm: string;
  command: string;
  state: string;
  tty: string;
  start: string;
  time: string;
  cpuPercent: string;
  memoryPercent: string;
  virtualMemory: string;
  residentMemory: string;
}>;

type TopColumn = Readonly<{ title: string; field: string }>;

function topColumns(psArgs: string): readonly TopColumn[] {
  const args = psArgs.trim().split(/\s+/).filter(Boolean);
  const formatIndex = args.findIndex((argument) => argument === '-o' || argument === 'o' || argument === '--format');
  const inlineFormat = args.find((argument) => argument.startsWith('--format=') || (argument.startsWith('-o') && argument.length > 2));
  const format = formatIndex >= 0 ? args[formatIndex + 1] : inlineFormat?.slice(inlineFormat.indexOf('=') + 1 || 2);
  if (format) {
    const columns = format.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [fieldValue, titleValue] = part.split('=', 2);
      const field = (fieldValue ?? '').toLowerCase();
      return { field, title: titleValue || (fieldValue ?? '').toUpperCase() };
    });
    if (columns.length > 0) {return columns;}
  }
  if (args.some((argument) => argument === 'aux' || argument === '-aux' || argument === 'axu')) {
    return [
      { title: 'USER', field: 'user' }, { title: 'PID', field: 'pid' }, { title: '%CPU', field: 'cpu' },
      { title: '%MEM', field: 'mem' }, { title: 'VSZ', field: 'vsz' }, { title: 'RSS', field: 'rss' },
      { title: 'TTY', field: 'tty' }, { title: 'STAT', field: 'stat' }, { title: 'START', field: 'start' },
      { title: 'TIME', field: 'time' }, { title: 'COMMAND', field: 'command' },
    ];
  }
  return [
    { title: 'UID', field: 'uid' }, { title: 'PID', field: 'pid' }, { title: 'PPID', field: 'ppid' },
    { title: 'C', field: 'cpu' }, { title: 'STIME', field: 'start' }, { title: 'TTY', field: 'tty' },
    { title: 'TIME', field: 'time' }, { title: 'CMD', field: 'command' },
  ];
}

async function readTopProcess(
  procRoot: string,
  pid: string,
  bootTime: number,
  uptime: number,
  totalMemoryKb: number,
): Promise<TopProcess | undefined> {
  const processRoot = join(procRoot, pid);
  const stat = await readFile(join(processRoot, 'stat'), 'utf8').catch(() => undefined);
  if (!stat) {return undefined;}
  const openParen = stat.indexOf('(');
  const closeParen = stat.lastIndexOf(')');
  if (openParen < 0 || closeParen <= openParen) {return undefined;}
  const comm = stat.slice(openParen + 1, closeParen);
  const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
  const state = fields[0] ?? '?';
  const ppid = fields[1] ?? '0';
  const cpuTicks = Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
  const startTicks = Number(fields[19] ?? 0);
  const virtualBytes = Number(fields[20] ?? 0);
  const residentPages = Number(fields[21] ?? 0);
  const status = await readFile(join(processRoot, 'status'), 'utf8').catch(() => '');
  const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1] ?? '0';
  const commandLine = await readFile(join(processRoot, 'cmdline'), 'utf8').catch(() => '');
  const command = commandLine.replace(/\0/g, ' ').trim() || '[' + comm + ']';
  const ttyNumber = Number(fields[4] ?? 0);
  const ttyTarget = ttyNumber === 0 ? '' : await readlink(join(processRoot, 'fd', '0')).catch(() => '');
  const tty = ttyNumber === 0 ? '?' : /\/dev\/(pts\/\d+|tty[^/]+)/.exec(ttyTarget)?.[1] ?? '?';
  const startTime = bootTime + startTicks / 100;
  const elapsed = Math.max(1, uptime - startTicks / 100);
  const cpuPercent = (cpuTicks / elapsed).toFixed(1);
  const residentKb = Math.max(0, residentPages * 4);
  const memoryPercent = totalMemoryKb > 0 ? (residentKb / totalMemoryKb * 100).toFixed(1) : '0.0';
  return {
    pid,
    ppid,
    uid,
    comm,
    command,
    state,
    tty,
    start: formatProcessStart(startTime),
    time: formatProcessTime(cpuTicks / 100),
    cpuPercent,
    memoryPercent,
    virtualMemory: String(Math.floor(virtualBytes / 1024)),
    residentMemory: String(residentKb),
  };
}

function topValue(process: TopProcess, field: string): string {
  switch (field.toLowerCase()) {
    case 'uid': case 'user': return process.uid;
    case 'pid': return process.pid;
    case 'ppid': return process.ppid;
    case 'c': case 'pcpu': case '%cpu': return process.cpuPercent;
    case 'pmem': case '%mem': return process.memoryPercent;
    case 'vsz': case 'vsize': return process.virtualMemory;
    case 'rss': return process.residentMemory;
    case 'tty': case 'tt': return process.tty;
    case 'stat': case 's': return process.state;
    case 'start': case 'stime': return process.start;
    case 'time': case 'time+': return process.time;
    case 'comm': return process.comm;
    case 'cmd': case 'args': case 'command': return process.command;
    default: return '';
  }
}

async function readBootTime(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'stat'), 'utf8').catch(() => '');
  return Number(/^btime\s+(\d+)/m.exec(value)?.[1] ?? 0);
}

async function readUptime(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'uptime'), 'utf8').catch(() => '');
  return Number(value.split(/\s+/)[0] ?? 0);
}

async function readTotalMemory(procRoot: string): Promise<number> {
  const value = await readFile(join(procRoot, 'meminfo'), 'utf8').catch(() => '');
  return Number(/^MemTotal:\s+(\d+)/m.exec(value)?.[1] ?? 0);
}

function formatProcessStart(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) {return '?';}
  const date = new Date(epochSeconds * 1000);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
}

function formatProcessTime(secondsValue: number): string {
  const seconds = Math.max(0, Math.floor(secondsValue));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0');
}
