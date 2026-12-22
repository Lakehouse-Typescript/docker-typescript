import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { DockerApiError, DockerClient } from 'docker-typescript';
import { DockerClient as DockerClientSubpath } from 'docker-typescript/client';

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
    JSON.stringify({ Cmd: ['echo', 'hello'] }));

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
