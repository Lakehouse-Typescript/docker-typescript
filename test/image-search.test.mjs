import assert from 'node:assert/strict';
import test from 'node:test';
import { searchImages } from '../dist/images/search.js';

const item = (name, stars, official) => ({ repo_name: name, star_count: stars, is_official: official, short_description: null });

test('Image search follows pages and applies filters before the limit', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const page = new URL(url);
    calls.push(page);
    assert.equal(options.redirect, 'error');
    return Response.json(page.searchParams.has('page')
      ? { results: [item('second', 20, true), item('third', 30, true)] }
      : { next: '?page=2', results: [item('skip', 100, false), item('few-stars', 1, true), item('first', 10, true)] });
  });
  const results = await searchImages('hello world', { limit: 2, filters: JSON.stringify({ 'is-official': ['true'], stars: ['10'] }) });
  assert.deepEqual(results.map((entry) => entry.name), ['first', 'second']);
  assert.equal(results[0].description, '');
  assert.equal(results[0].is_automated, false);
  assert.equal(calls[0].searchParams.get('query'), 'hello world');
  assert.equal(calls[0].searchParams.get('page_size'), '100');
  assert.equal(calls.length, 2);
  assert.equal((await searchImages('all', { limit: -1 })).length, 5);
  const nonOfficial = await searchImages('non-official', { limit: -1, filters: JSON.stringify({ 'is-official': ['false'] }) });
  assert.deepEqual(nonOfficial.map((entry) => entry.name), ['skip']);
});

test('Image search validates limits, filters and upstream responses', async (t) => {
  assert.deepEqual(await searchImages('none', { limit: 0 }), []);
  for (const limit of [-2, 1.5, NaN]) {await assert.rejects(searchImages('x', { limit }), { statusCode: 400 });}
  for (const filters of ['{', '[]', '{"stars":[]}', '{"stars":["-1"]}', '{"is-official":["yes"]}', '{"unknown":["x"]}', '{"stars":[1]}']) {
    await assert.rejects(searchImages('x', { filters }), { statusCode: 400 });
  }
  const responses = [
    () => {throw new Error('offline');},
    () => new Response('unavailable', { status: 503 }),
    () => new Response('invalid JSON'),
    () => Response.json({ results: null }),
    () => Response.json({ results: [item('', 1, true)] }),
    () => Response.json({ results: [], next: 3 }),
    () => Response.json({ results: [], next: 'https://example.com/other' }),
    () => Response.json({ results: [], next: 'http://[' }),
    () => Response.json({ results: [], next: '?query=x&page_size=100' }),
    () => new Response(null),
  ];
  for (const response of responses) {
    const mocked = t.mock.method(globalThis, 'fetch', async () => response());
    await assert.rejects(searchImages('x'), { statusCode: 500 });
    mocked.mock.restore();
  }
  const oversized = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));},
  })));
  await assert.rejects(searchImages('large'), /exceeded the configured size limit/);
  oversized.mock.restore();
});
