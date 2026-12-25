import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { ContainerStore } from '../dist/containers/store.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

test('Legacy links validate targets, populate hosts and follow container removal', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imageRoot = join(root, 'image');
  await mkdir(imageRoot);
  const dataRoot = join(root, 'data');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: imageRoot, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  const store = new ContainerStore(dataRoot);
  const engine = new ContainerEngine(images, store);
  await store.initialize();
  await engine.networks.initialize();
  await engine.volumes.initialize();
  engine.networkDns.refreshAll = async () => {};
  engine.networkDns.stop = async () => {};
  engine.networks.cleanupHostResources = async () => {};
  engine.runtime.remove = async () => {};
  engine.runtime.refreshState = (id) => store.get(id);
  const create = (name, host = {}, extra = {}) => engine.create({ Image: 'fixture', Hostname: name + '-host',
    HostConfig: { NetworkMode: 'bridge', ...host }, ...extra }, name);
  const target = await create('database');
  const other = await create('other');
  const linked = await create('application', { Links: ['/database:/application/db', 'other'] });
  assert.match(linked.Warnings[0], /deprecated/);
  const record = await store.get(linked.Id);
  const targetRecord = await store.get(target.Id);
  const hostsPath = join(record.rootfsPath, 'etc', 'hosts');
  const hosts = await readFile(hostsPath, 'utf8');
  assert.ok(hosts.includes(targetRecord.network.ipAddress + '\tdb database-host database'));
  assert.deepEqual((await engine.inspect(linked.Id)).HostConfig.Links, ['/database:/application/db', '/other:/application/other']);
  await assert.rejects(engine.start(linked.Id), { statusCode: 500 });
  await store.update(target.Id, (current) => ({ ...current, state: { ...current.state, status: 'running', running: true, pid: 123 } }));
  await store.update(other.Id, (current) => ({ ...current, state: { ...current.state, status: 'running', running: true, pid: 124 } }));
  let started;
  engine.runtime.start = async (current) => {started = current.id; return current;};
  await engine.start(linked.Id);
  assert.equal(started, linked.Id);
  for (const links of ['database', [null], [''], ['database:'], ['database:a:b'], ['database:bad name'],
    ['database:db', 'other:DB']]) {
    await assert.rejects(create('invalid', { Links: links }), { statusCode: 400 });
  }
  await assert.rejects(create('hostlink', { NetworkMode: 'host', Links: ['database'] }), { statusCode: 400 });
  const host = await create('hosted', { NetworkMode: 'host' });
  await assert.rejects(create('badtarget', { Links: ['hosted'] }), { statusCode: 400 });
  await engine.remove(target.Id, true);
  const updated = await store.get(linked.Id);
  assert.deepEqual(updated.links.map(({ targetId }) => targetId), [other.Id]);
  assert.doesNotMatch(await readFile(hostsPath, 'utf8'), /database-host/);
  assert.deepEqual((await engine.inspect(linked.Id)).HostConfig.Links, ['/other:/application/other']);
  await engine.remove(host.Id, true);
});
