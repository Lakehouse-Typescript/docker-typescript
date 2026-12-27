import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { DockerApiError, DockerClient } from 'docker-typescript';
import { DockerClient as DockerClientSubpath } from 'docker-typescript/client';
import { localhostCertificate } from './fixtures/certificates.mjs';

assert.equal(DockerClientSubpath, DockerClient);

test('typed Docker client covers version, container lifecycle, logs and exec', async (t) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, path: request.url, body });
    const path = request.url;

    if (path === '/version') {
      sendJson(response, 200, { ApiVersion: '1.57', Version: '0.1.2' });
    } else if (path === '/v1.57/info') {
      sendJson(response, 200, { Containers: 3, Images: 2 });
    } else if (path?.startsWith('/v1.57/containers/json?')) {
      sendJson(response, 200, [{ Id: 'container-1', Image: 'alpine', State: 'created' }]);
    } else if (path === '/v1.57/containers/create?name=hello+world') {
      sendJson(response, 201, { Id: 'container-1', Warnings: [] });
    } else if (path === '/v1.57/containers/container-1/start') {
      response.statusCode = 304;
      response.end();
    } else if (path === '/v1.57/containers/container-1/json?size=true') {
      sendJson(response, 200, { Id: 'container-1', Name: '/hello-world', State: { Running: true } });
    } else if (path?.startsWith('/v1.57/containers/container-1/logs?')) {
      response.statusCode = 200;
      response.end(Buffer.from('hello from logs\n'));
    } else if (path === '/v1.57/containers/container-1/wait?condition=next-exit') {
      sendJson(response, 200, { StatusCode: 7 });
    } else if (path === '/v1.57/containers/container-1/stop?t=0&signal=SIGTERM') {
      response.statusCode = 304;
      response.end();
    } else if (
      path === '/v1.57/containers/container-1?force=true&v=true&link=false') {
      response.statusCode = 204;
      response.end();
    } else if (path === '/v1.57/containers/container-1/exec') {
      sendJson(response, 201, { Id: 'exec-1', Warnings: [] });
    } else if (path === '/v1.57/exec/exec-1/start') {
      response.statusCode = 200;
      response.end(Buffer.concat([
        frame(1, 'hello'),
        frame(2, 'warning'),
      ]));
    } else if (path === '/v1.57/exec/exec-1/json') {
      sendJson(response, 200, { ID: 'exec-1', Running: false, ExitCode: 0 });
    } else if (path === '/v1.57/containers/missing/json') {
      sendJson(response, 404, { message: 'container not found' });
    } else {
      response.statusCode = 404;
      sendJson(response, 404, { message: `Unexpected route ${path}` });
    }
  });
  const address = await listen(server);
  t.after(() => close(server));
  const docker = new DockerClient({ host: `http://127.0.0.1:${address.port}`, apiVersion: '1.57' });

  assert.equal((await docker.version()).Version, '0.1.2');
  assert.deepEqual(await docker.info(), { Containers: 3, Images: 2 });
  assert.deepEqual(await docker.containers.list({ all: true, limit: 0, filters: { status: ['created'] } }), [
    { Id: 'container-1', Image: 'alpine', State: 'created' },
  ]);

  const container = await docker.containers.create({ Image: 'alpine', Cmd: ['echo', 'hello'] }, 'hello world');
  await container.start();
  assert.equal((await container.inspect({ size: true })).State.Running, true);
  assert.equal((await container.logs({ stdout: true, stderr: false, tail: 5 })).toString(), 'hello from logs\n');
  assert.deepEqual(await container.wait('next-exit'), { StatusCode: 7 });
  await container.stop({ timeoutSeconds: 0, signal: 'SIGTERM' });
  await container.remove({ force: true, removeVolumes: true, removeLinks: false });

  const exec = await container.exec({ Cmd: ['echo', 'hello'] });
  const output = await exec.start();
  assert.equal(output.stdout.toString(), 'hello');
  assert.equal(output.stderr.toString(), 'warning');
  assert.equal((await exec.inspect()).ExitCode, 0);

  assert.equal(requests[0].path, '/version');
  assert.equal(requests[1].path, '/v1.57/info');
  assert.equal(requests[2].path, '/v1.57/containers/json?all=true&limit=0&filters=%7B%22status%22%3A%5B%22created%22%5D%7D');
  assert.equal(requests.find((request) => request.method === 'POST' && request.path.includes('/containers/create'))?.body,
    JSON.stringify({ Image: 'alpine', Cmd: ['echo', 'hello'] }));
  assert.equal(requests.find((request) => request.path === '/v1.57/containers/container-1/exec')?.body,
    JSON.stringify({ AttachStdout: true, AttachStderr: true, Cmd: ['echo', 'hello'] }));

  await assert.rejects(docker.containers.get('missing').inspect(), (error) =>
    error instanceof DockerApiError && error.statusCode === 404 && error.message === 'container not found');
});

test('typed Docker client connects through a Unix socket and validates settings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docker-client-socket-'));
  const socketPath = join(directory, 'engine.sock');
  const server = createServer((_request, response) => {
    sendJson(response, 200, { ApiVersion: '1.57' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await close(server);
    await rm(directory, { recursive: true, force: true });
  });

  const docker = new DockerClient({ host: `unix://${socketPath}` });
  assert.equal((await docker.version()).ApiVersion, '1.57');
  assert.throws(() => new DockerClient({ apiVersion: '1.39' }), /Unsupported Engine API version/);
  assert.throws(() => new DockerClient({ host: 'ftp://localhost:2375' }), /HTTP\(S\) endpoint/);
  assert.throws(() => new DockerClient({ timeoutMs: 0 }), /timeoutMs/);
});

test('typed Docker client removes stream framing from container logs', async (t) => {
  const framed = Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n'), frame(1, 'more\n')]);
  const containers = {
    current: { type: 'application/vnd.docker.multiplexed-stream', body: framed },
    older: { type: 'application/vnd.docker.raw-stream', body: framed, tty: false },
    terminal: { type: 'application/vnd.docker.raw-stream', body: Buffer.from('raw\r\n'), tty: true },
    truncated: { type: 'application/vnd.docker.multiplexed-stream', body: framed.subarray(0, 10) },
  };
  const server = createServer((request, response) => {
    const [, id, action] = /\/containers\/([^/]+)\/(logs|json)/.exec(request.url);
    if (action === 'json') {sendJson(response, 200, { Id: id, Config: { Tty: containers[id].tty } }); return;}
    response.setHeader('content-type', containers[id].type);
    response.end(containers[id].body);
  });
  const { port } = await listen(server);
  t.after(() => close(server));
  const host = `http://127.0.0.1:${port}`;
  const logs = async (id, apiVersion) =>
    (await new DockerClient({ host, apiVersion }).containers.get(id).logs()).toString();
  assert.equal(await logs('current'), 'out\nerr\nmore\n');
  assert.equal(await logs('older', '1.41'), 'out\nerr\nmore\n');
  assert.equal(await logs('terminal', '1.40'), 'raw\r\n');
  await assert.rejects(logs('truncated'), /truncated frame payload/);
});

test('API 1.42+ returns raw TTY logs without inspecting a removed container', async (t) => {
  const raw = frame(1, Buffer.from([0, 255, 10]));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url.endsWith('/json')) return sendJson(response, 404, { message: 'No such container' });
    response.setHeader('content-type', 'application/vnd.docker.raw-stream');
    response.end(raw);
  });
  const { port } = await listen(server);
  t.after(() => close(server));
  for (const apiVersion of ['1.42', '1.57']) {
    const docker = new DockerClient({ host: `http://127.0.0.1:${port}`, apiVersion });
    assert.deepEqual(await docker.containers.get('gone').logs(), raw);
  }
  assert.equal(requests.length, 2);
});

test('custom requests without an API version still inspect raw logs for framing', async () => {
  const { DockerContainer } = await import('docker-typescript/client');
  const container = new DockerContainer(async (_method, path, _body, options) => {
    if (path.endsWith('/json')) return Buffer.from('{"Id":"old","Config":{"Tty":false}}');
    options.onContentType('application/vnd.docker.raw-stream');
    return frame(1, 'hello');
  }, 'old');
  assert.deepEqual(await container.logs(), Buffer.from('hello'));
});

test('typed Docker client waits longer than its request timeout for container processes', { timeout: 20000 }, async (t) => {
  const execBodies = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url.endsWith('/exec')) {execBodies.push(JSON.parse(body)); sendJson(response, 201, { Id: 'exec-1' }); return;}
    const reply = () => {
      if (request.url.includes('/wait')) {sendJson(response, 200, { StatusCode: 3 });}
      else if (request.url.includes('/stop')) {response.statusCode = 204; response.end();}
      else if (request.url.endsWith('/start')) {response.end(frame(1, 'late'));}
      else {sendJson(response, 200, {});}
    };
    const timer = setTimeout(reply, 400);
    response.once('close', () => clearTimeout(timer));
  });
  const { port } = await listen(server);
  t.after(() => {server.closeAllConnections(); return close(server);});
  const docker = new DockerClient({ host: `http://127.0.0.1:${port}`, timeoutMs: 100 });
  const container = docker.containers.get('container-1');
  await assert.rejects(container.inspect(), /timed out after 100 ms/);
  await assert.rejects(container.stop({ timeoutSeconds: 0 }), /timed out after 100 ms/);
  await container.stop({ timeoutSeconds: 2 });
  assert.deepEqual(await container.wait(), { StatusCode: 3 });
  const exec = await container.exec({ Cmd: ['printf', '%s', ''], AttachStderr: false });
  assert.equal((await exec.start()).stdout.toString(), 'late');
  assert.deepEqual(execBodies, [{ AttachStdout: true, AttachStderr: false, Cmd: ['printf', '%s', ''] }]);
  await assert.rejects(container.wait('not-running', { signal: AbortSignal.timeout(50) }), { name: 'AbortError' });
  await assert.rejects(exec.start({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(container.exec({ Cmd: [] }), TypeError);
  await assert.rejects(container.exec({ Cmd: ['', 'argument'] }), TypeError);
});

test('typed Docker client connects with mutual TLS', async (t) => {
  const { cert, private: key } = await localhostCertificate();
  const server = createTlsServer({ ca: cert, cert, key, requestCert: true, rejectUnauthorized: true }, (request, response) => {
    if (request.url.includes('/wait')) {setTimeout(() => sendJson(response, 200, { StatusCode: 0 }), 1500);}
    else {sendJson(response, 200, { ApiVersion: '1.57' });}
  });
  const { port } = await listen(server);
  t.after(() => {server.closeAllConnections(); return close(server);});
  const tls = { ca: cert, cert, key };
  const docker = new DockerClient({ host: `tcp://127.0.0.1:${port}`, tls, timeoutMs: 1000 });
  assert.equal((await docker.version()).ApiVersion, '1.57');
  assert.deepEqual(await docker.containers.get('container-1').wait(), { StatusCode: 0 });
  await assert.rejects(new DockerClient({ host: `https://127.0.0.1:${port}`, tls: { ca: cert } }).version());
  await assert.rejects(new DockerClient({ host: `https://127.0.0.1:${port}` }).version());
  for (const host of ['unix:///var/run/docker.sock', 'http://127.0.0.1:2375']) {
    assert.throws(() => new DockerClient({ host, tls }), /TLS options require/);
  }
});

function frame(stream, text) {
  const content = Buffer.from(text);
  const result = Buffer.alloc(8 + content.length);
  result[0] = stream;
  result.writeUInt32BE(content.length, 4);
  content.copy(result, 8);
  return result;
}

function sendJson(response, status, body) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
  });
}

test('exec.run preserves combined TTY output and nonzero exit status', async () => {
  const { DockerExec } = await import('docker-typescript');
  const exec = new DockerExec(async (method, path) => {
    if (method === 'POST' && path === '/exec/demo/start') return Buffer.from('hello');
    assert.equal(path, '/exec/demo/json');
    return Buffer.from('{"ID":"demo","Running":false,"ExitCode":7}');
  }, 'demo', true);
  assert.deepEqual(await exec.run(), { stdout: Buffer.from('hello'), stderr: Buffer.alloc(0), exitCode: 7 });
});

test('checks the full idle deadline before sending a stop request', async () => {
  assert.throws(() => new DockerClient({ timeoutMs: 2 ** 31 }), RangeError);
  const docker = new DockerClient({ timeoutMs: 2 ** 31 - 1 });
  await assert.rejects(docker.containers.get('test').stop({ timeoutSeconds: 1 }), /grace period/);
  await assert.rejects(docker.containers.get('test').stop({ timeoutSeconds: Number.MAX_SAFE_INTEGER }), /grace period/);
});

test('framed logs and exec preserve binary data and empty interleaved frames', async () => {
  const { DockerContainer, DockerExec } = await import('docker-typescript/client');
  const a = Buffer.from([0, 255, 1]);
  const b = Buffer.from([254, 0]);
  const body = Buffer.concat([frame(2, b), frame(1, ''), frame(1, a), frame(2, ''), frame(2, a), frame(1, b)]);
  const request = async (_method, _path, _body, options) => {
    options.onContentType?.('application/vnd.docker.multiplexed-stream');
    return body;
  };
  const logs = await new DockerContainer(request, 'test').logs();
  const result = await new DockerExec(request, 'test', false).start();
  body.fill(0);
  assert.deepEqual(logs, Buffer.concat([b, a, a, b]));
  assert.deepEqual(result, { stdout: Buffer.concat([a, b]), stderr: Buffer.concat([b, a]) });
});

test('exec rejects malformed frames after valid output', async () => {
  const { DockerExec } = await import('docker-typescript/client');
  for (const [tail, error] of [
    [Buffer.alloc(7), /truncated frame header/],
    [frame(4, ''), /invalid frame header/],
    [Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), /invalid frame header/],
    [frame(2, 'abc').subarray(0, 10), /truncated frame payload/],
  ]) {
    const exec = new DockerExec(async () => Buffer.concat([frame(1, 'valid'), tail]), 'test', false);
    await assert.rejects(exec.start(), error);
  }
});

test('Docker streams route legacy stdin to stdout and report daemon errors with their payload', async () => {
  const { DockerContainer, DockerExec } = await import('docker-typescript/client');
  let body = Buffer.concat([frame(1, 'a'), frame(2, 'b'), frame(0, 'c')]);
  const request = async (_method, _path, _body, options) => {
    options.onContentType?.('application/vnd.docker.multiplexed-stream');
    return body;
  };
  const logs = new DockerContainer(request, 'test');
  const exec = new DockerExec(request, 'test', false);
  assert.deepEqual(await logs.logs(), Buffer.from('abc'));
  assert.deepEqual(await exec.start(), { stdout: Buffer.from('ac'), stderr: Buffer.from('b') });
  body = Buffer.concat([body, frame(3, 'failed to start process'), frame(1, 'ignored')]);
  await assert.rejects(logs.logs(), /failed to start process/);
  await assert.rejects(exec.start(), /failed to start process/);
  assert.deepEqual(await new DockerExec(request, 'test', true).start(), body);
  body = frame(3, 'truncated').subarray(0, 10);
  await assert.rejects(exec.start(), /truncated frame payload/);
});

test('Docker client rejects invalid success responses at the endpoint that returned them', async (t) => {
  const { DockerExec } = await import('docker-typescript/client');
  let reply = '';
  const server = createServer((_request, response) => response.end(reply));
  const { port } = await listen(server);
  t.after(() => close(server));
  const docker = new DockerClient({ host: 'http://127.0.0.1:' + port });
  const container = docker.containers.get('sample');
  for (const [read, path] of [
    [() => docker.version(), 'GET /version'],
    [() => docker.info(), 'GET /info'],
    [() => docker.containers.list(), 'GET /containers/json'],
    [() => docker.containers.create({ Image: 'example' }), 'POST /containers/create'],
    [() => container.exec({ Cmd: ['pwd'] }), 'POST /containers/sample/exec'],
    [() => container.inspect(), 'GET /containers/sample/json'],
    [() => container.wait(), 'POST /containers/sample/wait'],
  ]) {
    for (reply of ['', '{invalid', 'null', 'true']) {
      await assert.rejects(read(), (error) => error.message.includes(path), path + ' returned ' + reply);
    }
  }
  reply = '[{"Id":"valid"},null]';
  await assert.rejects(docker.containers.list(), /GET \/containers\/json/);
  reply = '{"Id":" ","ApiVersion":""}';
  await assert.rejects(docker.version(), /GET \/version/);
  await assert.rejects(docker.containers.create({ Image: 'example' }), /POST \/containers\/create/);
  await assert.rejects(container.exec({ Cmd: ['pwd'] }), /POST \/containers\/sample\/exec/);
  reply = '{"StatusCode":"0"}';
  await assert.rejects(container.wait(), /POST \/containers\/sample\/wait/);
  const exec = new DockerExec(async (method) => method === 'POST' ? Buffer.from('output') : Buffer.from(reply), 'cmd', true);
  for (reply of ['', '{', 'null', '{}', '{"ID":""}', '{"ID":"cmd","ExitCode":"0"}', '{"ID":"cmd","Running":1}']) {
    await assert.rejects(exec.inspect(), /GET \/exec\/cmd\/json/);
    await assert.rejects(exec.run(), /GET \/exec\/cmd\/json/);
  }
  reply = '{"ID":"cmd","Running":false}';
  assert.equal((await exec.run()).exitCode, null);
});

test('exec.run keeps cancellation active while reading the exit status', async (t) => {
  const controller = new AbortController();
  const server = createServer((request, response) => {
    if (request.url.endsWith('/exec')) return sendJson(response, 201, { Id: 'cmd' });
    if (request.url.endsWith('/start')) return response.end(frame(1, 'done'));
    controller.abort();
    response.end('{"ID":"cmd","ExitCode":0}');
  });
  const { port } = await listen(server);
  t.after(() => close(server));
  const client = new DockerClient({ host: 'http://127.0.0.1:' + port });
  const exec = await client.containers.get('container').exec({ Cmd: ['echo'] });
  await assert.rejects(exec.run({ signal: controller.signal }), { name: 'AbortError' });
});

test('Docker client enforces the body limit for declared and chunked responses', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/version') {
      response.writeHead(200, { 'content-length': '90' });
      response.flushHeaders();
    } else if (request.url.endsWith('/info')) {
      response.write('1234');
      response.end('5');
    } else {
      response.write('ab');
      response.end('cd');
    }
  });
  const { port } = await listen(server);
  t.after(() => { server.closeAllConnections(); return close(server); });
  const docker = new DockerClient({ host: 'http://127.0.0.1:' + port, maxResponseBytes: 4, timeoutMs: 2000 });
  await assert.rejects(docker.version(), /exceeds maxResponseBytes/);
  await assert.rejects(docker.info(), /exceeds maxResponseBytes/);
  assert.equal((await docker.containers.get('x').logs()).toString(), 'abcd');
});
