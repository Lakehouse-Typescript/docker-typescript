import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { createEngineRequestHandler } from '../dist/daemon/routes.js';
import { startEngine } from '../dist/daemon/server.js';
import { EngineEventBus, eventMatches } from '../dist/engine/events.js';

function call(socketPath, method, path, body) {
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: data ? { 'content-length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.once('error', reject);
    req.end(data);
  });
}

test('Event history, subscriptions and filters follow Docker event attributes', () => {
  const events = new EngineEventBus();
  const received = [];
  const unsubscribe = events.subscribe((event) => received.push(event));
  const first = events.emit('container', 'health_status: healthy', 'abc123', {
    name: 'app', image: 'docker.io/library/alpine:latest', team: 'blue',
  });
  assert.equal(events.listenerCount, 1);
  assert.equal(eventMatches(first, { type: ['container'], event: ['health_status'], container: ['/app'],
    image: ['alpine'], label: ['team=blue', 'name'] }), true);
  assert.equal(eventMatches(first, { label: ['team=red', 'name'] }), false);
  assert.equal(eventMatches(first, { network: ['abc'] }), false);
  assert.equal(eventMatches(first, { scope: ['local'], custom: ['abc123'] }), true);
  const image = events.emit('image', 'tag', 'malformed reference', { name: 'alpine:latest' });
  assert.equal(eventMatches(image, { image: ['alpine:latest'] }), true);
  assert.equal(eventMatches(image, { image: ['malformed reference'] }), true);
  assert.equal(eventMatches(image, { image: ['alpine'] }), true);
  unsubscribe();
  for (let i = 0; i < 512; i += 1) {events.emit('volume', 'create', String(i), { name: String(i) });}
  assert.equal(received.length, 2);
  assert.equal(events.listenerCount, 0);
  assert.equal(events.since(0).length, 512);
  assert.equal(events.since(0)[0].Actor.ID, '0');
});

test('Event API streams matching events, replays history and validates query parameters', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-events-'));
  const socketPath = join(root, 'engine.sock');
  let engine;
  let stream;
  t.after(async () => {
    stream?.destroy();
    await engine?.close();
    await rm(root, { recursive: true, force: true });
  });
  engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socketPath, dataRoot: join(root, 'data'), cdiSpecDirs: [] });
  const api = (method, path, body) => call(socketPath, method, '/v1.57' + path, body);
  const filters = encodeURIComponent(JSON.stringify({ type: ['volume'], label: ['team=blue'] }));
  stream = request({ socketPath, path: '/v1.57/events?filters=' + filters });
  const responsePromise = once(stream, 'response');
  stream.end();
  const [response] = await responsePromise;
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/jsonl');
  const message = once(response, 'data');
  assert.equal((await api('POST', '/volumes/create', { Name: 'red', Labels: { team: 'red' } })).status, 201);
  assert.equal((await api('POST', '/volumes/create', { Name: 'blue', Labels: { team: 'blue' } })).status, 201);
  const event = JSON.parse((await message)[0].toString());
  assert.equal(event.Actor.ID, 'blue');
  assert.equal(event.Action, 'create');
  response.destroy();
  const replay = await api('GET', '/events?since=0&until=' + Date.now() + '&filters=' + filters);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.trim().split('\n').map((line) => JSON.parse(line).Actor.ID), ['blue']);
  for (const query of ['since=bad-value', 'until=bad-value', 'filters=%7B', 'filters=%5B%5D',
    'filters=' + encodeURIComponent('{"type":[1]}')]) {
    assert.equal((await api('GET', '/events?' + query)).status, 400, query);
  }
  assert.equal((await api('GET', '/system/df?type=invalid')).status, 400);
  assert.equal((await api('GET', '/system/df?type=volume')).status, 200);
  for (const query of ['max-used-space=-1', 'reserved-space=9007199254740992',
    'filters=' + encodeURIComponent('{"unknown":["x"]}'),
    'filters=' + encodeURIComponent('{"shared":["invalid"]}')]) {
    assert.equal((await api('POST', '/build/prune?' + query)).status, 400, query);
  }
  assert.equal((await api('POST', '/build/prune?all=1&max-used-space=1000')).status, 200);
});

test('Closing an event stream releases its deadline timer', { timeout: 20000 }, async () => {
  const routes = new URL('../dist/daemon/routes.js', import.meta.url).href;
  const events = new URL('../dist/engine/events.js', import.meta.url).href;
  const script = [
    "import { once } from 'node:events';",
    "import { createServer, request } from 'node:http';",
    'import { createEngineRequestHandler } from ' + JSON.stringify(routes) + ';',
    'import { EngineEventBus } from ' + JSON.stringify(events) + ';',
    'const events = new EngineEventBus();',
    'const server = createServer(createEngineRequestHandler({}, {}, {}, { events }, {}, {}, {}, {}, {}));',
    "server.listen(0, '127.0.0.1'); await once(server, 'listening');",
    'for (const duration of [60000, 3000000000]) {',
    "  const client = request({ host: '127.0.0.1', port: server.address().port, path: '/events?until=' + (Date.now() + duration) });",
    "  const responsePromise = once(client, 'response'); client.end();",
    "  const [response] = await responsePromise; const closed = once(response, 'close'); response.destroy(); await closed;",
    '}',
    'await new Promise((resolve) => server.close(resolve));',
  ].join('\n');
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 });
  assert.doesNotMatch(stderr, /TimeoutOverflowWarning/);
});

test('Event replay releases backpressure and close listeners after each write', async () => {
  const events = new EngineEventBus();
  for (let i = 0; i < 80; i += 1) {events.emit('volume', 'create', String(i));}
  class Response extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    maxCloseListeners = 0;
    chunks = [];
    setHeader() {}
    flushHeaders() {}
    write(chunk) {
      this.chunks.push(chunk);
      this.maxCloseListeners = Math.max(this.maxCloseListeners, this.listenerCount('close'));
      queueMicrotask(() => this.emit('drain'));
      return false;
    }
    end() {this.writableEnded = true; this.emit('finish');}
    destroy(error) {this.destroyed = true; this.emit('failure', error);}
  }
  const response = new Response();
  const finished = once(response, 'finish');
  const handler = createEngineRequestHandler({}, {}, {}, { events }, {}, {}, {}, {}, {});
  handler({ method: 'GET', url: '/events?since=0&until=' + Date.now() }, response);
  await finished;
  assert.equal(response.chunks.length, 80);
  assert.ok(response.maxCloseListeners <= 2);
  assert.equal(response.listenerCount('close'), 0);
  assert.equal(response.listenerCount('drain'), 0);
  assert.equal(events.listenerCount, 0);
});

class EventResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  blocked = false;
  ids = [];
  setHeader() {}
  flushHeaders() {this.headersSent = true;}
  write(chunk) {
    this.ids.push(JSON.parse(chunk).Actor.ID);
    return !this.blocked;
  }
  end() {this.writableEnded = true; this.emit('finish');}
  destroy() {this.destroyed = true; this.emit('close');}
}

function openEvents(events, url = '/events', response = new EventResponse()) {
  const handler = createEngineRequestHandler({}, {}, {}, { events }, {}, {}, {}, {}, {});
  handler({ method: 'GET', url }, response);
  return response;
}

test('Closing during a blocked live event write releases the subscription', async () => {
  const events = new EngineEventBus();
  const response = openEvents(events);
  response.blocked = true;
  events.emit('volume', 'create', 'first');
  await nextTurn();
  assert.deepEqual(response.ids, ['first']);
  response.destroy();
  await nextTurn();
  assert.equal(events.listenerCount, 0);
  assert.equal(response.listenerCount('close'), 0);
  assert.equal(response.listenerCount('drain'), 0);
  assert.equal(response.listenerCount('error'), 0);
});

test('Only the stalled event reader disconnects when its live backlog exceeds 1 MiB', async () => {
  const events = new EngineEventBus();
  const stalled = openEvents(events);
  const healthy = openEvents(events);
  stalled.blocked = true;
  const ids = Array.from({ length: 1025 }, (_, i) => String(i));
  const attributes = { label: 'a'.repeat(1024) };
  for (const id of ids.slice(0, 768)) {events.emit('volume', 'create', id, attributes);}
  await nextTurn();
  assert.equal(stalled.destroyed, false);
  for (const id of ids.slice(768)) {events.emit('volume', 'create', id, attributes);}
  await nextTurn();
  assert.equal(stalled.destroyed, true);
  assert.deepEqual(stalled.ids, ['0']);
  assert.equal(events.listenerCount, 1);
  assert.equal(healthy.destroyed, false);
  assert.deepEqual(healthy.ids, ids);
  assert.deepEqual(events.since(0).map((event) => event.Actor.ID), ids.slice(-512));
  healthy.destroy();
});

test('A stalled event reader counts only matching live bytes and recovers its budget after drain', async () => {
  const events = new EngineEventBus();
  const filters = encodeURIComponent(JSON.stringify({ type: ['volume'] }));
  const response = openEvents(events, '/events?filters=' + filters);
  const attributes = { label: '🐳'.repeat(150_000) };
  response.blocked = true;
  events.emit('volume', 'create', 'first');
  await nextTurn();
  events.emit('volume', 'create', 'second', attributes);
  events.emit('container', 'create', 'filtered', attributes);
  events.emit('volume', 'create', 'internal', attributes, true);
  assert.equal(response.destroyed, false);
  assert.deepEqual(response.ids, ['first']);
  response.emit('drain');
  await nextTurn();
  assert.deepEqual(response.ids, ['first', 'second']);
  events.emit('volume', 'create', 'third', attributes);
  assert.equal(response.destroyed, false);
  events.emit('volume', 'create', 'fourth', attributes);
  await nextTurn();
  assert.equal(response.destroyed, true);
  assert.equal(events.listenerCount, 0);
});

test('A blocked replay finishes in order with live events received before the deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const events = new EngineEventBus();
  events.emit('volume', 'create', 'old-1');
  events.emit('volume', 'create', 'old-2');
  const response = new EventResponse();
  response.blocked = true;
  openEvents(events, '/events?since=0&until=' + (Date.now() + 1000), response);
  events.emit('volume', 'create', 'live-1');
  events.emit('volume', 'create', 'live-2');
  assert.deepEqual(response.ids, ['old-1']);
  t.mock.timers.tick(1000);
  assert.equal(events.listenerCount, 0);
  assert.equal(response.writableEnded, false);
  events.emit('volume', 'create', 'late');
  response.blocked = false;
  response.emit('drain');
  assert.deepEqual(response.ids, ['old-1', 'old-2', 'live-1', 'live-2']);
  assert.equal(response.writableEnded, true);
  assert.equal(response.listenerCount('drain'), 0);
});

test('A failed event writer cannot interrupt a publisher or another reader', async () => {
  const events = new EngineEventBus();
  const failed = openEvents(events);
  const healthy = openEvents(events);
  failed.write = () => {throw new Error('writer failed');};
  events.emit('volume', 'create', 'first');
  await nextTurn();
  assert.equal(failed.destroyed, true);
  assert.equal(events.listenerCount, 1);
  assert.deepEqual(healthy.ids, ['first']);
  healthy.destroy();
});
