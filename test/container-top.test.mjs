import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { ContainerEngine } from '../dist/containers/engine.js';
import { parseProcessList, readProcessList } from '../dist/containers/top.js';

test('Container top runs ps on the host and rejects stopped containers', {
  skip: process.platform !== 'linux', timeout: 15000,
}, async (t) => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  const container = { state: { running: true, pid: child.pid } };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
    runtime: { async refreshState() {return container;} },
  });
  assert.deepEqual(await engine.top('example', '-o pid,comm'), { Titles: ['PID', 'COMMAND'], Processes: [[String(child.pid), 'sleep']] });
  const full = await engine.top('example');
  assert.deepEqual(full.Titles, ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD']);
  assert.equal(full.Processes.length, 1);
  assert.equal(full.Processes[0].at(-1), 'sleep 30');
  assert.deepEqual((await engine.top('example', 'aux')).Titles,
    ['USER', 'PID', '%CPU', '%MEM', 'VSZ', 'RSS', 'TTY', 'STAT', 'START', 'TIME', 'COMMAND']);
  await assert.rejects(engine.top('example', '-o comm'), { statusCode: 500, message: "Couldn't find PID field in ps output" });
  await assert.rejects(engine.top('example', '-o comm=PIDS,pid'), { statusCode: 400, message: 'specifying "comm=PIDS,pid" is not allowed' });
  await assert.rejects(engine.top('example', '--no-such-option'), { statusCode: 500, message: /^ps: / });
  container.state.running = false;
  await assert.rejects(engine.top('example'), { statusCode: 409 });
});

test('Process lists keep only the processes of the container', () => {
  const output = '  PID TTY      CMD\n   10 ?        sleep 1 2\n    - ?        -\n   11 ?        other\n    - ?        -\n';
  assert.deepEqual(parseProcessList(output, new Set([10])),
    { Titles: ['PID', 'TTY', 'CMD'], Processes: [['10', '?', 'sleep 1 2'], ['-', '?', '-']] });
});

test('Process lists do not need the ps command', { skip: process.platform !== 'linux' }, async () => {
  const custom = await readProcessList([process.pid], '--format=pid=PROCESS,ppid,comm,time');
  assert.deepEqual(custom.Titles, ['PROCESS', 'PPID', 'COMM', 'TIME']);
  assert.equal(custom.Processes.length, 1);
  assert.deepEqual(custom.Processes[0].slice(0, 2), [String(process.pid), String(process.ppid)]);
  assert.match(custom.Processes[0][3], /^\d+:\d{2}:\d{2}$/);
  assert.deepEqual((await readProcessList([process.pid], '-ef')).Titles, ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD']);
});
