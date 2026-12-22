import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { ContainerStore } from '../dist/containers/store.js';
import { ImageStore } from '../dist/images/store.js';

const { values } = parseArgs({
  options: {
    records: { type: 'string', default: '1000' },
    iterations: { type: 'string', default: '30' },
  },
});
const count = positiveInteger(values.records, 'records');
const iterations = positiveInteger(values.iterations, 'iterations');
const root = await mkdtemp(join(tmpdir(), 'docker-typescript-metadata-'));
const containers = new ContainerStore(root);
const images = new ImageStore(root);
const id = (n) => n.toString(16).padStart(64, '0');
const digest = (n) => 'sha256:' + id(n);
const results = [];

try {
  await Promise.all([containers.initialize(), images.initialize()]);
  for (let offset = 0; offset < count; offset += 32) {
    await Promise.all(Array.from({ length: Math.min(32, count - offset) }, async (_, index) => {
      const n = offset + index + 1;
      const config = { Labels: { app: 'example', revision: String(n), notes: 'x'.repeat(256) } };
      const container = {
        id: id(n), name: 'container-' + n, createdAt: '2026-01-01T00:00:00.000Z',
        imageReference: 'example:' + n, imageId: digest(n), imageConfig: {},
        bundlePath: '/bundle/' + id(n), rootfsPath: '/rootfs/' + id(n), stdoutPath: '/stdout/' + id(n),
        stderrPath: '/stderr/' + id(n), runtimeLogPath: '/runtime/' + id(n), pidPath: '/pid/' + id(n),
        config, hostConfig: {}, networkingConfig: {}, network: {}, mounts: [], args: [], links: [],
        state: { running: false, status: 'created', exitCode: 0 },
      };
      const image = {
        id: digest(n), configDigest: digest(n), manifestDigest: digest(n), indexDigest: null,
        registry: 'docker.io', repository: 'example', platform: { os: 'linux', architecture: 'amd64' },
        repoTags: ['example:' + n], repoDigests: [], size: 1, lastTagTime: null,
        manifest: { schemaVersion: 2, config: { digest: digest(n), size: 1, mediaType: 'test' }, layers: [] },
        config: { os: 'linux', architecture: 'amd64', config },
      };
      await Promise.all([
        writeFile(join(containers.containersDirectory, id(n) + '.json'), JSON.stringify(container)),
        writeFile(join(root, 'images', 'records', 'sha256-' + id(n) + '.json'), JSON.stringify(image)),
      ]);
    }));
  }

  await measure('Container lookup, cold', () => containers.get(id(count)), 1);
  await measure('Image lookup, cold', () => images.find(digest(count)), 1);
  await measure('Container lookup by ID', () => containers.get(id(count)));
  await measure('Container lookup by name', () => containers.get('container-' + count));
  await measure('Image lookup by ID', () => images.find(digest(count)));
  await measure('Image lookup by tag', () => images.find('example:' + count));
  await measure('Container list', () => containers.list());
  await measure('Image list', () => images.list());
  await measure('16 parallel container lookups', () => Promise.all(Array.from({ length: 16 }, () => containers.get(id(count)))));
  await measure('Container update and lookup', async () => {
    await containers.update(id(count), (current) => ({ ...current, state: { ...current.state, exitCode: current.state.exitCode + 1 } }));
    await containers.get(id(count));
  });
  console.log(`${count} records per store, ${iterations} warm iterations`);
  console.table(results);
} finally {
  await rm(root, { recursive: true, force: true });
}

async function measure(name, operation, repeats = iterations) {
  if (repeats > 1) {await operation();}
  const samples = [];
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    await operation();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const percentile = (fraction) => Number(samples[Math.ceil(samples.length * fraction) - 1].toFixed(3));
  results.push({ operation: name, p50ms: percentile(0.5), p95ms: percentile(0.95) });
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {throw new Error(name + ' must be a positive integer');}
  return number;
}
