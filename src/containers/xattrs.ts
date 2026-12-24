import { spawn } from 'node:child_process';

const attributeProgram = `
import json, os, sys
mode, source, target = sys.argv[1:4]
def attrs(path):
    try:
        return {name: os.getxattr(path, name, follow_symlinks=False)
                for name in os.listxattr(path, follow_symlinks=False)}
    except OSError as error:
        if error.errno in (1, 13, 95):
            return {}
        raise
if mode == 'compare':
    for path in sys.stdin.buffer.read().split(b'\\0'):
        if not path:
            continue
        before = attrs(os.path.join(os.fsencode(source), path))
        after = attrs(os.path.join(os.fsencode(target), path))
        if before != after:
            sys.stdout.buffer.write((b'1' if before.keys() - after.keys() else b'0') + path + b'\\0')
else:
    moved = {os.fsencode(key): os.fsencode(value) for key, value in json.loads(sys.stdin.buffer.read() or b'{}').items()}
    root = os.fsencode(source)
    for directory, dirs, files in os.walk(root, followlinks=False):
        relative = os.path.relpath(directory, root)
        base = os.path.join(os.fsencode(target), moved.get(relative, relative))
        for name in dirs:
            child = os.path.normpath(os.path.join(relative, name))
            if relative in moved and child not in moved:
                moved[child] = os.path.join(moved[relative], name)
        for name in dirs + files:
            path = os.path.join(directory, name)
            if name.startswith(b'.wh.'):
                continue
            values = attrs(path)
            if values:
                child = os.path.normpath(os.path.join(relative, name))
                destination = os.path.join(os.fsencode(target), moved[child]) if child in moved else os.path.join(base, name)
                for key, value in values.items():
                    os.setxattr(destination, key, value, follow_symlinks=False)
`;

async function runAttributes(mode: 'compare' | 'copy', source: string, target: string, input: string, signal?: AbortSignal): Promise<string[]> {
  const child = spawn('python3', ['-c', attributeProgram, mode, source, target], { stdio: ['pipe', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
  const output: Buffer[] = [];
  let error = '';
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
  child.stdin.on('error', () => undefined);
  child.stdin.end(input);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Filesystem attributes failed: ' + error.trim())));
  });
  return Buffer.concat(output).toString().split('\0').filter(Boolean);
}

export async function changedExtendedAttributes(source: string, target: string, paths: readonly string[], signal?: AbortSignal):
  Promise<readonly Readonly<{ path: string; removed: boolean }>[]> {
  const changes = paths.length ? await runAttributes('compare', source, target, paths.join('\0') + '\0', signal) : [];
  return changes.map((change) => ({ path: change.slice(1), removed: change[0] === '1' }));
}

/** Copies attributes to the same paths in `target`, except below directories that `moved` maps elsewhere. */
export async function copyExtendedAttributes(source: string, target: string, moved: Readonly<Record<string, string>> = {}): Promise<void> {
  await runAttributes('copy', source, target, JSON.stringify(moved));
}
