import { createHash } from 'node:crypto';

/** The records of containers name the default bridge with this ID. */
export const DEFAULT_BRIDGE_ID = 'docker-typescript-bridge';

const builtinIds: ReadonlyMap<string, string> = new Map([DEFAULT_BRIDGE_ID, 'host', 'none']
  .map((id) => [id, createHash('sha256').update('docker-typescript network ' + id).digest('hex')]));

/** The ID that clients see. The built-in networks have short IDs in the records, but clients expect 64 digits. */
export function publicNetworkId(id: string): string {return builtinIds.get(id) ?? id;}
