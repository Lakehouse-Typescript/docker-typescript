import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';

export async function bridgeNetworkingWarning(searchPath = process.env.PATH ?? '/usr/bin:/bin'): Promise<string | undefined> {
  for (const directory of searchPath.split(delimiter)) {
    const candidate = resolve(directory || '.', 'ip');
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) {return undefined;}
    } catch { /* Continue searching PATH. */ }
  }
  return 'Bridge networking requires the ip command. Install iproute2 and add ip to PATH.';
}
