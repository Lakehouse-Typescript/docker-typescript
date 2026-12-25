import { resolve } from 'node:path';
import { defaultEngineConfig, type EngineConfig } from './daemon/config.js';

export type ParsedArguments = Readonly<{ kind: 'help' }> | Readonly<{ kind: 'version'; version: string }>
  | Readonly<{ kind: 'start'; config: EngineConfig; userNamespace: 'subordinate-ids' | 'single-id' | 'none' }>;

export function parseArguments(arguments_: readonly string[]): ParsedArguments {
  const config = defaultEngineConfig();
  let host = config.host;
  let dataRoot = config.dataRoot;
  let ipv6 = config.ipv6;
  const insecureRegistries = [...config.insecureRegistries];
  const cdiSpecDirs = [...config.cdiSpecDirs];
  let runcBinary = config.runcBinary;
  let initPath: string | undefined;
  let logDriver = 'json-file';
  const logOptions: Record<string, string> = {};
  let containerdAddress: string | undefined;
  let ctrBinary: string | undefined;
  let tlsCaCertPath: string | undefined;
  let tlsCertPath: string | undefined;
  let tlsKeyPath: string | undefined;
  let subordinateIds = true;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === undefined) {
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      return { kind: 'help' };
    }
    if (argument === '--version') {
      return { kind: 'version', version: config.serverVersion };
    }
    if (argument === '--no-subordinate-ids') {
      subordinateIds = false;
      continue;
    }
    if (argument === '--ipv6') {
      ipv6 = true;
      continue;
    }
    if (argument === '--log-driver' || argument.startsWith('--log-driver=')) {
      logDriver = argument === '--log-driver' ? requireValue(arguments_, index++, argument) : argument.slice('--log-driver='.length);
      continue;
    }
    if (argument === '--log-opt' || argument.startsWith('--log-opt=')) {
      const option = argument === '--log-opt' ? requireValue(arguments_, index++, argument) : argument.slice('--log-opt='.length);
      const separator = option.indexOf('=');
      if (separator < 1) {throw new TypeError('--log-opt requires key=value');}
      logOptions[option.slice(0, separator)] = option.slice(separator + 1);
      continue;
    }
    if (argument === '--host' || argument === '-H') {
      host = requireValue(arguments_, index, argument);
      index += 1;
      continue;
    }
    if (argument.startsWith('--host=')) {
      host = argument.slice('--host='.length);
      continue;
    }
    if (argument === '--data-root') {
      dataRoot = requireValue(arguments_, index, argument);
      index += 1;
      continue;
    }
    if (argument.startsWith('--data-root=')) {
      dataRoot = argument.slice('--data-root='.length);
      continue;
    }
    if (argument === '--insecure-registry') {
      insecureRegistries.push(requireValue(arguments_, index, argument));
      index += 1;
      continue;
    }
    if (argument.startsWith('--insecure-registry=')) {
      insecureRegistries.push(argument.slice('--insecure-registry='.length));
      continue;
    }
    if (argument === '--cdi-spec-dir') {
      cdiSpecDirs.push(resolve(requireValue(arguments_, index, argument)));
      index += 1;
      continue;
    }
    if (argument.startsWith('--cdi-spec-dir=')) {
      cdiSpecDirs.push(resolve(argument.slice('--cdi-spec-dir='.length)));
      continue;
    }
    if (argument === '--runc-binary') {
      runcBinary = requireValue(arguments_, index, argument);
      index += 1;
      continue;
    }
    if (argument.startsWith('--runc-binary=')) {
      runcBinary = argument.slice('--runc-binary='.length);
      continue;
    }
    if (argument === '--init-path' || argument.startsWith('--init-path=')) {
      initPath = argument === '--init-path' ? requireValue(arguments_, index++, argument) : argument.slice('--init-path='.length);
      if (!initPath) {throw new TypeError('--init-path requires an executable');}
      continue;
    }
    if (argument === '--containerd-address' || argument === '--ctr-binary') {
      const value = requireValue(arguments_, index, argument);
      if (argument === '--containerd-address') {containerdAddress = value;}
      else {ctrBinary = value;}
      index += 1;
      continue;
    }
    if (argument.startsWith('--containerd-address=')) {
      containerdAddress = argument.slice('--containerd-address='.length);
      continue;
    }
    if (argument.startsWith('--ctr-binary=')) {
      ctrBinary = argument.slice('--ctr-binary='.length);
      continue;
    }
    if (argument === '--tls-ca-cert' || argument === '--tlscacert') {
      tlsCaCertPath = resolve(requireValue(arguments_, index, argument));
      index += 1;
      continue;
    }
    if (argument.startsWith('--tls-ca-cert=') || argument.startsWith('--tlscacert=')) {
      tlsCaCertPath = resolve(argument.slice(argument.indexOf('=') + 1));
      continue;
    }
    if (argument === '--tls-cert' || argument === '--tlscert') {
      tlsCertPath = resolve(requireValue(arguments_, index, argument));
      index += 1;
      continue;
    }
    if (argument.startsWith('--tls-cert=') || argument.startsWith('--tlscert=')) {
      tlsCertPath = resolve(argument.slice(argument.indexOf('=') + 1));
      continue;
    }
    if (argument === '--tls-key' || argument === '--tlskey') {
      tlsKeyPath = resolve(requireValue(arguments_, index, argument));
      index += 1;
      continue;
    }
    if (argument.startsWith('--tls-key=') || argument.startsWith('--tlskey=')) {
      tlsKeyPath = resolve(argument.slice(argument.indexOf('=') + 1));
      continue;
    }
    throw new TypeError('Unknown option: ' + argument);
  }

  const tlsPaths = [tlsCaCertPath, tlsCertPath, tlsKeyPath];
  if (containerdAddress === '') {throw new TypeError('--containerd-address requires a socket path');}
  if (ctrBinary === '') {throw new TypeError('--ctr-binary requires an executable');}
  if (ctrBinary && !containerdAddress) {throw new TypeError('--ctr-binary requires --containerd-address');}
  if (tlsPaths.some((path) => path !== undefined) && tlsPaths.some((path) => path === undefined)) {
    throw new TypeError('TCP TLS requires --tls-ca-cert, --tls-cert, and --tls-key');
  }
  const tls = tlsCaCertPath && tlsCertPath && tlsKeyPath
    ? { caCertPath: tlsCaCertPath, certPath: tlsCertPath, keyPath: tlsKeyPath }
    : undefined;
  const engineConfig: EngineConfig = {
    ...config,
    host,
    dataRoot: resolve(dataRoot),
    ipv6,
    insecureRegistries,
    cdiSpecDirs: [...new Set(cdiSpecDirs)],
    runcBinary,
    ...(initPath ? { initPath } : {}),
    logConfig: { Type: logDriver, Config: logOptions },
    ...(containerdAddress ? { containerd: { address: containerdAddress, ...(ctrBinary ? { ctrBinary } : {}) } } : {}),
    ...(tls ? { tls } : {}),
  };
  // A containerd instance outside the user namespace of the daemon cannot share its snapshot mounts.
  return { kind: 'start', config: engineConfig,
    userNamespace: containerdAddress ? 'none' : subordinateIds ? 'subordinate-ids' : 'single-id' };
}

function requireValue(arguments_: readonly string[], index: number, option: string): string {
  const value = arguments_[index + 1];
  if (!value || value.startsWith('--')) {
    throw new TypeError('Option ' + option + ' requires a value');
  }
  return value;
}
