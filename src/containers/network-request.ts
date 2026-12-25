import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Runs inside the namespaces of a container that is about to start, and waits until the daemon has set up its network.
 * /proc still belongs to the host at that point, so the process ID is the one that the daemon sees. The hook counts
 * against the memory limit of the container, which a shell hardly touches.
 */
const REQUEST_SCRIPT = `
read -r pid rest < /proc/self/stat
echo "$pid" > "$1.tmp" && mv "$1.tmp" "$1" || exit 1
tries=0
while [ ! -e "$1.done" ]; do
  tries=$((tries + 1))
  if [ "$tries" -gt 3000 ]; then echo 'network hook: The daemon did not set up the network' >&2; exit 1; fi
  sleep 0.02
done
if [ -s "$1.done" ]; then cat "$1.done" >&2; exit 1; fi
`;

export function networkRequestHook(requestPath: string, searchPath: string): Readonly<{ path: string; args: readonly string[]; env: readonly string[] }> {
  return { path: '/bin/sh', args: ['sh', '-c', REQUEST_SCRIPT, 'network-hook', requestPath], env: ['PATH=' + searchPath] };
}

/** Removes what an earlier start left behind. */
export async function clearNetworkRequest(requestPath: string): Promise<void> {
  await Promise.all(['', '.tmp', '.done', '.done.tmp'].map((suffix) => rm(requestPath + suffix, { force: true })));
}

/** Waits for the hook of a container and configures the network of the process that it names. */
export async function answerNetworkRequest(requestPath: string, configure: (pid: number) => Promise<void>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const pid = Number((await readFile(requestPath, 'utf8').catch(() => '')).trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      const failure = await configure(pid).then(() => '', (error: unknown) => 'network hook: ' + (error instanceof Error ? error.message : String(error)) + '\n');
      await writeFile(requestPath + '.done.tmp', failure, { mode: 0o600 });
      await rename(requestPath + '.done.tmp', requestPath + '.done');
      return;
    }
    try {await delay(10, undefined, { ref: false, signal });}
    catch (error) {if (!signal.aborted) {throw error;}}
  }
}
