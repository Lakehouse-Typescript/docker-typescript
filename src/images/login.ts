import { ImageEngineError } from './errors.js';
import { getRegistryOrigin, parseImageReference } from './reference.js';
import { RegistryClient } from './registry-client.js';
import { type RegistryAuth } from './types.js';

export async function authenticateRegistry(
  auth: RegistryAuth | undefined,
  serverAddress: string | undefined,
  insecureRegistries: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string> {
  const origin = registryOrigin(serverAddress, insecureRegistries);
  const client = new RegistryClient(origin, auth);
  return client.authenticate(signal);
}

function registryOrigin(serverAddress: string | undefined, insecureRegistries: readonly string[]): string {
  const value = serverAddress?.trim();
  if (!value) {return 'https://registry-1.docker.io';}

  const address = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) ? value : 'https://' + value;
  let parsed: URL;
  try {parsed = new URL(address);}
  catch {throw new ImageEngineError(400, 'serveraddress must be a registry host or URL');}
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ImageEngineError(400, 'serveraddress must be a registry host or URL without credentials or query parameters');
  }

  const hostname = parsed.hostname.toLowerCase();
  const isDockerHub = hostname === 'docker.io' || hostname === 'index.docker.io' || hostname === 'registry-1.docker.io';
  if (isDockerHub) {
    if (parsed.pathname !== '/' && parsed.pathname !== '/v1/') {
      throw new ImageEngineError(400, 'Docker Hub serveraddress must not include a repository path');
    }
    return 'https://registry-1.docker.io';
  }
  if (parsed.pathname !== '/') {throw new ImageEngineError(400, 'serveraddress must not include a path');}

  const reference = parseImageReference(parsed.host + '/docker-typescript-auth-check');
  const origin = getRegistryOrigin(reference, insecureRegistries);
  if (parsed.protocol === 'http:' && origin.startsWith('https://')) {
    throw new ImageEngineError(400, 'HTTP registry authentication requires the registry to be configured as insecure');
  }
  return origin;
}
