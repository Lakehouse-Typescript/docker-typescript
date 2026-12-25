import assert from 'node:assert/strict';
import test from 'node:test';
import { applyImageChanges } from '../dist/images/build.js';

test('Commit changes apply Dockerfile configuration instructions in order', () => {
  const config = { Shell: ['/bin/bash', '-c'], Env: ['KEEP=old', 'OTHER=value', 'invalid'], Labels: { existing: 'yes' },
    ExposedPorts: { '80/tcp': {} }, Volumes: { '/existing': {} }, OnBuild: ['RUN first', 3] };
  applyImageChanges(config, [
    '# configuration for the new image',
    'CMD echo hello',
    'ENTRYPOINT ["/entry", "--flag"]',
    'ENV KEEP="new value" EMPTY= QUOTED="a b" ESCAPED=a\\ b',
    'ENV LEGACY multiple words',
    'EXPOSE 80 443/tcp 5000-5002/udp 5000/udp',
    'HEALTHCHECK --interval=1m30s --timeout=2s --retries=3 --start-period=0 CMD ["curl", "-f", "/health"]',
    'LABEL project="hello world" version=2',
    'ONBUILD COPY . /app',
    'STOPSIGNAL SIGTERM',
    'USER 1000:1000',
    'VOLUME ["/data", "/cache"]',
    'VOLUME /logs /tmp',
    'WORKDIR /app',
    'ENV HOME=$PWD/$KEEP',
    'LABEL kept=$KEEP',
    'WORKDIR $OTHER/../sub',
    '',
  ].join('\r\n'));
  assert.deepEqual(config.Shell, ['/bin/bash', '-c']);
  assert.deepEqual(config.Cmd, ['/bin/bash', '-c', 'echo hello']);
  assert.deepEqual(config.Entrypoint, ['/entry', '--flag']);
  assert.deepEqual(config.Env, ['KEEP=new value', 'OTHER=value', 'EMPTY=', 'QUOTED=a b', 'ESCAPED=a b', 'LEGACY=multiple words', 'HOME=/new value']);
  assert.deepEqual(Object.keys(config.ExposedPorts), ['80/tcp', '443/tcp', '5000/udp', '5001/udp', '5002/udp']);
  assert.deepEqual(config.Healthcheck, { Interval: 90_000_000_000, Timeout: 2_000_000_000, Retries: 3,
    Test: ['CMD', 'curl', '-f', '/health'] });
  assert.deepEqual(config.Labels, { existing: 'yes', project: 'hello world', version: '2', kept: 'new value' });
  assert.deepEqual(config.OnBuild, ['RUN first', 'COPY . /app']);
  assert.equal(config.StopSignal, 'SIGTERM');
  assert.equal(config.User, '1000:1000');
  assert.deepEqual(Object.keys(config.Volumes), ['/existing', '/data', '/cache', '/logs', '/tmp']);
  assert.equal(config.WorkingDir, '/app/sub');

  applyImageChanges(config, 'CMD ["app"]\nENTRYPOINT echo entry\nHEALTHCHECK NONE');
  assert.deepEqual(config.Cmd, ['app']);
  assert.deepEqual(config.Entrypoint, ['/bin/bash', '-c', 'echo entry']);
  assert.deepEqual(config.Healthcheck, { Test: ['NONE'] });
  const defaults = {};
  applyImageChanges(defaults, 'CMD echo default\nHEALTHCHECK CMD true');
  assert.deepEqual(defaults.Cmd, ['/bin/sh', '-c', 'echo default']);
  assert.deepEqual(defaults.Healthcheck.Test, ['CMD-SHELL', 'true']);
  applyImageChanges(config, '');
  assert.deepEqual(config.Cmd, ['app']);
  applyImageChanges(config, 'CMD');
  assert.deepEqual(config.Cmd, ['/bin/bash', '-c']);
});

test('Commit changes report invalid instructions and values', () => {
  const invalid = [
    ['RUN echo hello', 'RUN is not a valid change command'],
    ['SHELL ["sh"]', 'SHELL is not a valid change command'],
    ['MAINTAINER me', 'MAINTAINER is not a valid change command'],
    ['USER me\nCOPY a b', 'COPY is not a valid change command'],
    ['# only a comment', 'file with no instructions'],
    ['ENTRYPOINT [1]', 'when using JSON array syntax, arrays must be comprised of strings only'],
    ['ENV KEY', 'ENV must have two arguments'],
    ['ENV KEY=value broken', 'Syntax error - can\'t find = in "broken". Must be of the form: name=value'],
    ['ENV =value', 'ENV names can not be blank'],
    ['LABEL key', 'LABEL must have two arguments'],
    ['LABEL key="unterminated', 'failed to process "\\"unterminated": unexpected end of statement while looking for matching double-quote'],
    ['EXPOSE 70000', 'invalid containerPort: 70000'],
    ['STOPSIGNAL', 'STOPSIGNAL requires exactly one argument'],
    ['STOPSIGNAL NOPE', 'invalid signal: NOPE'],
    ['ONBUILD FROM x', "FROM isn't allowed as an ONBUILD trigger"],
    ['HEALTHCHECK --retries=2 --retries=3 CMD true', 'duplicate flag specified: --retries'],
    ['HEALTHCHECK --timeout=1ns CMD true', 'Interval "timeout" cannot be less than 1ms'],
    ['HEALTHCHECK --unknown=1 CMD true', 'unknown flag: --unknown'],
    ['HEALTHCHECK CMD []', 'Missing command after HEALTHCHECK CMD'],
    ['HEALTHCHECK NONE extra', 'HEALTHCHECK NONE takes no arguments'],
  ];
  for (const [change, message] of invalid) {
    assert.throws(() => applyImageChanges({}, change), (error) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.message, message);
      return true;
    });
  }
});

test('Commit changes read a trailing escape as the start of an empty line', () => {
  const config = {};
  applyImageChanges(config, 'ENV TRAILING=value\\');
  assert.deepEqual(config.Env, ['TRAILING=value']);
});
