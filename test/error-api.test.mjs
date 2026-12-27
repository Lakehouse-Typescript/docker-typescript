import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DockerApiError, isDockerApiError } from 'docker-typescript/errors';
import { isDockerApiError as fromRoot } from 'docker-typescript';

test('DockerApiError matches by class and statusCode', () => {
  assert.equal(fromRoot, isDockerApiError);
  const error = new DockerApiError(404, 'Unknown container', {});
  assert.equal(isDockerApiError(error, -1), false);
  assert.equal(isDockerApiError(error, -1, 404), true);
  assert.ok(isDockerApiError(error, 404));
  assert.ok(isDockerApiError(error));
  assert.equal(isDockerApiError({ statusCode: 404 }), false);
  assert.equal(isDockerApiError(null), false);
});
