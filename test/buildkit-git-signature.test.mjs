import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyBuildkitGitSignature } from '../dist/daemon/buildkit-git-signature.js';
import { createHash } from 'node:crypto';
import { gitSource } from '../dist/daemon/buildkit-git.js';

const available = (name) => !spawnSync(name, ['--version']).error;

test('BuildKit verifies signed Git commits and tags with supplied keys', { skip: !available('ssh-keygen') }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-signature-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repo');
  const key = join(root, 'key');
  const other = join(root, 'other');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (args, extra = {}) => execFileSync('git', args, { env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const path of [key, other]) {execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);}
  git(['init', '--quiet', repository]);
  git(['-C', repository, 'config', 'user.name', 'Test']);
  git(['-C', repository, 'config', 'user.email', 'test@example.com']);
  git(['-C', repository, 'config', 'gpg.format', 'ssh']);
  git(['-C', repository, 'config', 'user.signingkey', key]);
  await writeFile(join(repository, 'file'), 'signed');
  git(['-C', repository, 'add', '.']);
  git(['-C', repository, 'commit', '-S', '--quiet', '-m', 'signed']);
  const commit = git(['-C', repository, 'rev-parse', 'HEAD']);
  git(['-C', repository, 'tag', '-s', 'release', '-m', 'release']);
  const tag = git(['-C', repository, 'rev-parse', 'refs/tags/release']);
  const publicKey = await readFile(key + '.pub', 'utf8');
  const signal = new AbortController().signal;
  await verifyBuildkitGitSignature(repository, commit, tag, { 'git.sig.pubkey': publicKey, 'git.sig.requiresignedtag': 'true' }, env, signal);
  await verifyBuildkitGitSignature(repository, commit, tag, { 'git.sig.pubkey': publicKey, 'git.sig.ignoresignedtag': 'true' }, env, signal);
  await assert.rejects(verifyBuildkitGitSignature(repository, commit, tag,
    { 'git.sig.pubkey': await readFile(other + '.pub', 'utf8') }, env, signal), /could not be verified/);
  await assert.rejects(verifyBuildkitGitSignature(repository, commit, undefined,
    { 'git.sig.pubkey': publicKey, 'git.sig.requiresignedtag': 'true' }, env, signal), /could not be verified/);
  const bundlePath = join(root, 'signed.bundle');
  git(['-C', repository, 'bundle', 'create', bundlePath, '--all']);
  const bundle = await readFile(bundlePath);
  const digest = 'sha256:' + createHash('sha256').update(bundle).digest('hex');
  const sessions = { contentStore() {return { async info() {return { digest, size: bundle.length };}, async *read() {yield bundle;} };} };
  const output = join(root, 'checkout');
  await gitSource('git://example.invalid/repo#refs/tags/release', {
    'git.fullurl': 'https://example.invalid/repo.git', 'git.bundle': 'oci-layout+blob://fixture@' + digest,
    'git.checksum': commit, 'git.skipsubmodules': 'true', 'git.sig.pubkey': publicKey, 'git.sig.requiresignedtag': 'true',
  }, output, sessions, 'fixture', signal);
  assert.equal(await readFile(join(output, 'file'), 'utf8'), 'signed');
});

test('BuildKit verifies OpenPGP Git signatures with an isolated keyring', { skip: !available('gpg') }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-pgp-test-'));
  const home = join(root, 'keys');
  await mkdir(home, { mode: 0o700 });
  t.after(async () => {
    spawnSync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent']);
    await rm(root, { recursive: true, force: true });
  });
  const env = { ...process.env, GNUPGHOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const gpg = (args) => execFileSync('gpg', ['--batch', '--homedir', home, ...args],
    { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  gpg(['--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key', 'Test <test@example.com>', 'ed25519', 'sign', '0']);
  const key = gpg(['--armor', '--export', 'test@example.com']);
  const repository = join(root, 'repo');
  const git = (args) => execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--quiet', repository]);
  git(['-C', repository, 'config', 'user.name', 'Test']);
  git(['-C', repository, 'config', 'user.email', 'test@example.com']);
  git(['-C', repository, 'config', 'user.signingkey', 'test@example.com']);
  await writeFile(join(repository, 'file'), 'signed');
  git(['-C', repository, 'add', '.']);
  git(['-C', repository, 'commit', '-S', '--quiet', '-m', 'signed']);
  const commit = git(['-C', repository, 'rev-parse', 'HEAD']);
  git(['-C', repository, 'tag', '-s', 'release', '-m', 'release']);
  const tag = git(['-C', repository, 'rev-parse', 'refs/tags/release']);
  const signal = new AbortController().signal;
  await verifyBuildkitGitSignature(repository, commit, tag, { 'git.sig.pubkey': key, 'git.sig.requiresignedtag': 'true' }, env, signal);
  await verifyBuildkitGitSignature(repository, commit, undefined, { 'git.sig.pubkey': key }, env, signal);
});
