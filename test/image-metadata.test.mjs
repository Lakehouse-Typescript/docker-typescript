import assert from 'node:assert/strict';
import test from 'node:test';
import { applyImageChanges } from '../dist/images/commit.js';
import { parseHealthcheckInstruction } from '../dist/images/healthcheck.js';
import { exposedPortKeys } from '../dist/images/ports.js';

test('health checks retain durations and command arguments', () => {
  assert.deepEqual(parseHealthcheckInstruction('--interval=1m30s --timeout=1.5s --start-period=2m --start-interval=250ms --retries=4 CMD ["check", "a b"]'), {
    Interval: 90_000_000_000, Timeout: 1_500_000_000, StartPeriod: 120_000_000_000,
    StartInterval: 250_000_000, Retries: 4, Test: ['CMD', 'check', 'a b'],
  });
  assert.deepEqual(parseHealthcheckInstruction('CMD echo "$HOME" && exit 0'), { Test: ['CMD-SHELL', 'echo "$HOME" && exit 0'] });
  assert.deepEqual(parseHealthcheckInstruction('NONE'), { Test: ['NONE'] });
  for (const value of ['--interval=1ns CMD true', '--retries=-1 CMD true', '--unknown=1 CMD true', 'CMD [1]', '--timeout=1s NONE']) {
    assert.throws(() => parseHealthcheckInstruction(value));
  }
});

test('image changes normalize exposed ports and honor the configured shell', () => {
  const config = {};
  applyImageChanges(config, 'SHELL ["/bin/bash", "-c"]\nCMD echo hello\nEXPOSE 80 81-82/udp 80/tcp\nHEALTHCHECK --interval=5s CMD true');
  assert.deepEqual(config.Cmd, ['/bin/bash', '-c', 'echo hello']);
  assert.deepEqual(config.ExposedPorts, { '80/tcp': {}, '81/udp': {}, '82/udp': {} });
  assert.deepEqual(config.Healthcheck, { Interval: 5_000_000_000, Test: ['CMD-SHELL', 'true'] });
  assert.throws(() => exposedPortKeys(['82-80']));
  assert.throws(() => exposedPortKeys(['65536/tcp']));
});
