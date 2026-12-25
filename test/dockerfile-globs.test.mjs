import assert from 'node:assert/strict';
import test from 'node:test';
import { globRegex } from '../dist/images/path-patterns.js';

test('Dockerfile path patterns match ranges, escapes and directory levels', () => {
  const cases = [
    ['file[0-9].txt', ['file0.txt', 'file9.txt'], ['filea.txt', 'file/1.txt']],
    ['file[^a-c].txt', ['filez.txt', 'file1.txt'], ['filea.txt', 'filec.txt', 'file/.txt']],
    ['file[!a].txt', ['file!.txt', 'filea.txt'], ['fileb.txt']],
    ['file[\\-\\]].txt', ['file-.txt', 'file].txt'], ['filex.txt']],
    ['literal\\*\\?.txt', ['literal*?.txt'], ['literalab.txt']],
    ['src/**/file?.ts', ['src/file1.ts', 'src/a/b/file2.ts'], ['src/file10.ts', 'src/a/file/.ts']],
    ['src/*.ts', ['src/file.ts'], ['src/nested/file.ts']],
  ];
  for (const [pattern, matches, misses] of cases) {
    const expression = globRegex(pattern);
    for (const path of matches) {assert.equal(expression.test(path), true, pattern + ' ' + path);}
    for (const path of misses) {assert.equal(expression.test(path), false, pattern + ' ' + path);}
  }
  for (const pattern of ['[', '[]', '[^]', '[a-]', '[z-a]', '[a\\', 'trailing\\']) {
    assert.throws(() => globRegex(pattern), { statusCode: 400 }, pattern);
  }
});
