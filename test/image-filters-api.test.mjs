import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { saveFilesystemImage, withImageConfiguration } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

function get(socketPath, filters, all = false) {
  const query = new URLSearchParams();
  if (filters !== undefined) {query.set('filters', typeof filters === 'string' ? filters : JSON.stringify(filters));}
  if (all) {query.set('all', '1');}
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/v1.57/images/json?' + query }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.once('error', reject);
    req.end();
  });
}

test('Image listing filters by tags, labels, dates and relative image order', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-image-filters-'));
  const dataRoot = join(root, 'data');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'value'), 'content');
  const base = await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: {}, tags: [], history: [], createdBy: 'base' });
  const ids = [];
  for (const [name, created, team] of [['old', '2025-01-01T00:00:00Z', 'blue'],
    ['middle', '2025-02-01T00:00:00Z', 'red'], ['new', '2025-03-01T00:00:00Z', 'blue']]) {
    const image = await withImageConfiguration(images, base, Buffer.from(JSON.stringify({ ...base.config,
      created, config: { Labels: { team } } })));
    await images.tag(image.id, 'example/' + name + ':latest');
    ids.push(image.id);
  }
  const socket = join(root, 'engine.sock');
  const engine = await startEngine({ ...defaultEngineConfig(), dataRoot, host: 'unix://' + socket });
  t.after(async () => {await engine.close(); await rm(root, { recursive: true, force: true });});
  const list = async (filters, all = false) => {
    const result = await get(socket, filters, all);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.map((image) => image.Id).sort();
  };
  assert.deepEqual(await list({ dangling: ['true'] }), [base.id]);
  assert.deepEqual(await list({ dangling: ['false'] }), [...ids].sort());
  assert.deepEqual(await list({ reference: ['example/*blue*'] }), []);
  assert.deepEqual(await list({ reference: ['example/*'], label: ['team=blue'] }), [ids[0], ids[2]].sort());
  assert.deepEqual(await list({ label: { 'team=blue': true, 'team=red': false } }), [ids[0], ids[2]].sort());
  assert.deepEqual(await list({ before: ['example/middle:latest'], dangling: ['false'] }), [ids[0]]);
  assert.deepEqual(await list({ since: ['example/middle:latest'], dangling: ['false'] }), [ids[2]]);
  assert.deepEqual(await list({ until: ['2025-02-15T00:00:00Z'], dangling: ['false'] }), [ids[0], ids[1]].sort());
  assert.deepEqual(await list({ until: ['1h30m'], dangling: ['false'] }), [...ids].sort());
  for (const filters of ['{', 'null', '[]', { label: [1] }, { label: { team: 'blue' } },
    { dangling: ['maybe'] }, { before: ['missing'] }, { since: ['missing'] }, { until: ['invalid'] }]) {
    assert.equal((await get(socket, filters)).status, 400, JSON.stringify(filters));
  }
});
