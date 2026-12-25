import { randomBytes } from 'node:crypto';

const ADJECTIVES = ['bright', 'calm', 'eager', 'gentle', 'jolly', 'keen', 'kind', 'lucky', 'merry', 'swift'];
const ANIMALS = ['badger', 'beaver', 'bobcat', 'dolphin', 'falcon', 'gecko', 'lemur', 'otter', 'panda', 'tiger'];

/** The name of a container or service that the user did not name. */
export function randomName(): string {
  const pick = (values: readonly string[]): string => values[randomBytes(2).readUInt16BE() % values.length]!;
  return pick(ADJECTIVES) + '_' + pick(ANIMALS) + '_' + randomBytes(2).readUInt16BE();
}
