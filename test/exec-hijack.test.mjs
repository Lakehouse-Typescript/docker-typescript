import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ExecManager } from '../dist/containers/exec.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-exec-hijack-'));
  const bundlePath = join(root, 'bundle');
  await mkdir(bundlePath);
  await writeFile(join(bundlePath, 'config.json'), JSON.stringify({ process: { env: [], cwd: '/' } }));
  const binary = join(root, 'runtime');
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const pid = args[args.indexOf('--pid-file') + 1];
fs.writeFileSync(pid, String(process.pid));
process.stdin.pipe(process.stdout);
process.stderr.write('diagnostic');
`);
  await chmod(binary, 0o700);
  const container = { id: 'container', bundlePath, rootfsPath: root, state: { running: true, paused: false },
    config: {}, imageConfig: { config: {} } };
  const manager = new ExecManager({ dataRoot: root }, { binary }, async () => container);
  await manager.initialize();
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, manager, container };
}

test('Hijacked exec streams initial and subsequent stdin with multiplexed output', { timeout: 10000 }, async (t) => {
  const { manager, container } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['echo-input'], AttachStdin: true, AttachStdout: true, AttachStderr: true });
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    void manager.startHijacked(Id, {}, socket, Buffer.from('first-')).catch((error) => socket.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = connect(server.address().port, '127.0.0.1');
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    client.on('data', (chunk) => chunks.push(chunk));
    client.once('end', resolve);
    client.once('error', reject);
  });
  await once(client, 'connect');
  client.end('second');
  await finished;
  const response = Buffer.concat(chunks);
  const split = response.indexOf('\r\n\r\n');
  assert.match(response.subarray(0, split).toString(), /101 UPGRADED/);
  const frames = [];
  for (let offset = split + 4; offset < response.length;) {
    const length = response.readUInt32BE(offset + 4);
    frames.push([response[offset], response.subarray(offset + 8, offset + 8 + length).toString()]);
    offset += 8 + length;
  }
  assert.equal(frames.filter(([stream]) => stream === 1).map(([, data]) => data).join(''), 'first-second');
  assert.equal(frames.filter(([stream]) => stream === 2).map(([, data]) => data).join(''), 'diagnostic');
  for (let attempt = 0; attempt < 100 && (await manager.inspect(Id)).Running; attempt++) {await delay(10);}
  assert.equal((await manager.inspect(Id)).ExitCode, 0);
});

test('Exec start rechecks container state and validates TTY settings', async (t) => {
  const { manager, container } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['echo-input'], Tty: true, ConsoleSize: [40, 100] });
  await assert.rejects(manager.resize(Id, 24, 80), { statusCode: 409 });
  await assert.rejects(manager.startHijacked(Id, { Tty: false }, {}, Buffer.alloc(0)), { statusCode: 400 });
  container.state.paused = true;
  await assert.rejects(manager.startHijacked(Id, { Tty: true }, {}, Buffer.alloc(0)), { statusCode: 409 });
  container.state.paused = false;
  container.state.running = false;
  await assert.rejects(manager.startHijacked(Id, { Tty: true }, {}, Buffer.alloc(0)), { statusCode: 409 });
  await assert.rejects(manager.create({ ...container, state: { running: true } },
    { Cmd: ['echo-input'], Tty: true, ConsoleSize: [-1, 80] }), { statusCode: 400 });
});

test('Exec resumes output after the client drains a full buffer', { timeout: 10000 }, async (t) => {
  const { root, manager, container } = await fixture(t);
  await writeFile(join(root, 'runtime'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('--pid-file') + 1], String(process.pid));
// More than the daemon holds back until the process has started.
process.stdout.write(Buffer.alloc(3 * 1024 * 1024, 0x61));
`);
  const { Id } = await manager.create(container, { Cmd: ['output'], AttachStdout: true });
  const frames = [];
  let drained = false;
  let finish;
  const finished = new Promise((resolve) => {finish = resolve;});
  class SlowClient extends EventEmitter {
    write(chunk) {
      if (typeof chunk === 'string') {assert.match(chunk, /101 UPGRADED/); return true;}
      frames.push(chunk);
      if (!drained) {
        assert.equal(frames.length, 1);
        setTimeout(() => {drained = true; this.emit('drain');}, 20);
        return false;
      }
      return true;
    }
    resume() {}
    end() {finish();}
  }
  const client = new SlowClient();
  await manager.startHijacked(Id, {}, client, Buffer.alloc(0));
  await finished;
  assert.equal(drained, true);
  assert.equal(client.listenerCount('drain'), 0);
  const output = Buffer.concat(frames.map((frame) => {
    assert.equal(frame[0], 1);
    assert.equal(frame.readUInt32BE(4), frame.length - 8);
    return frame.subarray(8);
  }));
  assert.deepEqual(output, Buffer.alloc(3 * 1024 * 1024, 0x61));
  assert.equal((await manager.inspect(Id)).ExitCode, 0);
});
