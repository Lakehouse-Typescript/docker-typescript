import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HealthcheckManager, containerHealthInspect, containerHealthStatus, containerHealthSummary,
  effectiveHealthcheck, mergeHealthcheckConfig } from '../dist/containers/health.js';
import { parseHealthcheckInstruction } from '../dist/images/healthcheck.js';

test('Health check instruction durations reject malformed and excessively large values', () => {
  assert.throws(() => parseHealthcheckInstruction('--interval=2seconds CMD true'), { message: 'time: unknown unit "seconds" in duration "2seconds"' });
  assert.throws(() => parseHealthcheckInstruction('--interval=10000000000000000h CMD true'), { message: 'time: invalid duration "10000000000000000h"' });
});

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
  await writeFile(binary, `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst result = fs.readFileSync(${JSON.stringify(resultPath)}, 'utf8');\nfs.copyFileSync(args[args.indexOf('--process') + 1], ${JSON.stringify(processPath)});\nfs.writeFileSync(args[args.indexOf('--pid-file') + 1], String(process.pid));\nif (result === 'large' || result === 'large-slow') { process.stdout.write('x'.repeat(4096)); if (result === 'large') { setTimeout(() => process.stdout.write('y'.repeat(904)), 5); } } else { process.stdout.write(result); }\nif (result === 'signal') { process.kill(process.pid, 'SIGTERM'); } else if (result === 'slow' || result === 'large-slow') { setTimeout(() => {}, 10000); } else if (result !== 'large') { process.exitCode = result === 'fail' ? 1 : 0; }\n`);
  await chmod(binary, 0o700);
  await writeFile(resultPath, 'fail');
  let container = { id: 'container', name: 'example', imageReference: 'image', bundlePath,
    config: { Healthcheck: { Test: ['CMD-SHELL', 'check'], Interval: 10000000, Timeout: 5000000000,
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

test('Health monitoring preserves full output when a timed probe fills its limit', async (t) => {
  // The probe has to fill its limit before the timeout, also on a busy machine.
  const state = await fixture(t, { Timeout: 1000000000, Retries: 1 });
  await writeFile(state.resultPath, 'large-slow');
  await state.manager.start('container');
  await until(() => containerHealthStatus(state.container) === 'unhealthy');
  const result = state.container.state.health.log.at(-1);
  assert.equal(result.output.length, 4096);
  assert.equal(result.output.includes('exceeded timeout'), false);
  await state.manager.stop('container');
});

test('Health startup stops when the container changes state', async (t) => {
  const state = await fixture(t, { StartInterval: 1000000, Interval: 1000000, Retries: 1 });
  const update = state.store.update.bind(state.store);
  state.store.update = async (id, change) => {
    const current = await update(id, change);
    return { ...current, state: { ...current.state, running: false } };
  };
  await state.manager.start('container');
  await delay(50);
  assert.equal(state.container.state.health.log.length, 0);
  await state.manager.pause('missing');
  await state.manager.remove('missing');
});

test('Stopping a probe tolerates a runtime that has already exited', async (t) => {
  const state = await fixture(t, { Timeout: 10000000000 });
  await writeFile(state.resultPath, 'slow');
  await state.manager.start('container');
  const pidDirectory = join(state.store.dataRoot, 'health', 'container');
  let pid, processPidPath;
  await until(() => {
    try {
      processPidPath = join(pidDirectory, readdirSync(pidDirectory).find((file) => file.endsWith('.pid')));
      pid = Number(readFileSync(processPidPath, 'utf8'));
      return Number.isInteger(pid) && pid > 0;
    }
    catch {return false;}
  });
  const kill = process.kill;
  process.kill = (target, signal) => {
    if (Number(target) === pid) {const error = new Error('process already exited'); error.code = 'ESRCH'; throw error;}
    return kill(target, signal);
  };
  try {await state.manager.stop('container');}
  finally {process.kill = kill;}
  assert.equal(containerHealthStatus(state.container), 'starting');
});

test('Health monitor guards stale timers and runtime state changes', async (t) => {
  const state = await fixture(t);
  const healthcheck = effectiveHealthcheck(state.container);
  const monitor = { healthcheck, startedAt: Date.now(), startPeriodEndsAt: Date.now() + 1000, probeSucceeded: false };
  state.manager.schedule('orphan', monitor, 0);
  await state.manager.runProbe('orphan', monitor);
  assert.deepEqual(await state.manager.executeProbe(state.container, monitor), { exitCode: 255, output: '' });
  assert.equal(state.manager.nextInterval(monitor), healthcheck.startIntervalMs);

  state.manager.monitors.set('container', monitor);
  state.manager.schedule('container', monitor, 1);
  state.manager.monitors.delete('container');
  await delay(5);

  const realNow = Date.now;
  const fixedNow = realNow();
  Date.now = () => fixedNow;
  try {
    state.manager.monitors.set('container', monitor);
    state.manager.schedule('container', monitor, 10);
    await delay(25);
    assert.ok(monitor.timer);
    await state.manager.stop('container');
  }
  finally {Date.now = realNow;}

  const update = state.store.update.bind(state.store);
  state.store.update = async (id, change) => {
    const current = await update(id, change);
    const { health: _health, ...latestState } = current.state;
    return { ...current, state: latestState };
  };
  await state.manager.start('container');
  await state.manager.stop('container');
});

test('Health probes stop after container lookup and update races', async (t) => {
  const state = await fixture(t);
  const monitor = { healthcheck: { ...effectiveHealthcheck(state.container), retries: 1 }, startedAt: Date.now(), startPeriodEndsAt: 0, probeSucceeded: false };
  state.manager.monitors.set('gone', monitor);
  state.store.get = async () => undefined;
  await state.manager.runProbe('gone', monitor);
  assert.equal(state.manager.monitors.has('gone'), false);

  const running = { ...state.container, state: { ...state.container.state, running: true, health: undefined } };
  let lookups = 0;
  state.store.get = async () => ++lookups === 1 ? running : undefined;
  state.manager.monitors.set('container', monitor);
  await state.manager.runProbe('container', monitor);
  assert.equal(state.manager.monitors.has('container'), false);

  state.store.get = async () => running;
  state.manager.executeProbe = async () => ({ exitCode: 1, output: 'failed' });
  state.manager.monitors.set('container', monitor);
  let updated;
  state.store.update = async (id, change) => {updated = change(running); return updated;};
  await state.manager.runProbe('container', monitor);
  assert.equal(updated.state.health.status, 'unhealthy');
  await state.manager.stop('container');

  const stopped = { ...running, state: { ...running.state, running: false } };
  state.manager.monitors.set('container', monitor);
  state.store.update = async (id, change) => change(stopped);
  await state.manager.runProbe('container', monitor);
  assert.equal(state.manager.monitors.has('container'), false);
});

test('Health probe startup times out when the runtime never writes its PID', async (t) => {
  const state = await fixture(t);
  const binary = join(state.store.dataRoot, 'runtime-without-pid');
  await writeFile(binary, '#!' + process.execPath + '\nsetTimeout(() => {}, 10000);\n');
  await chmod(binary, 0o700);
  const manager = new HealthcheckManager(state.store, { binary });
  t.after(() => manager.shutdown());
  await manager.start('container');
  const monitor = manager.monitors.get('container');
  assert.ok(monitor);
  const realNow = Date.now;
  let calls = 0;
  Date.now = () => realNow() + (++calls * 31_000);
  let result;
  try {result = await manager.executeProbe(state.container, monitor);}
  finally {Date.now = realNow;}
  assert.equal(result.exitCode, -1);
  assert.match(result.output, /Timed out starting health check/);
  await manager.stop('container');
});

test('Health probe cleanup propagates unexpected PID file and process errors', async (t) => {
  const state = await fixture(t);
  await assert.rejects(state.manager.terminateProbe({
    child: { exitCode: null, signalCode: null, kill() {} }, pidPath: '/dev/null/health.pid',
  }), { code: 'ENOTDIR' });

  await writeFile(state.resultPath, 'slow');
  await state.manager.start('container');
  const pidDirectory = join(state.store.dataRoot, 'health', 'container');
  let pid;
  await until(() => {
    try {
      const pidFile = join(pidDirectory, readdirSync(pidDirectory).find((file) => file.endsWith('.pid')));
      pid = Number(readFileSync(pidFile, 'utf8'));
      return Number.isInteger(pid) && pid > 0;
    }
    catch {return false;}
  });
  const kill = process.kill;
  process.kill = (target, signal) => {
    if (Number(target) === pid) {const error = new Error('unexpected process error'); error.code = 'EINVAL'; throw error;}
    return kill(target, signal);
  };
  try {await assert.rejects(state.manager.stop('container'), { code: 'EINVAL' });}
  finally {process.kill = kill;}
  try {kill(pid, 'SIGKILL');} catch {}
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
