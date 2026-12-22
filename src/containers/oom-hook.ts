import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const OOM_HOOK_PID = '.oom-hook-pid';
export const OOM_HOOK_READY = '.oom-hook-ready';

async function run(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
  const state = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { pid?: unknown; bundle?: unknown };
  if (typeof state.bundle !== 'string' || !Number.isSafeInteger(state.pid) || (state.pid as number) < 1) {return;}
  await writeFile(join(state.bundle, OOM_HOOK_PID), String(state.pid), { flag: 'wx', mode: 0o600 });
  const ready = join(state.bundle, OOM_HOOK_READY);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {await access(ready); return;} catch {await delay(10);}
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void run().catch(() => undefined);
}
