import assert from 'node:assert/strict';
import test from 'node:test';
import { gitContextSource, gitSource } from '../dist/daemon/buildkit-git.js';

test('BuildKit Git context parsing normalizes URL forms and query options', () => {
  const github = gitContextSource('github.com/acme/project.git?branch=main&subdir=src&checksum=abc1234'
    + '&keep-git-dir=1&submodules=false&fetch-by-commit=TRUE&mtime=checkout', true);
  assert.deepEqual(github, {
    identifier: 'git://github.com/acme/project.git#refs/heads/main:src',
    attrs: {
      'git.fullurl': 'https://github.com/acme/project.git',
      'git.authheadersecret': 'GIT_AUTH_HEADER',
      'git.authtokensecret': 'GIT_AUTH_TOKEN',
      'git.mtime': 'checkout',
      'git.checksum': 'abc1234',
      'git.keepgitdir': 'true',
      'git.skipsubmodules': 'true',
      'git.fetchbycommit': 'true',
    },
  });

  assert.deepEqual(gitContextSource('git@code.example:acme/project.git#release:examples/demo', false), {
    identifier: 'git://code.example/acme/project.git#release:examples/demo',
    attrs: {
      'git.fullurl': 'git@code.example:acme/project.git',
      'git.authheadersecret': 'GIT_AUTH_HEADER',
      'git.authtokensecret': 'GIT_AUTH_TOKEN',
    },
  });
  assert.equal(gitContextSource('ssh://git@example.test/acme/project.git?tag=v1', false).identifier,
    'git://example.test/acme/project.git#refs/tags/v1');
  assert.equal(gitContextSource('https://example.test/project.git#main:src?ignored', false).identifier,
    'git://example.test/project.git#main:src?ignored');
});

test('BuildKit Git context parsing rejects unsupported and conflicting options', () => {
  assert.equal(gitContextSource('https://example.test/project', false), undefined);
  assert.equal(gitContextSource('file:///tmp/project', false), undefined);

  for (const value of [
    'https://example.test/project.git?ref=main&ref=main',
    'https://example.test/project.git?branch=main&tag=release',
    'https://example.test/project.git?branch=',
    'https://example.test/project.git?subdir=other#main:src',
    'https://example.test/project.git?keep-git-dir=yes',
    'https://example.test/project.git?depth=1',
    'https://example.test/project.git?mtime=invalid',
  ]) {
    assert.throws(() => gitContextSource(value, false));
  }
});

test('BuildKit Git source validates remotes and bundle options before running Git', async () => {
  const digest = 'oci-layout+blob://store@sha256:' + 'a'.repeat(64);
  const signal = new AbortController().signal;
  const invalid = [
    ['git://example.test/project', { unsupported: 'value' }, /attributes are not supported/],
    ['git://example.test/project', { 'git.fullurl': 'file:///tmp/project' }, /Invalid or unsupported/],
    ['git://example.test/project', { 'git.fullurl': 'https://user:secret@example.test/project.git' }, /Invalid or unsupported/],
    ['git://example.test/project', { 'git.fullurl': 'https://user@example.test/project.git' }, /Invalid or unsupported/],
    ['git://example.test/project#-main', {}, /Invalid or unsupported/],
    ['git://example.test/project#main:/absolute', {}, /Invalid or unsupported/],
    ['git://example.test/project#main:src/../outside', {}, /Invalid or unsupported/],
    ['git://example.test/project', { 'git.bundle': digest }, /requires a SHA-256 blob and commit checksum/],
    ['git://example.test/project', { 'git.bundle': 'oci-layout+blob://store@sha256:bad', 'git.checksum': 'abcdef0' },
      /requires a SHA-256 blob and commit checksum/],
    ['git://example.test/project', { 'git.checksum': 'invalid' }, /Invalid BuildKit Git checksum/],
    ['git://example.test/project', { 'git.mtime': 'now' }, /Invalid BuildKit Git modification time/],
    ['git://example.test/project#0000000000000000000000000000000000000000',
      { 'git.bundle': digest, 'git.checksum': 'abcdef0' }, /reference does not match its checksum/],
    ['git://example.test/project#main:src', { 'git.checkoutbundle': 'true' }, /cannot include a subdirectory/],
    ['git://example.test/project#main', { 'git.checkoutbundle': 'true', 'git.keepgitdir': 'true' }, /cannot include a subdirectory or Git directory/],
  ];
  for (const [identifier, attrs, message] of invalid) {
    await assert.rejects(gitSource(identifier, attrs, '/unused', {}, 'session', signal), message);
  }
  await assert.rejects(gitSource('git://example.test/project', { 'git.knownsshhosts': 'example.test ssh-ed25519 key' },
    '/unused', {}, 'session', signal), /known hosts require an SSH agent/);
});
