import assert from 'node:assert/strict';
import test from 'node:test';
import { expandSwarmContainerSpec, expandSwarmTemplate, swarmTemplateContext } from '../dist/swarm/template.js';

test('Swarm templates expand task, node, service and payload values', () => {
  const context = swarmTemplateContext(
    { ID: 'task', Name: 'worker.3', NodeID: 'node', ServiceID: 'service', Slot: 3 },
    { Name: 'worker', Labels: { stage: 'prod', ignored: 3 } },
    { Hostname: 'machine', Platform: { Architecture: 'amd64', OS: 'linux' } },
  );
  assert.equal(expandSwarmTemplate('{{.Service.Name}}.{{.Task.Slot}}@{{.Node.Hostname}}', context), 'worker.3@machine');
  assert.equal(expandSwarmTemplate('{{index .Service.Labels "stage"}} {{join "," "a" "b"}}', context), 'prod a,b');
  assert.equal(expandSwarmTemplate('{{env "A"}}/{{secret "B"}}/{{config "C"}}', context, {
    env: (name) => 'env-' + name, secret: (name) => 'secret-' + name, config: (name) => 'config-' + name,
  }), 'env-A/secret-B/config-C');
  assert.equal(expandSwarmTemplate('{{if .Node.Platform.OS}}{{.Node.Platform.OS}}{{end}}', context), 'linux');
  assert.throws(() => expandSwarmTemplate('{{.Unknown}}', context));
  assert.throws(() => expandSwarmTemplate('{{join}}', context), /join requires a separator/);
  assert.throws(() => expandSwarmTemplate('{{env "A"}}', context));
  const global = swarmTemplateContext({ NodeID: 'node', Slot: 0 }, {}, {});
  assert.equal(global.Task.Slot, 'node');
  assert.equal(global.Node.Platform.OS, '');
  assert.deepEqual(global.Service.Labels, {});
});

test('Swarm container expansion copies only supported fields', () => {
  const context = swarmTemplateContext({ Slot: 2 }, { Name: 'web' }, {});
  const input = {
    Env: ['NAME={{.Service.Name}}', 'UNCHANGED', 42], Hostname: 'host-{{.Task.Slot}}',
    Mounts: [{ Source: 'vol-{{.Task.Slot}}', Target: '/{{.Service.Name}}', VolumeOptions: {
      Labels: { app: '{{.Service.Name}}', number: 1 }, DriverConfig: { Options: { key: '{{.Task.Slot}}' } },
    } }, null],
    Image: 'unchanged:{{.Service.Name}}',
  };
  const result = expandSwarmContainerSpec(input, context);
  assert.deepEqual(result.Env, ['NAME=web', 'UNCHANGED', 42]);
  assert.equal(result.Hostname, 'host-2');
  assert.deepEqual(result.Mounts[0], {
    Source: 'vol-2', Target: '/web', VolumeOptions: { Labels: { app: 'web', number: 1 }, DriverConfig: { Options: { key: '2' } } },
  });
  assert.equal(result.Image, input.Image);
  assert.equal(input.Hostname, 'host-{{.Task.Slot}}');
  assert.deepEqual(expandSwarmContainerSpec({ Mounts: [{ VolumeOptions: { Labels: null } }] }, context),
    { Mounts: [{ VolumeOptions: { Labels: null } }] });
});
