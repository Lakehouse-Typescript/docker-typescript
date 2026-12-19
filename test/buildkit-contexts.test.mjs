import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-contexts-'));
  const input = join(root, 'input');
  await mkdir(input);
  await writeFile(join(input, 'Dockerfile'), 'FROM scratch\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', input, '.']);
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const calls = [];
  const sessions = {
    async getSecret() {return undefined;},
    async *receiveUpload() {yield archive;},
    async receiveFiles(session, name, destination, include, _signal, options) {
      calls.push({ session, name, include, options });
      await mkdir(destination, { recursive: true });
      if (include.includes('.dockerignore')) {await writeFile(join(destination, '.dockerignore'), '# comment\n ignored \n');}
      else if (name === 'dockerfile') {await writeFile(join(destination, 'dockerfile'), 'FROM scratch\n');}
      else {await writeFile(join(destination, 'value'), 'local');}
    },
    async registryAuth() {return undefined;},
    secretProvider() {return { async getSecret() {return undefined;} };},
  };
  const control = new BuildkitControl(images, {}, defaultEngineConfig(), sessions);
  t.after(async () => {control.close(); await rm(root, { recursive: true, force: true });});
  return { root, input, archive, images, sessions, control, calls, signal: new AbortController().signal };
}

test('Build contexts handle uploaded archives, HTTP archives and Dockerfile URLs', async (t) => {
  const { root, archive, control, signal } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/tar') {return new Response(archive);}
    if (path === '/gzip') {return new Response(gzipSync(archive));}
    return new Response('FROM scratch\nLABEL source=text\n');
  });
  for (const [index, url] of ['http://buildkit-session/upload', 'https://example.test/tar',
    'https://example.test/gzip', 'https://example.test/Dockerfile'].entries()) {
    const directory = join(root, 'case-' + index);
    await mkdir(directory);
    const context = await control.frontendContext('session', { context: url }, directory, signal);
    assert.ok((await readFile(join(context.root, index === 3 ? 'context' : 'Dockerfile'), 'utf8')).startsWith('FROM scratch'));
    assert.equal(context.filename, index === 3 ? 'context' : undefined);
    assert.ok((await readFile(context.archive)).length > 0);
  }
  for (const value of ['', 'local:context', 'file:///tmp/context']) {
    assert.equal(await control.frontendContext('session', { context: value }, root, signal), undefined);
  }
  await assert.rejects(control.frontendContext('session', { context: 'https://example.test/tar' }, root, signal, undefined,
    async () => ({ identifier: 'file:///unsupported', attrs: {} })), /Unsupported HTTP context conversion/);
});

test('Named contexts resolve local, image and HTTP sources and validate conversions', async (t) => {
  const { root, input, images, control, calls, signal } = await fixture(t);
  const image = await saveFilesystemImage(images, { rootfsPath: input, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: ['example:latest'], history: [], createdBy: 'fixture' });
  t.mock.method(globalThis, 'fetch', async () => new Response('remote'));
  const loaders = control.namedContexts('session', { platform: 'linux/amd64', 'context:local': 'local:files',
    'context:scratch': 'docker-image://scratch', 'context:image': 'docker-image://example:latest',
    'context:remote': 'https://example.test/file', 'context:local::linux/arm64': 'local:ignored' }, root, signal);
  const local = await loaders.local();
  assert.equal(await readFile(join(local.root, 'value'), 'utf8'), 'local');
  assert.deepEqual(calls.at(-1).options.exclude, ['ignored']);
  const scratch = await loaders.scratch();
  assert.deepEqual(await readdir(scratch.root), []);
  const restored = await loaders.image();
  assert.equal(restored.image.id, image.id);
  assert.ok((await readdir(restored.root)).includes('Dockerfile'));
  const remote = await loaders.remote();
  assert.equal(await readFile(join(remote.root, 'context'), 'utf8'), 'remote');

  assert.throws(() => control.namedContexts('session', { 'context:': 'local:x' }, root, signal), /Invalid named/);
  const failures = [
    ['local:bad/name', undefined, /Invalid named local/],
    ['local:files', async () => ({ identifier: 'file:///bad', attrs: {} }), /Unsupported local context/],
    ['oci-layout://bad', undefined, /Invalid named OCI/],
    ['docker-image://example:latest', async () => ({ identifier: 'file:///bad', attrs: {} }), /unsupported source/],
    ['https://example.test/file', async () => ({ identifier: 'file:///bad', attrs: {} }), /Unsupported HTTP context/],
    ['unknown:source', undefined, /Unsupported named build context/],
  ];
  for (const [index, [value, evaluator, error]] of failures.entries()) {
    const directory = join(root, 'failure-' + index);
    await mkdir(directory);
    const named = control.namedContexts('session', { 'context:example': value }, directory, signal, undefined, evaluator);
    await assert.rejects(named.example(), error);
  }
});

test('Dockerfile definitions and solve requests validate paths and clean up', async (t) => {
  const { root, input, control, signal } = await fixture(t);
  const definition = join(root, 'definition');
  await mkdir(definition);
  await writeFile(join(definition, 'dockerfile'), 'FROM scratch\n');
  await writeFile(join(definition, 'Dockerfile.dockerignore'), 'ignored\n');
  assert.deepEqual(await control.readDefinition('session', 'Dockerfile', root, signal, definition),
    { content: 'FROM scratch\n', ignore: 'ignored\n' });
  assert.equal((await control.readDefinition('session', 'Dockerfile', root, signal, input)).content, 'FROM scratch\n');
  for (const path of ['../Dockerfile', '/Dockerfile', 'a//Dockerfile', 'a\\Dockerfile']) {
    await assert.rejects(control.readDefinition('session', path, root, signal, definition), /Invalid Dockerfile name/);
  }
  await symlink(join(input, 'Dockerfile'), join(definition, 'outside'));
  await assert.rejects(control.readDefinition('session', 'outside', root, signal, definition), /outside the build session/);
  const stream = new EventEmitter();
  await assert.rejects(control.solve({}, stream), /requires a reference/);
  await assert.rejects(control.solve({ ref: 'policy', sourcePolicy: { rules: [{}] } }, stream), /missing selector/);
  await assert.rejects(control.solve({ ref: 'missing', frontend: 'dockerfile.v0' }, stream), /local build session/);
  await assert.rejects(control.solve({ ref: 'unsupported', frontend: 'unknown.v0' }, stream), /Unsupported BuildKit frontend/);
  assert.deepEqual((await readdir(control.images.dataRoot)).filter((name) => name.startsWith('.buildkit-')), []);
});

test('Git frontend contexts preserve requested metadata and clean temporary repositories', async (t) => {
  const { root, control, signal } = await fixture(t);
  const previousPath = process.env.PATH;
  const previousLog = process.env.CONTEXT_GIT_LOG;
  const bin = join(root, 'bin');
  await mkdir(bin);
  const git = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CONTEXT_GIT_LOG"\n'
    + 'for last do :; done\ncase "$*" in\n'
    + '  *" init "*) /bin/mkdir -p "$last/.git" "$last/sub"; printf "FROM scratch\\n" > "$last/sub/Dockerfile" ;;\n'
    + '  *" rev-parse "*) printf "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n" ;;\n'
    + '  *" show "*) printf "1700000000\\n" ;;\nesac\nexit 0\n';
  await writeFile(join(bin, 'git'), git);
  await chmod(join(bin, 'git'), 0o700);
  process.env.PATH = bin + ':' + previousPath;
  process.env.CONTEXT_GIT_LOG = join(root, 'git.log');
  t.after(() => {
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
    if (previousLog === undefined) {delete process.env.CONTEXT_GIT_LOG;} else {process.env.CONTEXT_GIT_LOG = previousLog;}
  });
  const context = await control.frontendContext('session', { context: 'https://example.test/repo.git#main:sub',
    'build-arg:BUILDKIT_CONTEXT_KEEP_GIT_DIR': '1', 'build-arg:SOURCE_DATE_EPOCH': '1' }, root, signal);
  assert.equal(await readFile(join(context.root, 'Dockerfile'), 'utf8'), 'FROM scratch\n');
  assert.match(await readFile(process.env.CONTEXT_GIT_LOG, 'utf8'), /show -s --format=%ct HEAD/);
  assert.ok(!(await readdir(root)).includes('context-git'));
  await assert.rejects(control.frontendContext('session', { context: 'https://example.test/repo.git' }, root, signal,
    undefined, async () => ({ identifier: 'file:///bad', attrs: {} })), /Unsupported Git context conversion/);
});

test('Frontend images resolve named local and scratch contexts and release temporary images', async (t) => {
  const { root, images, control, sessions, signal } = await fixture(t);
  const request = (source, value) => ({ session: 'session', frontendAttrs: { source, ['context:' + source]: value } });
  for (const [name, value] of [['local-frontend', 'local:frontend-files'], ['empty-frontend', 'docker-image://scratch']]) {
    const resolved = await control.frontendImage(request(name, value), signal);
    try {
      assert.equal((await images.find(resolved.image.id)).id, resolved.image.id);
      const output = join(root, name);
      const { prepareContainerRootfs } = await import('../dist/containers/rootfs.js');
      await prepareContainerRootfs(images, resolved.image, output);
      assert.deepEqual(await readdir(output), value.startsWith('local:') ? ['value'] : []);
      if (value.startsWith('local:')) {assert.equal(await readFile(join(output, 'value'), 'utf8'), 'local');}
    } finally {await resolved.cleanup();}
    await assert.rejects(images.find(resolved.image.id), { statusCode: 404 });
  }
  sessions.receiveFiles = async () => {throw new Error('context unavailable');};
  await assert.rejects(control.frontendImage(request('failed-frontend', 'local:files'), signal), /context unavailable/);
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.frontend-context-')), []);
});

test('Frontend images use local copies and pull missing or explicitly refreshed images', async (t) => {
  const { input, images, control, sessions, signal } = await fixture(t);
  const image = await saveFilesystemImage(images, { rootfsPath: input,
    platform: { os: 'linux', architecture: nativeBuildArchitecture() }, config: { Entrypoint: ['/frontend'] },
    tags: ['local-frontend:latest'], history: [], createdBy: 'fixture' });
  const manifest = await images.readBlob(image.manifestDigest);
  const blobs = new Map(await Promise.all([image.configDigest, ...image.manifest.layers.map(({ digest }) => digest)]
    .map(async (digest) => [digest, await images.readBlob(digest)])));
  const requests = [];
  const registryCalls = [];
  sessions.registryAuth = async (...args) => {registryCalls.push(args); return undefined;};
  t.mock.method(globalThis, 'fetch', async (value) => {
    const url = new URL(value);
    requests.push(url.pathname);
    if (url.pathname === '/v2/team/frontend/manifests/latest') {
      return new Response(manifest, { headers: { 'content-type': image.manifest.mediaType, 'docker-content-digest': image.manifestDigest } });
    }
    const digest = decodeURIComponent(url.pathname.split('/').at(-1));
    return blobs.has(digest) ? new Response(blobs.get(digest)) : new Response(null, { status: 404 });
  });
  const request = (source, extra = {}) => ({ session: 'session', frontendAttrs: { source, ...extra } });
  const local = await control.frontendImage(request('local-frontend:latest'), signal);
  assert.equal(local.image.id, image.id);
  await local.cleanup();
  assert.deepEqual(requests, []);
  for (const extra of [{}, { 'image-resolve-mode': 'pull', 'context:unused': 'local:files' }]) {
    const resolved = await control.frontendImage(request('registry.example.test/team/frontend:latest', extra), signal);
    assert.equal(resolved.image.id, image.id);
    await resolved.cleanup();
  }
  assert.equal(registryCalls.length, 2);
  assert.ok(requests.filter((path) => path.endsWith('/manifests/latest')).length >= 2);
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.frontend-context-')), []);
  sessions.registryAuth = async () => {throw new Error('registry unavailable');};
  await assert.rejects(control.frontendImage(request('missing-frontend', { 'context:unused': 'local:files' }), signal), /registry unavailable/);
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.frontend-context-')), []);
});
