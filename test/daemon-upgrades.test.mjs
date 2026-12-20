import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createEngineUpgradeHandler } from '../dist/daemon/routes.js';
import { ImageEngineError } from '../dist/images/errors.js';

async function serverFor(t, containers) {
  const server = createServer();
  server.on('upgrade', createEngineUpgradeHandler(containers, {}, {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

function upgrade(port, path, body, protocol = 'tcp') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: {
      connection: 'Upgrade', upgrade: protocol, 'content-length': Buffer.byteLength(body),
    } });
    req.once('upgrade', (response, socket, head) => resolve({ response, socket, head }));
    req.once('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => resolve({ response, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    void (async () => {
      const split = Math.floor(body.length / 2);
      req.write(body.slice(0, split));
      await delay(20);
      req.end(body.slice(split));
    })().catch(reject);
  });
}

test('Exec upgrades accept a fragmented JSON body and forward subsequent input', { timeout: 5000 }, async (t) => {
  const calls = [];
  const port = await serverFor(t, {
    async startExecHijacked(id, config, socket, initial) {
      calls.push([id, config]);
      socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
      const parts = [initial];
      const complete = () => Buffer.concat(parts).length >= 5;
      if (!complete()) {await new Promise((resolve) => {
        const receive = (chunk) => {parts.push(chunk); if (complete()) {socket.off('data', receive); resolve();}};
        socket.on('data', receive);
        socket.resume();
      });}
      if (!socket.destroyed) {socket.end('received:' + Buffer.concat(parts).toString());}
    },
  });
  const { response, socket, head } = await upgrade(port, '/v1.57/exec/example/start', '{"Tty":false}');
  assert.equal(response.statusCode, 101);
  const output = [head];
  socket.on('data', (chunk) => output.push(chunk));
  const ended = once(socket, 'end');
  socket.write('hello');
  await ended;
  assert.deepEqual(calls, [['example', { Tty: false }]]);
  assert.equal(Buffer.concat(output).toString(), 'received:hello');
});

test('Attach upgrades carry TCP and WebSocket streams', { timeout: 5000 }, async (t) => {
  const calls = [];
  const port = await serverFor(t, {
    async prepareAttach(id, query) {
      calls.push([id, query.get('stream')]);
      return {
        contentType: 'application/vnd.docker.raw-stream',
        async run(input, write) {
          const received = once(input, 'data');
          input.resume();
          const [chunk] = await received;
          await write(Buffer.from('echo:' + chunk.toString()));
        },
      };
    },
  });
  const { response, socket, head } = await upgrade(port, '/containers/example/attach?stream=1', '');
  assert.equal(response.statusCode, 101);
  const output = [head];
  socket.on('data', (chunk) => output.push(chunk));
  const ended = once(socket, 'end');
  socket.write('tcp');
  await ended;
  assert.equal(Buffer.concat(output).toString(), 'echo:tcp');

  const webSocket = new WebSocket('ws://127.0.0.1:' + port + '/containers/example/attach/ws?stream=1', 'binary');
  webSocket.binaryType = 'arraybuffer';
  await once(webSocket, 'open');
  const message = once(webSocket, 'message');
  const closed = once(webSocket, 'close');
  webSocket.send(Buffer.from('websocket'));
  assert.equal(Buffer.from((await message)[0].data).toString(), 'echo:websocket');
  await closed;
  assert.deepEqual(calls, [['example', '1'], ['example', '1']]);
});

test('Upgrade routes report invalid exec configuration and attach protocols', { timeout: 5000 }, async (t) => {
  const port = await serverFor(t, {});
  for (const [path, body, protocol, status] of [
    ['/exec/example/start', '{', 'tcp', 400], ['/exec/example/start', '[]', 'tcp', 400],
    ['/containers/example/attach', '', 'other', 400], ['/unknown', '', 'tcp', 404],
  ]) {
    const result = await upgrade(port, path, body, protocol);
    assert.equal(result.response.statusCode, status);
    assert.equal(typeof JSON.parse(result.body).message, 'string');
  }
});

test('Upgrade handlers map operation failures and ignore errors after socket closure', async () => {
  const invoke = async (error) => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.pause = () => {};
    const response = new Promise((resolve) => {socket.end = (value) => resolve(value);});
    createEngineUpgradeHandler({ async startExecHijacked() {throw error;} }, {}, {})({
      method: 'POST', url: '/exec/example/start', headers: { 'content-length': '0' },
    }, socket, Buffer.alloc(0));
    return await response;
  };
  for (const [statusCode, reason] of [[400, 'Bad Request'], [404, 'Not Found'], [409, 'Conflict'],
    [413, 'Payload Too Large'], [426, 'Upgrade Required'], [501, 'Not Implemented'], [503, 'Service Unavailable'],
    [500, 'Internal Server Error']]) {
    const response = await invoke(new ImageEngineError(statusCode, 'operation failed'));
    assert.match(response, new RegExp('HTTP/1\\.1 ' + statusCode + ' ' + reason));
    assert.match(response, /operation failed/);
  }

  const socket = new EventEmitter();
  socket.destroyed = true;
  socket.pause = () => {};
  socket.end = () => assert.fail('A closed socket must not receive an error response');
  createEngineUpgradeHandler({ async startExecHijacked() {throw new ImageEngineError(409, 'closed');} }, {}, {})({
    method: 'POST', url: '/exec/example/start', headers: { 'content-length': '0' },
  }, socket, Buffer.alloc(0));
  await delay(0);

  const failedSocket = new EventEmitter();
  failedSocket.destroyed = false;
  failedSocket.pause = () => {};
  failedSocket.destroy = () => {failedSocket.destroyed = true;};
  createEngineUpgradeHandler({}, {}, {})({ method: 'POST', url: '/unknown', headers: {} }, failedSocket, Buffer.alloc(0));
  failedSocket.emit('error', new Error('socket failed'));
  await delay(0);
  assert.equal(failedSocket.destroyed, true);
});
