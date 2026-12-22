#!/usr/bin/env node
import { startEngine } from './daemon/server.js';
import { ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from './engine/api-version.js';
import { parseArguments } from './cli-options.js';
import { bridgeNetworkingWarning } from './daemon/host-tools.js';

async function main(arguments_: readonly string[]): Promise<void> {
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
    const warning = await bridgeNetworkingWarning();
    if (warning) {process.stderr.write('dockerd-ts: ' + warning + '\n');}
  }
  const engine = await startEngine(config);
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void engine.close().then(() => {
      process.exitCode = 0;
    }, (error: unknown) => {
      process.stderr.write('Shutdown failed: ' + errorMessage(error) + '\n');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const address = engine.server.address();
  process.stdout.write('Docker TypeScript Engine ' + config.serverVersion + '\n');
  process.stdout.write('API ' + MIN_ENGINE_API_VERSION + '–' + ENGINE_API_VERSION + '\n');
  process.stdout.write('Listening on ' + (typeof address === 'string' ? address : config.host) + '\n');
  process.stdout.write('Data root ' + config.dataRoot + '\n');
}

function printHelp(): void {
  process.stdout.write([
    'Usage: dockerd-ts [options]',
    '',
    'Run a Docker Engine API daemon written in TypeScript.',
    '',
    'Options:',
    '  -H, --host <unix://path|tcp://host:port>  Listener address',
    '      --tls-ca-cert <path>                    CA certificate for TCP clients',
    '      --tls-cert <path>                       Server certificate',
    '      --tls-key <path>                        Server private key',
    '      --data-root <path>                    Persistent engine data directory',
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
    '      --version                             Print version',
    '',
  ].join('\n'));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write('dockerd-ts: ' + errorMessage(error) + '\n');
  process.exitCode = 1;
});
