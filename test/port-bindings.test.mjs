import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { normalizePortBindings } from '../dist/containers/port-bindings.js';

const publish = (ports, more = {}, config = {}) => normalizePortBindings(config, { PortBindings: ports, ...more });

async function occupy(t, host, port = 0) {
  const server = createServer();
  server.listen({ host, port, ipv6Only: true });
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('Ports without an address are published for IPv4 and IPv6 by a rootless daemon', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const both = (port) => [{ HostIp: '0.0.0.0', HostPort: port }, { HostIp: '::', HostPort: port }];
  const ports = await publish({ '80/tcp': [{ HostPort: '18931' }, { HostIp: '127.0.0.1', HostPort: '18932' }], '81/udp': null });
  assert.deepEqual(ports, { '80/tcp': [...both('18931'), { HostIp: '127.0.0.1', HostPort: '18932' }], '81/udp': [] });
  const chosen = await publish({ '80/tcp': [{}] }, { PublishAllPorts: true }, { ExposedPorts: { '80/tcp': {}, '53/udp': {} } });
  assert.deepEqual(Object.keys(chosen).sort(), ['53/udp', '80/tcp']);
  for (const bindings of Object.values(chosen)) {
    assert.ok(Number(bindings[0].HostPort) > 0);
    assert.deepEqual(bindings, both(bindings[0].HostPort));
  }
});

test('Port ranges give each container port the first free host port', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const base = await occupy(t, '127.0.0.1');
  const range = (first, last) => [{ HostIp: '127.0.0.1', HostPort: first + '-' + last }];
  const ports = await publish({ '80/tcp': range(base, base + 20), '81/tcp': range(base, base + 20), '80/udp': range(base, base + 20) });
  const [first, second] = ['80/tcp', '81/tcp'].map((port) => Number(ports[port][0].HostPort));
  assert.ok(first > base && first < second && second <= base + 20);
  assert.ok(Number(ports['80/udp'][0].HostPort) >= base);
  // A single port is checked when the container starts.
  assert.equal((await publish({ '80/tcp': range(base, base) }))['80/tcp'][0].HostPort, String(base));
  const next = await occupy(t, '127.0.0.1', base + 1).catch(() => base + 1);
  assert.equal(next, base + 1);
  await assert.rejects(publish({ '80/tcp': range(base, base + 1) }), { statusCode: 500, message: /all ports are allocated in the range/ });
  // A port that is only free on one kind of address is no use.
  const v4 = await occupy(t, '0.0.0.0');
  const either = await publish({ '80/tcp': [{ HostPort: v4 + '-' + (v4 + 20) }] });
  assert.ok(Number(either['80/tcp'][0].HostPort) > v4);
});

test('Invalid ports and addresses are refused', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  for (const [port, binding] of [['80/tcp', { HostPort: '9-8' }], ['80/tcp', { HostPort: '0-8' }], ['80/tcp', { HostPort: '65536' }],
    ['80/tcp', { HostPort: '65535-65536' }], ['80/tcp', { HostPort: 'http' }], ['80/icmp', {}], ['80/tcp', { HostIp: 'localhost' }], ['80/sctp', {}]]) {
    await assert.rejects(publish({ [port]: [binding] }), { statusCode: 400 }, JSON.stringify(binding));
  }
});
