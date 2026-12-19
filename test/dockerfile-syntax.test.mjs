import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { buildImage, dockerfileLint, dockerfileOutline, dockerfileTargets } from '../dist/images/build.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';

test('Dockerfile inspection follows stage dependencies and reports mount requirements once', () => {
  const source = [
    '# syntax=docker/dockerfile:1',
    '# escape=`',
    'ARG REGISTRY=example',
    'ARG BASE=${REGISTRY}/base',
    'ARG UNUSED=ignored',
    '# tools prepares tools',
    'FROM --platform=linux/amd64 scratch AS tools',
    '# TOOL=tool name',
    'ARG TOOL=compiler',
    'RUN --mount=type=secret,id=token,required=1 true',
    'FROM scratch AS skipped',
    'ARG UNUSED_STAGE=no',
    '# final builds output',
    'FROM scratch AS final',
    'COPY --from=tools `',
    '  /tool /tool',
    'RUN --mount=type=bind,from=tools,target=/tool --mount=type=secret,id=token true',
    'RUN --mount=type=ssh,id=default,required=true true',
    '',
  ].join('\r\n');
  const targets = JSON.parse(dockerfileTargets(source)['result.json']);
  assert.deepEqual(targets.targets.map((target) => target.name), ['tools', 'skipped', 'final']);
  assert.equal(targets.targets[0].platform, 'linux/amd64');
  assert.equal(targets.targets[2].default, true);
  const metadata = dockerfileOutline(source, undefined, {});
  const result = JSON.parse(metadata['result.json']);
  assert.equal(result.description, 'builds output');
  assert.deepEqual(result.args.map(({ name, value }) => [name, value]), [['TOOL', 'compiler']]);
  assert.deepEqual(result.secrets.map(({ name, required }) => [name, required]), [['token', true]]);
  assert.deepEqual(result.ssh.map(({ name, required }) => [name, required]), [['default', true]]);
  assert.match(metadata['result.txt'].toString(), /SECRET\tREQUIRED/);
  const skipped = JSON.parse(dockerfileOutline(source, 'skipped', { UNUSED_STAGE: 'override' })['result.json']);
  assert.deepEqual(skipped.args.map(({ name, value }) => [name, value]), [['UNUSED_STAGE', 'override']]);
  assert.equal(skipped.secrets, undefined);
  assert.throws(() => dockerfileTargets('ARG BASE=scratch\n'), /FROM/);
});

test('Dockerfile inspection returns useful locations for malformed syntax and lint warnings', () => {
  for (const [source, message] of [
    ['# escape=!\nFROM scratch\n', /escape parser directive/],
    ['FROM\n', /requires an image/],
    ['FROM scratch AS !\n', /valid stage name/],
    ['FROM "scratch\n', /Unterminated quoted value/],
    ['FROM scratch\nCOPY <<EOF /file\nbody\n', /Unterminated Dockerfile heredoc/],
    ['RUN true\n', /FROM/],
    ['FROM scratch\n@invalid\n', /Invalid Dockerfile instruction/],
  ]) {
    const metadata = dockerfileLint(source, 'Dockerfile', {});
    const result = JSON.parse(metadata['result.json']);
    assert.match(result.buildError.message, message, source);
    assert.equal(metadata['result.statuscode'].toString(), '1');
    assert.ok(result.buildError.location.ranges[0].start.line >= 1);
  }
  const source = [
    'from --platform=$TARGETPLATFORM $MISSING AS Build',
    'MAINTAINER Example',
    'ENV API_KEY value',
    'LABEL legacy value',
    'WORKDIR relative',
    'CMD echo first',
    'CMD echo second',
    'FROM scratch AS Build',
    'FROM scratch AS scratch',
  ].join('\n');
  const warnings = JSON.parse(dockerfileLint(source, 'Dockerfile', {})['result.json']).warnings;
  const rules = new Set(warnings.map(({ ruleName }) => ruleName));
  for (const rule of ['StageNameCasing', 'FromAsCasing', 'UndefinedArgInFrom', 'RedundantTargetPlatform',
    'MaintainerDeprecated', 'LegacyKeyValueFormat', 'SecretsUsedInArgOrEnv', 'WorkdirRelativePath',
    'JSONArgsRecommended', 'MultipleInstructionsDisallowed', 'DuplicateStageName', 'ReservedStageName']) {
    assert.ok(rules.has(rule), rule);
  }
  assert.equal(JSON.parse(dockerfileLint(source, 'Dockerfile', { 'build-arg:BUILDKIT_DOCKERFILE_CHECK': 'skip=all' })['result.json']).warnings.length, 0);
});

test('Dockerfile RUN preserves heredoc scripts and JSON commands', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-syntax-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), [
    'FROM scratch',
    'RUN <<EOF', 'echo first', 'EOF',
    "RUN <<'SCRIPT'", '#!/usr/bin/env sh', 'echo second', 'SCRIPT',
    "RUN cat <<ONE <<'TWO'", 'one', 'ONE', 'two', 'TWO',
    'RUN ["echo", "<<literal"]',
  ].join('\n'));
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const records = new Map();
  const bodies = [];
  const containers = {
    containers: { async get(id) {return records.get(id);} },
    async create(body) {
      bodies.push(body);
      const rootfsPath = await mkdtemp(join(root, 'run-'));
      await prepareContainerRootfs(images, await images.find(body.Image), rootfsPath);
      const id = String(bodies.length);
      records.set(id, { rootfsPath });
      return { Id: id };
    },
    async start() {}, async wait() {return { StatusCode: 0 };},
    async logs() {return Buffer.alloc(0);}, async kill() {},
    async remove(id) {await rm(records.get(id).rootfsPath, { recursive: true, force: true });},
  };
  await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, pull: false,
    noCache: true, onProgress() {},
  });
  assert.equal(bodies.length, 4);
  assert.deepEqual(bodies[0].Cmd, ['-c', 'echo first']);
  assert.deepEqual(bodies[1].Cmd, ['-c', "'/usr/bin/env' 'sh' <<'SCRIPT'\n#!/usr/bin/env sh\necho second\nSCRIPT"]);
  assert.deepEqual(bodies[2].Cmd, ['-c', "cat <<ONE <<'TWO'\none\nONE\ntwo\nTWO"]);
  assert.deepEqual(bodies[3].Cmd, ['echo', '<<literal']);
});

test('RUN mount inspection validates aliases, options and numeric values', () => {
  const outline = (options) => dockerfileOutline('FROM scratch\nRUN ' + options + ' true\n', undefined, {});
  const valid = outline([
    '--network=host',
    '--mount=type=bind,src="folder,other",dst=/input,readonly=1',
    '--mount=type=cache,target=/cache,sharing=locked,mode=0750,uid=42,gid=43,rw',
    '--mount=type=tmpfs,destination=/tmp,size=2MiB',
    '--mount=type=secret,src=token,env=TOKEN,required=0,mode=0400',
    '--mount=type=ssh,required=1',
  ].join(' '));
  const result = JSON.parse(valid['result.json']);
  assert.deepEqual(result.secrets.map(({ name }) => name), ['token']);
  assert.deepEqual(result.ssh.map(({ name, required }) => [name, required]), [['default', true]]);
  for (const [options, message] of [
    ['--network=invalid', /network must be/],
    ['--mount=type=bind', /requires target/],
    ['--mount=type=bind,target=relative', /safe absolute path/],
    ['--mount=type=bind,target=/a/../b', /safe absolute path/],
    ['--mount=type=bind,target=/a,dst=/b', /repeats target/],
    ['--mount=type=bind,source=a,src=b,target=/a', /repeats source/],
    ['--mount=type=bind,target=/a,target=/b', /option is repeated/],
    ['--mount=type=bind,target=/a,ro,rw', /cannot combine/],
    ['--mount=type=bind,target=/a,readonly=maybe', /readonly must be true or false/],
    ['--mount=type=bind,target=/a,unsupported=x', /not supported/],
    ['--mount=type=bind,target=/a,from=', /from must not be empty/],
    ['--mount=type=cache,target=/a,source=dir', /source requires from/],
    ['--mount=type=cache,target=/a,sharing=bad', /sharing must be/],
    ['--mount=type=cache,target=/a,uid=bad', /uid must be a numeric ID/],
    ['--mount=type=cache,target=/a,gid=4294967296', /gid must be an unsigned/],
    ['--mount=type=tmpfs,target=/a,size=0', /positive safe byte size/],
    ['--mount=type=tmpfs,target=/a,size=bad', /size must be a byte size/],
    ['--mount=type=secret', /requires id/],
    ['--mount=type=secret,id=token,source=other', /cannot combine id/],
    ['--mount=type=secret,id=token,rw', /is read-only/],
    ['--mount=type=secret,id=token,env=BAD-NAME', /valid variable name/],
    ['--mount=type=secret,id=token,mode=bad', /octal file mode/],
    ['--mount=type=secret,id=token,required=maybe', /required must be true or false/],
    ['--mount=type=ssh,src=token', /not supported/],
    ['--mount=type=ssh,from=base', /not supported/],
    ['--mount=type=bind,target=/a --mount=type=tmpfs,target=/a', /target is repeated/],
  ]) {
    assert.throws(() => outline(options), message, options);
  }
});

test('COPY and ADD validate flags and preserve paths through wildcard pivots', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-copy-options-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, 'context');
  await mkdir(join(context, 'tree', 'a', 'nested'), { recursive: true });
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\n');
  await writeFile(join(context, 'tree', 'a', 'nested', 'value.txt'), 'value');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const build = (dockerfileContent) => buildImage(images, {}, defaultEngineConfig(), createReadStream(archive), {
    dockerfile: 'Dockerfile', dockerfileContent, tags: [], quiet: true, buildArgs: {}, labels: {},
    pull: false, noCache: true, onProgress() {},
  });
  for (const [instruction, message] of [
    ['COPY --chown= tree /tree', /chown requires/],
    ['COPY --chmod=bad tree /tree', /chmod requires/],
    ['COPY --exclude= tree /tree', /exclude requires/],
    ['COPY --parents=maybe tree /tree', /parents must be true or false/],
    ['COPY --link=maybe tree /tree', /link must be true or false/],
    ['COPY --unpack=true tree /tree', /does not support --unpack/],
    ['ADD --unpack=maybe tree /tree', /unpack must be true or false/],
    ['ADD --checksum=bad tree /tree', /checksum requires a sha256/],
    ['ADD --checksum=sha256:' + '0'.repeat(64) + ' tree /tree', /single HTTP source/],
    ['COPY --unknown=true tree /tree', /flag is not supported/],
    ['COPY tree', /requires a source and destination/],
    ['COPY ["tree", 1]', /JSON array of strings/],
    ['COPY ["tree",', /valid JSON array/],
    ['COPY "tree /tree', /Unterminated quoted value/],
  ]) {
    await assert.rejects(build('FROM scratch\n' + instruction + '\n'), message, instruction);
  }
  const image = await build('FROM scratch\nCOPY --parents=1 --link=0 tree/**/./*.txt /output/\n');
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(join(output, 'output', 'value.txt'), 'utf8'), 'value');
});
