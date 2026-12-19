import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesOciPlatform, normalizeOciPlatform } from '../dist/images/platform.js';

test('OCI platforms normalize architecture aliases and default variants', () => {
  for (const [architecture, variant, expectedArchitecture, expectedVariant] of [
    ['x86_64', 'v1', 'amd64', undefined], ['x64', 'v3', 'amd64', 'v3'],
    ['aarch64', '8', 'arm64', undefined], ['arm64', 'v8.0', 'arm64', undefined],
    ['arm64', 'v9.0', 'arm64', 'v9'], ['arm64', '9', 'arm64', 'v9'],
    ['armhf', undefined, 'arm', 'v7'], ['armel', undefined, 'arm', 'v6'],
    ['armv7l', undefined, 'arm', 'v7'], ['arm', undefined, 'arm', 'v7'],
    ['arm', '5', 'arm', 'v5'], ['arm', '6', 'arm', 'v6'], ['arm', '8', 'arm', 'v8'],
    ['i386', undefined, '386', undefined], ['386', 'custom', '386', 'custom'],
    ['riscv64', 'custom', 'riscv64', 'custom'],
  ]) {
    const input = { os: 'MacOS', architecture, ...(variant ? { variant } : {}), osFeatures: ['feature'] };
    assert.deepEqual(normalizeOciPlatform(input), { os: 'darwin', architecture: expectedArchitecture,
      ...(expectedVariant ? { variant: expectedVariant } : {}), osFeatures: ['feature'] }, architecture + '/' + variant);
  }
});

test('OCI platform matching respects explicit variants and architecture aliases', () => {
  const arm64 = { os: 'linux', architecture: 'arm64' };
  assert.equal(matchesOciPlatform(arm64, { os: 'Linux', architecture: 'aarch64', variant: 'v8' }), true);
  assert.equal(matchesOciPlatform(arm64, { ...arm64, variant: 'v9' }), false);
  assert.equal(matchesOciPlatform({ ...arm64, variant: 'v9' }, arm64), true);
  assert.equal(matchesOciPlatform({ os: 'linux', architecture: 'arm', variant: 'v6' },
    { os: 'linux', architecture: 'armel' }), true);
  assert.equal(matchesOciPlatform({ os: 'linux', architecture: 'arm', variant: 'v6' },
    { os: 'linux', architecture: 'armhf' }), false);
  assert.equal(matchesOciPlatform({ os: 'linux', architecture: 'amd64', variant: 'v3' },
    { os: 'linux', architecture: 'x86_64', variant: 'v1' }), false);
});
