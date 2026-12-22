import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { ImageEngineError } from '../images/errors.js';

export async function resolveInitBinary(configured?: string): Promise<string> {
  const directories = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter);
  const candidates = configured
    ? isAbsolute(configured) || configured.includes('/') ? [resolve(configured)] : directories.map((path) => resolve(path, configured))
    : [...directories.flatMap((path) => ['docker-init', 'tini'].map((name) => resolve(path, name))),
      '/usr/libexec/docker/docker-init', '/usr/lib/docker/docker-init', '/usr/bin/docker-init', '/usr/bin/tini'];
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) {return path;}
    } catch { /* Continue to the next executable. */ }
  }
  throw new ImageEngineError(500, 'Container init executable not found. Configure --init-path or install docker-init.');
}
