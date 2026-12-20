import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createEngineUpgradeHandler } from '../dist/daemon/routes.js';

function requestUpgrade(port, path, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path,
      headers: { connection: 'Upgrade', upgrade: 'tcp', ...headers } });
    req.once('error', reject);
    req.once('upgrade', (response, socket, head) => {
      const chunks = [head];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.once('error', reject);
      socket.once('close', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.once('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.end(body);
  });
}

async function serverFor(t, containers = {}) {
  const server = createServer();
  server.on('upgrade', createEngineUpgradeHandler(containers, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => requestUpgrade(server.address().port, path, options);
}

test('TCP and WebSocket attach upgrades validate requests and stream session output', async (t) => {
  const calls = [];
  const api = await serverFor(t, {
    async prepareAttach(id) {
      calls.push(id);
      return { contentType: 'application/vnd.docker.raw-stream', async run(_input, write) {
        await write(Buffer.from('attached output'));
      } };
    },
  });

  const invalid = await api('/v1.57/containers/box/attach', { headers: { upgrade: 'websocket' } });
  assert.equal(invalid.status, 400);
  assert.match(invalid.text, /Upgrade: tcp/);

  const tcp = await api('/v1.57/containers/box/attach', { headers: { upgrade: 'tcp' } });
  assert.equal(tcp.status, 101);
  assert.match(tcp.text, /attached output/);

  const websocket = await api('/v1.57/containers/box/attach/ws', { method: 'GET', headers: {
    upgrade: 'websocket', connection: 'keep-alive, Upgrade', 'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  } });
  assert.equal(websocket.status, 101);
  assert.match(websocket.text, /attached output/);
  assert.deepEqual(calls, ['box', 'box']);
});

test('Hijacked exec start validates transfer encoding and JSON before dispatch', async (t) => {
  const calls = [];
  const api = await serverFor(t, {
    async startExecHijacked(...args) {
      calls.push([args[0], args[1], args[3]]);
      args[2].end('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nstarted');
    },
  });

  const transferEncoded = await api('/v1.57/exec/process/start', { headers: {
    upgrade: 'tcp', 'transfer-encoding': 'chunked',
  } });
  assert.equal(transferEncoded.status, 400);
  assert.match(transferEncoded.text, /Content-Length/);

  const oversized = await api('/v1.57/exec/process/start', { headers: {
    upgrade: 'tcp', 'content-length': String(8 * 1024 * 1024 + 1),
  } });
  assert.equal(oversized.status, 413);

  const invalid = await api('/v1.57/exec/process/start', { headers: {
    upgrade: 'tcp', 'content-length': '1',
  }, body: '{' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.text, /valid JSON/);

  const body = JSON.stringify({ DetachKeys: 'ctrl-p,ctrl-q' });
  const started = await api('/v1.57/exec/process/start', { headers: {
    upgrade: 'tcp', 'content-length': String(Buffer.byteLength(body)),
  }, body });
  assert.equal(started.status, 101);
  assert.match(started.text, /started/);
  assert.deepEqual(calls, [['process', { DetachKeys: 'ctrl-p,ctrl-q' }, Buffer.alloc(0)]]);
});

test('TCP attach handles blocked writes after the socket closes', async () => {
  let finish;
  const completed = new Promise((resolve) => {finish = resolve;});
  class Socket extends EventEmitter {
    destroyed = false;
    writes = [];
    pause() {}
    unshift() {}
    write(value) {
      this.writes.push(String(value));
      if (this.writes.length === 2) {this.destroyed = true;}
      return false;
    }
    end() {}
    destroy() {this.destroyed = true;}
  }
  const socket = new Socket();
  const request = { method: 'POST', url: '/containers/box/attach', headers: { upgrade: 'tcp' } };
  const containers = {
    async prepareAttach() {
      return { contentType: 'application/vnd.docker.raw-stream', async run(_input, write) {
        await write(Buffer.from('first payload'));
        await write(Buffer.from('ignored after close'));
        finish();
      } };
    },
  };
  createEngineUpgradeHandler(containers, {}, {})(request, socket, Buffer.alloc(0));
  await completed;
  assert.equal(socket.writes.length, 2);
  assert.match(socket.writes[0], /101 UPGRADED/);
  assert.equal(socket.writes[1], 'first payload');
});
