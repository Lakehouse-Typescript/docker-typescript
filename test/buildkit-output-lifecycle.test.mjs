import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BuildkitControl } from '../dist/daemon/buildkit-control.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { newProvenance, provenanceOptions } from '../dist/daemon/buildkit-provenance.js';
import { createImageIndex, saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

async function filesAt(root, prefix = '') {
  const files = {};
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {Object.assign(files, await filesAt(root, name));}
    else if (entry.isFile()) {files[name] = await readFile(join(root, name), 'utf8');}
  }
  return files;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-output-'));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const outputs = [];
  const sessions = {
    async sendFiles(session, directory, id) {
      outputs.push({ session, directory, id, files: await filesAt(directory) });
    },
    async sendBytes(session, stream, id) {
      const chunks = [];
      for await (const chunk of stream) {chunks.push(Buffer.from(chunk));}
      outputs.push({ session, id, archive: Buffer.concat(chunks) });
    },
  };
  const control = new BuildkitControl(images, {}, defaultEngineConfig(), sessions);
  t.after(async () => {control.close(); await rm(root, { recursive: true, force: true });});
  const variants = [];
  for (const architecture of ['amd64', 'arm64']) {
    const directory = join(root, architecture);
    await mkdir(join(directory, 'nested'), { recursive: true });
    await writeFile(join(directory, 'shared.txt'), architecture);
    await writeFile(join(directory, 'nested', 'contents.txt'), architecture);
    variants.push(await saveFilesystemImage(images, { rootfsPath: directory, platform: { os: 'linux', architecture },
      config: {}, tags: [], history: [], createdBy: 'fixture' }));
  }
  const index = await createImageIndex(images, variants);
  return { control, images, variants, index, outputs, sessions, signal: new AbortController().signal };
}

test('Local output splits platforms and writes provenance beside each platform', async (t) => {
  const { control, index, variants, outputs, signal, images } = await fixture(t);
  const records = ['amd64', 'arm64'].map(() => ({ provenance: newProvenance(
    provenanceOptions({ 'attest:provenance': 'mode=min,filename=build.json' }), {}, 'FROM scratch\n') }));
  await assert.rejects(control.exportImage(index, { exporters: [{ type: 'local' }] }, signal), { status: 3 });
  const result = await control.exportImage(index, { session: 'fixture', exporters: [
    { type: 'local', attrs: { 'attestation-prefix': 'meta-' } },
  ] }, signal, records);
  assert.deepEqual(result, { exporterResponse: {} });
  const output = outputs[0];
  assert.equal(output.session, 'fixture');
  assert.equal(output.id, 0);
  for (const architecture of ['amd64', 'arm64']) {
    const prefix = 'linux_' + architecture + '/';
    assert.equal(output.files[prefix + 'shared.txt'], architecture);
    assert.equal(output.files[prefix + 'nested/contents.txt'], architecture);
    const statement = JSON.parse(output.files[prefix + 'meta-build.json']);
    assert.equal(statement.predicateType, 'https://slsa.dev/provenance/v1');
    assert.equal(statement.subject[0].digest.sha256.length, 64);
  }
  const oci = await control.exportImage(variants[0], { session: 'fixture', exporters: [{ type: 'oci' }] }, signal, [records[0]]);
  assert.match(oci.exporterResponse['containerimage.digest'], /^sha256:/);
  await assert.rejects(access(output.directory), { code: 'ENOENT' });
  const nextIndex = await createImageIndex(images, variants);
  await assert.rejects(control.exportImage(nextIndex, { session: 'fixture', exporters: [
    { type: 'local', attrs: { 'platform-split': 'false' } },
  ] }, signal), { status: 3, message: /Cannot overwrite nested\/contents.txt/ });
  await assert.rejects(control.exportImage(nextIndex, { session: 'fixture', exporters: [
    { type: 'local', attrs: { 'attestation-prefix': '../' } },
  ] }, signal, records), { status: 3 });
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-output-')), []);
});

test('Multiple file exporters receive their own output and clean up on failure', async (t) => {
  const { control, variants, outputs, sessions, signal, images } = await fixture(t);
  const result = await control.exportImage(variants[0], { session: 'fixture', exporters: [
    { type: 'local' }, { type: 'tar' }, { type: 'oci', attrs: { name: 'example:output' } },
  ] }, signal);
  assert.deepEqual(outputs.map((output) => output.id), [0, 1, 2]);
  assert.equal(outputs[0].files['shared.txt'], 'amd64');
  assert.equal(execFileSync('tar', ['-xOf', '-', './shared.txt'], { input: outputs[1].archive, encoding: 'utf8' }), 'amd64');
  const layout = JSON.parse(execFileSync('tar', ['-xOf', '-', 'oci-layout'], { input: outputs[2].archive, encoding: 'utf8' }));
  assert.equal(layout.imageLayoutVersion, '1.0.0');
  assert.match(result.exporterResponse['containerimage.digest'], /^sha256:/);
  sessions.sendFiles = async (_session, directory) => {outputs.push({ directory }); throw new Error('output unavailable');};
  await assert.rejects(control.exportImage(variants[0], { session: 'fixture', exporters: [
    { type: 'local', attrs: { 'platform-split': 'true' } },
  ] }, signal), /output unavailable/);
  await assert.rejects(access(outputs.at(-1).directory), { code: 'ENOENT' });
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => /^\.build-(output|image-export)-/.test(name)), []);
});
