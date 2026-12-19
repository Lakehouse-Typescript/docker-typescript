import assert from 'node:assert/strict';
import test from 'node:test';
import { ContainerEngine } from '../dist/containers/engine.js';
import { EngineEventBus } from '../dist/engine/events.js';

test('Pause and unpause coordinate healthchecks and preserve runtime failures', async () => {
  const calls = [];
  const container = { id: 'example', name: 'example', imageReference: 'image:latest', config: { Labels: { app: 'demo' } } };
  const events = new EngineEventBus();
  const healthchecks = {
    async pause(id) {calls.push(['health-pause', id]);},
    async resume(id) {calls.push(['health-resume', id]);},
  };
  const runtime = {
    async pause(current) {calls.push(['runtime-pause', current.id]);},
    async resume(current) {calls.push(['runtime-resume', current.id]);},
  };
  const engine = Object.assign(Object.create(ContainerEngine.prototype), {
    containers: { async get() {return container;} }, healthchecks, runtime, events,
  });

  await engine.pause('example');
  await engine.unpause('example');
  assert.deepEqual(calls.splice(0), [
    ['health-pause', 'example'], ['runtime-pause', 'example'],
    ['runtime-resume', 'example'], ['health-resume', 'example'],
  ]);
  assert.deepEqual(events.since(0).map(({ Action, Actor }) => [Action, Actor.Attributes]), [
    ['pause', { app: 'demo', name: 'example', image: 'image:latest' }],
    ['unpause', { app: 'demo', name: 'example', image: 'image:latest' }],
  ]);

  runtime.pause = async () => {throw new Error('pause failed');};
  healthchecks.resume = async (id) => {calls.push(['health-resume', id]); throw new Error('health failed');};
  await assert.rejects(engine.pause('example'), /pause failed/);
  assert.deepEqual(calls.splice(0), [['health-pause', 'example'], ['health-resume', 'example']]);
  runtime.resume = async () => {throw new Error('resume failed');};
  await assert.rejects(engine.unpause('example'), /resume failed/);
  assert.deepEqual(calls, []);
  assert.equal(events.since(0).length, 2);

  runtime.resume = async () => {};
  await engine.unpause('example');
  assert.equal(events.since(0).at(-1).Action, 'unpause');
});
