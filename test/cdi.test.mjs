import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discoverCdiDevices, resolveCdiDeviceRequests } from '../dist/containers/cdi.js';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-cdi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function spec(edits = {}, deviceEdits = {}) {
  return {
    cdiVersion: '1.2.0', kind: 'example.com/gpu',
    devices: [{ name: 'one', containerEdits: deviceEdits }, { name: 'two' }],
    containerEdits: edits,
  };
}

function request(...ids) {
  return [{ Driver: 'cdi', DeviceIDs: ids }];
}

test('CDI discovery and selection combine shared and device edits once', async (t) => {
  const root = await directory(t);
  const edits = {
    env: ['SHARED=yes'], additionalGids: [0, 42, 42],
    mounts: [{ hostPath: '/host/lib', containerPath: '/lib/example', options: ['ro', 'bind'] }],
    hooks: [{ hookName: 'createRuntime', path: '/usr/bin/example', args: ['example'], env: ['A=b'], timeout: 5 }],
    deviceCgroupRules: [{ type: 'c', major: 1, minor: -1, permissions: 'mr' }],
    netDevices: [{ hostInterfaceName: 'eth10', name: 'eth11' }],
    intelRdt: { closID: 'work', schemata: ['L3:0=ff'], enableMonitoring: true },
  };
  const deviceEdits = {
    env: ['DEVICE=one'],
    deviceNodes: [{ path: '/dev/example', type: 'char', major: 1, minor: 3, fileMode: '0660', uid: 1000, gid: 42, permissions: 'rw' }],
  };
  await writeFile(join(root, 'gpu.json'), JSON.stringify(spec(edits, deviceEdits)));
  await writeFile(join(root, 'ignored.txt'), 'ignored');
  await mkdir(join(root, 'nested.yaml'));
  assert.deepEqual(await discoverCdiDevices([join(root, 'missing'), root]), [
    { Source: 'cdi', ID: 'example.com/gpu=one' }, { Source: 'cdi', ID: 'example.com/gpu=two' },
  ]);
  const result = await resolveCdiDeviceRequests(request('example.com/gpu=one', 'example.com/gpu=*'), [root]);
  assert.deepEqual(result.env, ['SHARED=yes', 'DEVICE=one']);
  assert.deepEqual(result.devices, [{ path: '/dev/example', type: 'c', major: 1, minor: 3, fileMode: 0o660, uid: 1000, gid: 42, permissions: 'rw' }]);
  assert.deepEqual(result.permissions, [{ allow: true, type: 'c', major: 1, access: 'mr' }]);
  assert.deepEqual(result.mounts, [{ destination: '/lib/example', type: 'bind', source: '/host/lib', options: ['ro', 'bind'] }]);
  assert.deepEqual(result.hooks.createRuntime, [{ path: '/usr/bin/example', args: ['example'], env: ['A=b'], timeout: 5 }]);
  assert.deepEqual(result.additionalGids, [42]);
  assert.deepEqual(result.netDevices, [{ hostInterfaceName: 'eth10', name: 'eth11' }]);
  assert.deepEqual(result.intelRdt, edits.intelRdt);
  assert.deepEqual(await resolveCdiDeviceRequests(null, [root]), await resolveCdiDeviceRequests([], [root]));
});

test('CDI rejects malformed requests and unavailable devices', async (t) => {
  const root = await directory(t);
  await writeFile(join(root, 'gpu.yaml'), 'cdiVersion: 0.7.0\nkind: example.com/gpu\ndevices:\n  - name: one\n');
  for (const [value, status] of [
    [{}, 400], [[null], 400], [[{}], 501], [[{ Driver: 'other' }], 501],
    [[{ Driver: 'cdi' }], 400], [[{ Driver: 'cdi', DeviceIDs: ['x'], Options: { x: 'y' } }], 400],
    [request('invalid'), 400], [request('bad=one'), 400], [request('example.com/gpu='), 400],
    [request('example.com/gpu=missing'), 400], [request('example.com/gpu=../bad'), 400],
  ]) {
    await assert.rejects(resolveCdiDeviceRequests(value, [root]), { statusCode: status });
  }
  await assert.rejects(discoverCdiDevices(['relative']), { statusCode: 500 });
  await assert.rejects(discoverCdiDevices([root + '/../other']), { statusCode: 500 });
  const loop = join(root, 'loop');
  await symlink('loop', loop);
  await assert.rejects(discoverCdiDevices([loop]), { statusCode: 500 });
  assert.deepEqual(await discoverCdiDevices([join(root, 'gpu.yaml')]), []);
});

test('CDI validates specifications, versions and edits', async (t) => {
  const root = await directory(t);
  const path = join(root, 'spec.json');
  const invalid = [
    null, {}, { ...spec(), cdiVersion: 'latest' }, { ...spec(), kind: 'bad kind' },
    { ...spec(), cdiVersion: '0.5.0', kind: 'example.com/gpu.name' },
    { ...spec(), annotations: { key: 1 } }, { ...spec(), cdiVersion: '0.5.0', annotations: { key: 'value' } },
    { ...spec(), devices: [] }, { ...spec(), devices: [{ name: 'bad/name' }] },
    { ...spec(), devices: [{ name: 'one' }, { name: 'one' }] }, { ...spec(), unknown: true },
    { ...spec(), devices: [{ name: 'one', annotations: { x: 3 } }] },
    spec({ unknown: true }), spec({ mounts: [null] }), spec({ additionalGids: [-1] }),
    spec({ deviceCgroupRules: [{ type: 'x', major: 1, minor: 2 }] }),
    spec({ hooks: [{ hookName: 'invalid', path: '/bin/test' }] }),
    spec({ mounts: [{ hostPath: 'relative', containerPath: '/dest' }] }),
    { ...spec({ netDevices: [{ hostInterfaceName: 'eth0', name: 'eth1' }] }), cdiVersion: '0.7.0' },
  ];
  for (const value of invalid) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(discoverCdiDevices([root]), { statusCode: 500 });
  }
  await writeFile(path, JSON.stringify(spec()));
  await writeFile(join(root, 'duplicate.json'), JSON.stringify(spec()));
  await assert.rejects(discoverCdiDevices([root]), /duplicate CDI device ID/);
});

test('CDI edit fields enforce their specification versions and value types', async (t) => {
  const root = await directory(t);
  const path = join(root, 'spec.json');
  const rule = { type: 'c', major: 1, minor: 3, permissions: 'rw' };
  const hostDevice = { path: '/dev/example', hostPath: '/dev/null' };
  const invalid = [
    [{ cdiVersion: '0.5.0', annotations: { owner: 'test' } }, /annotations requires CDI version 0.6.0/],
    [{ cdiVersion: '0.5.0', devices: [{ name: 'one', annotations: { owner: 'test' } }] }, /device annotations requires CDI version 0.6.0/],
    [{ cdiVersion: '0.4.0', containerEdits: { deviceNodes: [hostDevice] } }, /deviceNodes.hostPath requires CDI version 0.5.0/],
    [{ cdiVersion: '1.0.0', containerEdits: { netDevices: [{ hostInterfaceName: 'eth0', name: 'eth1' }] } }, /netDevices requires CDI version 1.1.0/],
    [{ cdiVersion: '1.1.0', containerEdits: { deviceCgroupRules: [rule] } }, /deviceCgroupRules requires CDI version 1.2.0/],
    [{ cdiVersion: '0.6.0', containerEdits: { additionalGids: [42] } }, /additionalGids requires CDI version 0.7.0/],
    [{ cdiVersion: '0.6.0', containerEdits: { intelRdt: {} } }, /intelRdt requires CDI version 0.7.0/],
    [{ containerEdits: { hooks: [{ hookName: 'prestart', path: '/bin/true', args: [1] }] } }, /hooks.args must be an array of strings/],
    [{ containerEdits: { hooks: [{ hookName: 'prestart', path: '/bin/true', env: ['INVALID'] }] } }, /invalid environment variable/],
    [{ containerEdits: { hooks: [{ hookName: 'prestart', path: '/bin/true', timeout: 0 }] } }, /timeout must be a positive integer/],
    [{ containerEdits: { intelRdt: { closID: 1 } } }, /intelRdt.closID must be a string/],
    [{ containerEdits: { intelRdt: { enableMonitoring: 'yes' } } }, /intelRdt.enableMonitoring must be a boolean/],
    [{ containerEdits: { deviceCgroupRules: [{ type: 'c', major: 0, minor: 1 }] } }, /require valid major and minor numbers/],
  ];
  for (const [changes, error] of invalid) {
    const value = { ...spec(), ...changes,
      devices: changes.devices ?? spec().devices,
      containerEdits: changes.containerEdits ?? spec().containerEdits };
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(discoverCdiDevices([root]), error, JSON.stringify(changes));
  }
});

test('CDI validates device nodes and environment during selection', async (t) => {
  const root = await directory(t);
  const path = join(root, 'spec.json');
  const invalidEdits = [
    { env: ['INVALID'] }, { env: [1] },
    { deviceNodes: [{ path: 'relative', type: 'c', major: 1, minor: 3 }] },
    { deviceNodes: [{ path: '/dev/../bad', type: 'c', major: 1, minor: 3 }] },
    { deviceNodes: [{ path: '/dev/a', hostPath: 'relative' }] },
    { deviceNodes: [{ path: '/dev/a', type: 'invalid' }] },
    { deviceNodes: [{ path: '/dev/a', type: 'c', major: -1, minor: 3 }] },
    { deviceNodes: [{ path: '/dev/a', type: 'c', major: 1, minor: 3, uid: 2 ** 32 }] },
    { deviceNodes: [{ path: '/dev/a', type: 'c', major: 1, minor: 3, fileMode: '999' }] },
    { deviceNodes: [{ path: '/dev/a', type: 'c', major: 1, minor: 3, permissions: 'rr' }] },
    { deviceNodes: [{ path: '/dev/a', hostPath: join(root, 'missing') }] },
    { deviceNodes: [{ path: '/dev/a', hostPath: path }] },
    { deviceNodes: [{ path: '/dev/a', hostPath: path, type: 'c' }] },
    { deviceNodes: [{ path: '/dev/a', hostPath: path, type: 'b' }] },
    { deviceCgroupRules: [{ type: 'c', major: 1, minor: -2 }] },
    { mounts: [{ hostPath: '/host', containerPath: '/dest', options: [1] }] },
  ];
  for (const edits of invalidEdits) {
    await writeFile(path, JSON.stringify(spec({}, edits)));
    await assert.rejects(resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]), { statusCode: 500 }, JSON.stringify(edits));
  }
  await writeFile(path, JSON.stringify(spec({ additionalGids: [2 ** 32] })));
  await assert.rejects(resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]), /additionalGids entries must be unsigned 32-bit integers/);
  if (process.platform === 'linux') {
    await writeFile(path, JSON.stringify(spec({}, { deviceNodes: [{ path: '/dev/null' }] })));
    const { devices } = await resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]);
    assert.equal(devices[0].type, 'c');
    assert.equal(devices[0].major, 1);
    assert.equal(devices[0].minor, 3);
  }
  await writeFile(path, JSON.stringify(spec({}, { deviceNodes: [
    { path: '/dev/fifo', type: 'p', permissions: 'none' },
    { path: '/dev/user', type: 'u', major: 1, minor: 5, permissions: 'm' },
  ] })));
  const explicit = await resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]);
  assert.deepEqual(explicit.devices, [
    { path: '/dev/fifo', type: 'p', permissions: 'none' },
    { path: '/dev/user', type: 'u', major: 1, minor: 5, permissions: 'm' },
  ]);
});

test('CDI reports unreadable and oversized specifications and validates boundary values', async (t) => {
  const root = await directory(t);
  const nonDirectory = join(root, 'not-a-directory');
  await writeFile(nonDirectory, 'file');
  assert.deepEqual(await discoverCdiDevices([nonDirectory]), []);

  const oversized = join(root, 'oversized.json');
  await writeFile(oversized, Buffer.alloc(16 * 1024 * 1024 + 1));
  await assert.rejects(discoverCdiDevices([root]), /exceeds 16 MiB/);
  await rm(oversized);

  const path = join(root, 'spec.json');
  for (const value of [
    { ...spec(), devices: [null] },
    { ...spec(), kind: 'a'.repeat(254) + '/gpu' },
    { ...spec(), cdiVersion: '0.6.0-preview.1', annotations: { owner: 'test' } },
    spec({ additionalGids: ['42'] }),
    spec({ intelRdt: 'invalid' }),
    spec({ mounts: [{ hostPath: '', containerPath: '/example' }] }),
    spec({ mounts: [{ hostPath: '/host/example', containerPath: 'relative' }] }),
  ]) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(discoverCdiDevices([root]), { statusCode: 500 });
  }

  await writeFile(path, JSON.stringify(spec({}, {
    deviceNodes: [{ path: '/dev/example', type: 'c', major: 1, minor: 3, fileMode: 0o640 }],
  })));
  const result = await resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]);
  assert.equal(result.devices[0].fileMode, 0o640);

  await writeFile(path, JSON.stringify(spec({
    deviceNodes: [{ path: '/dev/null', type: 'c', major: 1 }],
    deviceCgroupRules: [{ type: 'b', major: 8, minor: 0 }],
    hooks: [{ hookName: 'poststop', path: '/usr/bin/poststop' }],
  })));
  const defaults = await resolveCdiDeviceRequests(request('example.com/gpu=one'), [root]);
  assert.equal(defaults.devices[0].minor, 3);
  assert.deepEqual(defaults.permissions, [{ allow: true, type: 'b', major: 8, minor: 0, access: 'mrw' }]);
  assert.deepEqual(defaults.hooks.poststop, [{ path: '/usr/bin/poststop', args: [], env: [] }]);
});
