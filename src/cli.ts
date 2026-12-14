#!/usr/bin/env node
import { defaultEngineConfig, type EngineConfig } from './daemon/config.js';
import { startEngine } from './daemon/server.js';
import { ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from './engine/api-version.js';
import { resolve } from 'node:path';

async function main(arguments_: readonly string[]): Promise<void> {
  const config = parseArguments(arguments_);
  if (config === null) {
    return;
  }

  const engine = await startEngine(config);
  const address = engine.server.address();
  process.stdout.write('Docker TypeScript Engine ' + config.serverVersion + '\n');
  process.stdout.write('API ' + MIN_ENGINE_API_VERSION + '–' + ENGINE_API_VERSION + '\n');
  process.stdout.write('Listening on ' + (typeof address === 'string' ? address : config.host) + '\n');
  process.stdout.write('Data root ' + config.dataRoot + '\n');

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
}

function parseArguments(arguments_: readonly string[]): EngineConfig | null {
  const config = defaultEngineConfig();
  let host = config.host;
  let dataRoot = config.dataRoot;
  let ipv6 = config.ipv6;
  const insecureRegistries = [...config.insecureRegistries];
  const cdiSpecDirs = [...config.cdiSpecDirs];
  let runcBinary = config.runcBinary;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === undefined) {
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      printHelp();
      return null;
    }
    if (argument === '--version') {
      process.stdout.write('docker-typescript ' + config.serverVersion + '\n');
      return null;
    }
    if (argument === '--ipv6') {
      ipv6 = true;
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
    throw new TypeError('Unknown option: ' + argument);
  }

  return { ...config, host, dataRoot, ipv6, insecureRegistries, cdiSpecDirs: [...new Set(cdiSpecDirs)], runcBinary };
}

function requireValue(arguments_: readonly string[], index: number, option: string): string {
  const value = arguments_[index + 1];
  if (!value || value.startsWith('--')) {
    throw new TypeError('Option ' + option + ' requires a value');
  }
  return value;
}

function printHelp(): void {
  process.stdout.write([
    'Usage: dockerd-ts [options]',
    '',
    'Run a Docker Engine API daemon written in TypeScript.',
    '',
    'Options:',
    '  -H, --host <unix://path|tcp://host:port>  Listener address',
    '      --data-root <path>                    Persistent engine data directory',
    '      --ipv6                                Enable IPv6 on the default bridge',
    '      --insecure-registry <host>             Allow an HTTP registry endpoint',
    '      --cdi-spec-dir <path>                  Add a CDI specification directory',
    '      --runc-binary <path>                    OCI runtime executable',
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
