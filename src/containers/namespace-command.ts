import { readlink } from 'node:fs/promises';

export async function networkNamespaceArgs(args: readonly string[]): Promise<readonly string[]> {
  if ((process.getuid?.() ?? 0) === 0) {return args;}
  const targetIndex = args.indexOf('--target');
  const target = targetIndex < 0 ? undefined : args[targetIndex + 1];
  if (!target) {return args;}
  const [currentUser, targetUser] = await Promise.all([
    readlink('/proc/self/ns/user').catch(() => ''),
    readlink('/proc/' + target + '/ns/user').catch(() => ''),
  ]);
  return currentUser && currentUser === targetUser ? args : ['--user', '--preserve-credentials', ...args];
}
