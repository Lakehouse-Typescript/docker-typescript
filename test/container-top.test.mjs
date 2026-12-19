import assert from 'node:assert/strict';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';

test('Container top formats process columns and rejects stopped containers', {
  skip: process.platform !== 'linux', timeout: 15000,
}, async () => {
  const container = { state: { running: true, pid: process.pid } };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
    runtime: { async refreshState() {return container;} },
  });
  const custom = await engine.top('example', '--format=pid=PROCESS,ppid,comm,time');
  assert.deepEqual(custom.Titles, ['PROCESS', 'PPID', 'COMM', 'TIME']);
  const own = custom.Processes.find(([pid]) => pid === String(process.pid));
  assert.ok(own);
  assert.ok(Number(own[1]) > 0);
  assert.ok(own[2]);
  assert.match(own[3], /^\d+:\d{2}:\d{2}$/);

  assert.deepEqual((await engine.top('example', 'aux')).Titles,
    ['USER', 'PID', '%CPU', '%MEM', 'VSZ', 'RSS', 'TTY', 'STAT', 'START', 'TIME', 'COMMAND']);
  assert.deepEqual((await engine.top('example')).Titles, ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD']);
  container.state.running = false;
  await assert.rejects(engine.top('example'), { statusCode: 409 });
});
