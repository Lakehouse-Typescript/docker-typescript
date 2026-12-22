import { isIP } from 'node:net';
import { ImageEngineError } from '../images/errors.js';
import { linuxCapabilities, normalizeCapability } from './capabilities.js';
import { type JsonObject } from './types.js';

export function validateContainerConfiguration(config: JsonObject): void {
  for (const key of ['Cmd', 'Entrypoint', 'Env', 'Shell'] as const) {validateStrings(config, key);}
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
