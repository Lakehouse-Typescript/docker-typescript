import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sbomOptions, scanSbom } from '../dist/daemon/buildkit-sbom.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Scanner lifecycle cleans up after invalid output, process failure, and cancellation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-sbom-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  const save = (config, tags) => saveFilesystemImage(images, { rootfsPath: source,
    platform: { os: 'linux', architecture: 'amd64' }, config, tags, history: [], createdBy: 'fixture' });
  const image = await save({}, []);
  await save({ Entrypoint: ['/scan'] }, ['scanner:latest']);
  await save({}, ['empty-scanner:latest']);
  await save({ Entrypoint: ['/scan'], Env: ['BROKEN\0ENV'] }, ['invalid-env-scanner:latest']);
  const options = sbomOptions({ 'attest:sbom': 'generator=scanner' });
  const calls = [];
  let output;
  let mode;
  let controller;
  const containers = {
    async create(config) {
      output = config.HostConfig.Mounts.find((mount) => mount.Target === '/run/out').Source;
      calls.push('create');
      if (mode === 'json') {await writeFile(join(output, 'statement.json'), '{');}
      if (mode === 'statement') {await writeFile(join(output, 'statement.json'), JSON.stringify({ predicateType: 'other', predicate: {} }));}
      if (mode === 'directory') {await mkdir(join(output, 'unexpected'));}
      return { Id: 'scanner-container' };
    },
    async start() {calls.push('start'); if (mode === 'start') {throw new Error('start failed');}},
    async wait() {
      calls.push('wait');
      if (mode === 'cancel') {controller.abort(new Error('cancelled')); throw controller.signal.reason;}
      return { StatusCode: mode === 'exit' ? 7 : 0 };
    },
    async kill() {calls.push('kill');},
    async remove(id, force, volumes) {calls.push('remove'); assert.deepEqual([id, force, volumes], ['scanner-container', true, true]);},
  };
  const context = () => ({ images, containers, config: { insecureRegistries: [] }, sessions: {},
    session: 'fixture', signal: controller.signal, policies: [] });
  for (const [scenario, error] of [
    ['empty', /Invalid SBOM scanner output/], ['json', /Invalid SBOM scanner JSON/],
    ['statement', /Invalid SBOM scanner statement/], ['directory', /Invalid SBOM scanner output file/],
    ['exit', /exited with code 7/], ['start', /start failed/], ['cancel', /cancelled/],
  ]) {
    controller = new AbortController();
    calls.length = 0;
    mode = scenario;
    await assert.rejects(scanSbom(context(), image, options), error);
    assert.equal(calls.at(-1), 'remove');
    if (mode === 'cancel') {assert.ok(calls.includes('kill'));}
    await assert.rejects(access(output), { code: 'ENOENT' });
  }
  controller = new AbortController();
  await assert.rejects(scanSbom(context(), image, { generator: 'empty-scanner', parameters: {} }), /requires a command/);
  await assert.rejects(scanSbom(context(), image, { generator: 'invalid-env-scanner', parameters: {} }), /Invalid SBOM scanner image configuration/);
  const find = images.find.bind(images);
  images.find = async () => {throw new Error('scanner metadata is unavailable');};
  await assert.rejects(scanSbom(context(), image, options), /scanner metadata is unavailable/);
  images.find = find;
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-sbom-')), []);
  assert.equal(sbomOptions({ 'attest:sbom': 'disabled=FALSE,generator=scanner' }).generator, 'scanner');
  assert.throws(() => sbomOptions({ 'attest:sbom': 'disabled=maybe' }), /Invalid SBOM disabled flag/);
});

test('SBOM scanner pull failures are reported without leaving local state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-sbom-pull-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('not found', { status: 404 });
  t.after(() => {globalThis.fetch = originalFetch;});
  const context = { images, containers: {}, config: { insecureRegistries: [] }, sessions: { async registryAuth() {return undefined;} },
    session: 'fixture', signal: new AbortController().signal, policies: [],
    evaluateSource: async (source) => ({ ...source, attrs: { 'image.resolvemode': 'pull' } }) };
  await assert.rejects(scanSbom(context, {}, { generator: 'example.invalid/missing-scanner:latest', parameters: {} }),
    { statusCode: 404 });
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-sbom-')), []);
});
