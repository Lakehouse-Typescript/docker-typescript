import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyBuildkitGitSignature } from '../dist/daemon/buildkit-git-signature.js';
import { createHash } from 'node:crypto';
import { gitSource } from '../dist/daemon/buildkit-git.js';

const available = (name) => !spawnSync(name, ['--version']).error;

test('BuildKit rejects an OpenPGP key when fingerprint listing fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-gpg-list-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const gpg = join(bin, 'gpg');
  await writeFile(gpg, '#!/bin/sh\ncase "$*" in *--import*) exit 0;; *--list-keys*) exit 1;; esac\n');
  await chmod(gpg, 0o700);
  const key = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfixture\n-----END PGP PUBLIC KEY BLOCK-----\n';
  await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined, { 'git.sig.pubkey': key },
    { ...process.env, PATH: bin }, new AbortController().signal), /Invalid BuildKit Git OpenPGP public key/);
});

test('BuildKit rejects a signature made with a future timestamp', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-gpg-time-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'gpg'), '#!/bin/sh\ncase "$*" in *--list-keys*) '
    + "printf 'pub:u:3072:1:KEY:20250101:0::::::\nfpr:::::::::FINGERPRINT:\\n';; esac\n");
  await writeFile(join(bin, 'git'), '#!/bin/sh\nprintf "[GNUPG:] VALIDSIG FINGERPRINT 20270101 2000000000 0 4 0 1 8 00 FINGERPRINT\\n"\n');
  await chmod(join(bin, 'gpg'), 0o700);
  await chmod(join(bin, 'git'), 0o700);
  const key = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfixture\n-----END PGP PUBLIC KEY BLOCK-----\n';
  await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined, { 'git.sig.pubkey': key },
    { ...process.env, PATH: bin }, new AbortController().signal), /could not be verified/);
});

test('BuildKit rejects signatures without a matching or unexpired primary key', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-gpg-primary-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const primary = (fingerprint, expiry = '0') => [
    ['pub', 'u', '3072', '1', 'KEY', '20250101', expiry].join(':'),
    ['fpr', '', '', '', '', '', '', '', '', fingerprint].join(':'),
  ].join('\n');
  const gpg = join(bin, 'gpg');
  const git = join(bin, 'git');
  await writeFile(git, '#!/bin/sh\nprintf "[GNUPG:] VALIDSIG FINGERPRINT 20250101 1700000000 0 4 0 1 8 00 FINGERPRINT\\n"\n');
  await chmod(git, 0o700);
  const key = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfixture\n-----END PGP PUBLIC KEY BLOCK-----\n';
  for (const listing of [primary('OTHER'), primary('FINGERPRINT', '1000000000')]) {
    await writeFile(gpg, '#!/bin/sh\ncase "$*" in *--list-keys*) printf ' + JSON.stringify(listing + '\n') + ';; esac\n');
    await chmod(gpg, 0o700);
    await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined, { 'git.sig.pubkey': key },
      { ...process.env, PATH: bin }, new AbortController().signal), /could not be verified/);
  }
});

test('BuildKit verifies signed Git commits and tags with supplied keys', { skip: !available('ssh-keygen') }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-signature-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repo');
  const key = join(root, 'key');
  const other = join(root, 'other');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (args, extra = {}) => execFileSync('git', args, { env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const signal = new AbortController().signal;
  await assert.rejects(verifyBuildkitGitSignature(repository, 'HEAD', undefined, {}, env, signal), /requires a public key/);
  await assert.rejects(verifyBuildkitGitSignature(repository, 'HEAD', undefined,
    { 'git.sig.pubkey': 'not a public key' }, env, signal), /Invalid BuildKit Git signature public key/);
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
  const signal = new AbortController().signal;
  const invalidKey = '-----BEGIN PGP PUBLIC KEY BLOCK-----\ninvalid\n-----END PGP PUBLIC KEY BLOCK-----\n';
  await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined,
    { 'git.sig.pubkey': invalidKey }, env, signal), /Invalid BuildKit Git OpenPGP public key/);
  await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined,
    { 'git.sig.pubkey': invalidKey.replace('invalid', 'PRIVATE KEY BLOCK') }, env, signal), /Invalid BuildKit Git signature public key/);
  await assert.rejects(verifyBuildkitGitSignature('', 'HEAD', undefined, { 'git.sig.pubkey': invalidKey },
    { ...env, PATH: join(root, 'empty-bin') }, signal), /requires gpg/);
  gpg(['--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key', 'Test <test@example.com>', 'ed25519', 'sign', '0']);
  gpg(['--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key', 'Other <other@example.com>', 'ed25519', 'sign', '0']);
  const key = gpg(['--armor', '--export', 'test@example.com']);
  const otherKey = gpg(['--armor', '--export', 'other@example.com']);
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
  await verifyBuildkitGitSignature(repository, commit, tag, { 'git.sig.pubkey': key, 'git.sig.requiresignedtag': 'true' }, env, signal);
  await verifyBuildkitGitSignature(repository, commit, undefined, { 'git.sig.pubkey': key }, env, signal);
  await assert.rejects(verifyBuildkitGitSignature(repository, commit, undefined,
    { 'git.sig.pubkey': otherKey }, env, signal), /could not be verified/);
});
