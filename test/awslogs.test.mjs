import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AwsLogsTransport, parseAwsLogsConfig } from '../dist/containers/awslogs.js';
import { parseLogConfig } from '../dist/containers/log-config.js';
import { ContainerLogWriter } from '../dist/containers/log-writer.js';
import { readLogBatch } from '../dist/containers/log-storage.js';

process.env.AWS_ACCESS_KEY_ID = 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.AWS_MAX_ATTEMPTS = '1';
delete process.env.AWS_SESSION_TOKEN;

async function listen(t, handler) {
  const server = createServer((req, res) => {void (async () => {
    const chunks = [];
    for await (const chunk of req) {chunks.push(chunk);}
    await handler(req, res, JSON.parse(Buffer.concat(chunks).toString() || '{}'));
  })().catch(() => res.destroy());});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {server.closeAllConnections(); server.close();});
  return 'http://127.0.0.1:' + server.address().port;
}
function reply(res, status = 200, data = {}) {
  res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1',
    ...(data.__type ? { 'x-amzn-errortype': data.__type } : {}) }).end(JSON.stringify(data));
}
async function fixture(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-awslogs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { id: '123456789012abcdef', name: 'web', path: '/bin/sh', args: [], imageId: 'sha256:1234',
    imageReference: 'web:latest', config: {}, hostConfig: { LogConfig: config }, stdoutPath: join(root, 'stdout.log'), stderrPath: join(root, 'stderr.log') };
}
function write(stream, text) {return new Promise((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()));}

test('CloudWatch validates options and entity attributes', () => {
  assert.equal(parseAwsLogsConfig({ 'awslogs-group': 'group' }).interval, 5000);
  const valid = parseAwsLogsConfig({ 'awslogs-group': 'group', 'awslogs-entity-service-name': 'web',
    'awslogs-entity-environment': 'prod', 'awslogs-entity-attributes': 'team=core,"detail=a,b"' });
  assert.equal(valid.attributes.detail, 'a,b');
  for (const options of [{}, { 'awslogs-group': 'g', 'awslogs-create-group': 'yes' },
    { 'awslogs-group': 'g', 'awslogs-force-flush-interval-seconds': '0' },
    { 'awslogs-group': 'g', 'awslogs-multiline-pattern': '[bad' },
    { 'awslogs-group': 'g', 'awslogs-format': 'json/emf', 'awslogs-multiline-pattern': '^x' },
    { 'awslogs-group': 'g', 'awslogs-entity-service-name': 'web' },
    { 'awslogs-group': 'g', 'awslogs-credentials-endpoint': '//example.com' },
    { 'awslogs-group': 'g', 'awslogs-entity-service-name': 'a', 'awslogs-entity-environment': 'b', 'awslogs-entity-attributes': 'x=1,x=2' }]) {
    assert.throws(() => parseLogConfig({ Type: 'awslogs', Config: options }), { statusCode: 400 });
  }
});

test('CloudWatch creates the group and stream, signs requests and caches logs', { timeout: 20000 }, async (t) => {
  const calls = [];
  const endpoint = await listen(t, (req, res, data) => {
    const operation = req.headers['x-amz-target'].split('.').at(-1);
    calls.push({ operation, data, headers: req.headers });
    if (calls.length === 1) {reply(res, 400, { __type: 'ResourceNotFoundException', message: 'missing group' });}
    else {reply(res, 200, operation === 'PutLogEvents' ? { nextSequenceToken: 'next' } : {});}
  });
  const config = { Type: 'awslogs', Config: { 'awslogs-group': 'group', 'awslogs-endpoint': endpoint,
    'awslogs-region': 'us-east-1', 'awslogs-create-group': 'true', 'awslogs-format': 'json/emf',
    'awslogs-entity-service-name': '{{.Name}}', 'awslogs-entity-environment': 'prod', 'awslogs-entity-attributes': 'team=core' } };
  const container = await fixture(t, config);
  const writer = await ContainerLogWriter.open(container.stdoutPath, container.stderrPath, config, { tag: 'stream' }, 'default', { container });
  try {await write(writer.stdout, 'hello\n'); await write(writer.stderr, 'problem\n');}
  finally {await writer.close();}
  assert.deepEqual(calls.map((call) => call.operation), ['CreateLogStream', 'CreateLogGroup', 'CreateLogStream', 'PutLogEvents']);
  assert.equal(calls[0].data.logStreamName, 'stream');
  assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 /);
  const put = calls.at(-1);
  assert.equal(put.headers['x-amzn-logs-format'], 'json/emf');
  assert.deepEqual(put.data.entity, { keyAttributes: { Type: 'Service', Name: 'web', Environment: 'prod' }, attributes: { team: 'core' } });
  assert.deepEqual(put.data.logEvents.map((entry) => entry.message), ['hello', 'problem']);
  assert.ok(put.data.logEvents[0].timestamp <= put.data.logEvents[1].timestamp);
  assert.equal((await readLogBatch(container, [1]))[0].content.toString(), 'hello\n');
});

test('CloudWatch groups multiline records and flushes on close', { timeout: 10000 }, async (t) => {
  const calls = [];
  const endpoint = await listen(t, (req, res, data) => {calls.push(data); reply(res);});
  const container = await fixture(t);
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-stream': 'stream', 'awslogs-endpoint': endpoint,
    'awslogs-create-stream': 'false', 'awslogs-multiline-pattern': '^\\d{4}-' }, container, {});
  await transport.send(1, Buffer.from('2026-01-01 start\n'), 1000);
  await transport.send(1, Buffer.from('  continuation\n'), 1001);
  await transport.send(2, Buffer.from('2026-01-02 next\n'), 1002);
  await transport.close();
  assert.deepEqual(calls[0].logEvents, [ { message: '2026-01-01 start\n  continuation\n', timestamp: 1000 },
    { message: '2026-01-02 next\n', timestamp: 1002 } ]);
});

test('CloudWatch splits oversized UTF-8 events within service limits', { timeout: 20000 }, async (t) => {
  const batches = [];
  const endpoint = await listen(t, (req, res, data) => {batches.push(data.logEvents); reply(res);});
  const container = await fixture(t);
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-endpoint': endpoint,
    'awslogs-create-stream': 'false' }, container, {});
  const text = '😀'.repeat(300000);
  await transport.send(1, Buffer.from(text), Date.now());
  await transport.close();
  assert.ok(batches.length > 1);
  for (const batch of batches) {
    assert.ok(batch.reduce((total, event) => total + Buffer.byteLength(event.message) + 26, 0) <= 1048576);
    assert.ok(batch.every((event) => Buffer.byteLength(event.message) <= 262144 - 26));
  }
  assert.equal(batches.flat().map((event) => event.message).join(''), text);
});

test('CloudWatch non-blocking startup flushes after initialization', { timeout: 15000 }, async (t) => {
  const calls = [];
  let created;
  const ready = new Promise((resolve) => {created = resolve;});
  const endpoint = await listen(t, (req, res, data) => {
    const operation = req.headers['x-amz-target'].split('.').at(-1);
    calls.push({ operation, data }); reply(res);
    if (operation === 'CreateLogStream') {created();}
  });
  const container = await fixture(t);
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-endpoint': endpoint }, container, {}, true);
  await transport.send(1, Buffer.from('hello\n'), Date.now());
  await ready;
  await new Promise((resolve) => setImmediate(resolve));
  await transport.close();
  assert.deepEqual(calls.map((call) => call.operation), ['CreateLogStream', 'PutLogEvents']);
  assert.equal(calls[0].data.logStreamName, container.id);
});

test('CloudWatch flushes multiline records on the interval', { timeout: 10000 }, async (t) => {
  let received;
  const published = new Promise((resolve) => {received = resolve;});
  const endpoint = await listen(t, (req, res, data) => {reply(res); received(data);});
  const container = await fixture(t);
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-endpoint': endpoint,
    'awslogs-create-stream': 'false', 'awslogs-force-flush-interval-seconds': '1',
    'awslogs-multiline-pattern': '^START' }, container, {});
  try {
    await transport.send(1, Buffer.from('START first\n'), Date.now());
    await transport.send(1, Buffer.from('continuation\n'), Date.now());
    const data = await published;
    assert.equal(data.logEvents[0].message, 'START first\ncontinuation\n');
  } finally {await transport.close();}
});

test('CloudWatch retries non-blocking initialization', { timeout: 15000 }, async (t) => {
  const operations = [];
  let created;
  const ready = new Promise((resolve) => {created = resolve;});
  const endpoint = await listen(t, (req, res) => {
    const operation = req.headers['x-amz-target'].split('.').at(-1);
    operations.push(operation);
    if (operations.length === 1) {reply(res, 400, { __type: 'AccessDeniedException', message: 'try again' });}
    else {reply(res); if (operation === 'CreateLogStream') {created();}}
  });
  const container = await fixture(t);
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-endpoint': endpoint }, container, {}, true);
  await transport.send(1, Buffer.from('hello\n'), Date.now());
  await ready;
  await transport.close();
  assert.deepEqual(operations, ['CreateLogStream', 'CreateLogStream', 'PutLogEvents']);
});

test('CloudWatch resolves the region through instance metadata', { timeout: 15000 }, async (t) => {
  const requests = [];
  const endpoint = await listen(t, (req, res, data) => {
    requests.push({ path: req.url, headers: req.headers });
    if (req.url === '/latest/api/token') {res.writeHead(200).end('metadata-token');}
    else if (req.url === '/latest/dynamic/instance-identity/document') {res.writeHead(200).end('{"region":"us-west-2"}');}
    else if (req.url.startsWith('/latest/')) {res.writeHead(404).end();}
    else {reply(res);}
  });
  const keys = ['AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_EC2_METADATA_DISABLED', 'AWS_EC2_METADATA_SERVICE_ENDPOINT'];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {for (const key of keys) {if (old[key] === undefined) {delete process.env[key];} else {process.env[key] = old[key];}}});
  const container = await fixture(t);
  delete process.env.AWS_REGION; delete process.env.AWS_DEFAULT_REGION; delete process.env.AWS_PROFILE;
  delete process.env.AWS_EC2_METADATA_DISABLED;
  process.env.AWS_CONFIG_FILE = join(container.stdoutPath, '..', 'missing-config');
  process.env.AWS_SHARED_CREDENTIALS_FILE = join(container.stdoutPath, '..', 'missing-credentials');
  process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = endpoint;
  const transport = await AwsLogsTransport.open({ 'awslogs-group': 'group', 'awslogs-endpoint': endpoint,
    'awslogs-create-stream': 'false' }, container, {});
  await transport.send(1, Buffer.from('hello\n'), Date.now());
  await transport.close();
  assert.ok(requests.some((request) => request.path === '/latest/api/token'));
  assert.equal(requests.find((request) => request.path === '/latest/dynamic/instance-identity/document')
    .headers['x-aws-ec2-metadata-token'], 'metadata-token');
  assert.match(requests.find((request) => request.headers.authorization).headers.authorization, /us-west-2\/logs\/aws4_request/);
});
