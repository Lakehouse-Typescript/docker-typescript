import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HealthcheckManager, containerHealthInspect, containerHealthStatus, containerHealthSummary,
  effectiveHealthcheck, mergeHealthcheckConfig } from '../dist/containers/health.js';

async function until(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) {return;}
    await delay(10);
  }
  assert.fail('Health check did not reach the expected state');
}

async function fixture(t, check = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-health-'));
  const bundlePath = join(root, 'bundle');
  await mkdir(bundlePath);
  await writeFile(join(bundlePath, 'config.json'), JSON.stringify({ process: { terminal: true, consoleSize: { width: 80 }, env: ['A=B'] } }));
  const binary = join(root, 'runtime');
  const resultPath = join(root, 'result');
  const processPath = join(root, 'process.json');
  await writeFile(binary, `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst result = fs.readFileSync(${JSON.stringify(resultPath)}, 'utf8');\nfs.copyFileSync(args[args.indexOf('--process') + 1], ${JSON.stringify(processPath)});\nfs.writeFileSync(args[args.indexOf('--pid-file') + 1], String(process.pid));\nprocess.stdout.write(result === 'large' ? 'x'.repeat(5000) : result);\nif (result === 'signal') { process.kill(process.pid, 'SIGTERM'); } else if (result === 'slow') { setTimeout(() => {}, 10000); } else { process.exitCode = result === 'fail' ? 1 : 0; }\n`);
  await chmod(binary, 0o700);
  await writeFile(resultPath, 'fail');
  let container = { id: 'container', name: 'example', imageReference: 'image', bundlePath,
    config: { Healthcheck: { Test: ['CMD-SHELL', 'check'], Interval: 10000000, Timeout: 100000000,
      StartInterval: 10000000, Retries: 2, ...check } }, imageConfig: { config: {} },
    state: { running: true, startedAt: new Date().toISOString() } };
  const store = { dataRoot: root, async get() {return container;},
    async update(id, change) {container = change(container); return container;} };
  const events = [];
  const manager = new HealthcheckManager(store, { binary }, { emit(...args) {events.push(args);} });
  await manager.initialize();
  t.after(async () => {await manager.shutdown(); await rm(root, { recursive: true, force: true });});
  return { manager, resultPath, processPath, events, store, get container() {return container;} };
}

test('Health check configuration inherits defaults and validates commands and durations', () => {
  const inherited = { Test: ['CMD', 'check'], Interval: 2000000, Retries: 4 };
  assert.deepEqual(mergeHealthcheckConfig(undefined, inherited), inherited);
  assert.deepEqual(mergeHealthcheckConfig({ Test: [], Interval: 0, Timeout: 3000000 }, inherited),
    { Test: ['CMD', 'check'], Interval: 2000000, Timeout: 3000000, Retries: 4 });
  assert.deepEqual(mergeHealthcheckConfig({ Test: ['NONE'] }, inherited).Test, ['NONE']);
  for (const value of [null, { Test: 'bad' }, { Test: ['NONE', 'x'] }, { Test: ['CMD'] },
    { Test: ['CMD-SHELL', ''] }, { Test: ['unknown'] }, { Interval: 1 }, { Timeout: -1 }, { Retries: 1.2 }]) {
    assert.throws(() => mergeHealthcheckConfig(value, inherited), undefined, JSON.stringify(value));
  }
  const container = { config: { Healthcheck: { Test: ['NONE'] } }, imageConfig: { config: { Healthcheck: inherited } }, state: { running: true } };
  assert.equal(effectiveHealthcheck(container), undefined);
  assert.equal(containerHealthStatus(container), 'none');
  assert.equal(containerHealthInspect(container), null);
});

test('Health monitoring transitions through startup, healthy, unhealthy and recovery', async (t) => {
  const state = await fixture(t, { StartPeriod: 5000000000 });
  await state.manager.start('container');
  await until(() => state.container.state.health?.log.length >= 1);
  assert.equal(containerHealthStatus(state.container), 'starting');
  assert.equal(state.container.state.health.failingStreak, 0);
  await writeFile(state.resultPath, 'pass');
  await until(() => containerHealthStatus(state.container) === 'healthy');
  await writeFile(state.resultPath, 'fail');
  await until(() => containerHealthStatus(state.container) === 'unhealthy');
  assert.equal(containerHealthSummary(state.container).FailingStreak, 2);
  await writeFile(state.resultPath, 'large');
  await until(() => containerHealthStatus(state.container) === 'healthy');
  await state.manager.pause('container');
  const inspect = containerHealthInspect(state.container);
  assert.ok(inspect.Log.length <= 5);
  assert.equal(inspect.Log.at(-1).Output.length, 4096);
  assert.ok(state.events.some((event) => event[1] === 'health_status: unhealthy'));
  await state.manager.resume('container');
  assert.equal(containerHealthStatus(state.container), 'healthy');
  await state.manager.remove('container');
});

test('Health monitoring records timeouts and stops running probes', async (t) => {
  const state = await fixture(t, { Timeout: 30000000, Retries: 1 });
  await writeFile(state.resultPath, 'slow');
  await state.manager.start('container');
  await until(() => containerHealthStatus(state.container) === 'unhealthy');
  const result = state.container.state.health.log.at(-1);
  assert.equal(result.exitCode, -1);
  assert.match(result.output, /exceeded timeout/);
  await state.manager.stop('container');
});

test('Health monitoring records runtime startup failures and early exits', async (t) => {
  const state = await fixture(t, { Retries: 1 });
  const root = state.store.dataRoot;
  const binary = join(root, 'early-exit');
  await writeFile(binary, '#!' + process.execPath + '\nprocess.stderr.write("runtime stopped"); process.exitCode = 17;\n');
  await chmod(binary, 0o700);
  const manager = new HealthcheckManager(state.store, { binary: join(root, 'missing-runtime') });
  t.after(() => manager.shutdown());
  await manager.start('container');
  await until(() => containerHealthStatus(state.container) === 'unhealthy');
  assert.equal(state.container.state.health.log.at(-1).exitCode, -1);
  assert.match(state.container.state.health.log.at(-1).output, /ENOENT/);
  await manager.stop('container');

  const early = new HealthcheckManager(state.store, { binary });
  t.after(() => early.shutdown());
  await early.start('container');
  await until(() => state.container.state.health.log.at(-1)?.exitCode === 17);
  assert.equal(state.container.state.health.log.at(-1).output, 'runtime stopped');
  await early.stop('container');

  await state.store.update('container', (container) => ({ ...container, bundlePath: join(root, 'missing-bundle') }));
  await early.start('container');
  await until(() => state.container.state.health.log.at(-1)?.output.includes('missing-bundle'));
  assert.equal(state.container.state.health.log.at(-1).exitCode, -1);
  await early.stop('container');
});

test('Health probes honor command and shell arguments and report signal exits', async (t) => {
  for (const [testCommand, shell, expected] of [
    [['CMD', '/check', '--ready'], undefined, ['/check', '--ready']],
    [['CMD-SHELL', 'check --ready'], ['/custom/sh', '-c'], ['/custom/sh', '-c', 'check --ready']],
  ]) {
    const state = await fixture(t, { Test: testCommand, Retries: 1 });
    await state.store.update('container', (container) => ({ ...container,
      config: { ...container.config, ...(shell ? { Shell: shell } : {}) },
      state: { ...container.state, running: false, startedAt: 'invalid' },
    }));
    await state.manager.start('container');
    assert.equal(containerHealthStatus(state.container), 'none');
    await state.store.update('container', (container) => ({ ...container, state: { ...container.state, running: true } }));
    await writeFile(state.resultPath, 'signal');
    await state.manager.start('container');
    await until(() => containerHealthStatus(state.container) === 'unhealthy');
    await state.manager.stop('container');
    const processConfig = JSON.parse(await readFile(state.processPath, 'utf8'));
    assert.deepEqual(processConfig.args, expected);
    assert.equal(processConfig.terminal, false);
    assert.equal(processConfig.consoleSize, undefined);
    assert.equal(state.container.state.health.log.at(-1).exitCode, 143);
  }
});
