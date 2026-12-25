import assert from 'node:assert/strict';
import test from 'node:test';
import { containerLogOptions, parseLogOptions } from '../dist/containers/log-reader.js';
import { formatLogTime, formatShortLogTime, logTime, logTimeFromNanoseconds, logTimeNanoseconds, parseLogTime } from '../dist/containers/log-time.js';
import { booleanQuery } from '../dist/engine/boolean-query.js';

const parse = (query) => parseLogOptions(new URLSearchParams(query));

test('Query parameters are true unless they say no', () => {
  for (const value of [null, '', '0', 'no', 'false', 'none', ' FALSE ']) {assert.equal(booleanQuery(value), false, String(value));}
  for (const value of ['1', 'true', 'yes', 'maybe', '-1']) {assert.equal(booleanQuery(value), true, value);}
});

test('Log options follow the rules of the Docker API', () => {
  assert.deepEqual(parse('stdout=1&stderr=true&tail=5&follow=1&timestamps=1&since=12&until=13.5'),
    { streams: [1, 2], tail: 5, since: 12_000, until: 13_500, follow: true, timestamps: true });
  assert.deepEqual(parse('stderr=1&since=0'), { streams: [2], tail: Infinity, follow: false, timestamps: false });
  for (const tail of ['all', '-1', 'few', '']) {assert.equal(parse('stdout=1&tail=' + tail).tail, Infinity, tail);}
  assert.equal(parse('stdout=1&tail=0').tail, 0);
  assert.equal(parse('stdout=1&since=1767225600.123456789').since, 1_767_225_600_123.457);
  assert.equal(parse('stdout=1&since=2026-01-01T00:00:00Z').since, 1_767_225_600_000);
  for (const [query, message] of [
    ['', "must specify at least one of 'stdout' or 'stderr'"],
    ['stdout=0&stderr=no', "must specify at least one of 'stdout' or 'stderr'"],
    ['stdout=1&since=abc', 'invalid value for "since": invalid timestamp "abc": invalid seconds "abc": invalid syntax'],
    ['stdout=1&until=1.x', 'invalid value for "until": invalid timestamp "1.x": invalid nanoseconds: invalid character \'x\' at position 0'],
    ['stdout=1&since=99999999999999999', 'invalid value for "since": invalid timestamp "99999999999999999": value out of range'],
  ]) {assert.throws(() => parse(query), { statusCode: 400, message }, query);}
});

test('Log details name the selected attributes in a sorted and escaped form', () => {
  const container = { id: 'id', name: '/web', config: { Labels: { z: 'b', c: 'd', other: 'x' }, Env: ['F=2', 'E=1'], Tty: false },
    hostConfig: { LogConfig: { Type: 'json-file', Config: { labels: 'c,z', env: 'E,F' } } } };
  const details = (query, attributes) => containerLogOptions(container, new URLSearchParams(query), attributes).details;
  assert.equal(details('stdout=1'), undefined);
  assert.equal(details('stdout=1&details=1'), 'E=1,F=2,c=d,z=b');
  assert.equal(details('stdout=1&details=1', { 'b key': "it's (a)*!", a: '1,2=ü' }), 'a=1%2C2%3D%C3%BC,b+key=it%27s+%28a%29%2A%21');
  assert.equal(details('stdout=1&details=1', {}), '');
  container.config.Tty = true;
  assert.deepEqual(containerLogOptions(container, new URLSearchParams('stderr=1')).streams, [1]);
});

test('Log times keep their microseconds', () => {
  let previous = 0;
  for (let index = 0; index < 1000; index += 1) {
    const time = logTime();
    assert.ok(Math.abs(time - Date.now()) < 50 && time >= previous - 1, time + ' after ' + previous);
    previous = time;
  }
  const time = 1_767_225_600_123.456;
  assert.equal(formatLogTime(time), '2026-01-01T00:00:00.123456000Z');
  assert.equal(formatShortLogTime(time), '2026-01-01T00:00:00.123456Z');
  assert.equal(formatShortLogTime(1_767_225_600_120), '2026-01-01T00:00:00.12Z');
  assert.equal(formatShortLogTime(1_767_225_600_000), '2026-01-01T00:00:00Z');
  assert.equal(formatLogTime(1_767_225_600_000), '2026-01-01T00:00:00.000000000Z');
  assert.equal(logTimeNanoseconds(time), 1_767_225_600_123_456_000n);
  assert.equal(logTimeFromNanoseconds(1_767_225_600_123_456_789n), time);
  for (const [text, expected] of [['2026-01-01T00:00:00.123456789Z', time], ['2026-01-01T00:00:00.123456Z', time],
    ['2026-01-01T00:00:00.1234Z', 1_767_225_600_123.4], ['2026-01-01T00:00:00Z', 1_767_225_600_000], ['yesterday', undefined]]) {
    assert.equal(parseLogTime(text), expected, text);
  }
});
