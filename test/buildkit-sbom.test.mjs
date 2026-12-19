import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sbomOptions, scanSbom } from '../dist/daemon/buildkit-sbom.js';
import { attachBuildAttestations } from '../dist/daemon/buildkit-provenance.js';
import { getImageAttestations } from '../dist/images/attestations.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('BuildKit runs a scanner with a read-only source and stores its SPDX statement', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'buildkit-sbom-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const images = new ImageStore(join(directory, 'data'));
  await images.initialize();
  const rootfs = join(directory, 'rootfs');
  await mkdir(rootfs);
  const platform = { os: 'linux', architecture: 'amd64' };
  const image = await saveFilesystemImage(images, { rootfsPath: rootfs, platform, config: {}, tags: [], history: [], createdBy: 'source' });
  await saveFilesystemImage(images, { rootfsPath: rootfs, platform, config: { Entrypoint: ['/scan'], Cmd: ['run'], Env: ['A=B'] },
    tags: ['scanner:latest'], history: [], createdBy: 'scanner' });
  let configuration;
  let removed = false;
  const containers = {
    async create(config) {
      configuration = config;
      const output = config.HostConfig.Mounts.find((mount) => mount.Target === '/run/out').Source;
      await writeFile(join(output, 'sbom.spdx.json'), JSON.stringify({ _type: 'https://in-toto.io/Statement/v1',
        predicateType: 'https://spdx.dev/Document', predicate: { spdxVersion: 'SPDX-2.3', packages: [] } }));
      return { Id: 'scanner-container' };
    },
    async start() {},
    async wait() {return { StatusCode: 0 };},
    async remove() {removed = true;},
  };
  const options = sbomOptions({ 'attest:sbom': 'type=sbom,generator=scanner,scope=all' });
  const statements = await scanSbom({ images, containers, config: { insecureRegistries: [] }, sessions: {},
    session: 'fixture', signal: new AbortController().signal, policies: [] }, image, options);
  assert.deepEqual(configuration.Entrypoint, ['/scan', 'run']);
  assert.ok(configuration.Env.includes('BUILDKIT_SCAN_scope=all'));
  assert.equal(configuration.HostConfig.Mounts.find((mount) => mount.Target === '/run/src/core/sbom').ReadOnly, true);
  assert.equal(removed, true);
  assert.equal(statements[0].filename, 'sbom.spdx.json');
  const result = await attachBuildAttestations(images, image, [{ sbom: statements }], ['example:latest']);
  await images.tag(result.id, 'example:latest', undefined, true);
  const attestations = await getImageAttestations(images, 'example:latest', { types: [], includeStatement: true });
  assert.equal(attestations[0].PredicateType, 'https://spdx.dev/Document');
  assert.equal(attestations[0].Statement.predicate.spdxVersion, 'SPDX-2.3');
});

test('BuildKit validates scanner options and honors disabled SBOMs', () => {
  assert.equal(sbomOptions({ 'attest:sbom': 'disabled=true' }), undefined);
  assert.throws(() => sbomOptions({ 'attest:sbom': 'generator=' }), /generator is required/);
  assert.throws(() => sbomOptions({ 'attest:sbom': 'bad-key=value' }), /Invalid SBOM scanner parameter/);
});
