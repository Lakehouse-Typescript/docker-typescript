import { arch, release } from 'node:os';
import { ImageEngineError } from '../images/errors.js';
import { type JsonObject } from './types.js';

export type SecurityOptions = Readonly<{
  noNewPrivileges?: boolean;
  writableCgroups: boolean;
  appArmorProfile?: string;
  /** `unconfined`, or a decoded Docker or OCI seccomp profile. Undefined selects the built-in profile. */
  seccomp?: 'unconfined' | JsonObject;
}>;

type SeccompRule = Readonly<Record<string, unknown>>;

const CLONE_NAMESPACE_FLAGS = 0x7e02_0000;
const EPERM = 1;
const ENOSYS = 38;

/** System calls that stay blocked for every confined container. */
const BLOCKED_SYSCALLS = [
  'add_key', 'create_module', 'get_kernel_syms', 'io_uring_enter', 'io_uring_register', 'io_uring_setup',
  'kexec_file_load', 'kexec_load', 'keyctl', 'name_to_handle_at', 'nfsservctl', 'pivot_root', 'query_module',
  'request_key', 'swapoff', 'swapon', 'sysfs', '_sysctl', 'userfaultfd', 'uselib', 'ustat', 'vm86', 'vm86old',
] as const;

/** System calls that become available with any one of the listed capabilities. */
const CAPABILITY_SYSCALLS: readonly (readonly [capabilities: readonly string[], names: readonly string[]])[] = [
  [['CAP_SYS_ADMIN'], [
    'fanotify_init', 'fsconfig', 'fsmount', 'fsopen', 'fspick', 'lookup_dcookie', 'mount', 'mount_setattr',
    'move_mount', 'open_tree', 'quotactl', 'quotactl_fd', 'setdomainname', 'sethostname', 'setns', 'umount',
    'umount2', 'unshare',
  ]],
  [['CAP_SYS_ADMIN', 'CAP_BPF'], ['bpf']],
  [['CAP_SYS_ADMIN', 'CAP_PERFMON'], ['perf_event_open']],
  [['CAP_SYS_ADMIN', 'CAP_SYSLOG'], ['syslog']],
  [['CAP_DAC_READ_SEARCH'], ['open_by_handle_at']],
  [['CAP_SYS_BOOT'], ['reboot']],
  [['CAP_SYS_MODULE'], ['delete_module', 'finit_module', 'init_module']],
  [['CAP_SYS_PACCT'], ['acct']],
  [['CAP_SYS_PTRACE'], ['kcmp', 'pidfd_getfd', 'process_madvise', 'process_vm_readv', 'process_vm_writev', 'ptrace']],
  [['CAP_SYS_RAWIO'], ['ioperm', 'iopl']],
  [['CAP_SYS_TIME'], ['clock_adjtime', 'clock_settime', 'clock_settime64', 'settimeofday', 'stime']],
];

const GO_ARCHITECTURES: Readonly<Record<string, string>> = { x64: 'amd64', ia32: '386', ppc64: 'ppc64le' };
const SECCOMP_ARCHITECTURES: Readonly<Record<string, string>> = {
  amd64: 'SCMP_ARCH_X86_64', 386: 'SCMP_ARCH_X86', arm: 'SCMP_ARCH_ARM', arm64: 'SCMP_ARCH_AARCH64',
  loong64: 'SCMP_ARCH_LOONGARCH64', ppc64le: 'SCMP_ARCH_PPC64LE', riscv64: 'SCMP_ARCH_RISCV64', s390x: 'SCMP_ARCH_S390X',
};

/** Parses `HostConfig.SecurityOpt`. Unknown entries are errors so a misspelled option cannot be silently dropped. */
export function parseSecurityOptions(value: unknown): SecurityOptions {
  if (value === undefined || value === null) {return { writableCgroups: false };}
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    throw new ImageEngineError(400, 'HostConfig.SecurityOpt must be an array of strings');
  }
  let noNewPrivileges: boolean | undefined;
  let writableCgroups = false;
  let appArmorProfile: string | undefined;
  let seccomp: SecurityOptions['seccomp'];
  for (const option of value) {
    if (option === 'no-new-privileges') {noNewPrivileges = true; continue;}
    if (option === 'disable') {continue;}
    // Older clients separate the key and the value with a colon.
    const separator = option.includes('=') ? option.indexOf('=') : option.indexOf(':');
    const key = separator < 0 ? option : option.slice(0, separator);
    const setting = separator < 0 ? '' : option.slice(separator + 1);
    if (separator < 0) {throw invalidOption(option);}
    switch (key) {
      case 'no-new-privileges': noNewPrivileges = booleanSetting(option, setting); break;
      case 'writable-cgroups': writableCgroups = booleanSetting(option, setting); break;
      case 'apparmor':
        if (setting.includes('\0')) {throw invalidOption(option);}
        appArmorProfile = setting;
        break;
      case 'seccomp':
        seccomp = setting === '' || setting === 'builtin' ? undefined
          : setting === 'unconfined' ? 'unconfined' : decodeSeccompProfile(setting);
        break;
      case 'label':
        // The engine does not apply SELinux labels, so only a request to disable them can be honored.
        if (setting !== 'disable') {
          throw new ImageEngineError(400, 'SELinux labels are not supported: ' + option);
        }
        break;
      default: throw invalidOption(option);
    }
  }
  return {
    writableCgroups,
    ...(noNewPrivileges !== undefined ? { noNewPrivileges } : {}),
    ...(appArmorProfile !== undefined ? { appArmorProfile } : {}),
    ...(seccomp !== undefined ? { seccomp } : {}),
  };
}

/** Builds the OCI `linux.seccomp` object, or undefined when the container runs without a filter. */
export function buildSeccomp(options: SecurityOptions, privileged: boolean, capabilities: readonly string[]): JsonObject | undefined {
  if (options.seccomp === 'unconfined') {return undefined;}
  if (options.seccomp) {return resolveSeccompProfile(options.seccomp, capabilities);}
  return privileged ? undefined : defaultSeccompProfile(capabilities);
}

function defaultSeccompProfile(capabilities: readonly string[]): JsonObject {
  const granted = new Set(capabilities);
  const blocked: string[] = [...BLOCKED_SYSCALLS];
  for (const [required, names] of CAPABILITY_SYSCALLS) {
    if (!required.some((capability) => granted.has(capability))) {blocked.push(...names);}
  }
  const syscalls: SeccompRule[] = [{ names: blocked.sort(), action: 'SCMP_ACT_ERRNO', errnoRet: EPERM }];
  if (!granted.has('CAP_SYS_ADMIN')) {
    // clone takes its flags in the second argument on s390x. A filter cannot inspect clone3 flags, so
    // clone3 reports ENOSYS and libc falls back to clone.
    const index = arch() === 's390x' ? 1 : 0;
    for (let flag = 1; flag <= CLONE_NAMESPACE_FLAGS; flag *= 2) {
      if ((CLONE_NAMESPACE_FLAGS & flag) === 0) {continue;}
      syscalls.push({ names: ['clone'], action: 'SCMP_ACT_ERRNO', errnoRet: EPERM,
        args: [{ index, value: flag, valueTwo: flag, op: 'SCMP_CMP_MASKED_EQ' }] });
    }
    syscalls.push({ names: ['clone3'], action: 'SCMP_ACT_ERRNO', errnoRet: ENOSYS });
  }
  return { defaultAction: 'SCMP_ACT_ALLOW', syscalls };
}

function decodeSeccompProfile(value: string): JsonObject {
  let profile: unknown;
  try {profile = JSON.parse(value) as unknown;}
  catch (error) {throw new ImageEngineError(400, 'Decoding seccomp profile failed: the profile is not valid JSON', { cause: error });}
  if (!isObject(profile)) {throw new ImageEngineError(400, 'Decoding seccomp profile failed: the profile must be a JSON object');}
  resolveSeccompProfile(profile, []);
  return profile;
}

function resolveSeccompProfile(profile: JsonObject, capabilities: readonly string[]): JsonObject {
  if (!isAction(profile.defaultAction)) {throw invalidProfile('defaultAction must be a SCMP_ACT_ value');}
  const architectures = stringList(profile.architectures, 'architectures');
  const archMap = objectList(profile.archMap, 'archMap');
  if (architectures.length > 0 && archMap.length > 0) {
    throw invalidProfile('use either architectures or archMap');
  }
  const architecture = GO_ARCHITECTURES[arch()] ?? arch();
  const native = archMap.find((entry) => entry.architecture === SECCOMP_ARCHITECTURES[architecture]);
  const resolvedArchitectures = native
    ? [String(native.architecture), ...stringList(native.subArchitectures, 'subArchitectures')]
    : architectures;
  const granted = new Set(capabilities);
  const syscalls: SeccompRule[] = [];
  for (const rule of objectList(profile.syscalls, 'syscalls')) {
    const names = stringList(rule.names, 'names');
    if (rule.name !== undefined && rule.name !== '') {
      if (typeof rule.name !== 'string' || names.length > 0) {throw invalidProfile('use either name or names in a syscall rule');}
      names.push(rule.name);
    }
    if (names.length === 0) {throw invalidProfile('syscall rules require names');}
    if (!isAction(rule.action)) {throw invalidProfile('syscall rules require a SCMP_ACT_ action');}
    const args = objectList(rule.args, 'args');
    const includes = ruleConditions(rule.includes);
    const excludes = ruleConditions(rule.excludes);
    if (excludes.arches.includes(architecture) || excludes.caps.some((capability) => granted.has(capability))
      || (excludes.minKernel && kernelAtLeast(excludes.minKernel))) {continue;}
    if ((includes.arches.length > 0 && !includes.arches.includes(architecture))
      || !includes.caps.every((capability) => granted.has(capability))
      || (includes.minKernel && !kernelAtLeast(includes.minKernel))) {continue;}
    syscalls.push({
      names,
      action: rule.action,
      ...(typeof rule.errnoRet === 'number' ? { errnoRet: rule.errnoRet } : {}),
      ...(args.length > 0 ? { args } : {}),
    });
  }
  return {
    defaultAction: profile.defaultAction,
    ...(typeof profile.defaultErrnoRet === 'number' ? { defaultErrnoRet: profile.defaultErrnoRet } : {}),
    ...(resolvedArchitectures.length > 0 ? { architectures: resolvedArchitectures } : {}),
    ...(Array.isArray(profile.flags) ? { flags: stringList(profile.flags, 'flags') } : {}),
    ...(typeof profile.listenerPath === 'string' && profile.listenerPath ? { listenerPath: profile.listenerPath } : {}),
    ...(typeof profile.listenerMetadata === 'string' && profile.listenerMetadata ? { listenerMetadata: profile.listenerMetadata } : {}),
    syscalls,
  };
}

function ruleConditions(value: unknown): Readonly<{ arches: readonly string[]; caps: readonly string[]; minKernel: string }> {
  if (value === undefined || value === null) {return { arches: [], caps: [], minKernel: '' };}
  if (!isObject(value)) {throw invalidProfile('includes and excludes must be objects');}
  const minKernel = value.minKernel ?? '';
  if (typeof minKernel !== 'string' || (minKernel && !/^\d+\.\d+$/.test(minKernel))) {
    throw invalidProfile('minKernel must use major.minor');
  }
  return { arches: stringList(value.arches, 'arches'), caps: stringList(value.caps, 'caps'), minKernel };
}

function kernelAtLeast(minimum: string): boolean {
  const [major = 0, minor = 0] = release().split('.').map((part) => Number.parseInt(part, 10));
  const [requiredMajor = 0, requiredMinor = 0] = minimum.split('.').map(Number);
  return major > requiredMajor || (major === requiredMajor && minor >= requiredMinor);
}

function stringList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    throw invalidProfile(name + ' must be an array of strings');
  }
  return [...value];
}

function objectList(value: unknown, name: string): readonly JsonObject[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || !value.every(isObject)) {throw invalidProfile(name + ' must be an array of objects');}
  return value;
}

function booleanSetting(option: string, value: string): boolean {
  if (/^(?:1|t|true)$/i.test(value)) {return true;}
  if (/^(?:0|f|false)$/i.test(value)) {return false;}
  throw invalidOption(option);
}

function isAction(value: unknown): value is string {
  return typeof value === 'string' && /^SCMP_ACT_[A-Z_]+$/.test(value);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidOption(option: string): ImageEngineError {
  return new ImageEngineError(400, 'invalid --security-opt: ' + JSON.stringify(option));
}

function invalidProfile(detail: string): ImageEngineError {
  return new ImageEngineError(400, 'Decoding seccomp profile failed: ' + detail);
}
