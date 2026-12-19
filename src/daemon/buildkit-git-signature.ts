import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function verifyBuildkitGitSignature(repository: string, commit: string, tag: string | undefined,
  attrs: Record<string, string>, environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  const key = attrs['git.sig.pubkey'];
  if (!key) {throw new Error('BuildKit Git signature verification requires a public key');}
  const directory = await mkdtemp(join(tmpdir(), 'dts-git-signature-'));
  const env = { ...environment, GNUPGHOME: directory };
  const command = async (program: string, args: string[]): Promise<{ ok: boolean; output: string }> => {
    try {
      const result = await run(program, args, { env, signal, maxBuffer: 4 * 1024 * 1024 });
      return { ok: true, output: result.stdout + '\n' + result.stderr };
    } catch (error) {
      signal.throwIfAborted();
      const result = error as Error & { stdout?: string; stderr?: string; code?: number | string };
      if (typeof result.code !== 'number') {throw new Error('BuildKit Git signature verification requires ' + program, { cause: error });}
      return { ok: false, output: (result.stdout ?? '') + '\n' + (result.stderr ?? '') };
    }
  };
  try {
    const pgp = key.trimStart().startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----');
    const ssh = /^(?:ssh-|ecdsa-|sk-)[^\s]+\s+[A-Za-z0-9+/]+={0,3}(?:\s+[^\r\n]*)?$/.exec(key.trim());
    let config: string[];
    let keys = '';
    if (pgp && !key.includes('PRIVATE KEY BLOCK')) {
      await writeFile(join(directory, 'gpg.conf'), 'no-auto-key-retrieve\nno-auto-key-import\nno-autostart\n', { mode: 0o600 });
      const path = join(directory, 'public-key');
      await writeFile(path, key, { mode: 0o600 });
      const imported = await command('gpg', ['--batch', '--no-options', '--no-autostart', '--homedir', directory, '--import', path]);
      if (!imported.ok) {throw new Error('Invalid BuildKit Git OpenPGP public key');}
      const listed = await command('gpg', ['--batch', '--homedir', directory, '--with-colons', '--fingerprint', '--list-keys']);
      if (!listed.ok) {throw new Error('Invalid BuildKit Git OpenPGP public key');}
      keys = listed.output;
      config = ['-c', 'gpg.openpgp.program=gpg'];
    } else if (ssh) {
      const fields = key.trim().split(/\s+/);
      const path = join(directory, 'allowed-signers');
      await writeFile(path, '* namespaces="git" ' + fields[0] + ' ' + fields[1] + '\n', { mode: 0o600 });
      config = ['-c', 'gpg.ssh.allowedSignersFile=' + path, '-c', 'gpg.ssh.program=ssh-keygen'];
    } else {throw new Error('Invalid BuildKit Git signature public key');}

    const verify = async (type: 'commit' | 'tag', object: string): Promise<boolean> => {
      const result = await command('git', ['-C', repository, ...config, 'verify-' + type, '--raw', object]);
      if (ssh) {return result.ok && result.output.includes('Good "git" signature');}
      const statuses = result.output.split('\n').filter((line) => line.startsWith('[GNUPG:] ')).map((line) => line.slice(9).split(' '));
      const valid = statuses.find((fields) => fields[0] === 'VALIDSIG');
      if (!valid || statuses.some((fields) => ['BADSIG', 'ERRSIG', 'REVKEYSIG', 'KEYREVOKED', 'EXPSIG', 'NO_PUBKEY'].includes(fields[0] ?? ''))) {return false;}
      const timestamp = Number(valid[3]);
      if (!Number.isFinite(timestamp) || timestamp > Date.now() / 1000 + 300 || !['8', '9', '10'].includes(valid[8] ?? '')
        || !['1', '3', '19', '22'].includes(valid[7] ?? '')) {return false;}
      const fingerprint = valid[10] || valid[1];
      const lines = keys.split('\n');
      let primary: string[] | undefined;
      for (let index = 0; index < lines.length; index++) {
        const fields = lines[index]!.split(':');
        if (fields[0] !== 'pub') {continue;}
        const next = lines[index + 1]?.split(':');
        if (next?.[0] === 'fpr' && next[9] === fingerprint) {primary = fields; break;}
      }
      if (!primary || primary[1] === 'r' || (['1', '3'].includes(primary[3] ?? '') && Number(primary[2]) < 2048)) {return false;}
      const expiry = Number(primary[6] || 0);
      const checkTime = attrs['git.sig.rejectexpired'] === 'true' ? Date.now() / 1000 : timestamp;
      if (expiry && expiry < checkTime) {return false;}
      return result.ok || statuses.some((fields) => fields[0] === 'EXPKEYSIG');
    };
    if (tag && attrs['git.sig.ignoresignedtag'] !== 'true' && await verify('tag', tag)) {return;}
    if (attrs['git.sig.requiresignedtag'] === 'true' || !await verify('commit', commit)) {
      throw new Error('BuildKit Git signature could not be verified');
    }
  } finally {await rm(directory, { recursive: true, force: true });}
}
