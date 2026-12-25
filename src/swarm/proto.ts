import { fileURLToPath } from 'node:url';
import { loadPackageDefinition } from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import type { ServiceDefinition } from '@grpc/grpc-js';

export type SwarmKitServicePackage = Readonly<{
  CA: { service: ServiceDefinition };
  NodeCA: { service: ServiceDefinition };
  Dispatcher: { service: ServiceDefinition };
  LogBroker: { service: ServiceDefinition };
}>;

export const swarmKitApi = loadPackageDefinition(loadSync(fileURLToPath(new URL('./swarmkit.proto', import.meta.url)), {
  defaults: true,
  enums: Number,
  longs: Number,
  oneofs: true,
})) as unknown as { docker: { swarmkit: { v1: SwarmKitServicePackage } } };
