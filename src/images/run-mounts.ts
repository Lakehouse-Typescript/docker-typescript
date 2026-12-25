import { posix } from 'node:path';
import { DockerfileError } from './errors.js';
import { withSuggestion } from './suggestions.js';

const MOUNT_TYPES = ['bind', 'cache', 'tmpfs', 'secret', 'ssh'] as const;
const SHARING_MODES = ['shared', 'private', 'locked'] as const;
const OPTIONS = ['type', 'from', 'source', 'target', 'readonly', 'id', 'sharing', 'required', 'size', 'mode', 'uid', 'gid',
  'src', 'dst', 'destination', 'ro', 'rw', 'readwrite', 'env'];
const TEXT_OPTIONS: ReadonlySet<string> = new Set(['from', 'source', 'src', 'target', 'dst', 'destination', 'id', 'env']);
const MAX_UINT32 = 0xffff_ffff;

export type RunMount = Readonly<{
  type: typeof MOUNT_TYPES[number];
  /** An absolute path, or an empty string for a secret or SSH agent without a target. */
  target: string;
  source?: string;
  from?: string;
  readOnly: boolean;
  id?: string;
  sharing?: typeof SHARING_MODES[number];
  size?: number;
  mode?: number;
  uid?: number;
  gid?: number;
  required?: boolean;
  env?: string;
}>;

/**
 * Reads the value of a `RUN --mount` flag by the rules of BuildKit: the last value of an option counts, and an
 * option can come before the type that it belongs to. `expand` replaces variables. Without it, names keep their
 * variables, and other options with a variable are left out, because their values are not known yet.
 */
export function parseRunMount(value: string, directory: string, expand?: (word: string) => string): RunMount {
  let type: RunMount['type'] = 'bind';
  let source = '';
  let target = '';
  let from = '';
  let id = '';
  let env: string | undefined;
  let sharing: RunMount['sharing'];
  let readOnly: boolean | undefined;
  let required = false;
  let size = 0;
  const numbers: { mode?: number; uid?: number; gid?: number } = {};
  const wrongType = (key: string): DockerfileError => new DockerfileError("unexpected key '" + key + "' for mount type '" + type + "'");

  for (const field of mountFields(value)) {
    const separator = field.indexOf('=');
    const key = (separator < 0 ? field : field.slice(0, separator)).toLowerCase();
    if (separator < 0) {
      if (key === 'readonly' || key === 'ro') {readOnly = true;}
      else if (key === 'readwrite' || key === 'rw') {readOnly = false;}
      else if (key === 'required') {
        if (type !== 'secret' && type !== 'ssh') {throw wrongType(key);}
        required = true;
      } else {throw new DockerfileError("invalid field '" + field + "' must be a key=value pair");}
      continue;
    }
    const raw = field.slice(separator + 1);
    if (!expand && raw.includes('$') && !TEXT_OPTIONS.has(key)) {continue;}
    const word = expand ? expand(raw) : raw;
    if (word.includes('\0')) {throw new DockerfileError('RUN --mount option contains an invalid character');}
    switch (key) {
      case 'type': type = choice(MOUNT_TYPES, word, 'unsupported mount type'); break;
      case 'from': from = word; break;
      case 'source': case 'src': source = word; break;
      case 'target': case 'dst': case 'destination': target = word; break;
      case 'readonly': case 'ro': readOnly = parseBoolean(key, word); break;
      case 'readwrite': case 'rw': readOnly = !parseBoolean(key, word); break;
      case 'required':
        if (type !== 'secret' && type !== 'ssh') {throw wrongType(key);}
        required = parseBoolean(key, word);
        break;
      case 'size':
        if (type !== 'tmpfs') {throw wrongType(key);}
        size = parseSize(key, word);
        break;
      case 'id': id = word; break;
      case 'sharing': sharing = choice(SHARING_MODES, word, 'unsupported sharing value'); break;
      case 'mode': numbers.mode = parseNumber(key, word, 8); break;
      case 'uid': case 'gid': numbers[key] = parseNumber(key, word, 10); break;
      case 'env': env = word; break;
      default: throw new DockerfileError(withSuggestion("unexpected key '" + key + "' in '" + field + "'", key, OPTIONS));
    }
  }

  if (type === 'bind' || type === 'tmpfs') {
    for (const name of ['mode', 'uid', 'gid'] as const) {
      if (numbers[name] !== undefined) {throw new DockerfileError(name + ' not allowed for ' + JSON.stringify(type) + ' type mounts');}
    }
  }
  if (type === 'secret') {
    if (from) {throw new DockerfileError('secret mount should not have a from');}
    if (sharing) {throw new DockerfileError('secret mount should not define sharing');}
    if (!source && !target && !id) {throw new DockerfileError('invalid secret mount. one of source, target required');}
    if (source && id) {throw new DockerfileError("both source and id can't be set");}
  }
  if (sharing && type !== 'cache') {throw new DockerfileError('invalid cache sharing set for ' + type + ' mount');}
  if (type === 'ssh' && source) {throw new DockerfileError('ssh does not support source');}
  if (env !== undefined && !/^[^=\0]+$/.test(env)) {throw new DockerfileError('invalid environment variable name for a secret mount: ' + JSON.stringify(env));}

  const path = target ? posix.resolve(directory, target) : '';
  if (type === 'secret') {
    const name = source || id || posix.basename(target);
    return { type, target: path || (env === undefined ? '/run/secrets/' + posix.basename(name) : ''), readOnly: readOnly ?? true,
      id: name, required, ...(env === undefined ? {} : { env }), ...numbers };
  }
  if (type === 'ssh') {return { type, target: path, readOnly: readOnly ?? true, id: id || 'default', required, ...numbers };}
  if (!path || path === '/') {throw new DockerfileError('invalid mount target "/"');}
  if (type === 'tmpfs') {return { type, target: path, readOnly: readOnly ?? false, ...(size ? { size } : {}) };}
  const origin = { source: posix.join('/', source), ...(from ? { from } : {}) };
  if (type === 'bind') {return { type, target: path, readOnly: readOnly ?? true, ...origin };}
  return { type, target: path, readOnly: readOnly ?? false, ...origin, id: id || posix.normalize(target).replace(/(?<=.)\/$/, ''), sharing: sharing ?? 'shared', ...numbers };
}

/** Splits a line of comma-separated values. A quote is special only at the start of a field, and is doubled inside one. */
export function mountFields(value: string): readonly string[] {
  const fields: string[] = [];
  const fail = (position: number, problem: string): DockerfileError =>
    new DockerfileError('failed to parse csv mounts: parse error on line 1, column ' + (position + 1) + ': ' + problem);
  if (!value) {throw new DockerfileError('failed to parse csv mounts: EOF');}
  for (let position = 0; ;) {
    if (value[position] !== '"') {
      const end = value.indexOf(',', position);
      const field = value.slice(position, end < 0 ? undefined : end);
      const quote = field.indexOf('"');
      if (quote >= 0) {throw fail(position + quote, 'bare " in non-quoted-field');}
      fields.push(field);
      if (end < 0) {return fields;}
      position = end + 1;
      continue;
    }
    const match = /"((?:[^"]|"")*)("?)/y;
    match.lastIndex = position;
    const [text, content = '', closed] = match.exec(value)!;
    position += text.length;
    if (!closed) {throw fail(position, 'extraneous or missing " in quoted-field');}
    fields.push(content.replaceAll('""', '"'));
    if (position === value.length) {return fields;}
    if (value[position] !== ',') {throw fail(position - 1, 'extraneous or missing " in quoted-field');}
    position += 1;
  }
}

function choice<T extends string>(known: readonly T[], value: string, problem: string): T {
  const found = known.find((item) => item === value.toLowerCase());
  if (!found) {throw new DockerfileError(withSuggestion(problem + ' ' + JSON.stringify(value), value, known));}
  return found;
}

function parseBoolean(key: string, value: string): boolean {
  if (/^(?:1|t|T|TRUE|true|True)$/.test(value)) {return true;}
  if (/^(?:0|f|F|FALSE|false|False)$/.test(value)) {return false;}
  throw new DockerfileError('invalid value for ' + key + ': ' + value);
}

function parseNumber(key: string, value: string, base: 8 | 10): number {
  const number = (base === 8 ? /^[0-7]+$/ : /^\d+$/).test(value) ? Number.parseInt(value, base) : Number.NaN;
  if (!(number <= MAX_UINT32)) {throw new DockerfileError('invalid value ' + value + ' for ' + key);}
  return number;
}

/** Reads a size such as "64m" or "1.5 GiB" in units of 1024. */
function parseSize(key: string, value: string): number {
  const match = /^(\d+(?:\.\d+)?) ?([kmgtp]?)i?b?$/i.exec(value);
  const size = match ? Math.floor(Number(match[1]) * 1024 ** ('kmgtp'.indexOf(match[2]!.toLowerCase() || '-') + 1)) : Number.NaN;
  if (!Number.isSafeInteger(size)) {throw new DockerfileError('invalid value for ' + key + ': ' + value);}
  return size;
}
