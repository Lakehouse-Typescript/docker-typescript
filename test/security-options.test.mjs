import assert from 'node:assert/strict';
import { arch } from 'node:os';
import test from 'node:test';
import { buildSeccomp, parseSecurityOptions } from '../dist/containers/security-options.js';

const blocks = (profile, name) => profile.syscalls.some((rule) => rule.names.includes(name) && !rule.args);

test('Security options are parsed and unknown entries are rejected', () => {
  assert.deepEqual(parseSecurityOptions(undefined), { writableCgroups: false });
  assert.deepEqual(parseSecurityOptions(['no-new-privileges', 'label=disable']), { writableCgroups: false, noNewPrivileges: true });
  assert.deepEqual(parseSecurityOptions(['no-new-privileges=false', 'writable-cgroups=true', 'apparmor=custom', 'seccomp=unconfined']),
    { writableCgroups: true, noNewPrivileges: false, appArmorProfile: 'custom', seccomp: 'unconfined' });
  // Compose files written for old Docker versions separate the name and value with a colon.
  assert.deepEqual(parseSecurityOptions(['no-new-privileges:true', 'label:disable', 'apparmor:custom', 'seccomp:unconfined']),
    { writableCgroups: false, noNewPrivileges: true, appArmorProfile: 'custom', seccomp: 'unconfined' });
  assert.equal(parseSecurityOptions(['seccomp=builtin']).seccomp, undefined);
  for (const value of ['no-new-privileges', [1], ['seccomp'], ['secomp=unconfined'], ['no-new-privileges=maybe'],
    ['label=type:container_t'], ['seccomp={'], ['seccomp=[]'], ['seccomp={}'],
    ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"names":["mount"]}]}'],
    ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"action":"SCMP_ACT_ERRNO"}]}'],
    ['seccomp={"defaultAction":"SCMP_ACT_ALLOW","architectures":["SCMP_ARCH_X86_64"],"archMap":[{"architecture":"SCMP_ARCH_X86_64"}]}']]) {
    assert.throws(() => parseSecurityOptions(value), { statusCode: 400 }, JSON.stringify(value));
  }
});

test('The built-in seccomp profile blocks new namespaces and follows granted capabilities', () => {
  const confined = buildSeccomp(parseSecurityOptions([]), false, []);
  for (const name of ['mount', 'unshare', 'setns', 'clone3', 'bpf', 'io_uring_setup', 'ptrace', 'keyctl']) {
    assert.ok(blocks(confined, name), name);
  }
  const namespaceFlags = confined.syscalls.filter((rule) => rule.names.includes('clone')).map((rule) => rule.args[0].value);
  // CLONE_NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID, NEWNET and NEWNS.
  assert.deepEqual(namespaceFlags.sort((left, right) => left - right),
    [0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000]);
  assert.equal(confined.syscalls.find((rule) => rule.names.includes('clone3')).errnoRet, 38);

  const administrator = buildSeccomp(parseSecurityOptions([]), false, ['CAP_SYS_ADMIN']);
  for (const name of ['mount', 'unshare', 'bpf', 'clone', 'clone3']) {
    assert.ok(!administrator.syscalls.some((rule) => rule.names.includes(name)), name);
  }
  assert.ok(blocks(administrator, 'keyctl'));
  assert.ok(!blocks(buildSeccomp(parseSecurityOptions([]), false, ['CAP_SYS_PTRACE']), 'ptrace'));
  assert.equal(buildSeccomp(parseSecurityOptions([]), true, []), undefined);
  assert.equal(buildSeccomp(parseSecurityOptions(['seccomp=unconfined']), false, []), undefined);
});

test('Docker seccomp profiles are converted for the architecture and capabilities in use', () => {
  const goArchitecture = { x64: 'amd64', ia32: '386', ppc64: 'ppc64le' }[arch()] ?? arch();
  const profile = {
    defaultAction: 'SCMP_ACT_ERRNO', defaultErrnoRet: 1,
    archMap: [{ architecture: 'SCMP_ARCH_X86_64', subArchitectures: ['SCMP_ARCH_X86'] },
      { architecture: 'SCMP_ARCH_AARCH64', subArchitectures: ['SCMP_ARCH_ARM'] }],
    syscalls: [
      { names: ['read'], action: 'SCMP_ACT_ALLOW' },
      { name: 'write', action: 'SCMP_ACT_ALLOW' },
      { names: ['mount'], action: 'SCMP_ACT_ALLOW', includes: { caps: ['CAP_SYS_ADMIN'] } },
      { names: ['clone'], action: 'SCMP_ACT_ALLOW', excludes: { caps: ['CAP_SYS_ADMIN'] },
        args: [{ index: 0, value: 1, op: 'SCMP_CMP_EQ' }] },
      { names: ['native'], action: 'SCMP_ACT_ALLOW', includes: { arches: [goArchitecture] } },
      { names: ['foreign'], action: 'SCMP_ACT_ALLOW', includes: { arches: ['imaginary'] } },
      { names: ['old-kernel'], action: 'SCMP_ACT_ALLOW', includes: { minKernel: '2.6' } },
      { names: ['new-kernel'], action: 'SCMP_ACT_ALLOW', includes: { minKernel: '999.0' } },
    ],
  };
  const options = parseSecurityOptions(['seccomp=' + JSON.stringify(profile)]);
  const names = (capabilities) => buildSeccomp(options, false, capabilities).syscalls.flatMap((rule) => rule.names);
  assert.deepEqual(names([]), ['read', 'write', 'clone', 'native', 'old-kernel']);
  assert.deepEqual(names(['CAP_SYS_ADMIN']), ['read', 'write', 'mount', 'native', 'old-kernel']);
  const resolved = buildSeccomp(options, false, []);
  assert.equal(resolved.defaultErrnoRet, 1);
  assert.ok(!('archMap' in resolved) && resolved.syscalls.every((rule) => !('includes' in rule) && !('excludes' in rule)));
  // A custom profile still applies to a privileged container because the user asked for it.
  assert.ok(buildSeccomp(options, true, []));
});
