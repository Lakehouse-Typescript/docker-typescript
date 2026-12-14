import { Buffer } from 'node:buffer';
import { type RegistryAuth } from './types.js';
import { InvalidRegistryAuthError } from './errors.js';

type RegistryAuthJson = Readonly<{
  username?: unknown;
  password?: unknown;
  auth?: unknown;
  identitytoken?: unknown;
  registrytoken?: unknown;
  serveraddress?: unknown;
}>;

export function decodeRegistryAuthHeader(value: string | undefined, registry: string): RegistryAuth | undefined {
  if (!value) {
    return undefined;
  }
  if (value.length > 16_384) {
    throw new InvalidRegistryAuthError('Registry authentication header is too large');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
  } catch (error) {
    throw new InvalidRegistryAuthError('Registry authentication header is not valid base64url JSON: ' + errorMessage(error));
  }
  if (!isRecord(decoded)) {
    throw new InvalidRegistryAuthError('Registry authentication header must contain a JSON object');
  }

  const auth = decoded as RegistryAuthJson;
  const serverAddress = stringOrUndefined(auth.serveraddress);
  if (serverAddress && normalizeRegistry(serverAddress) !== normalizeRegistry(registry)) {
    return undefined;
  }

  let username = stringOrUndefined(auth.username);
  let password = stringOrUndefined(auth.password);
  const encodedAuth = stringOrUndefined(auth.auth);
  if ((!username || password === undefined) && encodedAuth) {
    const basic = Buffer.from(encodedAuth, 'base64').toString('utf8');
    const separator = basic.indexOf(':');
    if (separator >= 0) {
      username = basic.slice(0, separator);
      password = basic.slice(separator + 1);
    }
  }

  return compactAuth({
    username,
    password,
    identityToken: stringOrUndefined(auth.identitytoken),
    registryToken: stringOrUndefined(auth.registrytoken),
    serverAddress,
  });
}

function compactAuth(value: {
  username: string | undefined;
  password: string | undefined;
  identityToken: string | undefined;
  registryToken: string | undefined;
  serverAddress: string | undefined;
}): RegistryAuth | undefined {
  const result: {
    username?: string;
    password?: string;
    identityToken?: string;
    registryToken?: string;
    serverAddress?: string;
  } = {};
  if (value.username !== undefined) {result.username = value.username;}
  if (value.password !== undefined) {result.password = value.password;}
  if (value.identityToken !== undefined) {result.identityToken = value.identityToken;}
  if (value.registryToken !== undefined) {result.registryToken = value.registryToken;}
  if (value.serverAddress !== undefined) {result.serverAddress = value.serverAddress;}
  return Object.keys(result).length ? result : undefined;
}

function normalizeRegistry(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (normalized === 'index.docker.io/v1' || normalized === 'index.docker.io'
    || normalized === 'registry-1.docker.io' || normalized === 'docker.io') {
    return 'docker.io';
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
