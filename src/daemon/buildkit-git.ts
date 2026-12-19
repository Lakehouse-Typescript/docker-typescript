import { execFile } from 'node:child_process';
import { lstat, lutimes, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { copyArchiveEntry } from './buildkit-snapshot.js';
import type { BuildSessionManager } from './build-session.js';
import { fetchBuildkitBlob } from './buildkit-blob.js';
import { verifyBuildkitGitSignature } from './buildkit-git-signature.js';

const run = promisify(execFile);

export function gitContextSource(value: string, commitTime: boolean): { identifier: string; attrs: Record<string, string> } | undefined {
  if (!/^(?:git:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:|github\.com\/|https?:\/\/[^?#]+\.git(?:[?#]|$))/.test(value)) {return undefined;}
  const [addressAndQuery, fragment = ''] = value.split('#', 2);
  const [address = '', query = ''] = addressAndQuery!.split('?', 2);
  const remote = address.startsWith('github.com/') ? 'https://' + address : address;
  let [ref = '', subdir = ''] = fragment.split(':', 2);
  const options = new URLSearchParams(query);
  const attrs: Record<string, string> = { 'git.fullurl': remote,
    'git.authheadersecret': 'GIT_AUTH_HEADER', 'git.authtokensecret': 'GIT_AUTH_TOKEN' };
  if (commitTime) {attrs['git.mtime'] = 'commit';}
  const boolean = (key: string, text: string): boolean => {
    if (text === '' || ['true', '1', 't', 'TRUE', 'True'].includes(text)) {return true;}
    if (['false', '0', 'f', 'FALSE', 'False'].includes(text)) {return false;}
    throw new Error('Invalid BuildKit Git context option: ' + key);
  };
  const seen = new Set<string>();
  for (const [key, text] of options) {
    if (seen.has(key)) {throw new Error('Duplicate BuildKit Git context option: ' + key);}
    seen.add(key);
    if (key === 'ref' || key === 'branch' || key === 'tag') {
      if (!text) {throw new Error('Invalid BuildKit Git context reference');}
      const prefix = key === 'branch' ? 'refs/heads/' : key === 'tag' ? 'refs/tags/' : '';
      const next = prefix && !text.startsWith(prefix) ? prefix + text : text;
      if (ref && ref !== next) {throw new Error('Conflicting BuildKit Git context references');}
      ref = next;
    } else if (key === 'subdir') {
      if (!text || (subdir && subdir !== text)) {throw new Error('Conflicting BuildKit Git context subdirectory');}
      subdir = text;
    } else if (key === 'checksum' || key === 'commit') {attrs['git.checksum'] = text;}
    else if (key === 'keep-git-dir') {attrs['git.keepgitdir'] = String(boolean(key, text));}
    else if (key === 'submodules') {attrs['git.skipsubmodules'] = String(!boolean(key, text));}
    else if (key === 'fetch-by-commit') {attrs['git.fetchbycommit'] = String(boolean(key, text));}
    else if (key === 'mtime' && ['checkout', 'commit'].includes(text)) {attrs['git.mtime'] = text;}
    else {throw new Error('Invalid BuildKit Git context option: ' + key);}
  }
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(remote);
  const parsed = scp ? undefined : new URL(remote);
  const location = scp ? scp[1] + '/' + scp[2]!.replace(/^\/+/, '')
    : parsed!.host + parsed!.pathname;
  return { identifier: 'git://' + location + (ref || subdir ? '#' + ref + (subdir ? ':' + subdir : '') : ''), attrs };
}

export async function gitSource(identifier: string, attrs: Record<string, string>, root: string,
  sessions: BuildSessionManager, session: string, signal: AbortSignal,
  options?: { metadataOnly?: boolean; returnObject?: boolean; insecureRegistries?: readonly string[] }): Promise<{ checksum: string; ref: string; commitChecksum?: string;
    commitObject?: Buffer; tagObject?: Buffer }> {
  const allowed = new Set(['git.fullurl', 'git.keepgitdir', 'git.authheadersecret', 'git.authtokensecret',
    'git.checksum', 'git.skipsubmodules', 'git.mtime', 'git.fetchbycommit', 'git.knownsshhosts', 'git.mountsshsock',
    'git.bundle', 'git.checkoutbundle', 'oci.session', 'oci.store', 'git.sig.pubkey', 'git.sig.rejectexpired',
    'git.sig.requiresignedtag', 'git.sig.ignoresignedtag']);
  if (Object.keys(attrs).some((key) => !allowed.has(key))) {throw new Error('BuildKit Git source attributes are not supported');}
  const [locator, fragment = ''] = identifier.slice('git://'.length).split('#', 2);
  const [ref = '', subdir = ''] = fragment.split(':', 2);
  const remoteText = attrs['git.fullurl'] || 'https://' + locator;
  const scp = /^([\w.][\w.-]*)@(\[[\da-fA-F:]+\]|[\w.][\w.-]*):([^\s\0]+)$/.exec(remoteText);
  const remote = new URL(scp ? 'ssh://' + scp[1] + '@' + scp[2] + '/' + scp[3] : remoteText);
  const ssh = remote.protocol === 'ssh:';
  if (!['http:', 'https:', 'git:', 'ssh:'].includes(remote.protocol) || remote.password || (!ssh && remote.username)
    || (ssh && (!remote.hostname || remote.hostname.startsWith('-') || (remote.username && !/^[\w.][\w.-]*$/.test(remote.username))))
    || /[\r\n\0]/.test(remoteText)
    || (ref && (ref.startsWith('-') || /[\s:*^?[\]\\]/.test(ref) || ref.includes('..') || ref.includes('@{')))
    || subdir.startsWith('/') || subdir.split('/').includes('..') || subdir.includes('\0')) {
    throw new Error('Invalid or unsupported BuildKit Git source');
  }
  const checksum = attrs['git.checksum'];
  const bundle = attrs['git.bundle'];
  const checkoutBundle = attrs['git.checkoutbundle'] === 'true';
  if (bundle && (!checksum || !/^(?:docker-image|oci-layout)\+blob:\/\/.+@sha256:[a-f0-9]{64}$/.test(bundle))) {
    throw new Error('BuildKit Git bundle requires a SHA-256 blob and commit checksum');
  }
  if (bundle && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref) && !ref.toLowerCase().startsWith(checksum!.toLowerCase())) {
    throw new Error('BuildKit Git bundle reference does not match its checksum');
  }
  if (checkoutBundle && (subdir || attrs['git.keepgitdir'] === 'true')) {
    throw new Error('BuildKit Git bundle checkout cannot include a subdirectory or Git directory');
  }
  if (checksum && !/^[a-f0-9]{7,64}$/i.test(checksum)) {throw new Error('Invalid BuildKit Git checksum');}
  if (attrs['git.mtime'] && !['checkout', 'commit'].includes(attrs['git.mtime'])) {throw new Error('Invalid BuildKit Git modification time');}
  const environment: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('GIT_') && !['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_ASKPASS'].includes(key)));
  Object.assign(environment, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'http:https:git' });
  const secrets = [
    [attrs['git.authheadersecret'] && attrs['git.authheadersecret'] + '.' + remote.host, false],
    [attrs['git.authtokensecret'] && attrs['git.authtokensecret'] + '.' + remote.host, true],
    [attrs['git.authheadersecret'], false], [attrs['git.authtokensecret'], true],
  ] as const;
  const configureHttp = async (): Promise<void> => {
  for (const [id, token] of remote.protocol === 'http:' || remote.protocol === 'https:' ? secrets : []) {
    if (!id) {continue;}
    const secret = await sessions.getSecret(session, id);
    if (!secret) {continue;}
    try {
      const value = token ? 'basic ' + Buffer.concat([Buffer.from('x-access-token:'), secret]).toString('base64') : secret.toString('utf8');
      if (/[\r\n\0]/.test(value)) {throw new Error('Invalid BuildKit Git authentication');}
      environment.GIT_CONFIG_COUNT = '1';
      environment.GIT_CONFIG_KEY_0 = 'http.' + remote.origin + '/.extraHeader';
      environment.GIT_CONFIG_VALUE_0 = 'Authorization: ' + value;
      break;
    } finally {secret.fill(0);}
  }
  };
  if (!bundle) {await configureHttp();}
  const repository = root + '-git';
  let sshDirectory: string | undefined;
  let bundleDirectory: string | undefined;
  let closeAgent: (() => Promise<void>) | undefined;
  const git = async (args: string[]): Promise<string> => {
    try {
      const result = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args],
        { env: environment, signal, maxBuffer: 4 * 1024 * 1024 });
      return result.stdout.trim();
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('BuildKit Git source command failed', { cause: error });
    }
  };
  const configureSsh = async (): Promise<void> => {
    if (ssh || attrs['git.mountsshsock']) {
      sshDirectory = await mkdtemp(join(tmpdir(), 'dts-git-ssh-'));
      const socket = join(sshDirectory, 'agent.sock');
      const id = attrs['git.mountsshsock'] || 'default';
      closeAgent = await sessions.listenSshAgent(session, id, socket, {
        uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mode: 0o700,
      });
      if (!closeAgent) {throw new Error('BuildKit Git SSH agent is unavailable: ' + id);}
      environment.SSH_AUTH_SOCK = socket;
      environment.GIT_ALLOW_PROTOCOL = 'http:https:git:ssh';
      environment.GIT_SSH_VARIANT = 'ssh';
      environment.GIT_SSH_COMMAND = 'ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentityFile=none';
      if (attrs['git.knownsshhosts']) {
        const hosts = join(sshDirectory, 'known_hosts');
        await writeFile(hosts, attrs['git.knownsshhosts'], { mode: 0o600 });
        environment.BUILD_KNOWN_HOSTS = hosts;
        environment.GIT_SSH_COMMAND += ' -o UserKnownHostsFile="$BUILD_KNOWN_HOSTS" -o GlobalKnownHostsFile=/dev/null';
      }
    } else if (attrs['git.knownsshhosts']) {
      throw new Error('BuildKit Git known hosts require an SSH agent');
    }
  };
  try {
    if (!bundle) {await configureSsh();}
    let origin = scp ? remoteText : remote.toString();
    let sha256 = false;
    if (bundle) {
      environment.GIT_ALLOW_PROTOCOL += ':file';
      bundleDirectory = await mkdtemp(join(tmpdir(), 'dts-git-bundle-'));
      const bundlePath = join(bundleDirectory, 'bundle.pack');
      await fetchBuildkitBlob({ sessions, session, signal, config: { insecureRegistries: options?.insecureRegistries ?? [] } },
        bundle, bundlePath, { ...(attrs['oci.session'] ? { session: attrs['oci.session'] } : {}),
          ...(attrs['oci.store'] ? { store: attrs['oci.store'] } : {}) });
      const listing = await git(['ls-remote', '--', bundlePath]);
      const objectId = /^([a-f0-9]{40}|[a-f0-9]{64})\t/m.exec(listing)?.[1];
      if (!objectId) {throw new Error('BuildKit Git bundle has no references');}
      sha256 = objectId.length === 64;
      origin = join(bundleDirectory, 'repo.git');
      await git(['init', '--quiet', '--bare', ...(sha256 ? ['--object-format=sha256'] : []), origin]);
      await git(['-C', origin, 'fetch', '--quiet', bundlePath, '+refs/*:refs/*']);
      await git(['-C', origin, 'cat-file', '-e', checksum + '^{commit}']);
    }
    await git(['init', '--quiet', ...(sha256 ? ['--object-format=sha256'] : []), repository]);
    await git(['-C', repository, 'remote', 'add', 'origin', origin]);
    let resolvedRef = ref;
    if (bundle) {
      if (!ref || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) {resolvedRef = ref || checksum!;}
      else {
        const listing = await git(['-C', repository, 'ls-remote', 'origin', ref, ref + '^{}']);
        const refs = new Map(listing.split('\n').map((line) => {
          const [sha = '', name = ''] = line.split('\t');
          return [name, sha] as const;
        }));
        const branch = ref.startsWith('refs/heads/') ? ref : 'refs/heads/' + ref;
        const tag = ref.startsWith('refs/tags/') ? ref : 'refs/tags/' + ref;
        resolvedRef = refs.has(ref) ? ref : refs.has(branch) ? branch : refs.has(tag) ? tag : '';
        if (!resolvedRef || (!refs.get(resolvedRef)?.startsWith(checksum!.toLowerCase())
          && !refs.get(resolvedRef + '^{}')?.startsWith(checksum!.toLowerCase()))) {
          throw new Error('BuildKit Git bundle reference does not match its checksum');
        }
      }
    } else if (options?.metadataOnly && attrs['git.fetchbycommit'] === 'true' && checksum) {
      resolvedRef = ref ? ref.startsWith('refs/') ? ref : 'refs/heads/' + ref : checksum;
    } else if (options?.metadataOnly && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) {
      if (!ref) {
        const symref = await git(['-C', repository, 'ls-remote', '--symref', 'origin', 'HEAD']);
        resolvedRef = /^ref: (refs\/[^\t\n]+)\tHEAD$/m.exec(symref)?.[1] ?? '';
        if (!resolvedRef) {throw new Error('BuildKit Git default branch is unavailable');}
      }
      const listing = await git(['-C', repository, 'ls-remote', 'origin', resolvedRef, resolvedRef + '^{}']);
      const names = new Set(listing.split('\n').map((line) => line.split('\t')[1]));
      const branch = resolvedRef.startsWith('refs/heads/') ? resolvedRef : 'refs/heads/' + resolvedRef;
      const tag = resolvedRef.startsWith('refs/tags/') ? resolvedRef : 'refs/tags/' + resolvedRef;
      resolvedRef = names.has(resolvedRef) ? resolvedRef : names.has(branch) ? branch : names.has(tag) ? tag : '';
      if (!resolvedRef) {throw new Error('BuildKit Git reference is unavailable');}
    }
    const fetchRef = !bundle && attrs['git.fetchbycommit'] === 'true' && checksum ? checksum : resolvedRef || checksum || 'HEAD';
    await git(['-C', repository, 'fetch', '--quiet', ...(checkoutBundle ? [] : ['--depth=1']), '--no-tags', 'origin', fetchRef]);
    const fetched = await git(['-C', repository, 'rev-parse', 'FETCH_HEAD']);
    await git(['-C', repository, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
    const commit = await git(['-C', repository, 'rev-parse', 'HEAD']);
    if (checksum && !commit.startsWith(checksum.toLowerCase()) && !fetched.startsWith(checksum.toLowerCase())) {
      throw new Error('BuildKit Git source checksum mismatch');
    }
    if (Object.keys(attrs).some((key) => key.startsWith('git.sig.'))) {
      await verifyBuildkitGitSignature(repository, commit, fetched !== commit ? fetched : undefined, attrs, environment, signal);
    }
    const metadata: { checksum: string; ref: string; commitChecksum?: string; commitObject?: Buffer; tagObject?: Buffer } = {
      checksum: fetched, ref: resolvedRef || 'HEAD', ...(fetched !== commit ? { commitChecksum: commit } : {}),
    };
    if (options?.returnObject) {
      const object = async (type: string, sha: string): Promise<Buffer> => {
        const result = await run('git', ['-C', repository, 'cat-file', type, sha], { env: environment, signal, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 });
        return result.stdout;
      };
      metadata.commitObject = await object('commit', commit);
      if (fetched !== commit) {metadata.tagObject = await object('tag', fetched);}
    }
    if (options?.metadataOnly) {return metadata;}
    if (checkoutBundle) {
      const target = !ref || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref) ? 'refs/heads/main'
        : ref.startsWith('refs/tags/') ? ref : 'refs/heads/' + ref.replace(/^(?:refs\/)?(?:heads\/)?/, '');
      await git(['-C', repository, 'update-ref', target, commit]);
      await mkdir(root);
      await git(['-C', repository, 'bundle', 'create', join(root, 'bundle'), target]);
      return metadata;
    }
    if (attrs['git.skipsubmodules'] !== 'true') {
      if (bundle && await lstat(join(repository, '.gitmodules')).catch(() => undefined)) {
        environment.GIT_ALLOW_PROTOCOL = 'http:https:git';
        await git(['-C', repository, 'remote', 'set-url', 'origin', scp ? remoteText : remote.toString()]);
        await configureHttp();
        await configureSsh();
      } else if (bundle) {environment.GIT_ALLOW_PROTOCOL = 'http:https:git';}
      await git(['-C', repository, 'submodule', 'update', '--init', '--recursive', '--depth=1']);
    }
    const commitTime = attrs['git.mtime'] === 'commit'
      ? Number(await git(['-C', repository, 'show', '-s', '--format=%ct', 'HEAD'])) : undefined;
    if (attrs['git.keepgitdir'] !== 'true') {
      const removeGit = async (directory: string): Promise<void> => {
        for (const name of await readdir(directory)) {
          const path = join(directory, name);
          if (name === '.git') {await rm(path, { recursive: true, force: true }); continue;}
          if ((await lstat(path)).isDirectory()) {await removeGit(path);}
        }
      };
      await removeGit(repository);
    }
    if (commitTime !== undefined) {
      if (!Number.isSafeInteger(commitTime)) {throw new Error('Invalid BuildKit Git commit time');}
      const reset = async (path: string): Promise<void> => {
        const info = await lstat(path);
        if (info.isDirectory()) {for (const name of await readdir(path)) {await reset(join(path, name));}}
        if (info.isSymbolicLink()) {await lutimes(path, commitTime, commitTime);} else {await utimes(path, commitTime, commitTime);}
      };
      await reset(repository);
    }
    const selected = await realpath(join(repository, subdir || '.'));
    const base = await realpath(repository);
    if ((selected !== base && !selected.startsWith(base + sep)) || !(await lstat(selected)).isDirectory()) {
      throw new Error('Invalid BuildKit Git source directory');
    }
    await copyArchiveEntry(selected, root, signal);
    return metadata;
  } finally {
    try {await closeAgent?.();} finally {
      await Promise.all([rm(repository, { recursive: true, force: true }),
        ...(bundleDirectory ? [rm(bundleDirectory, { recursive: true, force: true })] : []),
        ...(sshDirectory ? [rm(sshDirectory, { recursive: true, force: true })] : [])]);
    }
  }
}
