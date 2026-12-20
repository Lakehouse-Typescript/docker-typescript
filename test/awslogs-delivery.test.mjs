import assert from 'node:assert/strict';
import test from 'node:test';
import { AwsLogsTransport, parseAwsLogsConfig } from '../dist/containers/awslogs.js';

function failure(name, properties = {}) {return Object.assign(new Error(name), { name, ...properties });}

test('CloudWatch handles existing resources and retries sequence tokens', async () => {
  const calls = [];
  let creates = 0, puts = 0, destroyed = false;
  const client = {
    async send(command) {
      const operation = command.constructor.name;
      calls.push([operation, command.input]);
      if (operation === 'CreateLogStreamCommand') {
        if (!creates++) {throw failure('ResourceNotFoundException');}
        throw failure('ResourceAlreadyExistsException');
      }
      if (operation === 'CreateLogGroupCommand') {throw failure('ResourceAlreadyExistsException');}
      if (operation === 'PutLogEventsCommand') {
        if (!puts++) {throw failure('InvalidSequenceTokenException', { expectedSequenceToken: 'expected' });}
        return { nextSequenceToken: 'next', rejectedEntityInfo: {} };
      }
      assert.fail(operation);
    },
    destroy() {destroyed = true;},
  };
  const config = parseAwsLogsConfig({ 'awslogs-group': 'group', 'awslogs-create-group': 'true', 'awslogs-max-buffered-events': '1' });
  const transport = new AwsLogsTransport(config, client, 'stream', { keyAttributes: { Type: 'Service', Name: 'a', Environment: 'b' } });
  await transport.initialize();
  await transport.send(1, Buffer.from('first\n'), 2000);
  await transport.send(2, Buffer.from('second\n'), 1000);
  await transport.close();
  await transport.close();
  assert.deepEqual(calls.map(([operation]) => operation), ['CreateLogStreamCommand', 'CreateLogGroupCommand', 'CreateLogStreamCommand',
    'PutLogEventsCommand', 'PutLogEventsCommand', 'PutLogEventsCommand']);
  assert.equal(calls[4][1].sequenceToken, 'expected');
  assert.equal(calls[5][1].sequenceToken, 'next');
  assert.equal(calls[5][1].entity, undefined);
  assert.equal(destroyed, true);
  await assert.rejects(transport.send(1, Buffer.from('late'), 3000), /stopped/);
});

test('CloudWatch initialization reports resource creation failures', async () => {
  const config = parseAwsLogsConfig({ 'awslogs-group': 'group', 'awslogs-create-group': 'true' });
  for (const [stage, expected] of [['stream', 'AccessDeniedException'], ['group', 'GroupFailure'], ['retry', 'StreamFailure']]) {
    let stream = 0;
    const client = { async send(command) {
      if (command.constructor.name === 'CreateLogGroupCommand') {if (stage === 'group') {throw failure('GroupFailure');} return {};}
      if (stage === 'stream') {throw failure('AccessDeniedException');}
      if (!stream++) {throw failure('ResourceNotFoundException');}
      throw failure('StreamFailure');
    }, destroy() {} };
    const transport = new AwsLogsTransport(config, client, 'stream');
    await assert.rejects(transport.initialize(), { name: expected });
    await transport.close();
  }
});

test('CloudWatch drops pending nonblocking writes when the buffer is full and closes cleanly', async () => {
  const config = parseAwsLogsConfig({ 'awslogs-group': 'group', 'awslogs-create-stream': 'false', 'awslogs-max-buffered-events': '1' });
  let release;
  const client = { async send(command) {
    if (command.constructor.name !== 'PutLogEventsCommand') {return {};}
    return new Promise((resolve) => {release = resolve;});
  }, destroy() {} };
  const transport = new AwsLogsTransport(config, client, 'stream', undefined, true);
  await transport.send(1, Buffer.from('first'), 1);
  await transport.send(1, Buffer.from('dropped'), 2);
  assert.equal(transport.events.length, 1);
  const flushing = transport.flush();
  assert.equal(transport.flush(), flushing);
  release({});
  await flushing;
  await transport.close();
  await transport.flushTimed();
  await transport.add('after shutdown', 3);
  await transport.flush();
  assert.equal(transport.events.length, 0);
});
