import assert from 'node:assert/strict';
import test from 'node:test';
import { dockerfileLint, dockerfileOutline, dockerfileTargets } from '../dist/images/build.js';
import { describeDockerfileSubrequests, unsupportedDockerfileCapability } from '../dist/daemon/buildkit-subrequests.js';

const checkOptions = { buildArgs: {}, dockerignore: async () => '', baseImage: async () => undefined };

test('Dockerfile subrequest discovery describes supported requests and capabilities', () => {
  const metadata = describeDockerfileSubrequests();
  const requests = JSON.parse(metadata['result.json']);
  assert.deepEqual(requests.map(({ name }) => name), ['frontend.outline', 'frontend.targets', 'frontend.subrequests.describe']);
  assert.equal(requests[0].opts[0].name, 'target');
  assert.match(metadata['result.txt'].toString(), /subrequests\.describe\s+1\.0\.0\s+List available subrequest types/);
  assert.equal(metadata.version.toString(), '1.0.0');
  assert.equal(unsupportedDockerfileCapability('moby.buildkit.frontend.subrequests+forward'), undefined);
  assert.equal(unsupportedDockerfileCapability('moby.buildkit.frontend.inputs,unknown+forward'), 'unknown');
});

test('Dockerfile inspection reports selected stages, arguments and mounts', () => {
  const source = [
    'ARG BASE=scratch',
    '# base prepares the files',
    'FROM $BASE AS base',
    'ARG GREETING=hello',
    'RUN --mount=type=secret,id=token,required=true true',
    'FROM scratch AS unused',
    'ARG UNUSED=no',
    '# final creates the image',
    'FROM scratch AS final',
    'COPY --from=base /file /file',
    'RUN --mount=type=ssh,id=default true',
  ].join('\n');
  const targets = JSON.parse(dockerfileTargets(source)['result.json']);
  assert.deepEqual(targets.targets.map(({ name }) => name), ['base', 'unused', 'final']);
  assert.equal(targets.targets[0].description, 'prepares the files');
  assert.equal(targets.targets[2].default, true);
  const outline = JSON.parse(dockerfileOutline(source, undefined, { GREETING: 'world' })['result.json']);
  assert.equal(outline.name, 'final');
  assert.equal(outline.description, 'creates the image');
  assert.deepEqual(outline.args.map(({ name, value }) => [name, value]), [['BASE', 'scratch'], ['GREETING', 'world']]);
  assert.deepEqual(outline.secrets.map(({ name, required }) => [name, required]), [['token', true]]);
  assert.deepEqual(outline.ssh.map(({ name }) => name), ['default']);
  assert.throws(() => dockerfileOutline(source, 'missing', {}), /Build target not found/);
});

test('Dockerfile checks report locations and honor skipped rules', async () => {
  const source = '# check=skip=JSONArgsRecommended\nFROM scratch AS Build\nARG API_KEY\nWORKDIR app\nCMD echo hi\n';
  const metadata = await dockerfileLint(source, 'Dockerfile', checkOptions);
  const result = JSON.parse(metadata['result.json']);
  assert.deepEqual(result.warnings.map(({ ruleName }) => ruleName), ['StageNameCasing', 'SecretsUsedInArgOrEnv', 'WorkdirRelativePath']);
  assert.equal(result.warnings[1].location.ranges[0].start.line, 3);
  assert.equal(metadata['result.statuscode'].toString(), '1');
  assert.equal(Buffer.from(result.sources[0].data, 'base64').toString(), source);
  const invalid = await dockerfileLint('RUN true\n', 'Dockerfile', checkOptions);
  assert.equal(JSON.parse(invalid['result.json']).buildError.message, 'no build stage in current context');
  assert.equal(invalid['result.statuscode'].toString(), '1');
});
