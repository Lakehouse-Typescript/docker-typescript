import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect, createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { consoleBridgePaths } from '../dist/containers/console-bridge.js';
import { ExecManager } from '../dist/containers/exec.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-exec-'));
  const bundlePath = join(root, 'bundle');
  const rootfsPath = join(root, 'rootfs');
  await mkdir(bundlePath);
  await mkdir(join(rootfsPath, 'etc'), { recursive: true });
  await writeFile(join(bundlePath, 'config.json'), JSON.stringify({ process: { env: [], terminal: false, cwd: '/' } }));
  await writeFile(join(rootfsPath, 'etc', 'passwd'), 'app:x:123:456::/:/bin/sh\n');
  await writeFile(join(rootfsPath, 'etc', 'group'), 'team:x:789:\n');
  const binary = join(root, 'runtime');
  const childScript = 'const fs = require("node:fs"); const mode = process.argv[2];'
    + 'if (mode === "verbose") {const bytes = Buffer.alloc(1024 * 1024, "x"); let offset = 0;'
    + 'while (offset < bytes.length) {offset += fs.writeSync(2, bytes, offset, bytes.length - offset);}'
    + 'fs.writeFileSync(process.argv[1] + ".ready", "ready");}'
    + 'const timer = setInterval(() => {if (fs.existsSync(process.argv[1])) {clearInterval(timer);'
    + 'if (mode === "signal") {process.kill(process.pid, "SIGTERM");} else {process.exit(mode === "fail" ? 7 : 0);}}}, 10);'
    + 'setTimeout(() => process.exit(125), 30000).unref();';
  await writeFile(binary, `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst spec = JSON.parse(fs.readFileSync(args[args.indexOf('--process') + 1]));\nconst pidPath = args[args.indexOf('--pid-file') + 1];\nif (spec.args[0] === 'runtime-error') { process.stderr.write('runtime failed'); process.exit(1); }\nif (args.includes('--detach')) {\n  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}, pidPath + '.release', spec.args[0]], { stdio: ['ignore', 'ignore', 2] });\n  fs.writeFileSync(pidPath, String(child.pid)); child.unref();\n} else {\n  fs.writeFileSync(pidPath, String(process.pid)); process.stdout.write('out'); process.stderr.write('err');\n  setTimeout(() => { process.exitCode = spec.args[0] === 'fail' ? 7 : 0; }, 30);\n}\n`);
  await chmod(binary, 0o700);
  const container = { id: 'container', bundlePath, rootfsPath, state: { running: true, paused: false },
    config: { Env: ['A=container', 'B'], User: 'app:team', WorkingDir: '/app' }, imageConfig: { config: { Env: ['A=image', 'B=image'] } } };
  const manager = new ExecManager({ dataRoot: root }, { binary }, async () => container);
  await manager.initialize();
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, container, manager };
}

async function until(predicate) {
  for (let i = 0; i < 1000; i += 1) {
    const result = await predicate();
    if (result) {return result;}
    await delay(10);
  }
  assert.fail('Exec did not reach the expected state');
}

async function releaseDetached(root, manager, id) {
  await writeFile(join(root, 'exec', 'pids', id + '.pid.release'), 'done');
  return until(async () => {const value = await manager.inspect(id); return value.Running ? undefined : value;});
}

test('Exec validates configuration and resolves image users and environment', async (t) => {
  const { root, container, manager } = await fixture(t);
  await assert.rejects(manager.create({ ...container, state: { running: false } }, { Cmd: ['true'] }), { statusCode: 409 });
  await assert.rejects(manager.create({ ...container, state: { running: true, paused: true } }, { Cmd: ['true'] }), { statusCode: 409 });
  for (const body of [null, {}, { Cmd: 'bad' }, { Cmd: ['true'], Tty: 'yes' },
    { Cmd: ['true'], User: 'missing' }, { Cmd: ['true'], User: 'app:missing' }, { Cmd: ['true'], WorkingDir: 'relative' }]) {
    await assert.rejects(manager.create(container, body), { statusCode: 400 });
  }
  const { Id } = await manager.create(container, { Cmd: ['echo', 'hello'], Env: ['A=exec', 'UNSET', '=ignored'], AttachStdout: true });
  const spec = JSON.parse(await readFile(join(root, 'exec', 'process', Id + '.json'), 'utf8'));
  assert.deepEqual(spec.user, { uid: 123, gid: 789, additionalGids: [789] });
  assert.deepEqual(spec.env, ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOSTNAME=container', 'A=exec']);
  assert.equal(spec.cwd, '/app');
  assert.deepEqual((await manager.inspect(Id)).ProcessConfig.arguments, ['hello']);
  await assert.rejects(manager.inspect('missing'), { statusCode: 404 });
  await assert.rejects(manager.resize(Id, 24, 80), { statusCode: 409 });
});

test('Exec rejects malformed start configurations and changed container states', async (t) => {
  const { container, manager } = await fixture(t);
  for (const config of [
    { Cmd: ['true'], User: 123 },
    { Cmd: ['true'], WorkingDir: 123 },
    { Cmd: ['true'], DetachKeys: 1 },
  ]) {
    await assert.rejects(manager.create(container, config), { statusCode: 400 });
  }
  const { Id } = await manager.create(container, { Cmd: ['true'] });
  await assert.rejects(manager.startHijacked(Id, null, {}, Buffer.alloc(0)), { statusCode: 400 });
  manager.starting.add(Id);
  try {
    await assert.rejects(manager.startHttp(Id, {}, { resume() {} }, {}), { statusCode: 409 });
  } finally {
    manager.starting.delete(Id);
  }
  for (const config of [null, 'invalid', { Tty: 'yes' }, { Detach: 'yes' }]) {
    await assert.rejects(manager.startHttp(Id, config, {}, {}), { statusCode: 400 });
  }
  const stdinExec = await manager.create(container, { Cmd: ['true'], AttachStdin: true });
  await assert.rejects(manager.startHttp(stdinExec.Id, {}, {}, {}),
    /Attached stdin requires an upgraded Engine API connection/);

  container.state.paused = true;
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, {}), { statusCode: 409, message: /paused/ });
  container.state.paused = false;
  container.state.running = false;
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, {}), { statusCode: 409, message: /not running/ });
});

test('Exec respects image, container and exec PATH settings', async (t) => {
  const { root, container, manager } = await fixture(t);
  const imageConfig = { config: { Env: ['PATH=/image/bin'] } };
  for (const [containerEnv, execEnv, expected] of [
    [[], [], 'PATH=/image/bin'],
    [['PATH=/container/bin'], [], 'PATH=/container/bin'],
    [['PATH=/container/bin'], ['PATH=/exec/bin'], 'PATH=/exec/bin'],
    [['PATH='], [], 'PATH='],
    [['PATH'], [], undefined],
  ]) {
    const { Id } = await manager.create(
      { ...container, imageConfig, config: { ...container.config, Env: containerEnv } },
      { Cmd: ['true'], Env: execEnv },
    );
    const spec = JSON.parse(await readFile(join(root, 'exec', 'process', Id + '.json'), 'utf8'));
    assert.equal(spec.env.find((entry) => entry.startsWith('PATH=')), expected);
  }
});

test('Exec streams multiplexed output and records exit status', async (t) => {
  const { container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['fail'], AttachStdout: true, AttachStderr: true });
  const server = createServer((req, res) => {
    void manager.startHttp(Id, { Tty: false }, req, res).catch((error) => {res.statusCode = 500; res.end(String(error));});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const body = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST' }, (res) => {
      assert.equal(res.statusCode, 200);
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.end();
  });
  const frames = [];
  for (let offset = 0; offset < body.length;) {
    const length = body.readUInt32BE(offset + 4);
    frames.push([body[offset], body.subarray(offset + 8, offset + 8 + length).toString()]);
    offset += length + 8;
  }
  assert.deepEqual(frames.sort(([a], [b]) => a - b), [[1, 'out'], [2, 'err']]);
  const result = await until(async () => {const value = await manager.inspect(Id); return value.Running ? undefined : value;});
  assert.equal(result.ExitCode, 7);
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, {}), { statusCode: 409 });
});

test('Detached exec handles runtime failures and validates start options', async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['runtime-error'] });
  await assert.rejects(manager.startHttp(Id, { Tty: true }, {}, {}), { statusCode: 400 });
  await assert.rejects(manager.startHttp(Id, { Detach: 'yes' }, {}, {}), { statusCode: 400 });
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, {}), /runtime failed/);
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  const detached = await manager.create(container, { Cmd: ['ok'] });
  let ended = false;
  await manager.startHttp(detached.Id, { Detach: true }, {}, { end() {ended = true;} });
  assert.equal(ended, true);
  const result = await manager.inspect(detached.Id);
  assert.equal(result.Running, true);
  assert.ok(result.Pid > 1);
  await assert.rejects(manager.startHttp(detached.Id, { Detach: true }, {}, {}), { statusCode: 409 });
  assert.equal((await releaseDetached(root, manager, detached.Id)).ExitCode, 0);
});

test('Exec can be retried after the runtime executable is missing', async (t) => {
  const { root, container } = await fixture(t);
  const manager = new ExecManager({ dataRoot: root }, { binary: join(root, 'missing-runtime') }, async () => container);
  const { Id } = await manager.create(container, { Cmd: ['echo'] });
  await assert.rejects(manager.startHttp(Id, {}, { resume() {} }, {}), { statusCode: 500 });
  assert.equal((await manager.inspect(Id)).CanRemove, true);
});

test('Exec cleans up a console bridge after synchronous runtime launch failure', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  const { Id } = await manager.create(container, { Cmd: ['echo'], Tty: true, ConsoleSize: [40, 80] });
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (command, ...args) => {
    if (command === binary || args[0]?.[0]?.endsWith('tty-supervisor.py')) {
      throw new Error('runtime launch was rejected');
    }
    return originalSpawn(command, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(manager.startHttp(Id, { Tty: true }, { resume() {} }, {}),
      /Could not start exec process: runtime launch was rejected/);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  await assert.rejects(access(consoleBridgePaths(root, 'exec:' + Id).directory), { code: 'ENOENT' });
});

test('Detached exec can be retried when the runtime omits its process ID', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  const runtime = await readFile(binary, 'utf8');
  await writeFile(binary, '#!' + process.execPath + '\n');
  const { Id } = await manager.create(container, { Cmd: ['example'] });
  const response = { end() {} };
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, response),
    { statusCode: 500, message: /did not report an exec process ID/ });
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  await writeFile(binary, runtime);
  await manager.startHttp(Id, { Detach: true }, {}, response);
  assert.ok((await manager.inspect(Id)).Pid > 1);
  assert.equal((await releaseDetached(root, manager, Id)).ExitCode, 0);
});

test('Detached exec reconciles an exited process and cleans up failed metadata writes', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  const { Id } = await manager.create(container, { Cmd: ['fail'] });
  let reply;
  await manager.startHijacked(Id, { Detach: true }, { end(value) {reply = value;} }, Buffer.alloc(0));
  assert.match(reply, /200 OK/);
  const restored = new ExecManager({ dataRoot: root }, { binary }, async () => container);
  await restored.initialize();
  assert.equal((await restored.inspect(Id)).Running, true);
  const status = await releaseDetached(root, restored, Id);
  assert.equal(status.Running, false);
  assert.equal(status.ExitCode, 7);
  assert.equal(status.Pid, 0);

  const save = manager.save.bind(manager);
  let processPath;
  manager.save = async (record) => {processPath = record.processPath; throw new Error('write failed');};
  try {
    await assert.rejects(manager.create(container, { Cmd: ['failed'] }), /write failed/);
    await assert.rejects(access(processPath), { code: 'ENOENT' });
  } finally {manager.save = save;}
  const recordPath = join(root, 'exec', 'records', Id + '.json');
  await writeFile(recordPath, '{}');
  await assert.rejects(manager.inspect(Id), { statusCode: 500 });
});

test('Detached exec drains output and records signal exits', { timeout: 15000 }, async (t) => {
  const { root, container, manager } = await fixture(t);
  const verbose = await manager.create(container, { Cmd: ['verbose'] });
  await manager.startHttp(verbose.Id, { Detach: true }, {}, { end() {} });
  const ready = join(root, 'exec', 'pids', verbose.Id + '.pid.release.ready');
  await until(async () => {try {await access(ready); return true;} catch {return false;}});
  assert.equal((await releaseDetached(root, manager, verbose.Id)).ExitCode, 0);
  const signalled = await manager.create(container, { Cmd: ['signal'] });
  await manager.startHttp(signalled.Id, { Detach: true }, {}, { end() {} });
  assert.equal((await releaseDetached(root, manager, signalled.Id)).ExitCode, 143);
});

test('Detached exec recovers its running state after a metadata write failure', async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['fail'] });
  const save = manager.save.bind(manager);
  manager.save = async (record) => {
    if (record.status === 'running' && record.pid > 0) {throw new Error('metadata unavailable');}
    return save(record);
  };
  try {await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), /metadata unavailable/);}
  finally {manager.save = save;}
  assert.equal((await manager.inspect(Id)).Running, true);
  await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), { statusCode: 409 });
  assert.equal((await releaseDetached(root, manager, Id)).ExitCode, 7);
});

test('Detached exec survives the process that started it', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0, timeout: 15000,
}, async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['fail'] });
  const moduleUrl = new URL('../dist/containers/exec.js', import.meta.url).href;
  const program = `const { ExecManager } = await import(${JSON.stringify(moduleUrl)});`
    + 'const [root, binary, id] = process.argv.slice(1);'
    + 'const manager = new ExecManager({ dataRoot: root }, { binary }, async () => ({ state: { running: true } }));'
    + 'await manager.initialize(); await manager.startHttp(id, { Detach: true }, {}, { end() {} });'
    + 'console.log("started");';
  const harness = spawn('python3', [fileURLToPath(new URL('./fixtures/detached-exec-harness.py', import.meta.url)),
    process.execPath, '--input-type=module', '-e', program, root, join(root, 'runtime'), Id], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(harness, 'exit');
  const errors = [];
  harness.stderr.on('data', (chunk) => errors.push(chunk));
  try {
    const ready = await Promise.race([once(harness.stdout, 'data'), exited.then(([code]) => {
      throw new Error('Startup exited with ' + code + ': ' + Buffer.concat(errors));
    })]);
    assert.match(ready[0].toString(), /started/);
    assert.equal((await manager.inspect(Id)).Running, true);
    assert.equal((await releaseDetached(root, manager, Id)).ExitCode, 7);
  } finally {
    await writeFile(join(root, 'exec', 'pids', Id + '.pid.release'), 'done').catch(() => undefined);
    harness.stdin.end('finish\n');
    const [code] = await exited;
    assert.equal(code, 0, Buffer.concat(errors).toString());
  }
});

test('Detached exec retries after missing runtime or supervisor executables', async (t) => {
  const { root, container, manager } = await fixture(t);
  const missing = new ExecManager({ dataRoot: root }, { binary: join(root, 'missing-runtime') }, async () => container);
  const { Id } = await manager.create(container, { Cmd: ['ok'] });
  await assert.rejects(missing.startHttp(Id, { Detach: true }, {}, { end() {} }), /Could not execute OCI runtime/);
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  const python = process.env.PYTHON;
  try {
    process.env.PYTHON = join(root, 'missing-python');
    await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), { statusCode: 500 });
  } finally {
    if (python === undefined) {delete process.env.PYTHON;} else {process.env.PYTHON = python;}
  }
  await manager.startHttp(Id, { Detach: true }, {}, { end() {} });
  assert.equal((await releaseDetached(root, manager, Id)).ExitCode, 0);
});

test('Detached exec rejects concurrent starts and resets after an early supervisor exit', { timeout: 10000 }, async (t) => {
  const { root, container, manager } = await fixture(t);
  const wrapper = join(root, 'python-wrapper');
  await writeFile(wrapper, '#!/bin/sh\nsleep 0.2\nexec /usr/bin/python3 "$@"\n');
  await chmod(wrapper, 0o700);
  const previousPython = process.env.PYTHON;
  process.env.PYTHON = wrapper;
  try {
    const { Id } = await manager.create(container, { Cmd: ['fail'] });
    const first = manager.startHttp(Id, { Detach: true }, {}, { end() {} });
    for (let attempt = 0; attempt < 100 && !manager.detachedStarts?.has(Id); attempt++) {await delay(5);}
    await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), { statusCode: 409 });
    await first;
    assert.equal((await releaseDetached(root, manager, Id)).ExitCode, 7);
  } finally {
    if (previousPython === undefined) {delete process.env.PYTHON;}
    else {process.env.PYTHON = previousPython;}
  }

  const failingPython = join(root, 'failing-python');
  await writeFile(failingPython, '#!/bin/sh\nexit 1\n');
  await chmod(failingPython, 0o700);
  process.env.PYTHON = failingPython;
  try {
    const { Id } = await manager.create(container, { Cmd: ['fail'] });
    await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), /supervisor exited before reporting startup/);
    assert.equal((await manager.inspect(Id)).CanRemove, true);
  } finally {
    if (previousPython === undefined) {delete process.env.PYTHON;}
    else {process.env.PYTHON = previousPython;}
  }
});

test('Exec skips output for an already closed response', { timeout: 10000 }, async (t) => {
  const { container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['echo'], AttachStdout: true, AttachStderr: true });
  let ended = false;
  const response = {
    destroyed: false,
    writableEnded: true,
    setHeader() {},
    write() {assert.fail('closed response received output');},
    end() {ended = true;},
  };
  await manager.startHttp(Id, {}, { resume() {} }, response);
  await until(async () => !(await manager.inspect(Id)).Running);
  await until(async () => ended);
  assert.equal(ended, true);
  assert.equal((await manager.inspect(Id)).ExitCode, 0);
});

test('Detached exec reports damaged status and recovers when its supervisor is gone', async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['ok'] });
  const recordPath = join(root, 'exec', 'records', Id + '.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  await writeFile(recordPath, JSON.stringify({ ...record, status: 'running', running: true, pid: 0 }));
  const statusPath = join(root, 'exec', 'pids', Id + '.pid.status');
  for (const status of ['{', '{}', '{"state":"running","pid":0}', '{"state":"exited","exitCode":999}']) {
    await writeFile(statusPath, status);
    await assert.rejects(manager.inspect(Id), { statusCode: 500 });
  }
  await rm(statusPath, { force: true });
  await mkdir(statusPath);
  await assert.rejects(manager.inspect(Id));
  await rm(statusPath, { recursive: true });
  await writeFile(statusPath, JSON.stringify({ state: 'failed', message: 'startup failed' }));
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  await writeFile(recordPath, JSON.stringify({ ...record, status: 'running', running: true, pid: 0 }));
  await writeFile(statusPath, JSON.stringify({ state: 'running', pid: process.pid, supervisorPid: process.pid }));
  assert.equal((await manager.inspect(Id)).Pid, process.pid);
  await writeFile(recordPath, JSON.stringify({ ...record, status: 'running', running: true, pid: 2147483647 }));
  await writeFile(statusPath, JSON.stringify({ state: 'running', pid: 2147483647, supervisorPid: 2147483646 }));
  const recovered = await manager.inspect(Id);
  assert.equal(recovered.Running, false);
  assert.equal(recovered.ExitCode, 255);
});

test('Attached exec records signal exits with output streams disabled', async (t) => {
  const { root, container, manager } = await fixture(t);
  await writeFile(join(root, 'runtime'), '#!' + process.execPath + '\nconst fs = require("node:fs");\n'
    + 'const args = process.argv.slice(2); fs.writeFileSync(args[args.indexOf("--pid-file") + 1], String(process.pid));\n'
    + 'process.stdout.write("ignored"); process.stderr.write("ignored"); setTimeout(() => process.kill(process.pid, "SIGTERM"), 30);\n');
  const { Id } = await manager.create(container, { Cmd: ['signal'], AttachStdout: false, AttachStderr: false });
  const server = createServer((req, res) => {
    void manager.startHttp(Id, {}, req, res).catch((error) => {res.statusCode = 500; res.end(String(error));});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal((await manager.inspect(Id)).ExitCode, 143);
});

test('Exec reports missing and non-executable commands with the Docker exit codes', { timeout: 15000 }, async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  // Like runc, the fake runtime prints its error, writes no PID file and exits with status 255.
  await writeFile(binary, '#!' + process.execPath + '\nconst fs = require("node:fs"); const args = process.argv.slice(2);\n'
    + 'const [command] = JSON.parse(fs.readFileSync(args[args.indexOf("--process") + 1])).args;\n'
    + 'if (command === "prints") {fs.writeFileSync(args[args.indexOf("--pid-file") + 1], String(process.pid));}\n'
    + 'const reason = command === "directory" ? "is a directory" : "executable file not found in $PATH";\n'
    + 'process.stderr.write(`exec failed: unable to start container process: exec: "${command}": ${reason}\\n`);\n'
    + 'setTimeout(() => {process.exitCode = 255;}, 30);\n');
  await chmod(binary, 0o700);
  let current;
  const server = createServer((req, res) => {
    void manager.startHttp(current, {}, req, res).catch((error) => {res.statusCode = 500; res.end(String(error));});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  // A command that started and only printed the same text keeps its own exit status.
  for (const [command, exitCode] of [['missing', 127], ['directory', 126], ['prints', 255]]) {
    ({ Id: current } = await manager.create(container, { Cmd: [command], AttachStdout: true, AttachStderr: true }));
    const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST' });
    assert.match(await response.text(), /unable to start container process/);
    assert.equal((await manager.inspect(current)).ExitCode, exitCode, command);
  }
  const { Id } = await manager.create(container, { Cmd: ['missing'] });
  await assert.rejects(manager.startHttp(Id, { Detach: true }, { resume() {} }, {}),
    { statusCode: 400, message: /^OCI runtime exec failed: exec failed: .*executable file not found/ });
  const failed = await manager.inspect(Id);
  assert.equal(failed.Running, false);
  assert.equal(failed.ExitCode, 127);
});

test('Attached exec handles missing output and process ID streams', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  await writeFile(binary, '#!' + process.execPath + '\nsetTimeout(() => process.exit(0), 30);\n');
  await chmod(binary, 0o700);
  const { Id } = await manager.create(container, { Cmd: ['no-pid'] });
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (command, ...args) => {
    const child = originalSpawn(command, ...args);
    if (command === binary) {child.stdout = null;}
    return child;
  };
  syncBuiltinESMExports();
  try {
    const response = {
      destroyed: false,
      writableEnded: false,
      statusCode: 0,
      setHeader() {},
      write() {return true;},
      end() {this.writableEnded = true;},
    };
    await manager.startHttp(Id, {}, { resume() {} }, response);
    await until(async () => !(await manager.inspect(Id)).Running && response.writableEnded);
    assert.equal((await manager.inspect(Id)).ExitCode, 0);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  const originalNow = Date.now;
  let nowCalls = 0;
  Date.now = () => nowCalls++ === 0 ? 0 : 10_000;
  try {
    await assert.rejects(manager.waitForPid(join(root, 'never-reported.pid'), new Promise(() => {})),
      { statusCode: 500, message: /did not report an exec process ID/ });
  } finally {
    Date.now = originalNow;
  }
});

test('Attached exec cleans up its terminal bridge when the runtime cannot start', async (t) => {
  const { root, container, manager } = await fixture(t);
  const failing = new ExecManager({ dataRoot: root }, { binary: join(root, 'missing-runtime') }, async () => container);
  await failing.initialize();
  const { Id } = await manager.create(container, { Cmd: ['missing-runtime'], Tty: true, ConsoleSize: [40, 80] });
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (command, ...args) => {
    const spawnArguments = args[0];
    if (Array.isArray(spawnArguments) && spawnArguments[0]?.endsWith('tty-supervisor.py')) {
      return originalSpawn(join(root, 'missing-python'), ...args);
    }
    return originalSpawn(command, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(failing.startHttp(Id, { Tty: true }, { resume() {} }, {}), { statusCode: 500 });
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  await assert.rejects(access(consoleBridgePaths(root, 'exec:' + Id).directory), { code: 'ENOENT' });
});

test('Attached terminal exec cleans up an unused console bridge after exit', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  await writeFile(binary, '#!' + process.execPath + '\nprocess.exit(0);\n');
  await chmod(binary, 0o700);
  const { Id } = await manager.create(container, { Cmd: ['exit'], Tty: true, ConsoleSize: [40, 80] });
  let ended = false;
  await manager.startHttp(Id, { Tty: true }, { resume() {} }, {
    destroyed: false,
    setHeader() {},
    write() {return true;},
    end() {ended = true;},
  });
  const result = await until(async () => {const value = await manager.inspect(Id); return value.Running ? undefined : value;});
  await until(() => ended);
  assert.ok(Number.isInteger(result.ExitCode));
  await assert.rejects(access(consoleBridgePaths(root, 'exec:' + Id).directory), { code: 'ENOENT' });
});

test('Attached exec ignores an unreadable process ID file while the runtime exits', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  await writeFile(binary, '#!' + process.execPath + '\nconst fs = require("node:fs");\n'
    + 'const args = process.argv.slice(2); const pidPath = args[args.indexOf("--pid-file") + 1];\n'
    + 'fs.mkdirSync(pidPath); setTimeout(() => process.exit(0), 100);\n');
  await chmod(binary, 0o700);
  const { Id } = await manager.create(container, { Cmd: ['bad-pid-file'] });
  const response = {destroyed: false, writableEnded: false, setHeader() {}, write() {return true;}, end() {this.writableEnded = true;}};
  await manager.startHttp(Id, {}, { resume() {} }, response);
  const result = await until(async () => {const value = await manager.inspect(Id); return value.Running ? undefined : value;});
  assert.equal(result.ExitCode, 0);
});

test('Hijacked exec closes runtime stdin when the client socket closes', async (t) => {
  const { root, container, manager } = await fixture(t);
  const binary = join(root, 'runtime');
  await writeFile(binary, '#!' + process.execPath + '\nconst fs = require("node:fs");\n'
    + 'const args = process.argv.slice(2); fs.writeFileSync(args[args.indexOf("--pid-file") + 1], String(process.pid));\n'
    + 'process.stdin.on("end", () => process.exit(0)); process.stdin.resume();\n');
  await chmod(binary, 0o700);
  const { Id } = await manager.create(container, { Cmd: ['wait-input'], AttachStdin: true });
  const destination = new EventEmitter();
  Object.assign(destination, {
    destroyed: false,
    readableEnded: false,
    write() {return true;},
    resume() {},
    end() {},
  });
  await manager.startHijacked(Id, {}, destination, Buffer.alloc(0));
  try {
    destination.emit('close');
    const result = await until(async () => {const value = await manager.inspect(Id); return value.Running ? undefined : value;});
    assert.equal(result.ExitCode, 0);
  } finally {
    destination.destroyed = true;
  }
});

test('Interactive terminal exec forwards input, resizes and records its exit', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0, timeout: 20000,
}, async (t) => {
  const { root, container, manager } = await fixture(t);
  const release = join(root, 'release');
  const helper = fileURLToPath(new URL('./fixtures/exec-console-client.py', import.meta.url));
  await writeFile(join(root, 'runtime'), '#!' + process.execPath + '\n'
    + 'const { spawn } = require("node:child_process"); const fs = require("node:fs");\n'
    + 'const args = process.argv.slice(2);\n'
    + 'const child = spawn("python3", [' + JSON.stringify(helper) + ', args[args.indexOf("--console-socket") + 1], '
    + JSON.stringify(release) + '], { stdio: "ignore" });\n'
    + 'fs.writeFileSync(args[args.indexOf("--pid-file") + 1], String(child.pid)); child.unref();\n');
  const { Id } = await manager.create(container, { Cmd: ['example'], Tty: true, AttachStdin: true, AttachStdout: true });
  const server = createSocketServer((socket) => {
    void manager.startHijacked(Id, { Tty: true }, socket, Buffer.alloc(0)).catch((error) => socket.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = connect(server.address().port, '127.0.0.1');
  let output = '';
  client.on('data', (chunk) => {output += chunk.toString();});
  try {
    await until(() => output.includes('ready\n'));
    assert.match(output, /101 UPGRADED/);
    await until(async () => (await manager.inspect(Id)).Pid > 0);
    await manager.resize(Id, 42, 120);
    client.write('size\n');
    await until(() => output.includes('size:42x120\n'));
    client.write('hello\n');
    await until(() => output.includes('echo:hello\n'));
    const ended = once(client, 'end');
    await writeFile(release, 'done');
    await ended;
    assert.match(output, /done\n/);
    const status = await until(async () => {const value = await manager.inspect(Id); return value.Running ? undefined : value;});
    assert.equal(status.ExitCode, 7);
    await assert.rejects(manager.resize(Id, 24, 80), { statusCode: 409 });
  } finally {
    await writeFile(release, 'done').catch(() => undefined);
    client.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Detached terminal exec releases its bridge when the runtime fails', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0, timeout: 15000,
}, async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['runtime-error'], Tty: true, ConsoleSize: [40, 100] });
  const paths = consoleBridgePaths(root, 'exec:' + Id);
  await assert.rejects(manager.startHttp(Id, { Detach: true, Tty: true }, {}, {}), /runtime failed/);
  assert.equal((await manager.inspect(Id)).CanRemove, true);
  await assert.rejects(access(paths.directory), { code: 'ENOENT' });
  await assert.rejects(manager.startHttp(Id, { Detach: true, Tty: true }, {}, {}), /runtime failed/);
  await assert.rejects(access(paths.directory), { code: 'ENOENT' });
});

test('Removing a container reclaims exec files and prevents late writes', async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['true'] });
  const saved = await manager.get(Id);
  const other = await manager.create({ ...container, id: 'other' }, { Cmd: ['true'] });
  const pending = manager.create(container, { Cmd: ['true'] });
  const rejected = assert.rejects(pending, { statusCode: 409 });
  const finish = manager.beginContainerRemoval(container.id);
  try {
    await rejected;
    await manager.removeForContainer(container.id);
    await assert.rejects(manager.inspect(Id), { statusCode: 404 });
    await assert.rejects(manager.save(saved), { statusCode: 404 });
    for (const path of [join(root, 'exec', 'records', Id + '.json'), join(root, 'exec', 'process', Id + '.json'),
      join(root, 'exec', 'pids', Id + '.pid'), join(root, 'exec', 'pids', Id + '.pid.status')]) {
      await assert.rejects(access(path), { code: 'ENOENT' });
    }
    assert.equal((await manager.inspect(other.Id)).CanRemove, true);
  } finally {finish();}
  const restored = new ExecManager({ dataRoot: root }, {}, async () => container);
  await restored.initialize(new Set(['other']));
  await restored.removeForContainer('other');
  await assert.rejects(restored.inspect(other.Id), { statusCode: 404 });
});

test('Detached exec completion does not recreate removed status files', async (t) => {
  const { root, container, manager } = await fixture(t);
  const { Id } = await manager.create(container, { Cmd: ['ok'] });
  await manager.startHttp(Id, { Detach: true }, {}, { end() {} });
  const { Pid } = await manager.inspect(Id);
  const pidPath = join(root, 'exec', 'pids', Id + '.pid');
  const finish = manager.beginContainerRemoval(container.id);
  try {
    await assert.rejects(manager.startHttp(Id, { Detach: true }, {}, { end() {} }), { statusCode: 409 });
    await manager.removeForContainer(container.id);
    await writeFile(pidPath + '.release', 'done');
    await until(() => {
      try {process.kill(Pid, 0); return false;} catch (error) {if (error.code === 'ESRCH') {return true;} throw error;}
    });
    await delay(100);
    await assert.rejects(access(pidPath + '.status'), { code: 'ENOENT' });
  } finally {
    await writeFile(pidPath + '.release', 'done').catch(() => undefined);
    finish();
  }
});

test('Exec events cover creation, start and exit of attached and detached commands', { timeout: 15000 }, async (t) => {
  const { root, container } = await fixture(t);
  const events = [];
  const manager = new ExecManager({ dataRoot: root }, { binary: join(root, 'runtime') }, async () => container,
    (action, id, attributes) => events.push([action, id, attributes]));
  const attached = await manager.create(container, { Cmd: ['fail', 'now'], AttachStdout: true });
  const server = createServer((req, res) => {void manager.startHttp(attached.Id, {}, req, res);});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await (await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST' })).text();
  await until(() => events.length === 3);
  assert.deepEqual(events.splice(0), [
    ['exec_create: fail now', 'container', { execID: attached.Id }],
    ['exec_start: fail now', 'container', { execID: attached.Id }],
    ['exec_die', 'container', { execID: attached.Id, exitCode: '7' }],
  ]);

  const detached = await manager.create(container, { Cmd: ['fail'] });
  await manager.startHttp(detached.Id, { Detach: true }, { resume() {} }, { writeHead() {}, setHeader() {}, end() {} });
  assert.deepEqual(events.map(([action]) => action), ['exec_create: fail', 'exec_start: fail']);
  await releaseDetached(root, manager, detached.Id);
  await until(() => events.length === 3);
  assert.deepEqual(events[2], ['exec_die', 'container', { execID: detached.Id, exitCode: '7' }]);
});

test('Privileged exec commands receive every capability', async (t) => {
  const { root, container, manager } = await fixture(t);
  const capabilities = async (body) => {
    const { Id } = await manager.create(container, { Cmd: ['true'], ...body });
    return JSON.parse(await readFile(join(root, 'exec', 'process', Id + '.json'), 'utf8')).capabilities;
  };
  const privileged = await capabilities({ Privileged: true });
  for (const set of ['bounding', 'effective', 'permitted']) {assert.ok(privileged[set].includes('CAP_SYS_ADMIN'), set);}
  assert.ok(!(await capabilities({}))?.effective?.includes('CAP_SYS_ADMIN'));
});
