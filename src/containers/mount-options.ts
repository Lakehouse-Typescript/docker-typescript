import { posix } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { isJsonObject } from './store.js';
import type { JsonObject } from './types.js';

export type Bind = Readonly<{ source: string; destination: string; mode: string; options: readonly string[] }>;

const COPY_MODES: readonly string[] = ['nocopy', 'volume-nocopy'];
const PROPAGATIONS: readonly string[] = ['private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave'];
const MODE_GROUPS: readonly (readonly string[])[] = [
  ['rw', 'ro'], ['z', 'Z'], PROPAGATIONS, ['consistent', 'cached', 'delegated'], COPY_MODES,
];
const tmpfsFlags = new Set(['rw', 'ro', 'suid', 'nosuid', 'dev', 'nodev', 'exec', 'noexec', 'sync', 'async', 'dirsync',
  'atime', 'noatime', 'diratime', 'nodiratime', 'relatime', 'norelatime', 'strictatime', 'nostrictatime', 'tmpcopyup']);
const tmpfsSettings = new Set(['size', 'mode', 'uid', 'gid', 'nr_inodes', 'nr_blocks', 'mpol']);

/** Checks all mounts of a new container before the first volume or file is made for it. */
export function validateMounts(hostConfig: JsonObject): void {
  const destinations = new Set<string>();
  for (const [destination, options] of Object.entries(isJsonObject(hostConfig.Tmpfs) ? hostConfig.Tmpfs : {})) {
    const problem = destinationProblem(destination);
    if (problem) {throw new ImageEngineError(400, problem);}
    if (typeof options === 'string') {parseTmpfsOptions(options);}
    destinations.add(cleanPath(destination));
  }
  const claim = (destination: string): void => {
    if (destinations.has(destination)) {throw new ImageEngineError(400, 'Duplicate mount point: ' + destination);}
    destinations.add(destination);
  };
  const mounts = hostConfig.Mounts ?? [];
  if (!Array.isArray(mounts)) {throw new ImageEngineError(400, 'HostConfig.Mounts must be an array');}
  for (const mount of mounts) {validateMount(mount);}
  const binds = hostConfig.Binds ?? [];
  if (!Array.isArray(binds)) {throw new ImageEngineError(400, 'HostConfig.Binds must be an array');}
  for (const bind of binds) {claim(parseBind(bind).destination);}
  for (const mount of mounts) {claim(cleanPath((mount as { Target: string }).Target));}
  const sources = hostConfig.VolumesFrom ?? [];
  if (!Array.isArray(sources)) {throw new ImageEngineError(400, 'VolumesFrom must be an array of strings');}
  for (const source of sources) {parseVolumesFrom(source);}
}

/** Reads a `source:destination:mode` value. A destination alone gets a new volume. */
export function parseBind(value: unknown): Bind {
  if (typeof value !== 'string') {throw new ImageEngineError(400, 'Binds must contain strings');}
  const invalid = "invalid volume specification: '" + value + "'";
  const parts = value.split(':');
  const [source, destination, mode] = parts.length === 1 ? ['', parts[0]!, ''] : [parts[0]!, parts[1]!, parts[2] ?? ''];
  // Without this check the mode of `/data:ro` would be taken for a path.
  if (!parts[0] || parts.length > 3 || (parts.length === 2 && parseMode(destination))) {throw new ImageEngineError(400, invalid);}
  const options = parseMode(mode);
  if (!options) {throw new ImageEngineError(400, 'invalid mode: ' + mode);}
  const type = source.startsWith('/') ? 'bind' : 'volume';
  const other = type === 'bind' ? COPY_MODES : PROPAGATIONS;
  const problem = destinationProblem(destination) ?? (options.some((option) => other.includes(option))
    ? 'field ' + (type === 'bind' ? 'VolumeOptions' : 'BindOptions') + ' must not be specified' : undefined);
  if (problem) {throw new ImageEngineError(400, invalid + ': invalid mount config for type "' + type + '": ' + problem);}
  return { source: type === 'bind' ? cleanPath(source) : source, destination: cleanPath(destination), mode, options };
}

/** Reads a `container:mode` value. */
export function parseVolumesFrom(value: unknown): Readonly<{ reference: string; readOnly: boolean }> {
  if (typeof value !== 'string') {throw new ImageEngineError(400, 'VolumesFrom must contain strings');}
  if (!value) {throw new ImageEngineError(400, 'volumes-from specification cannot be an empty string');}
  const separator = value.indexOf(':');
  const mode = separator < 0 ? '' : value.slice(separator + 1);
  const options = parseMode(mode);
  if (!options || options.some((option) => PROPAGATIONS.includes(option) || COPY_MODES.includes(option))) {
    throw new ImageEngineError(400, 'invalid mode: ' + mode);
  }
  return { reference: separator < 0 ? value : value.slice(0, separator), readOnly: options.includes('ro') };
}

/** Removes `.`, `..` and slashes that say nothing, so that equal paths look equal. */
export function cleanPath(path: string): string {
  return posix.normalize(path).replace(/(?<=.)\/+$/, '');
}

/** Returns nothing for an unknown mode. An ignored typo in `ro` would leave the source writable. */
function parseMode(mode: string): readonly string[] | undefined {
  if (!mode) {return [];}
  const options = mode.split(',');
  const groups = options.map((option) => MODE_GROUPS.findIndex((group) => group.includes(option)));
  return groups.includes(-1) || new Set(groups).size !== groups.length ? undefined : options;
}

function validateMount(mount: unknown): void {
  if (!isJsonObject(mount)) {throw new ImageEngineError(400, 'Mount entries must be objects');}
  const type = text(mount.Type);
  for (const [field, owner] of [['BindOptions', 'bind'], ['VolumeOptions', 'volume'], ['TmpfsOptions', 'tmpfs']] as const) {
    if (type !== owner && type && isSet(mount[field])) {
      throw new ImageEngineError(400, field + ' must not be specified on mount type "' + type + '"');
    }
  }
  const refuse = (problem: string): never => {throw new ImageEngineError(400, 'invalid mount config for type "' + type + '": ' + problem);};
  const problem = mountProblem(mount, type);
  if (problem) {refuse(problem);}
  if (type === 'tmpfs') {
    try {mountTmpfsOptions(mount.TmpfsOptions);} catch (error) {refuse((error as Error).message);}
  }
}

function mountProblem(mount: JsonObject, type: string): string | undefined {
  const target = text(mount.Target), source = text(mount.Source);
  if (!target) {return 'field Target must not be empty';}
  const problem = destinationProblem(target);
  if (problem) {return problem;}
  if (!['bind', 'volume', 'image', 'tmpfs'].includes(type)) {return 'mount type unknown';}
  if (type !== 'image' && isSet(mount.ImageOptions)) {return 'field ImageOptions must not be specified';}
  if (type === 'tmpfs') {return source ? 'field Source must not be specified' : undefined;}
  if (type !== 'volume' && !source) {return 'field Source must not be empty';}
  if (type === 'bind') {
    const propagation = text(isJsonObject(mount.BindOptions) ? mount.BindOptions.Propagation : undefined);
    if (propagation && !PROPAGATIONS.includes(propagation)) {return 'invalid propagation mode: ' + propagation;}
    return absoluteProblem(source);
  }
  const options = type === 'volume' ? mount.VolumeOptions : mount.ImageOptions;
  const subpath = text(isJsonObject(options) ? options.Subpath : undefined);
  if (!subpath) {return undefined;}
  if (!source) {return 'must not set Subpath when using anonymous volumes';}
  return subpath.startsWith('/') || /^\.\.(?:\/|$)/.test(posix.normalize(subpath))
    ? 'subpath must be a relative path within the volume' : undefined;
}

function destinationProblem(path: string): string | undefined {
  return cleanPath(path) === '/' ? "invalid specification: destination can't be '/'" : absoluteProblem(path);
}

function absoluteProblem(path: string): string | undefined {
  return path.startsWith('/') ? undefined : "invalid mount path: '" + path + "' mount path must be absolute";
}

function isSet(value: unknown): boolean {return value !== undefined && value !== null;}

function text(value: unknown): string {return typeof value === 'string' ? value : '';}

/** Reads the options of a `--tmpfs` value. */
export function parseTmpfsOptions(value: string): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const option of value.split(',').filter(Boolean)) {
    const separator = option.indexOf('=');
    setTmpfsOption(result, separator < 0 ? option : option.slice(0, separator), separator < 0 ? undefined : option.slice(separator + 1));
  }
  return result;
}

function setTmpfsOption(result: Record<string, unknown>, key: string, setting: string | undefined): void {
  if (setting === undefined ? !tmpfsFlags.has(key) : !tmpfsSettings.has(key)) {
    throw new ImageEngineError(400, 'invalid option: ' + (setting === undefined ? key : key + '=' + setting));
  }
  if (setting === undefined) {
    // The last flag of an opposing pair wins, as it does for mount.
    delete result[key.startsWith('no') ? key.slice(2) : 'no' + key];
    if (key === 'rw') {delete result.ro;}
    if (key === 'ro') {delete result.rw;}
    result[key] = true;
  } else if (key === 'size') {result.size = parseSize(setting);}
  else if (key === 'mode') {
    if (!/^(?:0o)?[0-7]+$/.test(setting)) {throw new ImageEngineError(400, 'Invalid tmpfs mode: ' + setting);}
    result.mode = Number.parseInt(setting.replace(/^0o/, ''), 8);
  } else {result[key] = setting;}
}

/** Reads the options of a tmpfs in `--mount`. */
export function mountTmpfsOptions(value: unknown): Readonly<Record<string, unknown>> {
  const options = isJsonObject(value) ? value : {};
  const result: Record<string, unknown> = {};
  if (options.SizeBytes !== undefined && options.SizeBytes !== null) {
    if (typeof options.SizeBytes !== 'number' || !Number.isSafeInteger(options.SizeBytes) || options.SizeBytes < 0) {
      throw new ImageEngineError(400, 'TmpfsOptions.SizeBytes must be a non-negative integer');
    }
    if (options.SizeBytes > 0) {result.size = options.SizeBytes;}
  }
  if (options.Mode !== undefined && options.Mode !== null) {
    if (typeof options.Mode !== 'number' || !Number.isSafeInteger(options.Mode) || options.Mode < 0 || options.Mode > 0o7777) {
      throw new ImageEngineError(400, 'TmpfsOptions.Mode must be a valid file mode');
    }
    if (options.Mode > 0) {result.mode = options.Mode;}
  }
  if (options.Options !== undefined && options.Options !== null) {
    if (!Array.isArray(options.Options)) {throw new ImageEngineError(400, 'TmpfsOptions.Options must be an array');}
    for (const entry of options.Options as unknown[]) {
      if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2 || !entry.every((item): item is string => typeof item === 'string')) {
        throw new ImageEngineError(400, 'invalid option array length');
      }
      setTmpfsOption(result, entry[0]!, entry[1]);
    }
  }
  return result;
}

function parseSize(value: string): number | string {
  const match = /^(\d+)([kmg]?)$/i.exec(value);
  if (!match?.[1]) {return value;}
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'g' ? 1024 ** 3 : suffix === 'm' ? 1024 ** 2 : suffix === 'k' ? 1024 : 1;
  return Number(match[1]) * multiplier;
}
