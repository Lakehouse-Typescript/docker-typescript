import assert from 'node:assert/strict';
import test from 'node:test';
import { dockerfileWarnings } from '../dist/images/dockerfile-lint.js';

test('Dockerfile linting recognizes global arguments and an explicit shell', () => {
  const source = 'ARG BASE_IMAGE=alpine\nFROM $BASE_IMAGE AS base\nSHELL ["/bin/sh", "-c"]\nENTRYPOINT echo ready\n';
  const instructions = [
    { name: 'ARG', value: 'BASE_IMAGE=alpine', line: 1 },
    { name: 'FROM', value: '$BASE_IMAGE AS base', line: 2 },
    { name: 'SHELL', value: '["/bin/sh", "-c"]', line: 3 },
    { name: 'ENTRYPOINT', value: 'echo ready', line: 4 },
  ];
  const warnings = dockerfileWarnings(source, instructions, {});
  assert.equal(warnings.some(({ ruleName }) => ruleName === 'UndefinedArgInFrom'), false);
  assert.equal(warnings.some(({ ruleName }) => ruleName === 'JSONArgsRecommended'), false);
});
