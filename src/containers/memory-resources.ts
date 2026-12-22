import { detectCgroups } from './cgroup-capabilities.js';
import { ImageEngineError } from '../images/errors.js';

const MIN_MEMORY = 6 * 1024 * 1024;

export async function normalizeMemoryResources(resources: Record<string, unknown>, update = false): Promise<string[]> {
  for (const key of ['Memory', 'MemoryReservation', 'MemorySwap']) {
    const value = resources[key];
    if (value === undefined || value === null) {continue;}
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'MemorySwap' ? -1 : 0)) {
      throw new ImageEngineError(400, key + ' must be a valid integer');
    }
  }
  const memory = typeof resources.Memory === 'number' ? resources.Memory : 0;
  const reservation = typeof resources.MemoryReservation === 'number' ? resources.MemoryReservation : 0;
  if (memory > 0 && memory < MIN_MEMORY) {throw new ImageEngineError(400, 'Minimum memory limit allowed is 6MB');}

  const warnings: string[] = [];
  if (memory > 0 || reservation > 0) {
    const capabilities = await detectCgroups();
    if (memory > 0 && !capabilities.memoryLimit) {
      warnings.push('Your kernel does not support memory limit capabilities or the cgroup is not mounted. Limitation discarded.');
      resources.Memory = 0;
      resources.MemorySwap = -1;
    } else if (memory > 0 && resources.MemorySwap !== -1 && !capabilities.swapLimit) {
      warnings.push('Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.');
      resources.MemorySwap = -1;
    }
    if (reservation > 0 && !capabilities.memoryLimit) {
      warnings.push('Your kernel does not support memory soft limit capabilities or the cgroup is not mounted. Limitation discarded.');
      resources.MemoryReservation = 0;
    }
  }
  const limit = typeof resources.Memory === 'number' ? resources.Memory : 0;
  const swap = typeof resources.MemorySwap === 'number' ? resources.MemorySwap : 0;
  const softLimit = typeof resources.MemoryReservation === 'number' ? resources.MemoryReservation : 0;
  if (limit > 0 && swap > 0 && swap < limit) {
    throw new ImageEngineError(400, 'Minimum memoryswap limit should be larger than memory limit, see usage');
  }
  if (limit === 0 && swap > 0 && !update) {
    throw new ImageEngineError(400, 'You should always set the Memory limit when using Memoryswap limit, see usage');
  }
  if (softLimit > 0 && softLimit < MIN_MEMORY) {
    throw new ImageEngineError(400, 'Minimum memory reservation allowed is 6MB');
  }
  if (limit > 0 && softLimit > limit) {
    throw new ImageEngineError(400, 'Minimum memory limit can not be less than memory reservation limit, see usage');
  }
  if (!update && limit > 0 && swap === 0) {
    if (!Number.isSafeInteger(limit * 2)) {throw new ImageEngineError(400, 'Default memoryswap limit exceeds the supported range');}
    resources.MemorySwap = limit * 2;
  }
  return warnings;
}
