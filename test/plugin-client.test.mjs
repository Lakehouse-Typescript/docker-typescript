import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { callPluginSocket } from '../dist/plugins/client.js';

test('Plugin client exchanges JSON and reports response failures', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-plugin-client-'));
  const socket = join(root, 'plugin.sock');
  const received = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of request) {chunks.push(chunk);}
      received.push({ path: request.url, contentType: request.headers['content-type'],
        body: JSON.parse(Buffer.concat(chunks).toString()) });
      switch (request.url) {
        case '/valid': response.end(JSON.stringify({ ok: true })); break;
        case '/empty': response.end(); break;
        case '/failure': response.writeHead(500).end('failure'); break;
        case '/invalid': response.end('{'); break;
        case '/array': response.end('[]'); break;
        case '/large': response.end(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)); break;
        case '/slow': break;
        default: response.writeHead(404).end();
      }
    })().catch(() => response.destroy());
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  assert.deepEqual(await callPluginSocket(socket, '///valid', { Name: 'example' }), { ok: true });
  assert.deepEqual(received[0], { path: '/valid', contentType: 'application/json', body: { Name: 'example' } });
  assert.deepEqual(await callPluginSocket(socket, 'empty', null), {});
  assert.deepEqual(received[1].body, {});
  await assert.rejects(callPluginSocket(socket, 'failure', {}), { statusCode: 500, message: /HTTP 500/ });
  for (const method of ['invalid', 'array']) {
    await assert.rejects(callPluginSocket(socket, method, {}), { statusCode: 502, message: /invalid JSON/ });
  }
  await assert.rejects(callPluginSocket(socket, 'large', {}), { statusCode: 502, message: /size limit/ });
  await assert.rejects(callPluginSocket(socket, 'slow', {}, 100), /timed out/);
  await assert.rejects(callPluginSocket(join(root, 'missing.sock'), 'valid', {}), { code: 'ENOENT' });
});
