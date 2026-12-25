import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { isKillSignal, normalizeSignal, RuncRuntime } from '../dist/containers/runtime.js';
import { ContainerStore } from '../dist/containers/store.js';
import { initialContainerState } from '../dist/containers/types.js';
import { readLogBatch } from './fixtures/log-batch.mjs';

test('Runtime lifecycle tracks a supervised process and resource updates', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-runtime-lifecycle-'));
  const binary = join(root, 'runtime');
  const statePath = join(root, 'runtime-state.json');
  const updates = join(root, 'updates.json');
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const root = ${JSON.stringify(root)};
const statePath = root + '/runtime-state.json';
const args = process.argv.slice(2);
const operation = args.find((arg) => ['run', 'state', 'delete', 'kill', 'pause', 'resume', 'update'].includes(arg));
const read = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = (state) => fs.writeFileSync(statePath, JSON.stringify(state));
switch (operation) {
  case 'run': {
    const pidPath = args[args.indexOf('--pid-file') + 1];
    fs.mkdirSync(root + '/runc/fixture', { recursive: true });
    save({ status: 'running', pid: process.pid });
    fs.writeFileSync(pidPath, String(process.pid));
    process.stdout.write('ready\\n');
    process.stdin.on('data', (chunk) => process.stdout.write(chunk));
    setInterval(() => {}, 1000);
    break;
  }
  case 'state': process.stdout.write(JSON.stringify(read())); break;
  case 'delete': fs.rmSync(statePath, { force: true }); fs.rmSync(root + '/runc/fixture', { recursive: true, force: true }); break;
  case 'pause': save({ ...read(), status: 'paused' }); break;
  case 'resume': save({ ...read(), status: 'running' }); break;
  case 'kill': {
    const current = read();
    save({ status: 'stopped', pid: 0 });
    process.kill(current.pid, args[args.indexOf('kill') + 2]);
    break;
  }
  case 'update': fs.copyFileSync(args[args.indexOf('--resources') + 1], root + '/updates.json'); break;
  default: process.exitCode = 1;
}
`);
  await chmod(binary, 0o700);
  const store = new ContainerStore(root);
  await store.initialize();
  const rootfsPath = join(root, 'rootfs');
  const bundlePath = join(root, 'bundle');
  await mkdir(rootfsPath);
  const container = { id: 'fixture', name: 'fixture', createdAt: new Date().toISOString(), imageReference: 'fixture',
    imageId: 'image', imageConfig: { config: {} }, rootfsPath, bundlePath, path: '/bin/sh', args: [],
    stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'), runtimeLogPath: join(root, 'runtime.log'),
    pidPath: join(root, 'pid'), config: { OpenStdin: true }, hostConfig: { LogConfig: { Type: 'json-file', Config: {} } },
    networkingConfig: {}, network: { mode: 'host', ports: {} }, mounts: [], links: [], state: initialContainerState() };
  await store.create(container);
  const events = [];
  const runtime = new RuncRuntime(store, { binary, cdiSpecDirs: [] }, async (id) => events.push(['exit', id]),
    async (id) => events.push(['start', id]), (current, signal) => events.push(['signal', current.id, signal]));
  t.after(async () => {
    const current = await store.get(container.id).catch(() => undefined);
    if (current?.state.running) {await runtime.stop(current, 'SIGKILL', 0).catch(() => undefined);}
    await rm(root, { recursive: true, force: true });
  });
  await runtime.createBundle(container);
  let current = await runtime.start(container);
  assert.equal(current.state.running, true);
  assert.ok(current.state.pid > 1);
  await assert.rejects(runtime.start(current), { statusCode: 304 });
  assert.ok(runtime.stdin(container.id));
  await new Promise((resolve, reject) => runtime.stdin(container.id).write('input\n', (error) => error ? reject(error) : resolve()));
  current = await runtime.pause(current);
  assert.equal(current.state.paused, true);
  assert.equal((await runtime.refreshState(container.id)).state.status, 'paused');
  current = await runtime.resume(current);
  assert.equal(current.state.paused, false);
  await assert.rejects(runtime.resume(current), { statusCode: 500 });
  await runtime.updateResources(current, { Memory: 1048576 }, ['Memory']);
  assert.equal(JSON.parse(await readFile(updates, 'utf8')).memory.limit, 1048576);
  await runtime.signal(current, 'SIGTERM');
  await runtime.waitAfterKill(container.id);
  current = await store.get(container.id);
  assert.equal(current.state.status, 'exited');
  assert.equal(current.state.running, false);
  assert.equal(current.state.exitCode, 143);
  assert.match(Buffer.concat((await readLogBatch(container, [1])).map(({ content }) => content)).toString(), /ready/);
  current = await runtime.start(current);
  current = await runtime.stop(current, 'SIGTERM', 2);
  assert.equal(current.state.manuallyStopped, true);
  assert.equal(current.state.running, false);
  assert.deepEqual(events.filter(([name]) => name === 'start'), [['start', 'fixture'], ['start', 'fixture']]);
  assert.equal(events.filter(([name]) => name === 'exit').length, 2);
  await runtime.remove(current);
  await assert.rejects(readFile(statePath), { code: 'ENOENT' });
});

test('Signal names and real-time ranges normalize consistently', () => {
  for (const [input, output] of [['term', 'SIGTERM'], ['sigcld', 'SIGCHLD'], ['IOT', 'SIGABRT'],
    ['POLL', 'SIGIO'], ['9', '9'], ['RTMIN', '34'], ['SIGRTMIN+15', '49'], ['RTMAX-14', '50']]) {
    assert.equal(normalizeSignal(input), output);
  }
  assert.equal(isKillSignal('9'), true);
  assert.equal(isKillSignal('TERM'), false);
  for (const signal of ['RTMIN-1', 'RTMAX+1', 'RTMIN+16', 'RTMAX-15', '0', 'invalid signal']) {
    assert.throws(() => normalizeSignal(signal), { statusCode: 400 });
  }
});
