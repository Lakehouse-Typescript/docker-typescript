import assert from 'node:assert/strict';
import test from 'node:test';
import { dockerfileOutline } from '../dist/images/build.js';

test('Dockerfile outlines resolve dependent arguments and inherited stage environments', () => {
  const source = [
    'ARG REGISTRY=example', 'ARG IMAGE=${REGISTRY}/base', 'ARG UNUSED=no',
    'FROM scratch AS base', 'ARG VERSION=one', 'ENV ROOT=/work',
    'FROM base AS middle', 'ENV TARGET=${ROOT}/target', 'ARG FLAG=${VERSION}',
    'FROM ${IMAGE} AS final', 'ARG TAG=latest', 'ENV TARGET=/final',
    'COPY --from=middle /file /file',
    'RUN --mount=type=bind,from=base,target=/input --mount=type=secret,id=token,required=true true',
    'RUN --mount=type=secret,id=token true',
  ].join('\n');
  const outline = dockerfileOutline(source, undefined, { REGISTRY: 'custom' });
  const result = JSON.parse(outline['result.json']);
  assert.deepEqual(result.args.map(({ name, value }) => [name, value]), [
    ['REGISTRY', 'custom'], ['IMAGE', 'custom/base'], ['VERSION', 'one'], ['FLAG', 'one'], ['TAG', 'latest'],
  ]);
  assert.deepEqual(result.secrets.map(({ name, required }) => [name, required]), [['token', true]]);
  assert.match(outline['result.txt'].toString(), /REGISTRY\tcustom/);
  const middle = JSON.parse(dockerfileOutline(source, 'middle', {})['result.json']);
  assert.deepEqual(middle.args.map(({ name }) => name), ['VERSION', 'FLAG']);
  assert.equal(middle.secrets, undefined);
  assert.throws(() => dockerfileOutline('ARG BAD-NAME=value\nFROM scratch', undefined, {}), /valid variable name/);
});
