import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startEngine } from '../dist/daemon/server.js';
import { saveFilesystemImage } from '../dist/images/create.js';
import { ImageStore } from '../dist/images/store.js';

function call(socketPath, method, path, body) {
  const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path: '/v1.57' + path,
      ...(data ? { headers: { 'content-length': data.length, 'content-type': Buffer.isBuffer(body) ? 'application/x-tar' : 'application/json' } } : {}),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: response.statusCode, headers: response.headers, bytes,
          json: () => JSON.parse(bytes.toString()) });
      });
    });
    req.once('error', reject);
    req.end(data);
  });
}

test('Engine API manages container files, networks and volumes through their lifecycle', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-api-lifecycle-'));
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const socket = join(root, 'engine.sock');
  const dataRoot = join(root, 'data');
  const fsRoot = join(root, 'rootfs');
  await mkdir(fsRoot);
  await writeFile(join(fsRoot, 'hello.txt'), 'hello\n');
  const images = new ImageStore(dataRoot);
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: fsRoot, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  const api = (method, path, body) => call(socket, method, path, body);
  const expect = async (method, path, status, body) => {
    const response = await api(method, path, body);
    assert.equal(response.status, status, method + ' ' + path + ' ' + response.bytes.toString().slice(0, 200));
    return response;
  };

  assert.equal((await expect('GET', '/version', 200)).json().ApiVersion, '1.57');
  const info = (await expect('GET', '/info', 200)).json();
  assert.equal(info.Containers, 0);
  const volume = (await expect('POST', '/volumes/create', 201, { Name: 'data', Labels: { group: 'test' } })).json();
  assert.equal(volume.Name, 'data');
  assert.equal((await expect('GET', '/volumes/data', 200)).json().Labels.group, 'test');
  assert.equal((await expect('GET', '/volumes?filters=' + encodeURIComponent('{"label":["group=test"]}'), 200)).json().Volumes.length, 1);
  await expect('PUT', '/volumes/data?version=1', 503, { Spec: {} });
  await expect('PUT', '/volumes/data', 400, {});
  const network = (await expect('POST', '/networks/create', 201, {
    Name: 'fixture-net', Driver: 'bridge', Internal: true, Labels: { group: 'test' },
    IPAM: { Config: [{ Subnet: '172.27.19.0/24', Gateway: '172.27.19.1' }] },
  })).json().Id;
  const inspectedNetwork = (await expect('GET', '/networks/' + network, 200)).json();
  assert.equal(inspectedNetwork.Internal, true);
  assert.equal(inspectedNetwork.IPAM.Config[0].Subnet, '172.27.19.0/24');
  await expect('POST', '/networks/create', 409, { Name: 'fixture-net' });
  const container = (await expect('POST', '/containers/create?name=fixture', 201, {
    Image: 'fixture', HostConfig: { NetworkMode: 'bridge', Binds: ['data:/data'] },
  })).json().Id;
  const path = '/containers/' + container;
  await expect('POST', '/networks/' + network + '/connect', 200, { Container: container, EndpointConfig: { Aliases: ['app'] } });
  const attached = (await expect('GET', path + '/json', 200)).json();
  assert.deepEqual(attached.NetworkSettings.Networks['fixture-net'].Aliases, ['app']);
  await expect('POST', '/networks/' + network + '/connect', 403, { Container: container });
  await expect('POST', '/networks/' + network + '/disconnect', 200, { Container: container });
  await expect('POST', '/networks/' + network + '/disconnect', 500, { Container: container });
  await expect('POST', '/networks/' + network + '/disconnect', 500, { Container: container, Force: true });
  const stat = await expect('HEAD', path + '/archive?path=/hello.txt', 200);
  assert.ok(stat.headers['x-docker-container-path-stat']);
  const archive = await expect('GET', path + '/archive?path=/hello.txt', 200);
  assert.ok(archive.bytes.length > 0);
  assert.equal(archive.headers['x-docker-container-path-stat'], stat.headers['x-docker-container-path-stat']);
  const uploadDir = join(root, 'upload');
  await mkdir(uploadDir);
  await writeFile(join(uploadDir, 'new.txt'), 'new content\n');
  const tar = execFileSync('tar', ['-cf', '-', '-C', uploadDir, '.']);
  await expect('PUT', path + '/archive?path=/', 200, tar);
  await expect('HEAD', path + '/archive?path=/new.txt', 200);
  await expect('POST', path + '/rename?name=renamed', 204);
  const renamed = (await expect('GET', '/containers/renamed/json?size=1', 200)).json();
  assert.equal(renamed.Name, '/renamed');
  await expect('POST', path + '/wait?condition=invalid', 400);
  assert.equal((await expect('POST', path + '/wait?condition=not-running', 200)).json().StatusCode, 0);
  await expect('DELETE', path + '?v=1', 204);
  await expect('DELETE', '/networks/' + network, 204);
  await expect('DELETE', '/volumes/data', 204);
  assert.equal((await expect('GET', '/volumes', 200)).json().Volumes.length, 0);
  await expect('POST', '/containers/prune', 200);
  await expect('POST', '/networks/prune', 200);
  await expect('POST', '/volumes/prune', 200);
});

test('Pruning and filters preserve resources still used by containers', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-prune-api-'));
  let engine;
  t.after(async () => {await engine?.close(); await rm(root, { recursive: true, force: true });});
  const socket = join(root, 'engine.sock');
  const dataRoot = join(root, 'data');
  const source = join(root, 'source');
  await mkdir(source);
  const images = new ImageStore(dataRoot);
  await images.initialize();
  await saveFilesystemImage(images, { rootfsPath: source, platform: { os: 'linux', architecture: 'amd64' },
    config: { Cmd: ['/bin/sh'] }, tags: ['fixture:latest'], history: [], createdBy: 'fixture' });
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot, cdiSpecDirs: [] });
  const expect = async (method, path, status, body) => {
    const result = await call(socket, method, path, body);
    assert.equal(result.status, status, method + ' ' + path + ' ' + result.bytes.toString().slice(0, 300));
    return result.bytes.length ? result.json() : undefined;
  };
  const filter = (value) => '?filters=' + encodeURIComponent(JSON.stringify(value));
  await expect('POST', '/volumes/create', 201, { Name: 'used', Labels: { group: 'used' } });
  await expect('POST', '/volumes/create', 201, { Name: 'loose', Labels: { group: 'loose' } });
  const network = (await expect('POST', '/networks/create', 201, { Name: 'used-net', Internal: true,
    Labels: { group: 'used' }, IPAM: { Config: [{ Subnet: '172.29.100.0/24' }] } })).Id;
  const other = (await expect('POST', '/networks/create', 201, { Name: 'loose-net', Internal: true,
    Labels: { group: 'loose' }, IPAM: { Config: [{ Subnet: '172.29.101.0/24' }] } })).Id;
  const container = (await expect('POST', '/containers/create?name=used', 201, { Image: 'fixture',
    Labels: { group: 'used' }, HostConfig: { NetworkMode: 'none', Binds: ['used:/data'] } })).Id;
  await expect('POST', '/networks/' + network + '/connect', 200, { Container: container });
  const orphan = (await expect('POST', '/containers/create?name=orphan', 201, { Image: 'fixture',
    Labels: { group: 'orphan' }, HostConfig: { NetworkMode: 'none', Mounts: [{ Type: 'volume', Target: '/anonymous' }] } })).Id;
  const anonymous = (await expect('GET', '/containers/' + orphan + '/json', 200)).Mounts[0].Name;
  assert.ok(anonymous);
  await expect('DELETE', '/containers/' + orphan, 204);

  assert.deepEqual((await expect('GET', '/volumes' + filter({ dangling: ['false'], driver: ['local'] }), 200)).Volumes.map((v) => v.Name), ['used']);
  assert.deepEqual((await expect('GET', '/volumes' + filter({ name: ['loose'], label: ['group=loose'] }), 200)).Volumes.map((v) => v.Name), ['loose']);
  await expect('GET', '/volumes' + filter({ dangling: ['maybe'] }), 400);
  await expect('DELETE', '/volumes/used', 409);
  await expect('POST', '/volumes/prune' + filter({ all: ['maybe'] }), 400);
  assert.deepEqual((await expect('POST', '/volumes/prune', 200)).VolumesDeleted, [anonymous]);
  assert.deepEqual((await expect('POST', '/volumes/prune' + filter({ all: ['true'], label: ['group=loose'] }), 200)).VolumesDeleted, ['loose']);

  const custom = await expect('GET', '/networks' + filter({ type: ['custom'], dangling: ['true'] }), 200);
  assert.ok(custom.some((item) => item.Id === other));
  assert.ok(custom.some((item) => item.Id === network), 'a container that does not run holds no network');
  const used = await expect('GET', '/networks' + filter({ id: [network.slice(0, 12)], driver: ['bridge'], scope: ['local'], label: ['group=used'] }), 200);
  assert.deepEqual(used.map((item) => item.Id), [network]);
  await expect('GET', '/networks' + filter({ type: ['invalid'] }), 400);
  await expect('GET', '/networks' + filter({ dangling: ['invalid'] }), 400);
  assert.deepEqual((await expect('POST', '/networks/prune' + filter({ label: ['group=loose'] }), 200)).NetworksDeleted, ['loose-net']);
  assert.ok((await expect('GET', '/networks/' + network, 200)).Id);

  const disposable = (await expect('POST', '/containers/create?name=disposable', 201, { Image: 'fixture',
    Labels: { group: 'disposable' }, HostConfig: { NetworkMode: 'none' } })).Id;
  assert.deepEqual((await expect('POST', '/containers/prune' + filter({ until: ['1h'], label: ['group=disposable'] }), 200)).ContainersDeleted, []);
  await expect('POST', '/containers/prune' + filter({ until: ['invalid'] }), 400);
  const pruned = await expect('POST', '/containers/prune' + filter({ until: [String(Math.ceil(Date.now() / 1000) + 1)], label: ['group=disposable'] }), 200);
  assert.deepEqual(pruned.ContainersDeleted, [disposable]);
  assert.ok((await expect('GET', '/containers/' + container + '/json', 200)).Id);
});
