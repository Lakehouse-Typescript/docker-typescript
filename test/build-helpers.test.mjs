import assert from 'node:assert/strict';
import test from 'node:test';
import { commandOutput } from '../dist/containers/command-output.js';
import { errorDetails, sourceDetail, withErrorDetails } from '../dist/daemon/buildkit-errors.js';
import { mappedRootUid, mappedUserCount } from '../dist/engine/privileges.js';
import { dockerfileLinesOf, displayInstruction, locateError, RecordedSteps, reportDownload, reportStep, StageSteps } from '../dist/images/build-steps.js';
import { matchesOciPlatform, normalizeOciPlatform, parseOciPlatform } from '../dist/images/platform.js';
import { hasWildcard, pathMatcher } from '../dist/images/path-patterns.js';
import { closestName, withSuggestion } from '../dist/images/suggestions.js';

test('Suggestions name the most similar word', () => {
  assert.equal(closestName('COPPY', ['ADD', 'COPY']), 'COPY');
  assert.equal(closestName('COPY', ['COPI', 'COPY']), undefined);
  assert.equal(closestName('something', ['ADD']), undefined);
  assert.equal(withSuggestion('unknown', 'fram', ['from']), 'unknown (did you mean from?)');
  assert.equal(withSuggestion('unknown', 'xyzxyz', ['from']), 'unknown');
});

test('Platforms are read like in Docker', () => {
  assert.deepEqual(parseOciPlatform('linux/arm64/v8'), { os: 'linux', architecture: 'arm64', variant: 'v8' });
  assert.deepEqual(parseOciPlatform('linux/aarch64'), { os: 'linux', architecture: 'arm64' });
  assert.equal(parseOciPlatform('amd64').architecture, 'amd64');
  assert.equal(parseOciPlatform('linux').os, 'linux');
  assert.deepEqual(normalizeOciPlatform({ os: 'linux', architecture: 'x86_64' }), { os: 'linux', architecture: 'amd64' });
  for (const [text, message] of [['a/b/c/d', /cannot parse platform specifier/], ['*', /wildcards not yet supported/],
    ['li nux/amd64', /is an invalid OS component/], ['linux/am d64', /is an invalid component/], ['nothing', /unknown operating system or architecture/]]) {
    assert.throws(() => parseOciPlatform(text), { statusCode: 400, message }, text);
  }
  assert.equal(matchesOciPlatform({ os: 'linux', architecture: 'amd64' }, { os: 'linux', architecture: 'arm64' }), false);
});

test('Ignore patterns apply in order, and to everything below a path', () => {
  const matches = pathMatcher(['/build/', '*.log', '!keep.log', '**/deep', '', '!build/out']);
  assert.deepEqual(['build', 'build/x', 'build/out/file', 'a.log', 'keep.log', 'sub/a.log', 'x/y/deep/z', 'other'].map(matches),
    [true, true, false, true, false, false, true, false]);
  assert.throws(() => pathMatcher(['!']), { statusCode: 400, message: 'illegal exclusion pattern: "!"' });
  assert.deepEqual(['a*', 'a?', '[ab]', 'a\\*', 'plain'].map(hasWildcard), [true, true, true, false, false]);
});

function recorder() {
  const events = [];
  return { events, begin(key, name) {
    events.push(['begin', key, name]);
    return { log: () => undefined, report: (part) => events.push(['report', part]), end: (result) => events.push(['end', result]) };
  } };
}

test('Build steps are named, recorded and replayed', async () => {
  const reporter = recorder();
  assert.equal(await reportStep(reporter, 'one', 'First', async () => 1), 1);
  const failure = new Error('no');
  await assert.rejects(reportStep(reporter, 'two', 'Second', async () => {throw failure;}), failure);
  assert.deepEqual(reporter.events, [['begin', 'one', 'First'], ['end', undefined], ['begin', 'two', 'Second'], ['end', { error: failure }]]);

  const target = recorder();
  const recorded = new RecordedSteps(target);
  const stage = new StageSteps(recorded, { key: 'base', name: 'base', platform: 'linux/amd64' }, 9);
  stage.extend(1);
  stage.begin('RUN make');
  stage.begin('COPY a b', 'shared');
  assert.deepEqual(recorded.shown, [{ key: 'base:1', name: '[linux/amd64 base  1/10] RUN make' }, { key: 'shared', name: '[linux/amd64 base  2/10] COPY a b' }]);
  recorded.replay(recorded.shown);
  assert.deepEqual(target.events.at(-1), ['end', { cached: true }]);
  assert.equal(recorded.shown.length, 2);
});

test('Downloads show as parts of a step', () => {
  const reporter = recorder();
  const step = reporter.begin('k', 'n');
  reportDownload(step, { status: 'Downloading', id: 'abc', progressDetail: { current: 1, total: 2 } });
  reportDownload(step, { status: 'Pull complete', id: 'abc' });
  reportDownload(step, { status: 'Waiting', id: 'abc' });
  reportDownload(step, { status: 'Digest' });
  reportDownload(undefined, { status: 'Pull complete', id: 'abc' });
  assert.deepEqual(reporter.events.slice(1), [['report', { id: 'sha256:abc', current: 1, total: 2 }], ['report', { id: 'sha256:abc', done: true }]]);
});

test('Instructions are shown with their variables', () => {
  const environment = new Map([['V', 'value']]);
  assert.equal(displayInstruction('COPY', '$V "$X" /', environment), 'COPY value  /');
  assert.equal(displayInstruction('RUN', 'echo "$V" $X', environment), 'RUN echo "value" $X');
  assert.equal(displayInstruction('RUN', '<<EOF', environment, { script: 'one\ntwo\n' }), 'RUN <<EOF (one...)');
  assert.equal(displayInstruction('RUN', 'echo `$V', environment, { escape: '`' }), 'RUN echo $V');
  assert.equal(displayInstruction('COPY', '"open', environment), 'COPY "open');
});

test('Errors remember their first place and typed details', () => {
  const error = locateError(locateError(new Error('x'), { start: 1, end: 2 }), { start: 5, end: 6 });
  assert.deepEqual(dockerfileLinesOf(error), { start: 1, end: 2 });
  assert.equal(locateError('text', { start: 1, end: 1 }), 'text');
  assert.equal(dockerfileLinesOf('text'), undefined);
  assert.deepEqual(errorDetails('text'), []);
  const detail = sourceDetail({ filename: 'Dockerfile', data: Buffer.from('FROM x') }, [{ start: { line: 1 }, end: { line: 1 } }]);
  withErrorDetails(error, [detail]);
  assert.deepEqual(errorDetails(withErrorDetails(error, [detail])), [detail, detail]);
  assert.deepEqual(JSON.parse(detail.value.toString()).info, { filename: 'Dockerfile', data: Buffer.from('FROM x').toString('base64') });
});

test('Command output joins characters that arrive in two parts', async () => {
  const bytes = Buffer.from('é');
  const containers = { async *output() {
    yield { stream: 1, data: Buffer.from('a') };
    yield { stream: 2, data: Buffer.from('error') };
    yield { stream: 1, data: bytes.subarray(0, 1) };
    yield { stream: 1, data: bytes.subarray(1) };
  } };
  const output = [];
  for await (const part of commandOutput(containers, 'id', AbortSignal.timeout(1000))) {output.push(part);}
  assert.deepEqual(output, [{ stream: 1, text: 'a' }, { stream: 2, text: 'error' }, { stream: 1, text: 'é' }]);
});

test('ID maps tell the host user of root and the number of users', () => {
  const map = '         0       1000          1\n         1     100000      65536\n';
  assert.deepEqual([mappedRootUid(map), mappedUserCount(map)], [1000, 65537]);
  assert.deepEqual([mappedRootUid('5 1000 1\n'), mappedUserCount('')], [undefined, 0]);
});
