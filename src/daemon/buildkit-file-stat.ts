import { spawn } from 'node:child_process';
import { lstat, readlink, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { globRegex } from '../images/path-patterns.js';
import { readOwnership, rootlessOwnership } from '../images/root-ownership.js';

const readAttributes = `
import os, sys, json, base64, errno
paths = json.load(sys.stdin)
result = []
for path in paths:
    attrs = {}
    try:
        names = os.listxattr(path, follow_symlinks=False)
    except OSError as error:
        if error.errno not in (errno.ENOTSUP, errno.EPERM, errno.EACCES):
            raise
        names = []
    for name in names:
        if name.startswith('com.apple.'):
            continue
        try:
            attrs[name] = base64.b64encode(os.getxattr(path, name, follow_symlinks=False)).decode('ascii')
        except OSError:
            pass
    result.append(attrs)
json.dump(result, sys.stdout)
`;

async function attributes(paths: readonly string[]): Promise<Array<Record<string, Buffer>>> {
  if (!paths.length) {return [];}
  const child = spawn('python3', ['-c', readAttributes], { stdio: ['pipe', 'pipe', 'pipe'] });
  const output: Buffer[] = [];
  let error = '';
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify(paths));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('BuildKit file attributes failed: ' + error.trim())));
  });
  const values = JSON.parse(Buffer.concat(output).toString()) as Array<Record<string, string>>;
  return values.map((entry) => Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, Buffer.from(value, 'base64')])));
}

async function fileStats(root: string, paths: readonly string[], directory: boolean): Promise<object[]> {
  const owners = rootlessOwnership() ? await readOwnership(root) : undefined;
  const attrs = await attributes(paths);
  const seen = new Map<string, string>();
  const entries: object[] = [];
  for (const [index, path] of paths.entries()) {
    const info = await lstat(path, { bigint: true });
    const type = info.isDirectory() ? 0x80000000 : info.isSymbolicLink() ? 0x08000000
      : info.isFIFO() ? 0x02000000 : info.isCharacterDevice() ? 0x04200000 : info.isBlockDevice() ? 0x04000000 : 0;
    const mode = Number(info.mode);
    const permissions = (mode & 0o777) | (mode & 0o4000 ? 0x00800000 : 0)
      | (mode & 0o2000 ? 0x00400000 : 0) | (mode & 0o1000 ? 0x00100000 : 0);
    const owner = owners?.get(relative(root, path).split(sep).join('/'));
    const uid = owner?.uid ?? (owners && Number(info.uid) === process.getuid?.() ? 0 : Number(info.uid));
    const gid = owner?.gid ?? (owners && Number(info.gid) === process.getgid?.() ? 0 : Number(info.gid));
    const name = basename(path);
    const key = info.nlink > 1n && !info.isDirectory() ? info.dev + ':' + info.ino : undefined;
    const linkname = info.isSymbolicLink() ? await readlink(path) : key && directory ? seen.get(key) : undefined;
    if (key && directory && !seen.has(key)) {seen.set(key, name);}
    const device = info.rdev;
    const major = Number(((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n));
    const minor = Number((device & 0xffn) | ((device >> 12n) & 0xffffff00n));
    entries.push({ path: name, mode: (permissions | type) >>> 0, uid, gid, size: info.isDirectory() || (key && linkname && !info.isSymbolicLink()) ? 0 : Number(info.size),
      modTime: info.mtimeNs.toString(), ...(linkname ? { linkname } : {}),
      ...(info.isBlockDevice() || info.isCharacterDevice() ? { devmajor: major, devminor: minor } : {}),
      ...(attrs[index] && Object.keys(attrs[index]!).length ? { xattrs: attrs[index] } : {}) });
  }
  return entries;
}

export async function buildkitFileStat(root: string, path: string): Promise<object> {
  return (await fileStats(root, [path], false))[0]!;
}

export async function buildkitReadDir(root: string, path: string, pattern?: string): Promise<object[]> {
  const match = pattern ? globRegex(pattern) : undefined;
  const names = (await readdir(path)).filter((name) => !match || match.test(name))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return await fileStats(root, names.map((name) => join(path, name)), true);
}
