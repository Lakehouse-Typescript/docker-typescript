import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ContainerdConfig } from '../containers/containerd-snapshotter.js';
import { isRootless } from '../engine/privileges.js';
import { DOCKER_TYPESCRIPT_VERSION } from '../version.js';

export type ListenTarget =
  | Readonly<{ kind: 'unix'; path: string }>
  | Readonly<{ kind: 'tcp'; host: string; port: number }>;

export type EngineTlsConfig = Readonly<{
  caCertPath: string;
  certPath: string;
  keyPath: string;
}>;

export type EngineConfig = Readonly<{
  host: string;
  dataRoot: string;
  ipv6: boolean;
  insecureRegistries: readonly string[];
  runcBinary: string;
  initPath?: string;
  cdiSpecDirs: readonly string[];
  serverVersion: string;
  buildTime: string;
  gitCommit: string;
  logConfig?: Readonly<{ Type: string; Config: Readonly<Record<string, string>> }>;
  containerd?: ContainerdConfig;
  tls?: EngineTlsConfig;
}>;

export function defaultEngineConfig(): EngineConfig {
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR || join(homedir(), '.local', 'run');
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const cdiSpecDirs = ['/etc/cdi', '/var/run/cdi'];
  if (isRootless()) {
    cdiSpecDirs.push(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cdi'));
    if (process.env.XDG_RUNTIME_DIR) {cdiSpecDirs.push(join(process.env.XDG_RUNTIME_DIR, 'cdi'));}
  }

  return {
    host: 'unix://' + join(runtimeDirectory, 'docker-typescript.sock'),
    dataRoot: join(dataHome, 'docker-typescript'),
    ipv6: false,
    insecureRegistries: [],
    runcBinary: 'runc',
    cdiSpecDirs: [...new Set(cdiSpecDirs)],
    serverVersion: DOCKER_TYPESCRIPT_VERSION,
    buildTime: 'development',
    gitCommit: 'unknown',
  };
}

export function parseListenTarget(value: string): ListenTarget {
  if (value.startsWith('unix://')) {
    const socketPath = value.slice('unix://'.length);
    if (!socketPath.startsWith('/')) {
      throw new TypeError('Unix socket path must be absolute');
    }
    return { kind: 'unix', path: socketPath };
  }

  if (value.startsWith('tcp://')) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new TypeError('TCP host must use tcp://host:port');
    }
    const port = Number(parsed.port);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.pathname !== '' && parsed.pathname !== '/')
      || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TypeError('TCP host must use tcp://host:port with a valid port');
    }
    const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
    return { kind: 'tcp', host, port };
  }

  throw new TypeError('Host must use unix:///absolute/path or tcp://host:port');
}
