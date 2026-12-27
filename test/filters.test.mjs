import assert from 'node:assert/strict';
import test from 'node:test';
import { filterValues, matchesLabelFilters } from '../dist/engine/filters.js';
import { EngineEventBus, eventMatches } from '../dist/engine/events.js';

test('Docker filter sets accept arrays and Go boolean maps', () => {
  assert.deepEqual(filterValues(['project=example']), ['project=example']);
  assert.deepEqual(filterValues({ 'project=example': true, ignored: false }), ['project=example']);
  assert.deepEqual(filterValues({}), []);
  assert.equal(filterValues({ invalid: 'true' }), undefined);
  assert.equal(filterValues(['valid', 1]), undefined);
  assert.equal(filterValues(null), undefined);
});

test('label filters require every positive label and exclude complete negative matches', () => {
  const labels = { project: 'demo', service: 'web', environment: 'dev' };
  assert.equal(matchesLabelFilters(labels, { label: ['project=demo', 'service=web'] }), true);
  assert.equal(matchesLabelFilters(labels, { label: ['project=demo', 'service=db'] }), false);
  assert.equal(matchesLabelFilters(labels, { 'label!': ['project=demo', 'service=db'] }), true);
  assert.equal(matchesLabelFilters(labels, { 'label!': ['project=demo', 'service=web'] }), false);
});

test('event labels are matched as attributes and all requested labels must match', () => {
  const event = new EngineEventBus().emit('container', 'start', 'abc', {
    'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'web', name: 'demo-web-1',
  });
  assert.equal(eventMatches(event, { label: ['com.docker.compose.project=demo', 'com.docker.compose.service'] }), true);
  assert.equal(eventMatches(event, { label: ['com.docker.compose.project=demo', 'com.docker.compose.service=db'] }), false);
});

test('image and health event filters include related container events', () => {
  const event = new EngineEventBus().emit('container', 'health_status: healthy', 'abc', { image: 'example/web:latest' });
  assert.equal(eventMatches(event, { image: ['example/web'], event: ['health_status'] }), true);
  assert.equal(eventMatches(event, { image: ['example/other'] }), false);
});

test('A name matcher handles repeated literal, invalid and RE2 patterns in one request', async () => {
  const { nameMatcher } = await import('../dist/engine/filters.js');
  const matches = nameMatcher(['queue', '[', '(?i)^/worker-[[:digit:]]+$', 'queue']);
  for (let i = 0; i < 100; i++) {
    assert.equal(matches('/WORKER-' + i), true);
    assert.equal(matches('some-queue-' + i), true);
    assert.equal(matches('['), true);
    assert.equal(matches('/worker-x['), false);
  }
});
