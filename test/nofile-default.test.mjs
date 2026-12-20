import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RuncRuntime } from '../dist/containers/runtime.js';

test('root daemon inherits its host file limit when nofile is not requested', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-nofile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(process, 'getuid', () => 0);
  const rootfsPath = join(root, 'rootfs');
  await mkdir(join(rootfsPath, 'etc'), { recursive: true });
  await writeFile(join(rootfsPath, 'etc', 'passwd'), 'app:x:123:456::/app:/bin/sh\n');
  await writeFile(join(rootfsPath, 'etc', 'group'), 'primary:x:456:app\n');
  const item = {
    id: 'abcdef1234567890', name: 'app', rootfsPath,
    bundlePath: join(root, 'bundle'), pidPath: join(root, 'run', 'pid'),
    path: '/bin/sh', args: [], mounts: [], links: [],
    config: { User: 'app:primary', Hostname: 'app', WorkingDir: '/app' },
    imageConfig: { config: {} }, hostConfig: { LogConfig: { Type: 'none', Config: {} } },
    network: { mode: 'none', namespacePath: '', networkId: 'none', ports: {} },
  };
  const store = { dataRoot: root, async get() { return { hostConfig: { IpcMode: 'private' } }; } };
  const runtime = new RuncRuntime(store, { cdiSpecDirs: [] });
  await runtime.createBundle(item);
  const spec = JSON.parse(await readFile(join(item.bundlePath, 'config.json'), 'utf8'));
  assert.equal(spec.process.rlimits.some((limit) => limit.type === 'RLIMIT_NOFILE'), false);
});
