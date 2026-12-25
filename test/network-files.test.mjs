import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostsFile, parseResolverFile, reachableHostResolver, resolverFile } from '../dist/containers/network-files.js';

const options = { hostname: 'app', domainname: '', extraHosts: [], gateway: '172.31.0.1', endpoints: [], links: [] };

test('The hosts file lists extra hosts, all addresses of the container and its links', () => {
  const lines = (values) => hostsFile({ ...options, ...values }).split('\n').slice(6, -1);
  assert.deepEqual(lines({ domainname: 'example.test', extraHosts: ['one:192.0.2.1', 'gw:host-gateway', 'six:::7'],
    endpoints: [{ addresses: ['10.0.0.2', 'fd00::2'], aliases: [] }, { addresses: ['10.1.0.2'], aliases: ['web'] }],
    links: [{ aliases: ['db', 'postgres'], ipv4: '10.0.0.3', ipv6: '' }] }), [
    '192.0.2.1\tone', '172.31.0.1\tgw', '::7\tsix', '10.0.0.2\tapp.example.test app', 'fd00::2\tapp.example.test app',
    '10.1.0.2\tapp.example.test app web', '10.0.0.3\tdb postgres']);
  assert.deepEqual(lines({ hostname: 'a.b.c', endpoints: [{ addresses: ['10.0.0.2'], aliases: [] }] }), ['10.0.0.2\ta.b.c a']);
  assert.equal(hostsFile({ ...options, base: '127.0.0.1 localhost\n\n', extraHosts: ['one:192.0.2.1'] }),
    '127.0.0.1 localhost\n192.0.2.1\tone\n');
  for (const entry of ['no-address', ':192.0.2.1', 'bad host:192.0.2.1', 'one:not-an-address']) {
    assert.throws(() => hostsFile({ ...options, extraHosts: [entry] }), { statusCode: 400 }, entry);
  }
});

test('Containers use the servers behind systemd-resolved and never a loopback address of the host', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-resolver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = async (name, contents) => {await writeFile(join(root, name), contents); return join(root, name);};
  const stub = await file('stub', '# comment\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch corp.test\n');
  const real = await file('real', 'nameserver 192.0.2.53\nnameserver 2001:db8::53\nnameserver 192.0.2.53\nsearch corp.test lab.test ; x\n');
  assert.deepEqual(await reachableHostResolver([stub, real]),
    { nameservers: ['192.0.2.53', '2001:db8::53'], search: ['corp.test', 'lab.test'], options: [] });
  assert.deepEqual(await reachableHostResolver([real, stub]).then(({ nameservers }) => nameservers), ['192.0.2.53', '2001:db8::53']);
  assert.deepEqual(await reachableHostResolver([stub, join(root, 'missing')]),
    { nameservers: ['1.1.1.1'], search: ['corp.test'], options: ['edns0', 'trust-ad'] });
  assert.equal(resolverFile(parseResolverFile('domain corp.test\nnameserver 192.0.2.53\nnameserver bad\noptions ndots:2')),
    'nameserver 192.0.2.53\nsearch corp.test\noptions ndots:2\n');
});
