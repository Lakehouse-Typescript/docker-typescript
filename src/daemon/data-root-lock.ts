import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export async function lockDataRoot(dataRoot: string): Promise<Readonly<{ close(): Promise<void> }>> {
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const file = await open(join(dataRoot, '.daemon.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    // flock locks the shared open file description. The parent keeps it open
    // until shutdown, and the kernel releases it if the process exits.
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn('flock', ['--nonblock', '--conflict-exit-code', '73', '3'],
        { stdio: ['ignore', 'ignore', 'pipe', file.fd],
          env: { ...process.env, PATH: [process.env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(delimiter) } });
      let diagnostic = '';
      child.stderr?.on('data', (chunk: Buffer) => {if (diagnostic.length < 4096) {diagnostic += chunk.toString();}});
      child.once('error', reject);
      child.once('close', (status) => status === 0 || status === 73
        ? resolve(status) : reject(new Error('Could not lock data directory' + (diagnostic ? ': ' + diagnostic.trim() : ''))));
    });
    if (code === 73) {throw new Error('Data directory is already in use: ' + dataRoot);}
    return { close: () => file.close() };
  } catch (error) {
    await file.close();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {throw new Error('The flock command is required to lock the data directory', { cause: error });}
    throw error;
  }
}
