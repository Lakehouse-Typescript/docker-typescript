import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

test('local logging works independently and cloud drivers explain their optional installs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docker-log-drivers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const packages = ['@aws-sdk/client-cloudwatch-logs', '@aws-sdk/credential-provider-http',
    '@aws-sdk/credential-provider-imds', 'google-auth-library', 'gcp-metadata'];
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (packages.includes(name)) {
        throw Object.assign(new Error(`Cannot find package '${name}'`), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const stdout = join(directory, 'stdout.log');
  const stderr = join(directory, 'stderr.log');
  const writer = await ContainerLogWriter.open(stdout, stderr, { Type: 'local' });
  await writer.close();
  for (const [Type, Config, install] of [
    ['awslogs', { 'awslogs-group': 'group' }, packages.slice(0, 3)],
    ['gcplogs', { 'gcp-project': 'example' }, packages.slice(3)],
  ]) {
    const container = { id: '123456789012abcdef', config: {}, hostConfig: { LogConfig: { Type, Config } } };
    await assert.rejects(ContainerLogWriter.open(stdout, stderr, undefined, {}, 'container', { container }),
      (error) => error.message.includes(Type) && error.message.includes('npm install ' + install.join(' ')));
  }
});
