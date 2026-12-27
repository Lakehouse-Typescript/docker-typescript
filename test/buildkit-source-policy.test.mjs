import assert from 'node:assert/strict';
import test from 'node:test';
import { applySourcePolicy, policyImageReference, SourcePolicyError } from '../dist/daemon/buildkit-source-policy.js';
import { controlMethod } from '../dist/daemon/buildkit-codec.js';

const source = (identifier, attrs = {}) => ({ identifier, attrs });
const rule = (action, identifier, extra = {}) => ({ action, selector: { identifier }, ...extra });
const denied = (error) => error instanceof SourcePolicyError && error.status === 7;

test('BuildKit source policy uses the last matching allow or deny rule', () => {
  const input = source('docker-image://docker.io/library/alpine:latest');
  const all = rule(1, '*');
  const allow = rule(0, input.identifier);
  assert.deepEqual(applySourcePolicy({ rules: [all, allow] }, input), input);
  assert.throws(() => applySourcePolicy({ rules: [allow, all] }, input), denied);
});

test('BuildKit source policy converts wildcards, regex captures and attributes', () => {
  const input = source('docker-image://docker.io/library/golang:1.19');
  const policy = { rules: [
    rule(2, 'docker-image://docker.io/library/golang:*', {
      updates: { identifier: 'docker-image://mirror.example/golang:${1}', attrs: { 'image.resolvemode': 'pull' } },
    }),
    rule(1, '*', { selector: { identifier: 'docker-image://docker.io/*' } }),
  ] };
  assert.deepEqual(applySourcePolicy(policy, input), source('docker-image://mirror.example/golang:1.19', { 'image.resolvemode': 'pull' }));
  assert.deepEqual(policyImageReference(policy, 'golang:1.19'), { reference: 'mirror.example/golang:1.19', pull: true });
  const regex = { rules: [rule(2, '', { selector: { identifier: 'a(?P<digit>[0-9])', matchType: 2 },
    updates: { identifier: 'b${digit}x' } })] };
  assert.deepEqual(applySourcePolicy(regex, source('a1a2')), source('b1xb2x'));
  assert.deepEqual(input.attrs, {});
});

test('BuildKit source policy matches attribute constraints and stops conversion cycles', () => {
  const policy = { rules: [rule(1, 'https://example.com/*', { selector: { identifier: 'https://example.com/*',
    constraints: [{ key: 'http.checksum', value: '^sha256:', condition: 2 }, { key: 'flag', value: 'off', condition: 1 }] } })] };
  assert.deepEqual(applySourcePolicy(policy, source('https://example.com/a')), source('https://example.com/a'));
  assert.throws(() => applySourcePolicy(policy, source('https://example.com/a', { 'http.checksum': 'sha256:abc' })), denied);
  const cycle = { rules: [
    rule(2, 'a', { updates: { identifier: 'b' } }),
    rule(2, 'b', { updates: { identifier: 'a' } }),
  ] };
  assert.throws(() => applySourcePolicy(cycle, source('a')), /Too many source policy mutations/);
  assert.throws(() => applySourcePolicy({ rules: [rule(1, '**')] }, source('a')), /invalid wildcard/);
  assert.throws(() => applySourcePolicy({ rules: [rule(2, 'a')] }, source('a')), /missing destination/);
  assert.throws(() => applySourcePolicy({ rules: [rule(2, '[', { selector: { identifier: '[', matchType: 2 },
    updates: { identifier: 'bad' } })] }, source('a')), /invalid regular expression/);
  assert.deepEqual(applySourcePolicy({ rules: [rule(2, 'a*', { selector: { identifier: 'a*', matchType: 0 },
    updates: { identifier: '$$-$9-${missing}' } })] }, source('a1')), source('$--'));
  assert.throws(() => applySourcePolicy([{ rules: [rule(1, 'a')] }, { rules: [rule(0, 'a')] }], source('a')), denied);
  assert.deepEqual(applySourcePolicy([
    { rules: [rule(1, 'c')] }, { rules: [rule(2, 'a', { updates: { identifier: 'c' } })] },
  ], source('b')), source('b'));
  assert.throws(() => applySourcePolicy([
    { rules: [rule(1, 'c')] }, { rules: [rule(2, 'a', { updates: { identifier: 'c' } })] },
  ], source('a')), denied);
});

test('BuildKit solve carries source policies on the control wire', () => {
  const codec = controlMethod('Solve');
  const value = codec.requestDeserialize(codec.requestSerialize({ ref: 'build', sourcePolicy: { version: 1, rules: [
    rule(2, 'https://example.com/*', { selector: { identifier: 'https://example.com/*', matchType: 0,
      constraints: [{ key: 'x', value: 'y', condition: 1 }] }, updates: { attrs: { 'http.checksum': 'sha256:abc' } } }),
  ] }, sourcePolicySession: 'session' }));
  assert.equal(value.sourcePolicy.version, 1);
  assert.equal(value.sourcePolicy.rules[0].selector.constraints[0].condition, 1);
  assert.equal(value.sourcePolicy.rules[0].updates.attrs['http.checksum'], 'sha256:abc');
  assert.equal(value.sourcePolicySession, 'session');
});

test('Source policy replacements expand numbered and optional named groups across matches', () => {
  const replace = (pattern, identifier, input) => applySourcePolicy({ rules: [
    { action: 2, selector: { identifier: pattern, matchType: 2 }, updates: { identifier } },
  ] }, source(input)).identifier;
  assert.equal(replace('old([0-9])(?P<suffix>x)?', 'v$1-${suffix}-$$-$9', 'old1x/old2'), 'v1-x-$-/v2--$-');
  assert.equal(replace('^old:(.*)$', 'new:${1}-$0', 'old:demo'), 'new:demo-old:demo');
  assert.equal(replace('(?i)old', 'new', 'a/OLD/b/old/c'), 'a/new/b/new/c');
});
