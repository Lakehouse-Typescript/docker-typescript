import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ImageEngineError } from '../images/errors.js';

const MAX_CDI_SPEC_BYTES = 16 * 1024 * 1024;
const CDI_KIND_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
const CDI_DEVICE_PATTERN = CDI_KIND_NAME_PATTERN;
const CDI_HOOK_NAMES = new Set(['prestart', 'createRuntime', 'createContainer', 'startContainer', 'poststart', 'poststop']);
const CDI_EDIT_FIELDS = ['env', 'deviceNodes', 'deviceCgroupRules', 'mounts', 'hooks', 'additionalGids', 'netDevices', 'intelRdt'] as const;
const CDI_DEVICE_NODE_FIELDS = ['path', 'hostPath', 'type', 'major', 'minor', 'fileMode', 'permissions', 'uid', 'gid'] as const;
const CDI_DEVICE_RULE_FIELDS = ['type', 'major', 'minor', 'permissions'] as const;
const CDI_MOUNT_FIELDS = ['hostPath', 'containerPath', 'type', 'options'] as const;
const CDI_HOOK_FIELDS = ['hookName', 'path', 'args', 'env', 'timeout'] as const;

export type CdiDeviceInfo = Readonly<{ Source: 'cdi'; ID: string }>;
export type CdiDeviceConfiguration = Readonly<{
  env: readonly string[];
  devices: readonly Readonly<Record<string, unknown>>[];
  permissions: readonly Readonly<Record<string, unknown>>[];
  mounts: readonly Readonly<Record<string, unknown>>[];
  hooks: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  additionalGids: readonly number[];
  netDevices: readonly Readonly<Record<string, unknown>>[];
  intelRdt?: Readonly<Record<string, unknown>>;
}>;

type CdiDevice = Readonly<{ name: string; edits: Readonly<Record<string, unknown>> }>;
type CdiSpec = Readonly<{
  path: string;
  kind: string;
  edits: Readonly<Record<string, unknown>>;
  devices: readonly CdiDevice[];
}>;
export async function discoverCdiDevices(specDirs: readonly string[]): Promise<readonly CdiDeviceInfo[]> {
  const specs = await loadCdiSpecs(specDirs);
  return specs.flatMap((spec) => spec.devices.map((device) => ({ Source: 'cdi' as const, ID: spec.kind + '=' + device.name })))
    .sort((left, right) => left.ID.localeCompare(right.ID));
}

export async function resolveCdiDeviceRequests(
  value: unknown,
  specDirs: readonly string[],
): Promise<CdiDeviceConfiguration> {
  if (value === undefined || value === null) {return emptyCdiDeviceConfiguration();}
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'HostConfig.DeviceRequests must be an array');}
  if (value.length === 0) {return emptyCdiDeviceConfiguration();}

  const specs = await loadCdiSpecs(specDirs);
  const specsByKind = new Map<string, CdiSpec[]>();
  for (const spec of specs) {specsByKind.set(spec.kind, [...(specsByKind.get(spec.kind) ?? []), spec]);}
  const selections = new Map<CdiSpec, CdiDevice[]>();
  const selectedIds = new Set<string>();

  for (const [index, requestValue] of value.entries()) {
    if (!isRecord(requestValue)) {throw new ImageEngineError(400, 'HostConfig.DeviceRequests[' + index + '] must be an object');}
    const driver = requestValue.Driver;
    if (driver !== 'cdi') {
      const name = typeof driver === 'string' && driver ? driver : 'default';
      throw new ImageEngineError(501, 'Device driver is not available: ' + name);
    }
    const rawIds = requestValue.DeviceIDs;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || !rawIds.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new ImageEngineError(400, 'CDI DeviceRequests require one or more fully qualified DeviceIDs');
    }
    const options = requestValue.Options;
    if (options !== undefined && (!isRecord(options) || Object.keys(options).length > 0)) {
      throw new ImageEngineError(400, 'CDI DeviceRequests do not accept driver options');
    }
    for (const rawId of rawIds as string[]) {
      const separator = rawId.indexOf('=');
      if (separator <= 0 || separator === rawId.length - 1) {
        throw new ImageEngineError(400, 'Invalid CDI device ID: ' + rawId);
      }
      const kind = rawId.slice(0, separator);
      const deviceName = rawId.slice(separator + 1);
      if (!isValidCdiKind(kind, true) || (deviceName !== '*' && !CDI_DEVICE_PATTERN.test(deviceName))) {
        throw new ImageEngineError(400, 'Invalid CDI device ID: ' + rawId);
      }
      const kindSpecs = specsByKind.get(kind) ?? [];
      const matches = kindSpecs.flatMap((spec) => spec.devices
        .filter((device) => deviceName === '*' || device.name === deviceName)
        .map((device) => ({ spec, device })));
      if (matches.length === 0) {throw new ImageEngineError(400, 'CDI device is not available: ' + rawId);}
      for (const match of matches) {
        const id = match.spec.kind + '=' + match.device.name;
        if (selectedIds.has(id)) {continue;}
        selectedIds.add(id);
        selections.set(match.spec, [...(selections.get(match.spec) ?? []), match.device]);
      }
    }
  }

  const result = emptyCdiDeviceConfigurationMutable();
  for (const [spec, devices] of selections) {
    await appendCdiEdits(result, spec.edits);
    for (const device of devices) {await appendCdiEdits(result, device.edits);}
  }
  return {
    env: result.env,
    devices: result.devices,
    permissions: result.permissions,
    mounts: result.mounts,
    hooks: result.hooks,
    additionalGids: result.additionalGids,
    netDevices: result.netDevices,
    ...(result.intelRdt ? { intelRdt: result.intelRdt } : {}),
  };
}

async function loadCdiSpecs(specDirs: readonly string[]): Promise<CdiSpec[]> {
  const specs: CdiSpec[] = [];
  const identifiers = new Set<string>();
  for (const specDir of specDirs) {
    if (!isAbsolute(specDir) || specDir.includes('\0') || specDir.split('/').includes('..')) {
      throw new ImageEngineError(500, 'CDI specification directory must be a safe absolute path: ' + specDir);
    }
    const entries = await readdir(specDir, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) {return [];}
      throw new ImageEngineError(500, 'Could not read CDI specification directory: ' + specDir, { cause: error });
    });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !/\.(?:json|yaml|yml)$/i.test(entry.name)) {continue;}
      const path = join(specDir, entry.name);
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_CDI_SPEC_BYTES) {
          throw new Error(info.size > MAX_CDI_SPEC_BYTES ? 'specification exceeds 16 MiB' : 'specification is not a regular file');
        }
        const raw = parseYaml(await readFile(path, 'utf8'), { maxAliasCount: 100 }) as unknown;
        const spec = parseCdiSpec(raw, path);
        for (const device of spec.devices) {
          const id = spec.kind + '=' + device.name;
          if (identifiers.has(id)) {throw new Error('duplicate CDI device ID ' + id);}
          identifiers.add(id);
        }
        specs.push(spec);
      } catch (error) {
        throw new ImageEngineError(500, 'Could not load CDI specification ' + path + ': ' + errorMessage(error), { cause: error });
      }
    }
  }
  return specs;
}

function parseCdiSpec(value: unknown, path: string): CdiSpec {
  if (!isRecord(value)) {throw new Error('specification must be an object');}
  assertKnownFields(value, ['cdiVersion', 'kind', 'annotations', 'devices', 'containerEdits'], 'specification');
  const version = value.cdiVersion;
  const kind = value.kind;
  if (typeof version !== 'string' || !isSemanticVersion(version)) {throw new Error('cdiVersion must use semantic version format');}
  if (typeof kind !== 'string' || !isValidCdiKind(kind, compareCdiVersions(version, '0.6.0') >= 0)) {throw new Error('kind is invalid');}
  if (value.annotations !== undefined) {
    requireStringMap(value.annotations, 'annotations');
    requireCdiVersion(version, '0.6.0', 'annotations');
  }
  if (!Array.isArray(value.devices) || value.devices.length === 0) {throw new Error('devices must contain at least one entry');}
  const names = new Set<string>();
  const devices = value.devices.map((rawDevice) => {
    if (!isRecord(rawDevice)) {throw new Error('every device must be an object');}
    assertKnownFields(rawDevice, ['name', 'annotations', 'containerEdits'], 'device');
    if (typeof rawDevice.name !== 'string' || !CDI_DEVICE_PATTERN.test(rawDevice.name)) {
      throw new Error('every device requires a valid name');
    }
    if (names.has(rawDevice.name)) {throw new Error('duplicate device name ' + rawDevice.name);}
    names.add(rawDevice.name);
    if (rawDevice.annotations !== undefined) {
      requireStringMap(rawDevice.annotations, 'device annotations');
      requireCdiVersion(version, '0.6.0', 'device annotations');
    }
    const edits = rawDevice.containerEdits === undefined ? {} : normalizeCdiEdits(rawDevice.containerEdits, 'device containerEdits', version);
    return { name: rawDevice.name, edits };
  });
  const edits = value.containerEdits === undefined ? {} : normalizeCdiEdits(value.containerEdits, 'containerEdits', version);
  return { path, kind, edits, devices };
}

function normalizeCdiEdits(value: unknown, label: string, version: string): Readonly<Record<string, unknown>> {
  const edits = requireRecord(value, label);
  assertKnownFields(edits, CDI_EDIT_FIELDS, label);
  const deviceNodes = optionalRecordArray(edits.deviceNodes, label + '.deviceNodes');
  for (const node of deviceNodes) {assertKnownFields(node, CDI_DEVICE_NODE_FIELDS, label + '.deviceNodes');}
  if (deviceNodes.some((node) => Object.hasOwn(node, 'hostPath'))) {requireCdiVersion(version, '0.5.0', label + '.deviceNodes.hostPath');}
  const deviceRules = optionalRecordArray(edits.deviceCgroupRules, label + '.deviceCgroupRules');
  for (const rule of deviceRules) {assertKnownFields(rule, CDI_DEVICE_RULE_FIELDS, label + '.deviceCgroupRules'); normalizeDeviceRule(rule);}
  if (deviceRules.length > 0) {requireCdiVersion(version, '1.2.0', label + '.deviceCgroupRules');}
  const mounts = optionalRecordArray(edits.mounts, label + '.mounts');
  for (const mount of mounts) {assertKnownFields(mount, CDI_MOUNT_FIELDS, label + '.mounts'); normalizeMount(mount);}
  const hooks = optionalRecordArray(edits.hooks, label + '.hooks');
  for (const hook of hooks) {assertKnownFields(hook, CDI_HOOK_FIELDS, label + '.hooks'); normalizeHook(hook);}
  const netDevices = optionalRecordArray(edits.netDevices, label + '.netDevices');
  for (const device of netDevices) {
    assertKnownFields(device, ['hostInterfaceName', 'name'], label + '.netDevices');
    requiredString(device.hostInterfaceName, label + '.netDevices.hostInterfaceName');
    requiredString(device.name, label + '.netDevices.name');
  }
  if (netDevices.length > 0) {requireCdiVersion(version, '1.1.0', label + '.netDevices');}
  const gids = optionalNumberArray(edits.additionalGids, label + '.additionalGids');
  for (const gid of gids) {
    if (!Number.isSafeInteger(gid) || gid < 0 || gid > 0xffff_ffff) {throw new Error(label + '.additionalGids entries must be unsigned 32-bit integers');}
  }
  if (gids.length > 0) {requireCdiVersion(version, '0.7.0', label + '.additionalGids');}
  if (edits.intelRdt !== undefined && edits.intelRdt !== null) {
    requireCdiVersion(version, '0.7.0', label + '.intelRdt');
    const intelRdt = requireRecord(edits.intelRdt, label + '.intelRdt');
    assertKnownFields(intelRdt, ['closID', 'l3CacheSchema', 'memBwSchema', 'schemata', 'enableMonitoring'], label + '.intelRdt');
    for (const field of ['closID', 'l3CacheSchema', 'memBwSchema'] as const) {
      if (intelRdt[field] !== undefined && typeof intelRdt[field] !== 'string') {throw new Error(label + '.intelRdt.' + field + ' must be a string');}
    }
    if (intelRdt.schemata !== undefined) {requireStringArray(intelRdt.schemata, label + '.intelRdt.schemata');}
    if (intelRdt.enableMonitoring !== undefined && typeof intelRdt.enableMonitoring !== 'boolean') {
      throw new Error(label + '.intelRdt.enableMonitoring must be a boolean');
    }
  }
  return edits;
}

function isSemanticVersion(value: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value);
}

function compareCdiVersions(left: string, right: string): number {
  const leftMatch = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(left);
  const rightMatch = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(right);
  if (!leftMatch || !rightMatch) {return 0;}
  const numeric = [1, 2, 3].map((index) => Number(leftMatch[index]) - Number(rightMatch[index]));
  const numericDifference = numeric.find((difference) => difference !== 0);
  if (numericDifference !== undefined) {return numericDifference;}
  if (leftMatch[4] === undefined && rightMatch[4] !== undefined) {return 1;}
  if (leftMatch[4] !== undefined && rightMatch[4] === undefined) {return -1;}
  return 0;
}

function requireCdiVersion(version: string, minimum: string, field: string): void {
  if (compareCdiVersions(version, minimum) < 0) {throw new Error(field + ' requires CDI version ' + minimum + ' or newer');}
}

function isValidCdiKind(value: string, allowDotsInName: boolean): boolean {
  const separator = value.indexOf('/');
  if (separator <= 0 || separator !== value.lastIndexOf('/')) {return false;}
  const prefix = value.slice(0, separator);
  const name = value.slice(separator + 1);
  if (prefix.length > 253 || !prefix.split('.').every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) {return false;}
  if (!CDI_KIND_NAME_PATTERN.test(name) || (!allowDotsInName && name.includes('.'))) {return false;}
  return true;
}

function requireStringMap(value: unknown, label: string): void {
  if (!isRecord(value) || !Object.values(value).every((entry) => typeof entry === 'string')) {
    throw new Error(label + ' must be a string map');
  }
}

function assertKnownFields(value: Readonly<Record<string, unknown>>, allowed: readonly string[], label: string): void {
  const allowedFields = new Set(allowed);
  const unknown = Object.keys(value).find((field) => !allowedFields.has(field));
  if (unknown !== undefined) {throw new Error(label + ' contains unknown field ' + unknown);}
}

async function appendCdiEdits(target: MutableCdiDeviceConfiguration, edits: Readonly<Record<string, unknown>>): Promise<void> {
  assertKnownFields(edits, CDI_EDIT_FIELDS, 'containerEdits');
  appendStringArray(edits.env, 'containerEdits.env', target.env);
  const deviceNodes = optionalRecordArray(edits.deviceNodes, 'containerEdits.deviceNodes');
  for (const node of deviceNodes) {target.devices.push(await normalizeDeviceNode(node));}
  const deviceRules = optionalRecordArray(edits.deviceCgroupRules, 'containerEdits.deviceCgroupRules');
  for (const rule of deviceRules) {target.permissions.push(normalizeDeviceRule(rule));}
  const mounts = optionalRecordArray(edits.mounts, 'containerEdits.mounts');
  for (const mount of mounts) {target.mounts.push(normalizeMount(mount));}
  const hooks = optionalRecordArray(edits.hooks, 'containerEdits.hooks');
  for (const hook of hooks) {
    const normalized = normalizeHook(hook);
    target.hooks[normalized.hookName] = [...(target.hooks[normalized.hookName] ?? []), normalized.hook];
  }
  const gids = optionalNumberArray(edits.additionalGids, 'containerEdits.additionalGids');
  for (const gid of gids) {
    if (!Number.isSafeInteger(gid) || gid < 0 || gid > 0xffff_ffff) {throw new ImageEngineError(500, 'CDI additionalGids entries must be unsigned 32-bit integers');}
    if (gid !== 0 && !target.additionalGids.includes(gid)) {target.additionalGids.push(gid);}
  }
  const netDevices = optionalRecordArray(edits.netDevices, 'containerEdits.netDevices');
  for (const device of netDevices) {
    const hostInterfaceName = requiredString(device.hostInterfaceName, 'netDevices.hostInterfaceName');
    const name = requiredString(device.name, 'netDevices.name');
    target.netDevices.push({ hostInterfaceName, name });
  }
  if (edits.intelRdt !== undefined) {
    const intelRdt = requireRecord(edits.intelRdt, 'containerEdits.intelRdt');
    target.intelRdt = { ...(target.intelRdt ?? {}), ...intelRdt };
  }
}

async function normalizeDeviceNode(value: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
  assertKnownFields(value, CDI_DEVICE_NODE_FIELDS, 'deviceNodes');
  const path = requiredString(value.path, 'deviceNodes.path');
  if (!isSafeContainerPath(path)) {throw new ImageEngineError(500, 'CDI device path must be a safe absolute path: ' + path);}
  const hostPath = value.hostPath === undefined ? path : requiredString(value.hostPath, 'deviceNodes.hostPath');
  if (!isAbsolute(hostPath) || hostPath.includes('\0')) {throw new ImageEngineError(500, 'CDI device hostPath must be absolute: ' + hostPath);}
  const rawType = value.type;
  const type = rawType === undefined ? undefined : normalizeDeviceType(requiredString(rawType, 'deviceNodes.type'));
  const majorValue = optionalUnsigned(value.major, 'deviceNodes.major');
  const minorValue = optionalUnsigned(value.minor, 'deviceNodes.minor');
  const modeValue = optionalMode(value.fileMode, 'deviceNodes.fileMode');
  const uidValue = optionalUnsigned(value.uid, 'deviceNodes.uid');
  const gidValue = optionalUnsigned(value.gid, 'deviceNodes.gid');
  const needsHostInfo = type === undefined
    || ((type === 'c' || type === 'b' || type === 'u') && (majorValue === undefined || minorValue === undefined));
  const info = needsHostInfo ? await stat(hostPath).catch((error: unknown) => {
    throw new ImageEngineError(500, 'CDI device source is not available: ' + hostPath, { cause: error });
  }) : undefined;
  const resolvedType = type ?? (info?.isCharacterDevice() ? 'c' : info?.isBlockDevice() ? 'b' : info?.isFIFO() ? 'p' : undefined);
  if (!resolvedType) {throw new ImageEngineError(500, 'CDI device source must be a character, block, or FIFO device: ' + hostPath);}
  if (resolvedType === 'c' && info && !info.isCharacterDevice() && (majorValue === undefined || minorValue === undefined)) {
    throw new ImageEngineError(500, 'CDI character device source has an unexpected type: ' + hostPath);
  }
  if (resolvedType === 'b' && info && !info.isBlockDevice() && (majorValue === undefined || minorValue === undefined)) {
    throw new ImageEngineError(500, 'CDI block device source has an unexpected type: ' + hostPath);
  }
  if (resolvedType === 'p' && info && !info.isFIFO()) {throw new ImageEngineError(500, 'CDI FIFO device source has an unexpected type: ' + hostPath);}
  let major = majorValue;
  let minor = minorValue;
  if ((resolvedType === 'c' || resolvedType === 'b' || resolvedType === 'u') && (major === undefined || minor === undefined)) {
    if (!info?.isCharacterDevice() && !info?.isBlockDevice()) {throw new ImageEngineError(500, 'CDI device source does not contain device numbers: ' + hostPath);}
    const numbers = deviceNumbers(info.rdev);
    major ??= numbers.major;
    minor ??= numbers.minor;
  }
  const permissions = value.permissions === undefined || value.permissions === '' ? 'rwm' : requiredString(value.permissions, 'deviceNodes.permissions');
  validatePermissions(permissions, true);
  const descriptor: Record<string, unknown> = { path, type: resolvedType };
  if (major !== undefined) {descriptor.major = major;}
  if (minor !== undefined) {descriptor.minor = minor;}
  const mode = modeValue;
  const uid = uidValue;
  const gid = gidValue;
  if (mode !== undefined) {descriptor.fileMode = mode;}
  if (uid !== undefined) {descriptor.uid = uid;}
  if (gid !== undefined) {descriptor.gid = gid;}
  (descriptor as Record<string, unknown>).permissions = permissions;
  return descriptor;
}

function normalizeDeviceRule(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  assertKnownFields(value, CDI_DEVICE_RULE_FIELDS, 'deviceCgroupRules');
  const type = requiredString(value.type, 'deviceCgroupRules.type');
  if (type !== 'c' && type !== 'b') {throw new ImageEngineError(500, 'CDI device cgroup rule type must be c or b');}
  const major = optionalUnsigned(value.major, 'deviceCgroupRules.major');
  const minor = value.minor;
  if (major === undefined || major === 0 || typeof minor !== 'number' || !Number.isSafeInteger(minor) || minor < -1 || minor > 0xffff_ffff) {
    throw new ImageEngineError(500, 'CDI device cgroup rules require valid major and minor numbers');
  }
  const permissions = value.permissions === undefined || value.permissions === '' ? 'rwm' : requiredString(value.permissions, 'deviceCgroupRules.permissions');
  validatePermissions(permissions, false);
  return { allow: true, type, major, ...(minor >= 0 ? { minor } : {}), access: permissions.split('').sort().join('') };
}

function normalizeMount(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  assertKnownFields(value, CDI_MOUNT_FIELDS, 'mounts');
  const source = requiredString(value.hostPath, 'mounts.hostPath');
  const destination = requiredString(value.containerPath, 'mounts.containerPath');
  if (!isSafeContainerPath(destination)) {throw new ImageEngineError(500, 'CDI mount containerPath must be a safe absolute path: ' + destination);}
  const options = value.options === undefined ? [] : requireStringArray(value.options, 'mounts.options');
  const type = value.type === undefined ? 'bind' : requiredString(value.type, 'mounts.type');
  if (source.includes('\0') || ((type === 'bind' || options.includes('bind') || options.includes('rbind')) && !isAbsolute(source))) {
    throw new ImageEngineError(500, 'CDI bind mount hostPath must be absolute: ' + source);
  }
  return { destination, type, source, options };
}

function normalizeHook(value: Readonly<Record<string, unknown>>): Readonly<{ hookName: string; hook: Readonly<Record<string, unknown>> }> {
  assertKnownFields(value, CDI_HOOK_FIELDS, 'hooks');
  const hookName = requiredString(value.hookName, 'hooks.hookName');
  const path = requiredString(value.path, 'hooks.path');
  if (!CDI_HOOK_NAMES.has(hookName) || !isAbsolute(path) || path.includes('\0')) {throw new ImageEngineError(500, 'CDI hook name or path is invalid');}
  const args = value.args === undefined ? [] : requireStringArray(value.args, 'hooks.args');
  const env = value.env === undefined ? [] : requireStringArray(value.env, 'hooks.env');
  validateEnvironment(env, 'hooks.env');
  const timeout = value.timeout;
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0)) {
    throw new ImageEngineError(500, 'CDI hook timeout must be a positive integer');
  }
  return { hookName, hook: { path, args, env, ...(timeout !== undefined ? { timeout } : {}) } };
}

type MutableCdiDeviceConfiguration = {
  env: string[];
  devices: Record<string, unknown>[];
  permissions: Record<string, unknown>[];
  mounts: Record<string, unknown>[];
  hooks: Record<string, Record<string, unknown>[]>;
  additionalGids: number[];
  netDevices: Record<string, unknown>[];
  intelRdt?: Record<string, unknown>;
};

function emptyCdiDeviceConfiguration(): CdiDeviceConfiguration {
  return { env: [], devices: [], permissions: [], mounts: [], hooks: {}, additionalGids: [], netDevices: [] };
}

function emptyCdiDeviceConfigurationMutable(): MutableCdiDeviceConfiguration {
  return { env: [], devices: [], permissions: [], mounts: [], hooks: {}, additionalGids: [], netDevices: [] };
}

function optionalRecordArray(value: unknown, label: string): Readonly<Record<string, unknown>>[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || !value.every(isRecord)) {throw new ImageEngineError(500, 'CDI ' + label + ' must be an array of objects');}
  return value;
}

function optionalNumberArray(value: unknown, label: string): number[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'number')) {throw new ImageEngineError(500, 'CDI ' + label + ' must be an array of numbers');}
  return value;
}

function appendStringArray(value: unknown, label: string, target: string[]): void {
  if (value === undefined || value === null) {return;}
  const entries = requireStringArray(value, label);
  validateEnvironment(entries, label);
  target.push(...entries);
}

function validateEnvironment(entries: readonly string[], label: string): void {
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.slice(0, separator))) {
      throw new ImageEngineError(500, 'CDI ' + label + ' contains an invalid environment variable');
    }
  }
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {throw new ImageEngineError(500, 'CDI ' + label + ' must be an array of strings');}
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {throw new ImageEngineError(500, 'CDI ' + label + ' must be a non-empty string');}
  return value;
}

function requireRecord(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) {throw new Error(label + ' must be an object');}
  return value;
}

function optionalUnsigned(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new ImageEngineError(500, 'CDI ' + label + ' must be an unsigned 32-bit integer');
  }
  return value;
}

function optionalMode(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0o7777) {return value;}
  if (typeof value === 'string' && /^0?[0-7]{3,4}$/.test(value)) {return Number.parseInt(value, 8);}
  throw new ImageEngineError(500, 'CDI ' + label + ' must be a valid file mode');
}

function normalizeDeviceType(value: string): string {
  const type = value === 'char' ? 'c' : value === 'block' ? 'b' : value === 'fifo' ? 'p' : value;
  if (!['b', 'c', 'u', 'p'].includes(type)) {throw new ImageEngineError(500, 'CDI device type is invalid: ' + value);}
  return type;
}

function validatePermissions(value: string, allowNone: boolean): void {
  if (allowNone && value === 'none') {return;}
  if (!/^[rwm]+$/.test(value) || new Set(value).size !== value.length) {throw new ImageEngineError(500, 'CDI device permissions are invalid');}
}

function isSafeContainerPath(value: string): boolean {
  return isAbsolute(value) && !value.includes('\0') && !value.split('/').includes('..');
}

function deviceNumbers(value: number): Readonly<{ major: number; minor: number }> {
  const device = BigInt(value);
  return {
    major: Number(((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n)),
    minor: Number((device & 0xffn) | ((device >> 12n) & 0xffffff00n)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
