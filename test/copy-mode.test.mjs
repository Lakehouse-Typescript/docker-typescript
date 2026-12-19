import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCopyMode, parseCopyMode } from '../dist/images/copy-mode.js';

test('Copy modes match BuildKit symbolic permission semantics', () => {
  const cases = [
    ['u=rwX,go=rX', 0o640, false, 0o644], ['u=rwX,go=rX', 0o640, true, 0o755],
    ['u=rwX,go=rX', 0o751, false, 0o755], ['u+x,go+X', 0o640, false, 0o740],
    ['g=u,o=g', 0o741, false, 0o777], ['u=rw,g=u-w,o=g', 0o751, false, 0o644],
    ['a+s', 0o755, false, 0o6755], ['o+t', 0o755, true, 0o755], ['u+t', 0o755, true, 0o1755],
    ['a=', 0o1777, true, 0o1000], ['u=,g=,o=', 0o4777, false, 0o000],
    ['a-X', 0o755, false, 0o644], ['u=rxg', 0o754, false, 0o554],
    ['+x', 0o640, false, 0o751], ['-w', 0o777, false, 0o555],
    ['a+st', 0o755, true, 0o7755], ['u+r-w+x', 0o640, false, 0o540], ['u=ug', 0o741, false, 0o441],
    ['755', 0o7777, true, 0o755], ['0000', 0o7777, false, 0o000],
  ];
  for (const [mode, original, directory, expected] of cases) {
    assert.equal(applyCopyMode(parseCopyMode(mode), original, directory), expected, mode);
  }
  assert.equal(applyCopyMode(undefined, 0o4755, false), 0o4755);
  assert.equal(applyCopyMode(-1, 0o640, false), 0o640);
  assert.equal(applyCopyMode(0o700, 0o644, false), 0o700);
  assert.equal(applyCopyMode('600', 0o644, false), 0o600);
  for (const mode of ['77777', '888', 'u+z', 'u+r,', '', 'u']) {
    assert.throws(() => parseCopyMode(mode), /Invalid copy mode/, mode);
  }
});
