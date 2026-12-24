import { availableParallelism } from 'node:os';
import { isIP } from 'node:net';
import { ImageEngineError } from '../images/errors.js';
import { linuxCapabilities, normalizeCapability } from './capabilities.js';
import { parseSecurityOptions } from './security-options.js';
import { type JsonObject } from './types.js';

const MAX_HOSTNAME_BYTES = 64;
const SUPPORTED_RUNTIMES: readonly string[] = ['', 'runc', 'io.containerd.runc.v2'];

export function validateContainerConfiguration(config: JsonObject): void {
  for (const key of ['Cmd', 'Entrypoint', 'Env', 'Shell'] as const) {validateStrings(config, key);}
  const invalidVariable = ((config.Env ?? []) as string[]).find((entry) => entry === '' || entry.startsWith('='));
  if (invalidVariable !== undefined) {throw new ImageEngineError(400, 'invalid environment variable: ' + invalidVariable);}
  if (typeof config.Hostname === 'string' && Buffer.byteLength(config.Hostname) > MAX_HOSTNAME_BYTES) {
    throw new ImageEngineError(400, 'hostname "' + config.Hostname + '" is too long (maximum ' + MAX_HOSTNAME_BYTES + ' bytes)');
  }
  if (typeof config.ExposedPorts === 'object' && config.ExposedPorts !== null) {
    for (const port of Object.keys(config.ExposedPorts)) {
      const range = /^(\d+)(?:-(\d+))?(?:\/[a-z]+)?$/i.exec(port);
      const start = Number(range?.[1]);
      const end = Number(range?.[2] ?? range?.[1]);
      if (!range || end > 65_535 || end < start) {throw new ImageEngineError(400, 'invalid exposed port: ' + port);}
    }
  }
  const host = config.HostConfig;
  if (host === undefined || host === null) {return;}
  if (typeof host !== 'object' || Array.isArray(host)) {throw new ImageEngineError(400, 'HostConfig must be a JSON object');}
  const values = host as JsonObject;
  for (const key of ['CapAdd', 'CapDrop', 'Dns', 'DnsSearch', 'DnsOptions'] as const) {validateStrings(values, key, 'HostConfig.');}
  for (const key of ['CapAdd', 'CapDrop'] as const) {
    for (const value of (values[key] ?? []) as string[]) {
      const capability = normalizeCapability(value);
      if (capability !== 'CAP_ALL' && !linuxCapabilities.includes(capability)) {
        throw new ImageEngineError(400, 'Unknown capability: ' + value);
      }
    }
  }
  for (const address of (values.Dns ?? []) as string[]) {
    if (!isIP(address)) {throw new ImageEngineError(400, 'HostConfig.Dns must contain IP addresses');}
  }
  for (const key of ['DnsSearch', 'DnsOptions'] as const) {
    if (((values[key] ?? []) as string[]).some((value) => !value || /\s/.test(value))) {
      throw new ImageEngineError(400, 'HostConfig.' + key + ' must contain nonempty values without whitespace');
    }
  }
  const shares = values.CpuShares;
  if (shares !== undefined && shares !== null && (typeof shares !== 'number' || !Number.isSafeInteger(shares) || shares < 0)) {
    throw new ImageEngineError(400, 'HostConfig.CpuShares must be a non-negative safe integer');
  }
  parseSecurityOptions(values.SecurityOpt);
  const cpus = availableParallelism();
  if (typeof values.NanoCpus === 'number' && values.NanoCpus > cpus * 1e9) {
    throw new ImageEngineError(400, 'range of CPUs is from 0.01 to ' + cpus + '.00, as there are only ' + cpus + ' CPUs available');
  }
  const runtime = values.Runtime ?? '';
  if (typeof runtime !== 'string' || !SUPPORTED_RUNTIMES.includes(runtime)) {
    throw new ImageEngineError(400, 'unknown or invalid runtime name: ' + String(runtime));
  }
  const isolation = values.Isolation ?? '';
  if (typeof isolation !== 'string' || !['', 'default'].includes(isolation.toLowerCase())) {
    throw new ImageEngineError(400, 'invalid isolation (' + String(isolation) + "): linux only supports 'default'");
  }
  const policy = values.RestartPolicy;
  const policyName = typeof policy === 'object' && policy !== null ? (policy as JsonObject).Name ?? '' : '';
  if (values.AutoRemove === true && policyName !== '' && policyName !== 'no') {
    throw new ImageEngineError(400, "can't create 'AutoRemove' container with restart policy");
  }
  if (values.Init !== undefined && values.Init !== null && typeof values.Init !== 'boolean') {
    throw new ImageEngineError(400, 'HostConfig.Init must be a boolean');
  }
}

function validateStrings(config: JsonObject, key: string, prefix = ''): void {
  const value = config[key];
  if (value === undefined || value === null) {return;}
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.includes('\0'))) {
    throw new ImageEngineError(400, prefix + key + ' must be an array of strings');
  }
}
