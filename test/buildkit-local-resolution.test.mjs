import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveSourceMetadata, sourcePolicySession } from '../dist/daemon/buildkit-policy-session.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createImageIndex, saveLayeredBuildImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Resolved local image digests survive tag changes during a build', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-local-resolution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const platform = { os: 'linux', architecture: 'amd64' };
  const create = (command, tags = [], target = platform) => saveLayeredBuildImage(images, {
    emptyRoot: root, layers: [], platform: target, config: { Cmd: [command] }, tags,
  });
  const original = await create('original', ['example:latest']);
  const replacement = await create('replacement');
  const source = { identifier: 'docker-image://docker.io/library/example:latest', attrs: {} };
  let requests = 0;
  const sessions = { async checkPolicy(_session, input) {
    if (requests++ === 0) {return { request: { source: input.source.source, image: {} } };}
    await images.tag(replacement.id, 'example', 'latest', true);
    return { decision: { action: 0 } };
  } };
  const context = { images, sessions, config: defaultEngineConfig(), session: 'session', policySession: 'policy',
    policies: [], signal: new AbortController().signal };
  const resolved = await sourcePolicySession(context)(source, platform);
  assert.equal(requests, 2);
  assert.equal(resolved.identifier, 'docker-image://docker.io/library/example@' + original.manifestDigest);
  const reference = resolved.identifier.slice('docker-image://'.length);
  await assert.rejects(images.find(reference), { statusCode: 404 });
  assert.equal((await images.find('example')).id, replacement.id);
  assert.equal((await images.findForBuild(reference, 'linux/amd64', resolved.attrs['image.checksum'])).id, original.id);
  await assert.rejects(images.findForBuild(reference, undefined, undefined), { statusCode: 404 });
  await assert.rejects(resolveSourceMetadata(context, { source: { ...source,
    attrs: { 'image.checksum': original.manifestDigest } }, image: {} }), /checksum mismatch/);

  const arm = await create('arm', [], { os: 'linux', architecture: 'arm64' });
  const index = await createImageIndex(images, [original, arm]);
  const indexDigest = index.indexDigest;
  const indexReference = 'example@' + indexDigest;
  await assert.rejects(images.find(indexReference), { statusCode: 404 });
  assert.equal((await images.findForBuild(indexReference, 'linux/arm64', indexDigest)).id, arm.id);
});
