#!/usr/bin/env node
import { ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from './engine/api-version.js';
import { parseArguments } from './cli-options.js';
import { bridgeNetworkingWarning } from './daemon/host-tools.js';
import { enterUserNamespace, releaseUserNamespace, restoreWorkingDirectory } from './daemon/user-namespace.js';
import { hasOwnUserNamespace, isRootless } from './engine/privileges.js';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'dockerd-ts' || invokedName === 'dockerd-typescript'
  ? invokedName
  : 'dockerd';

async function main(arguments_: readonly string[]): Promise<void> {
  if (hasOwnUserNamespace()) {restoreWorkingDirectory();}
  const options = parseArguments(arguments_);
  if (options.kind === 'help') {
    printHelp();
    return;
  }
  if (options.kind === 'version') {
    process.stdout.write('docker-typescript ' + options.version + '\n');
    return;
  }
  const config = options.config;

  if (process.platform === 'linux') {
    if (isRootless() && !hasOwnUserNamespace() && options.userNamespace !== 'none') {
      if (options.userNamespace === 'subordinate-ids') {
        const reason = await enterUserNamespace(config.dataRoot, process.argv.slice(1), true);
        process.stderr.write(`${cliName}: Containers can only run as root, because ` + reason + '.\n');
      }
      const reason = await enterUserNamespace(config.dataRoot, process.argv.slice(1), false);
      process.stderr.write(`${cliName}: Containers may fail to start with networks, because the daemon has no user namespace of its own: `
        + reason + '.\n');
    }
    const warning = await bridgeNetworkingWarning();
    if (warning) {process.stderr.write(`${cliName}: ` + warning + '\n');}
  }
  // Rootless startup can replace this process. Load the daemon only in the process that will serve requests.
  const engine = await import('./daemon/server.js').then(({ startEngine }) => startEngine(config)).catch(async (error: unknown) => {
    // Nothing else ends the namespace of a daemon that does not start.
    if (hasOwnUserNamespace()) {await releaseUserNamespace(config.dataRoot, 500).catch(() => undefined);}
    throw error;
  });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void engine.close().then(async () => {
      if (hasOwnUserNamespace()) {await releaseUserNamespace(config.dataRoot);}
      process.exitCode = 0;
    }).catch((error: unknown) => {
      process.stderr.write('Shutdown failed: ' + errorMessage(error) + '\n');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  process.stdout.write('Docker TypeScript Engine ' + config.serverVersion + '\n');
  process.stdout.write('API ' + MIN_ENGINE_API_VERSION + '–' + ENGINE_API_VERSION + '\n');
  process.stdout.write('Listening on ' + config.host + '\n');
  process.stdout.write('Data root ' + config.dataRoot + '\n');
}

function printHelp(): void {
  process.stdout.write([
    `Usage: ${cliName} [options]`,
    '',
    'Run a Docker Engine API daemon written in TypeScript.',
    '',
    'Options:',
    '  -H, --host <unix://path|tcp://host:port>  Listener address',
    '      --tls-ca-cert <path>                    CA certificate for TCP clients',
    '      --tls-cert <path>                       Server certificate',
    '      --tls-key <path>                        Server private key',
    '      --data-root <path>                    Persistent engine data directory',
    '      --no-subordinate-ids                  Run rootless containers as the daemon user only',
    '      --ipv6                                Enable IPv6 on the default bridge',
    '      --insecure-registry <host>             Allow an HTTP registry endpoint',
    '      --cdi-spec-dir <path>                  Add a CDI specification directory',
    '      --runc-binary <path>                    OCI runtime executable',
    '      --init-path <path>                     Container init executable',
    '      --log-driver <name>                     Default container logging driver',
    '      --log-opt <key=value>                   Default logging option',
    '      --containerd-address <path>             Use a containerd native snapshotter',
    '      --ctr-binary <path>                     Containerd client executable',
    '  -h, --help                                Show this help',
    '      --version                             Print the installed version',
    '',
    'Example:',
    `  ${cliName} --host unix:///tmp/engine.sock --data-root ./engine-data`,
    '',
  ].join('\n'));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  const message = errorMessage(error);
  process.stderr.write(`${cliName}: ${message}\n`);
  if (message.startsWith('Unknown option:')) {
    process.stderr.write(`Run ${cliName} --help for usage.\n`);
  }
  process.exitCode = 1;
});
