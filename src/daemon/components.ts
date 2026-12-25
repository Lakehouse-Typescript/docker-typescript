import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveInitBinary } from '../containers/init-binary.js';
import { isRootless } from '../engine/privileges.js';
import type { EngineConfig } from './config.js';

const run = promisify(execFile);
const outputs = new Map<string, Promise<string | undefined>>();

/** A program that the daemon needs. The commit is missing when the program does not tell it. */
export type Component = Readonly<{ name: string; version: string; commit?: string }>;

export async function runtimeComponent(binary: string): Promise<Component | undefined> {
  const text = await output(binary, ['--version']);
  return component('runc', /^\S+ version (\S+)/m.exec(text ?? '')?.[1], /^commit: (\S+)/m.exec(text ?? '')?.[1]);
}

/** The feature list of the OCI runtime as JSON text. Older runtimes cannot print it. */
export async function runtimeFeatures(binary: string): Promise<string | undefined> {
  const text = await output(binary, ['features']);
  try {return text === undefined ? undefined : JSON.stringify(JSON.parse(text));}
  catch {return undefined;}
}

export async function initComponent(initPath: string | undefined): Promise<Component | undefined> {
  const binary = await resolveInitBinary(initPath).catch(() => undefined);
  const match = /version v?([^\s-]+)(?: - (?:git\.)?(\S+))?/.exec(binary ? await output(binary, ['--version']) ?? '' : '');
  return component('docker-init', match?.[1], match?.[2]);
}

export async function containerdComponent({ containerd }: EngineConfig): Promise<Component | undefined> {
  if (!containerd) {return undefined;}
  const text = await output(containerd.ctrBinary ?? 'ctr', ['--address', containerd.address, 'version']);
  const server = text?.slice(text.indexOf('Server:'));
  return component('containerd', /Version:\s*(\S+)/.exec(server ?? '')?.[1], /Revision:\s*(\S+)/.exec(server ?? '')?.[1]);
}

/** Lists the programs in the order of `docker version`. */
export async function engineComponents(config: EngineConfig): Promise<readonly Component[]> {
  const components = await Promise.all([containerdComponent(config), runtimeComponent(config.runcBinary),
    initComponent(config.initPath), isRootless() ? networkComponent() : undefined]);
  return components.filter((item) => item !== undefined);
}

async function networkComponent(): Promise<Component | undefined> {
  const text = await output('slirp4netns', ['--version']);
  return component('slirp4netns', /^slirp4netns version (\S+)/m.exec(text ?? '')?.[1], /^commit: (\S+)/m.exec(text ?? '')?.[1]);
}

function component(name: string, version: string | undefined, commit: string | undefined): Component | undefined {
  return version ? { name, version, ...(commit ? { commit } : {}) } : undefined;
}

/** Runs a program once and remembers what it printed, because clients ask for this information often. */
function output(command: string, args: readonly string[]): Promise<string | undefined> {
  const key = JSON.stringify([command, args]);
  const known = outputs.get(key);
  if (known) {return known;}
  const result = run(command, args, { timeout: 5000, maxBuffer: 1024 * 1024 }).then(({ stdout }) => stdout, () => {
    // The program may be installed later.
    outputs.delete(key);
    return undefined;
  });
  outputs.set(key, result);
  return result;
}
