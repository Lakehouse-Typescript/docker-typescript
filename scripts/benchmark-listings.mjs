import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  baseline: { type: 'string' },
  records: { type: 'string', default: '1000' },
  only: { type: 'string', multiple: true },
} });
const count = Number(values.records);
if (!Number.isSafeInteger(count) || count < 100) throw new Error('Use at least 100 records');

const root = await mkdtemp(join(tmpdir(), 'docker-ts-listings-'));
const builds = [];
const results = [];
const id = (i) => i.toString(16).padStart(12, '0').padEnd(64, '0');
const active = (i) => i % 10 === 0;
const created = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();

async function load(name, dist) {
  const module = (path) => import(pathToFileURL(join(dist, path)).href);
  const { ContainerStore } = await module('containers/store.js');
  const { ContainerEngine } = await module('containers/engine.js');
  const store = new ContainerStore(root);
  await store.initialize();
  const engine = new ContainerEngine({ setContainerImages() {} }, store);
  builds.push({ name, engine });
  return store;
}

async function measure(operation, run, expected) {
  if (values.only && !values.only.includes(operation)) return;
  const runs = builds.map((build) => ({ ...build, samples: [], cpu: [] }));
  for (let i = -2; i < 11; i++) {
    for (const { engine, samples, cpu } of i % 2 ? [...runs].reverse() : runs) {
      const startCpu = process.cpuUsage();
      const start = performance.now();
      const output = await run(engine);
      const elapsed = performance.now() - start;
      const used = process.cpuUsage(startCpu);
      assert.deepEqual(output.map((item) => item.Id ?? item.Name), expected, operation);
      if (i >= 0) {
        samples.push(elapsed);
        cpu.push((used.user + used.system) / 1000);
      }
    }
  }
  const median = (times) => Number(times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3));
  for (const run of runs) {
    results.push({ operation, build: run.name, medianMs: median(run.samples), medianCpuMs: median(run.cpu) });
  }
}

try {
  if (values.baseline) await load('baseline', resolve(values.baseline));
  const store = await load('current', fileURLToPath(new URL('../dist/', import.meta.url)));
  const indexes = Array.from({ length: count }, (_, i) => i + 1);
  for (let offset = 0; offset < count; offset += 32) {
    await Promise.all(indexes.slice(offset, offset + 32).map(async (i) => {
      const record = {
        id: id(i), name: 'worker-' + i, createdAt: created(i), imageReference: 'example:latest',
        imageId: 'sha256:' + id(1), imageConfig: {}, imageSnapshot: { config: { history: ['x'.repeat(4096)] } },
        bundlePath: '', rootfsPath: '', stdoutPath: '', stderrPath: '', runtimeLogPath: '', pidPath: '',
        path: 'run', args: [], links: [], config: { Labels: { group: String(i % 10) } },
        hostConfig: {}, networkingConfig: {}, network: { mode: 'none', ports: {} },
        mounts: [{ type: 'volume', name: 'data-' + (i % 8), destination: '/data' }],
        state: { running: active(i), status: active(i) ? 'running' : 'created', startedAt: created(i) },
      };
      await writeFile(join(store.containersDirectory, id(i) + '.json'), JSON.stringify(record));
    }));
  }
  const ids = indexes.reverse();
  const list = (query) => (engine) => engine.list(new URLSearchParams(query));
  await measure('Running', list({}), ids.filter(active).map(id));
  await measure('All', list({ all: '1' }), ids.map(id));
  await measure('Latest 10', list({ limit: '10' }), ids.slice(0, 10).map(id));
  await measure('Name expression', list({ all: '1', filters: JSON.stringify({ name: ['^/worker-[0-9]*7[0-9]$'] }) }),
    ids.filter((i) => Math.floor(i / 10) % 10 === 7).map(id));
  await measure('ID prefix', list({ all: '1', filters: JSON.stringify({ id: [id(count - 1).slice(0, 12)] }) }), [id(count - 1)]);
  // Keep volume metadata I/O outside this measurement of container reference checks.
  const volumes = Array.from({ length: 16 }, (_, i) => ({ name: 'data-' + i, labels: {}, driver: 'local' }));
  for (const { engine } of builds) engine.volumes.list = async () => volumes;
  const query = new URLSearchParams({ filters: JSON.stringify({ dangling: ['true'] }) });
  await measure('Dangling volumes', async (engine) => (await engine.listVolumes(query)).Volumes,
    volumes.slice(8).map((volume) => volume.name));
  if (!results.length) throw new Error('Choose a listing workload by name');
  console.log(process.version, count + ' containers, medians over 11 runs after two warmups');
  console.table(results);
} finally {
  await rm(root, { recursive: true, force: true });
}
