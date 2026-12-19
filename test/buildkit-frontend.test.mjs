import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:http2';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { dockerfileFrontend, frontendEnvironment, missingFrontendCapability, runFrontendContainer } from '../dist/daemon/buildkit-frontend.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';

test('Dockerfile syntax directives follow the leading directive block', () => {
  assert.deepEqual(dockerfileFrontend('\uFEFF# escape=`\r\n# syntax=example/frontend:1 extra\r\nFROM scratch', {}),
    { source: 'example/frontend:1', cmdline: 'example/frontend:1 extra' });
  assert.deepEqual(dockerfileFrontend('#!/usr/bin/env docker\n// syntax=example/frontend:2\n', {}),
    { source: 'example/frontend:2', cmdline: 'example/frontend:2' });
  assert.deepEqual(dockerfileFrontend('{"syntax":"example/frontend:3"}', {}),
    { source: 'example/frontend:3', cmdline: 'example/frontend:3' });
  assert.deepEqual(dockerfileFrontend('# syntax=ignored\nFROM scratch', { 'build-arg:BUILDKIT_SYNTAX': 'chosen:1' }),
    { source: 'chosen:1', cmdline: 'chosen:1' });
  assert.equal(dockerfileFrontend('# syntax=ignored\nFROM scratch', { cmdline: 'already forwarded' }), undefined);
  assert.equal(dockerfileFrontend('# ordinary comment\n# syntax=ignored\nFROM scratch', {}), undefined);
  assert.equal(dockerfileFrontend('FROM scratch\n# syntax=ignored', {}), undefined);
});

test('frontend options and worker information are passed through the environment', () => {
  const platforms = [{ os: 'linux', architecture: 'amd64' }];
  const env = frontendEnvironment({ source: 'example/frontend:1', filename: 'a=b' }, 'session-id', platforms);
  assert.ok(env.includes('BUILDKIT_FRONTEND_OPT_0=source=example/frontend:1'));
  assert.ok(env.includes('BUILDKIT_FRONTEND_OPT_1=filename=a=b'));
  assert.ok(env.includes('BUILDKIT_SESSION_ID=session-id'));
  assert.deepEqual(JSON.parse(env.find((value) => value.startsWith('BUILDKIT_WORKERS=')).slice('BUILDKIT_WORKERS='.length))[0].platforms, platforms);
});

test('frontend capability requirements honor image labels and versions', () => {
  const labels = { 'moby.buildkit.frontend.caps': 'moby.buildkit.frontend.inputs+1,moby.buildkit.frontend.contexts' };
  assert.equal(missingFrontendCapability('moby.buildkit.frontend.inputs,moby.buildkit.frontend.contexts+2', labels, ''), undefined);
  assert.equal(missingFrontendCapability('moby.buildkit.frontend.unknown', labels, ''), 'moby.buildkit.frontend.unknown');
  assert.equal(missingFrontendCapability('moby.buildkit.frontend.inputs', undefined,
    'sha256:080bd74d8778f83e7b670de193362d8c593c8b14f5c8fb919d28ee8feda0d069'), undefined);
});

test('Frontend containers exchange HTTP/2 over live logs and are removed after completion', { timeout: 10000 }, async () => {
  const writer = await ContainerLogWriter.open('/unused/frontend-output', '/unused/frontend-error', { Type: 'none' });
  const stdin = new PassThrough();
  const calls = [];
  const containers = {
    containers: { async get() {return { stdoutPath: '/unused/frontend-output' };} },
    async create(spec, name) {calls.push(['create', spec, name]); return { Id: 'frontend' };},
    async start(id) {calls.push(['start', id]);},
    containerStdin() {return stdin;},
    async wait(id) {
      calls.push(['wait', id]);
      const toFrontend = new PassThrough();
      toFrontend.pipe(writer.stdout, { end: false });
      const transport = Duplex.from({ readable: stdin, writable: toFrontend });
      const client = connect('http://frontend', { createConnection: () => transport });
      client.on('error', () => undefined);
      try {
        await once(client, 'connect');
        const request = client.request({ ':method': 'POST', ':path': '/fixture' });
        request.end('hello');
        let body = '';
        for await (const chunk of request) {body += chunk.toString();}
        assert.equal(body, 'frontend response');
        return { StatusCode: 0 };
      } finally {client.destroy(); toFrontend.unpipe(writer.stdout);}
    },
    async remove(id, force, volumes) {calls.push(['remove', id, force, volumes]);},
  };
  const image = { id: 'image', config: { config: { Entrypoint: ['/run', 'arg'], WorkingDir: '/app',
    Labels: { 'moby.buildkit.frontend.network.none': 'true' } } } };
  try {
    await runFrontendContainer(containers, image, { source: 'fixture' }, 'session', new AbortController().signal, (stream, headers) => {
      assert.equal(headers[':path'], '/fixture');
      void (async () => {
        let body = '';
        for await (const chunk of stream) {body += chunk.toString();}
        assert.equal(body, 'hello');
        stream.respond({ ':status': 200 });
        stream.end('frontend response');
      })().catch(() => stream.destroy());
    });
    assert.deepEqual(calls.map(([name]) => name), ['create', 'start', 'wait', 'remove']);
    const spec = calls[0][1];
    assert.deepEqual(spec.Entrypoint, ['/run', 'arg']);
    assert.equal(spec.WorkingDir, '/app');
    assert.equal(spec.HostConfig.NetworkMode, 'none');
    assert.ok(spec.Env.includes('BUILDKIT_SESSION_ID=session'));
    assert.deepEqual(calls.at(-1), ['remove', 'frontend', true, true]);
  } finally {
    stdin.destroy();
    await writer.close();
  }
});

test('Frontend failures include stderr and release containers on cancellation', { timeout: 10000 }, async () => {
  const writer = await ContainerLogWriter.open('/unused/failure-output', '/unused/failure-error', { Type: 'none' });
  const calls = [];
  const stdin = new PassThrough();
  const containers = {
    containers: { async get() {return { stdoutPath: '/unused/failure-output' };} },
    async create() {return { Id: 'frontend' };},
    async start() {},
    containerStdin() {return stdin;},
    async wait() {
      await new Promise((resolve, reject) => writer.stderr.write('frontend failed', (error) => error ? reject(error) : resolve()));
      return { StatusCode: 2 };
    },
    async kill(id) {calls.push(['kill', id]);},
    async remove(id) {calls.push(['remove', id]);},
  };
  const image = { id: 'image', config: { config: {} } };
  try {
    await assert.rejects(runFrontendContainer(containers, image, {}, 'session', new AbortController().signal, () => {}),
      /exited with code 2: frontend failed/);
    assert.deepEqual(calls, [['remove', 'frontend']]);
    const controller = new AbortController();
    let started;
    const waiting = new Promise((resolve) => {started = resolve;});
    containers.wait = async (_id, _condition, signal) => {
      started();
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const operation = runFrontendContainer(containers, image, {}, 'session', controller.signal, () => {});
    await waiting;
    controller.abort(new Error('cancelled'));
    await assert.rejects(operation, /cancelled/);
    assert.deepEqual(calls.slice(-2), [['kill', 'frontend'], ['remove', 'frontend']]);
    await assert.rejects(runFrontendContainer(containers, image, {}, 'session', controller.signal, () => {}), /cancelled/);
    containers.containerStdin = () => undefined;
    await assert.rejects(runFrontendContainer(containers, image, {}, 'session', new AbortController().signal, () => {}),
      /stdin is unavailable/);
    assert.deepEqual(calls.at(-1), ['remove', 'frontend']);
  } finally {
    stdin.destroy();
    await writer.close();
  }
});
