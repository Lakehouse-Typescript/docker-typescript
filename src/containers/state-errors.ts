import { ImageEngineError } from '../error-definitions.js';
import type { StoredContainer } from './types.js';

// Clients and scripts look for these texts, so they are the ones of Docker.

export function containerNotRunning(id: string): ImageEngineError {
  return new ImageEngineError(409, 'container ' + id + ' is not running');
}

/** Refuses to run a command in a container that is stopped or paused. */
export function assertAcceptsExec(container: StoredContainer, reference = container.id): void {
  if (container.state.paused) {
    throw new ImageEngineError(409, 'Container ' + reference + ' is paused, unpause the container before exec');
  }
  if (!container.state.running) {throw containerNotRunning(container.id);}
}
