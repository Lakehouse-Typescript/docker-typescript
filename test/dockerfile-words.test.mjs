import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { expandWord, expandWords, parseJsonForm, parseNameValues, quoteGoString, splitFlags, splitQuotedWords } from '../dist/images/dockerfile-words.js';

// The expected values come from Docker 29.
const { environment, cases } = JSON.parse(readFileSync(new URL('./fixtures/dockerfile-words.json', import.meta.url), 'utf8'));
const variables = new Map(Object.entries(environment));

test('Words of a Dockerfile expand as in Docker', () => {
  for (const [word, value, error] of cases) {
    if (error === null) {assert.equal(expandWord(word, variables), value, word);}
    else {assert.throws(() => expandWord(word, variables), { statusCode: 400, message: error }, word);}
  }
});

test('Expanded words split only at white space that is not protected', () => {
  assert.deepEqual(expandWords('$S "$S" a\\ b \'\' x"y z"', variables), ['two', 'words', 'two words', 'a b', '', 'xy z']);
  assert.deepEqual(expandWords('a`$A', variables, { escape: '`' }), ['a$A']);
  assert.throws(() => expandWord('"a\\', variables), /matching double-quote/);
});

test('Displayed commands keep their quotes and the variables without a value', () => {
  const display = (text) => expandWord(text, variables, { display: true });
  assert.equal(display('echo "$A" \'$A\' $U ${U:-x} $U1'), 'echo "archive.tar.gz" \'$A\' $U ${U:-x} x');
  assert.equal(expandWord('"$A" \'x\'', variables, { keepQuotes: true }), '"archive.tar.gz" \'x\'');
});

test('Flags, name and value pairs, and JSON arrays', () => {
  assert.deepEqual(splitFlags('--from=a --chown="b c" x --y'), { flags: ['--from=a', '--chown=b c'], rest: 'x --y' });
  assert.deepEqual(splitQuotedWords('a=1 b="2 3" c=\\ d'), ['a=1', 'b="2 3"', 'c=\\ d']);
  assert.deepEqual(parseNameValues('ENV', 'a b c'), [['a', 'b c']]);
  assert.deepEqual(parseNameValues('ENV', 'a=b c=d=e'), [['a', 'b'], ['c', 'd=e']]);
  assert.throws(() => parseNameValues('ENV', 'a'), { message: 'ENV must have two arguments' });
  assert.throws(() => parseNameValues('ENV', 'a=b c'), { message: 'Syntax error - can\'t find = in "c". Must be of the form: name=value' });
  assert.deepEqual(parseJsonForm(' ["a", "b"] '), ['a', 'b']);
  assert.equal(parseJsonForm('[ -f x ]'), undefined);
  assert.equal(parseJsonForm('echo'), undefined);
  assert.throws(() => parseJsonForm('[1]'), { message: 'when using JSON array syntax, arrays must be comprised of strings only' });
  assert.equal(quoteGoString('a"\\\n\x01'), '"a\\"\\\\\\n\\x01"');
});
