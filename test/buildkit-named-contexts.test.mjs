import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { buildImage } from '../dist/images/build.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Named image and OCI contexts work together in a Dockerfile build', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-named-contexts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = new ImageStore(join(root, 'source'));
  const images = new ImageStore(join(root, 'images'));
  await source.initialize();
  await images.initialize();
  const platform = { os: 'linux', architecture: nativeBuildArchitecture() };
  const platformName = platform.os + '/' + platform.architecture;
  const makeImage = async (name, message) => {
    const path = join(root, name);
    await mkdir(path);
    await writeFile(join(path, 'message'), message);
    return await saveFilesystemImage(source, { rootfsPath: path, platform, config: {}, tags: [], history: [], createdBy: name });
  };
  const remote = await makeImage('remote', 'registry content');
  const layout = await makeImage('layout', 'layout content');
  const requests = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://registry.test').pathname);
    requests.push(path);
    if (path === '/v2/team/base/manifests/latest') {
      void source.readBlob(remote.manifestDigest).then((data) => {
        response.writeHead(200, { 'content-type': remote.manifest.mediaType, 'docker-content-digest': remote.manifestDigest }).end(data);
      }, () => response.writeHead(500).end());
      return;
    }
    const digest = path.match(/^\/v2\/team\/base\/blobs\/(sha256:[a-f0-9]{64})$/)?.[1];
    if (digest) {
      void source.readBlob(digest).then((data) => response.writeHead(200, { 'content-length': data.length }).end(data),
        () => response.writeHead(404).end());
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const registry = '127.0.0.1:' + server.address().port;
  const reads = [];
  const sessions = {
    async registryAuth() {return undefined;},
    contentStore(session, store) {
      assert.equal(session, 'session');
      assert.equal(store, 'oci:layout');
      return {
        async info(digest) {
          try {return { size: (await stat(source.blobPath(digest))).size };}
          catch (error) {if (error.code === 'ENOENT') {return undefined;} throw error;}
        },
        read(digest) {reads.push(digest); return createReadStream(source.blobPath(digest));},
      };
    },
  };
  const config = { ...defaultEngineConfig(), insecureRegistries: [registry] };
  const control = new BuildkitControl(images, {}, config, sessions);
  t.after(() => control.close());
  const loaders = join(root, 'loaders');
  await mkdir(loaders);
  const signal = new AbortController().signal;
  const contexts = control.namedContexts('session', { platform: platformName,
    'context:remote': 'docker-image://' + registry + '/team/base:latest',
    'context:layout': 'oci-layout://layout@' + layout.manifestDigest,
  }, loaders, signal);
  const context = join(root, 'context');
  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM remote AS base\nCOPY --from=remote:latest /message /copied\n'
    + 'FROM scratch\nCOPY --from=base /copied /result\nCOPY --from=layout /message /layout\n');
  const archive = join(root, 'context.tar');
  execFileSync('tar', ['-cf', archive, '-C', context, '.']);
  const image = await buildImage(images, {}, config, createReadStream(archive), {
    dockerfile: 'Dockerfile', tags: [], quiet: true, buildArgs: {}, labels: {}, platform: platformName,
    pull: false, noCache: true, pruneStages: true, namedContexts: contexts, onProgress() {},
  });
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'registry content');
  assert.equal(await readFile(join(output, 'layout'), 'utf8'), 'layout content');
  assert.ok(requests.includes('/v2/team/base/manifests/latest'));
  assert.ok(reads.includes(layout.manifestDigest));

  const refresh = join(root, 'refresh');
  await mkdir(refresh);
  const before = requests.length;
  const forced = control.namedContexts('session', { platform: platformName,
    'context:remote': 'docker-image://' + registry + '/team/base:latest',
  }, refresh, signal, undefined, async (source) => ({ ...source,
    attrs: { 'image.resolvemode': 'pull', 'image.checksum': remote.manifestDigest } }));
  assert.equal((await forced.remote()).image.manifestDigest, remote.manifestDigest);
  assert.ok(requests.length > before);
});
