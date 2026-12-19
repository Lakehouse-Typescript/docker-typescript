import { createHash } from 'node:crypto';
import { posix } from 'node:path';

// BuildKit hashes the Go JSON encoding of cache maps. Field order and omission
// of zero values are significant to the resulting key.
type Field = readonly [input: string, output?: string, nested?: string];
type Message = Record<string, unknown>;
const schemas: Record<string, readonly Field[]> = {
  copy: [['src'], ['dest'], ['owner', 'owner', 'owner'], ['mode'], ['followSymlink'], ['dirCopyContents'],
    ['attemptUnpackDockerCompatibility'], ['createDestPath'], ['allowWildcard'], ['allowEmptyWildcard'], ['timestamp'],
    ['includePatterns'], ['excludePatterns'], ['alwaysReplaceExistingDestPaths'], ['modeStr'], ['requiredPaths']],
  mkfile: [['path'], ['mode'], ['data'], ['owner', 'owner', 'owner'], ['timestamp']],
  mkdir: [['path'], ['mode'], ['makeParents'], ['owner', 'owner', 'owner'], ['timestamp']],
  rm: [['path'], ['allowNotFound'], ['allowWildcard']],
  symlink: [['oldpath'], ['newpath'], ['owner', 'owner', 'owner'], ['timestamp']],
  owner: [['user', 'user', 'user'], ['group', 'group', 'user']],
  named: [['name'], ['input']],
  exec: [['meta', 'meta', 'meta'], ['mounts', 'mounts', 'mount'], ['network'], ['security'],
    ['secretEnv', 'secretenv', 'secretEnv']],
  meta: [['args'], ['env'], ['cwd'], ['user'], ['extraHosts', 'extraHosts', 'host'], ['hostname'],
    ['ulimit', 'ulimit', 'ulimit'], ['cgroupParent'], ['removeMountStubsRecursive'], ['validExitCodes']],
  host: [['host', 'Host'], ['ip', 'IP']],
  ulimit: [['name', 'Name'], ['soft', 'Soft'], ['hard', 'Hard']],
  secretEnv: [['id', 'ID'], ['name'], ['optional']],
  mount: [['input'], ['dest'], ['output'], ['readonly'], ['mountType'], ['tmpfsOpt', 'TmpfsOpt', 'tmpfs'],
    ['cacheOpt', 'cacheOpt', 'cache'], ['secretOpt', 'secretOpt', 'secret'], ['sshOpt', 'SSHOpt', 'secret'],
    ['resultID'], ['contentCache']],
  tmpfs: [['size']],
  cache: [['id', 'ID'], ['sharing']],
  secret: [['id', 'ID'], ['uid'], ['gid'], ['mode'], ['optional']],
  merge: [['inputs', 'inputs', 'index']],
  index: [['input']],
  diff: [['lower', 'lower', 'index'], ['upper', 'upper', 'index']],
};

export const buildkitDigest = (value: string | Buffer): string => 'sha256:' + createHash('sha256').update(value).digest('hex');
export const buildkitOutputKey = (digest: string, output: number): string => buildkitDigest(digest + '@' + output);

function goJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function goMessage(type: string, value: Message): Message {
  if (type === 'user') {
    const named = value.byName as Message | undefined;
    const id = value.byID ?? value.byId;
    return { User: named ? { byName: goMessage('named', named) } : id ? { byId: id } : {} };
  }
  const result: Message = {};
  for (const [input, output = input, nested] of schemas[type] ?? []) {
    const item = value[input];
    if (item === undefined || item === null || item === false || item === '' || item === 0
      || (Array.isArray(item) && !item.length) || (Buffer.isBuffer(item) && !item.length)) {continue;}
    if (nested) {
      result[output] = Array.isArray(item) ? item.map((entry) => goMessage(nested, entry as Message)) : goMessage(nested, item as Message);
    } else {result[output] = Buffer.isBuffer(item) ? item.toString('base64') : item;}
  }
  return result;
}

function defaultIndexes(indexes: number[][]): boolean {
  return indexes.length > 0 && indexes.every(([input, secondary, output], i) =>
    input === (i === 0 ? 0 : indexes.length + i - 1) && (secondary === -1 || secondary === 1)
    && output === (i === indexes.length - 1 ? 0 : -1));
}

export type BuildkitContentSelector = Readonly<{ path: string; follow: boolean }>;
export type BuildkitCacheMap = Readonly<{ digest: string; selectors: readonly string[];
  content: readonly (readonly BuildkitContentSelector[] | undefined)[] }>;

// Undefined means the operation cannot safely be shared with an upstream worker.
export function buildkitOperationCacheMap(operation: unknown): BuildkitCacheMap | undefined {
  const op = operation as { inputs?: unknown[]; file?: { actions?: Message[] }; exec?: Message;
    merge?: Message; diff?: Message; platform?: { os?: string; architecture?: string; variant?: string; osVersion?: string; osFeatures?: string[] } };
  const count = op.inputs?.length ?? 0;
  const selectors = Array<string>(count).fill('');
  const content: Array<BuildkitContentSelector[] | undefined> = Array(count).fill(undefined);
  let payload: unknown;
  if (op.file) {
    const actions = op.file.actions ?? [];
    if (!actions.length) {return undefined;}
    const paths = new Map<number, string[]>();
    const invalid = new Set<number>();
    const filtered = new Set<number>();
    const add = (i: number, path: string, follow: boolean): void => {
      paths.set(i, [...(paths.get(i) ?? []), path]);
      if (i >= 0 && i < count) {(content[i] ??= []).push({ path: posix.join('/', path), follow });}
    };
    const owner = (spec: Message): void => {
      const chown = spec.owner as Message | undefined;
      for (const [kind, path] of [['user', '/etc/passwd'], ['group', '/etc/group']] as const) {
        const named = (chown?.[kind] as Message | undefined)?.byName as Message | undefined;
        if (named) {add(Number(named.input ?? 0), path, true);}
      }
    };
    const encoded: string[] = [];
    const indexes: number[][] = [];
    for (const action of actions) {
      const input = Number(action.input ?? 0);
      const secondary = Number(action.secondaryInput ?? 0);
      const output = Number(action.output ?? 0);
      if (input !== -1) {invalid.add(input);}
      const kind = ['copy', 'mkfile', 'mkdir', 'rm', 'symlink'].find((name) => action[name] !== undefined);
      if (!kind) {return undefined;}
      const spec = { ...action[kind] as Message };
      if (['copy', 'mkfile', 'mkdir'].includes(kind)) {owner(spec);}
      if (kind === 'copy' && secondary !== -1 && secondary < count) {
        const path = String(spec.src ?? '');
        add(secondary, path, !!spec.followSymlink);
        if ((spec.allowWildcard && /[*?[]/.test(path)) || (spec.includePatterns as unknown[] | undefined)?.length
          || (spec.excludePatterns as unknown[] | undefined)?.length || (spec.requiredPaths as unknown[] | undefined)?.length) {filtered.add(secondary);}
        const source = String(spec.src ?? '');
        spec.src = source === '/' ? '/' : posix.basename(source);
      }
      encoded.push(Buffer.from(goJson(goMessage(kind, spec))).toString('base64'));
      indexes.push([input, secondary, output]);
    }
    for (const [index, values] of paths) {
      if (index >= 0 && index < count && !invalid.has(index)) {
        selectors[index] = buildkitDigest(values.sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a))).join('\0'));
        if (filtered.has(index)) {content[index] = undefined;}
        else if (content[index]) {
          const unique = new Map(content[index]!.map((item) => [item.path + '@' + item.follow, item]));
          content[index] = [...unique.values()].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
        }
      } else if (index >= 0 && index < count) {
        content[index] = undefined;
      }
    }
    payload = { Type: 'buildkit.file.v0', Actions: encoded, ...(!defaultIndexes(indexes) ? { indexes } : {}) };
  } else if (op.exec) {
    const exec = op.exec;
    if (exec.cdiDevices || Object.keys(exec).some((key) => !['meta', 'mounts', 'network', 'security', 'secretEnv', 'op'].includes(key))) {return undefined;}
    const mounts = (exec.mounts ?? []) as Message[];
    const paths = new Map<number, string[]>();
    const disabled = new Set<number>();
    for (const mount of mounts) {
      const type = Number(mount.mountType ?? 0);
      const input = Number(mount.input ?? 0);
      if ([1, 2, 4].includes(type) || input === -1) {continue;}
      if (input < 0 || input >= count) {return undefined;}
      const path = posix.join('/', String(mount.selector ?? ''));
      paths.set(input, [...(paths.get(input) ?? []), path]);
      const safe = Number(mount.output ?? 0) === -1 || !!mount.readonly || path === '/';
      const cache = Number(mount.contentCache ?? 0);
      const enabled = cache !== 2 && safe && path !== '/' && (cache === 1 || mount.dest !== '/');
      if (!enabled) {disabled.add(input);}
    }
    for (const [index, values] of paths) {
      selectors[index] = buildkitDigest(values.join('\0'));
      if (!disabled.has(index)) {content[index] = [...new Set(values)].sort().map((path) => ({ path, follow: true }));}
    }
    const normalizedMounts = mounts.map((mount) => {
      const copy = { ...mount };
      const cache = copy.cacheOpt as Message | undefined;
      if (cache && !(Number(cache.sharing ?? 0) === 0 && (cache.id === copy.dest
        || String(cache.id ?? '').split('/').slice(1).join('/') === copy.dest))) {copy.cacheOpt = {};}
      return copy;
    });
    const defaultMount = normalizedMounts.length === 1 && normalizedMounts[0]!.dest === '/'
      && !normalizedMounts[0]!.readonly && !normalizedMounts[0]!.mountType && !normalizedMounts[0]!.cacheOpt
      && !normalizedMounts[0]!.sshOpt && !normalizedMounts[0]!.secretOpt && !normalizedMounts[0]!.resultID;
    const meta = exec.meta as Message | undefined;
    const normalized = goMessage('exec', { ...exec,
      meta: meta ? { ...meta, extraHosts: ((meta.extraHosts ?? []) as Message[]).map((host) => ({ ...host, ip: '' })) } : undefined,
      mounts: defaultMount ? [] : normalizedMounts });
    const platform = op.platform ?? { os: 'linux', architecture: process.arch === 'x64' ? 'amd64' : process.arch };
    payload = { Type: 'buildkit.exec.v0', Exec: normalized, OS: platform.os ?? '', Arch: platform.architecture ?? '',
      ...(platform.variant ? { Variant: platform.variant } : {}),
      ...('osVersion' in platform && platform.osVersion ? { OSVersion: platform.osVersion } : {}),
      ...('osFeatures' in platform && platform.osFeatures?.length ? { OSFeatures: platform.osFeatures } : {}) };
  } else if (op.merge) {
    payload = { Type: 'buildkit.merge.v0', Merge: goMessage('merge', op.merge) };
  } else if (op.diff) {
    payload = { Type: 'buildkit.diff.v0', Diff: goMessage('diff', op.diff) };
  } else {return undefined;}
  return { digest: buildkitDigest(goJson(payload)), selectors, content };
}
