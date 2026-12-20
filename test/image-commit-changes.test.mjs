import assert from 'node:assert/strict';
import test from 'node:test';
import { applyImageChanges } from '../dist/images/commit.js';

test('Commit changes apply Dockerfile configuration instructions in order', () => {
  const config = { Env: ['KEEP=old', 'OTHER=value', 'invalid'], Labels: { existing: 'yes' },
    ExposedPorts: { '80/tcp': {} }, Volumes: { '/existing': {} }, OnBuild: ['RUN first', 3] };
  applyImageChanges(config, [
    '# configuration for the new image',
    'SHELL ["/bin/bash", "-c"]',
    'CMD echo hello',
    'ENTRYPOINT ["/entry", "--flag"]',
    'ENV KEEP="new value" EMPTY= QUOTED="a b" ESCAPED=a\\ b',
    'ENV LEGACY multiple words',
    'EXPOSE 80 443/tcp 5000-5002/udp 5000/udp',
    'HEALTHCHECK --interval=1m30s --timeout 2s --retries=3 --start-period=0 CMD ["curl", "-f", "/health"]',
    'LABEL project="hello world" version=2',
    'MAINTAINER Example',
    'ONBUILD COPY . /app',
    'STOPSIGNAL SIGTERM',
    'USER 1000:1000',
    'VOLUME ["/data", "/cache"]',
    'VOLUME /logs /tmp',
    'WORKDIR /app',
    '',
  ].join('\r\n'));
  assert.deepEqual(config.Shell, ['/bin/bash', '-c']);
  assert.deepEqual(config.Cmd, ['/bin/bash', '-c', 'echo hello']);
  assert.deepEqual(config.Entrypoint, ['/entry', '--flag']);
  assert.deepEqual(config.Env, ['KEEP=new value', 'OTHER=value', 'EMPTY=', 'QUOTED=a b', 'ESCAPED=a b', 'LEGACY=multiple words']);
  assert.deepEqual(Object.keys(config.ExposedPorts), ['80/tcp', '443/tcp', '5000/udp', '5001/udp', '5002/udp']);
  assert.deepEqual(config.Healthcheck, { Interval: 90_000_000_000, Timeout: 2_000_000_000, Retries: 3, StartPeriod: 0,
    Test: ['CMD', 'curl', '-f', '/health'] });
  assert.deepEqual(config.Labels, { existing: 'yes', project: 'hello world', version: '2' });
  assert.equal(config.Maintainer, 'Example');
  assert.deepEqual(config.OnBuild, ['RUN first', 'COPY . /app']);
  assert.equal(config.StopSignal, 'SIGTERM');
  assert.equal(config.User, '1000:1000');
  assert.deepEqual(Object.keys(config.Volumes), ['/existing', '/data', '/cache', '/logs', '/tmp']);
  assert.equal(config.WorkingDir, '/app');

  applyImageChanges(config, 'CMD ["app"]\nENTRYPOINT echo entry\nHEALTHCHECK NONE');
  assert.deepEqual(config.Cmd, ['app']);
  assert.deepEqual(config.Entrypoint, ['/bin/bash', '-c', 'echo entry']);
  assert.deepEqual(config.Healthcheck, { Test: ['NONE'] });
  const defaults = {};
  applyImageChanges(defaults, 'CMD echo default\nHEALTHCHECK CMD-SHELL true');
  assert.deepEqual(defaults.Cmd, ['/bin/sh', '-c', 'echo default']);
  assert.deepEqual(defaults.Healthcheck.Test, ['CMD-SHELL', 'true']);
});

test('Commit changes report invalid instructions and values', () => {
  const invalid = [
    ['CMD', /Invalid commit change instruction/],
    ['RUN echo hello', /not supported/],
    ['CMD [bad', /valid JSON string array/],
    ['ENTRYPOINT [1]', /valid JSON string array/],
    ['SHELL "sh"', /valid JSON string array/],
    ['VOLUME [1]', /valid JSON string array/],
    ['ENV KEY', /requires a value/],
    ['ENV KEY=value broken', /KEY=value/],
    ['ENV =value', /KEY=value/],
    ['LABEL key', /KEY=value/],
    ['LABEL key="unterminated', /Unterminated quote/],
    ['EXPOSE 70000', /Invalid exposed port range/],
    ['EXPOSE 80/unknown', /Invalid exposed port/],
    ['HEALTHCHECK --retries=2 --retries=3 CMD true', /Duplicate/],
    ['HEALTHCHECK --timeout=1ns CMD true', /at least 1ms/],
    ['HEALTHCHECK --unknown=1 CMD true', /Unknown/],
    ['HEALTHCHECK CMD [""] invalid', /JSON string array/],
    ['HEALTHCHECK CMD []', /nonempty JSON string array/],
    ['HEALTHCHECK NONE extra', /requires CMD/],
  ];
  for (const [change, message] of invalid) {
    assert.throws(() => applyImageChanges({}, change), (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, message);
      return true;
    });
  }
});

test('Commit changes preserve a trailing escape in an environment assignment', () => {
  const config = {};
  applyImageChanges(config, 'ENV TRAILING=value\\');
  assert.deepEqual(config.Env, ['TRAILING=value\\']);
});
