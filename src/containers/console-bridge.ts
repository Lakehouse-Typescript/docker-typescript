import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';

export type ConsoleBridgePaths = Readonly<{
  directory: string;
  consoleSocketPath: string;
  controlSocketPath: string;
  readyPath: string;
}>;

export type ConsoleSize = Readonly<{ height: number; width: number }>;

export function consoleBridgePaths(dataRoot: string, key: string): ConsoleBridgePaths {
  const digest = createHash('sha256').update(dataRoot + '\0' + key).digest('hex').slice(0, 24);
  const directory = join(tmpdir(), 'dts-' + digest);
  return {
    directory,
    consoleSocketPath: join(directory, 'c'),
    controlSocketPath: join(directory, 'ctl'),
    readyPath: join(directory, 'r'),
  };
}

export async function startConsoleBridge(
  paths: ConsoleBridgePaths,
  stdinEnabled: boolean,
  stdoutFd: number | 'pipe' | 'ignore',
  stderrFd: number | 'pipe' | 'ignore',
  size: ConsoleSize,
): Promise<ChildProcess> {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const directory = await lstat(paths.directory);
  const expectedUid = process.getuid?.();
  if (!directory.isDirectory() || (expectedUid !== undefined && directory.uid !== expectedUid) || (directory.mode & 0o077) !== 0) {
    throw new ImageEngineError(500, 'Console bridge directory must be a private directory owned by the daemon user');
  }
  await Promise.all([
    rm(paths.consoleSocketPath, { force: true }),
    rm(paths.controlSocketPath, { force: true }),
    rm(paths.readyPath, { force: true }),
  ]);
  const helperPath = fileURLToPath(new URL('./console-bridge.py', import.meta.url));
  const python = process.env.PYTHON ?? 'python3';
  const helper = spawn(python, [
    helperPath,
    paths.consoleSocketPath,
    paths.controlSocketPath,
    paths.readyPath,
    String(size.height),
    String(size.width),
  ], {
    stdio: [stdinEnabled ? 'pipe' : 'ignore', stdoutFd, stderrFd],
    env: process.env,
  });
  let spawnError: Error | undefined;
  helper.once('error', (error) => {spawnError = error;});
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (spawnError) {
      helper.kill('SIGKILL');
      throw new ImageEngineError(500, 'Could not start the console bridge: ' + spawnError.message, { cause: spawnError });
    }
    if (helper.exitCode !== null) {
      throw new ImageEngineError(500, 'Console bridge exited before it was ready (exit code ' + helper.exitCode + ')');
    }
    try {
      await readFile(paths.readyPath);
      return helper;
    } catch (error) {
      if (!isMissingFile(error)) {throw error;}
    }
    await delay(20);
  }
  helper.kill('SIGKILL');
  throw new ImageEngineError(500, 'Console bridge did not become ready');
}

export async function resizeConsoleBridge(paths: ConsoleBridgePaths, size: ConsoleSize): Promise<void> {
  const client = connect(paths.controlSocketPath);
  const chunks: Buffer[] = [];
  const response = new Promise<void>((resolve, reject) => {
    client.once('connect', () => client.end(JSON.stringify({ type: 'resize', ...size }) + '\n'));
    client.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    client.once('error', (error) => reject(new ImageEngineError(409, 'Container terminal is not available: ' + error.message, { cause: error })));
    client.once('end', () => {
      let value: unknown;
      try {value = JSON.parse(Buffer.concat(chunks).toString('utf8'));}
      catch {reject(new ImageEngineError(500, 'Console bridge returned an invalid resize response')); return;}
      if (!isRecord(value) || value.ok !== true) {
        reject(new ImageEngineError(500, isRecord(value) && typeof value.message === 'string' ? value.message : 'Console resize failed'));
        return;
      }
      resolve();
    });
  });
  await response;
}

export async function stopConsoleBridge(helper: ChildProcess | undefined, paths: ConsoleBridgePaths): Promise<void> {
  if (helper && helper.exitCode === null && helper.signalCode === null) {
    helper.kill('SIGTERM');
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([waitForChild(helper), new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1_000);
      })]);
    } finally {if (timer) {clearTimeout(timer);}}
    if (helper.exitCode === null && helper.signalCode === null) {helper.kill('SIGKILL');}
  }
  await rm(paths.directory, { recursive: true, force: true });
}

async function waitForChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {return;}
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
