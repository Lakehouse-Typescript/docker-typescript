import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export type UnixDatagram = { send: (message: Buffer) => Promise<void>; close: () => void };

export async function openUnixgram(path: string, journal = false): Promise<UnixDatagram> {
  const helper = fileURLToPath(new URL('./unix-datagram.py', import.meta.url));
  const child: ChildProcessWithoutNullStreams = spawn('python3', [helper, path, ...(journal ? ['--journal'] : [])]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.on('error', () => undefined);
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  const response = async (expected: string): Promise<void> => {
    const result = await lines.next();
    if (result.done || result.value !== expected) {throw new Error(result.value || 'Unix datagram helper closed');}
  };
  try {await response('ready');} catch (error) {child.kill(); throw error;}
  return {
    send: async (message) => {
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(message.length);
      await new Promise<void>((resolve, reject) => child.stdin.write(Buffer.concat([size, message]), (error) => error ? reject(error) : resolve()));
      await response('ok');
    },
    close: () => {child.stdin.end();},
  };
}
