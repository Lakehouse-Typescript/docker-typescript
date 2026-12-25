import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { startAssignedSwarmTask } from '../dist/daemon/swarm-tasks.js';
import { swarmFileDirectoryPrefix } from '../dist/containers/engine.js';
import { EngineEventBus } from '../dist/engine/events.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-resource-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reports = [];
  const swarm = {
    async info() {return { swarm: { NodeID: 'node', ControlAvailable: false } };},
    async localNodeDescription() {return { Hostname: 'worker', Platform: { Architecture: 'amd64', OS: 'linux' } };},
  };
  const containers = {
    events: new EngineEventBus(), containers: { dataRoot: root },
    async list() {return [];},
    async create() {return { Id: 'container', Warnings: [] };},
    async start() {},
    async inspect() {return { State: { Running: true, Pid: 10 }, NetworkSettings: {} };},
  };
  const images = { async find() {return {}; } };
  const envelope = {
    task: { ID: 'task', NodeID: 'node', ServiceID: 'service', Name: 'app.1', NetworkReservations: {},
      Spec: { ContainerSpec: { Image: 'fixture', Env: ['MODE=prod'] }, Networks: [{ Target: 'host' }] } },
    service: { Spec: { Name: 'app' } }, resources: [],
  };
  const start = (value) => startAssignedSwarmTask(value, swarm, images, containers, {}, defaultEngineConfig(),
    async (_id, status) => {reports.push(status);});
  return { root, reports, containers, envelope, start };
}

const resource = (kind, reference, name, text, templating) => ({
  kind, reference, name, data: Buffer.from(text).toString('base64'), ...(templating ? { templating: { Name: templating } } : {}),
});

test('Assigned resources render nested templates and retain file ownership', async (t) => {
  const { root, reports, containers, envelope, start } = await fixture(t);
  const spec = envelope.task.Spec.ContainerSpec;
  spec.Secrets = [{ SecretID: 's', SecretName: 'token', File: { Name: 'token', Mode: 0o400, UID: '123', GID: '456' } }];
  spec.Configs = [
    { ConfigID: 'c1', File: { Name: '/etc/settings' } },
    { ConfigName: 'nested', File: { Name: 'nested' } },
  ];
  envelope.resources = [
    { kind: 'config', reference: 'malformed', data: 4 },
    resource('secret', 's', 'token', 'value'),
    resource('config', 'c1', 'settings', '{{env "MODE"}}:{{secret "token"}}:{{config "nested"}}:{{.Node.Hostname}}', 'golang'),
    resource('config', 'nested', 'nested', '{{.Service.Name}}', 'golang'),
  ];
  let directory;
  containers.create = async (value, _name, _platform, options) => {
    directory = options.swarmFileDirectory;
    const mounts = value.HostConfig.Mounts;
    assert.deepEqual(mounts.map((mount) => mount.Target), ['/run/secrets/token', '/etc/settings', '/nested']);
    assert.deepEqual(await Promise.all(mounts.map((mount) => readFile(mount.Source, 'utf8'))),
      ['value', 'prod:value:app:worker', 'app']);
    assert.deepEqual(options.swarmFileMounts[0], { source: mounts[0].Source, kind: 'secret', mode: 0o400, uid: '123', gid: '456' });
    return { Id: 'container', Warnings: [] };
  };
  assert.equal(await start(envelope), 'container', JSON.stringify(reports));
  assert.equal(reports.at(-1).state, 'running');
  await rm(directory, { recursive: true, force: true });
  assert.ok(directory.startsWith(swarmFileDirectoryPrefix(root)));
});

test('Assigned resource errors reject the task and clean temporary files', async (t) => {
  const { root, reports, containers, envelope, start } = await fixture(t);
  const prefix = swarmFileDirectoryPrefix(root).split('/').at(-1);
  const resources = [resource('secret', 's', 'token', 'value'), resource('config', 'c', 'settings', 'value')];
  const cases = [
    [{ Secrets: 'bad' }, [], /must be an array/],
    [{ Secrets: [null] }, [], /reference must be an object/],
    [{ Configs: [{ Runtime: {} }] }, [], /runtime config delivery/],
    [{ Secrets: [{}] }, [], /reference requires/],
    [{ Secrets: [{ SecretID: 's', File: 'bad' }] }],
    [{ Secrets: [{ SecretID: 's', File: { Name: '../bad' } }] }],
    [{ Secrets: [{ SecretID: 's', File: { Name: '/' } }] }, [resource('secret', 's', 'token', 'value')], /target must name an absolute file path/],
    [{ Secrets: [{ SecretID: 's', File: { Mode: 0o10000 } }] }],
    [{ Secrets: [{ SecretID: 's', File: { UID: 1 } }] }],
    [{ Configs: [{ ConfigID: 'c' }] }, [resource('config', 'c', 'settings', 'x', 'unknown')], /unsupported Swarm template driver/],
    [{ Configs: [{ ConfigID: 'c', File: { Name: 'settings' } }] },
      [resource('config', 'c', 'settings', '{{config "settings"}}', 'golang')], /cyclic Swarm resource template/],
    [{ Configs: [{ ConfigID: 'c', File: { Name: 'settings' } }] },
      [resource('config', 'c', 'settings', '{{secret "missing"}}', 'golang')], /secret target missing not found/],
  ];
  for (const [spec, assigned, expected] of cases) {
    reports.length = 0;
    const value = structuredClone(envelope);
    Object.assign(value.task.Spec.ContainerSpec, spec);
    value.resources = assigned ?? resources;
    if (!assigned) {value.resources = resources;}
    assert.equal(await start(value), undefined);
    assert.equal(reports.at(-1).state, 'rejected');
    if (expected) {assert.match(reports.at(-1).error, expected);}
  }
  let source;
  containers.create = async (value) => {
    source = value.HostConfig.Mounts[0].Source;
    throw new Error('container creation failed');
  };
  const failed = structuredClone(envelope);
  failed.task.Spec.ContainerSpec.Secrets = [{ SecretID: 's', SecretName: 'token' }];
  failed.resources = resources;
  await start(failed);
  assert.match(reports.at(-1).error, /container creation failed/);
  await assert.rejects(access(source), { code: 'ENOENT' });
  assert.equal((await readdir('/dev/shm')).some((name) => name.startsWith(prefix)), false);
});
