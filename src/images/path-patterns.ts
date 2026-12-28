import { posix } from 'node:path';
import { ImageEngineError } from './errors.js';

/**
 * Compiles patterns like those of `.dockerignore`. The last pattern that names a path or one of its parents decides,
 * and `!` in front of a pattern makes it an exception.
 */
export function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const compiled = patterns.filter((pattern) => pattern.trim()).map((pattern) => {
    const negative = pattern.trim().startsWith('!');
    const path = pattern.trim().slice(negative ? 1 : 0);
    if (!path) {throw new ImageEngineError(400, 'illegal exclusion pattern: "!"');}
    return { excluded: !negative, regex: globRegex(posix.normalize(path.replace(/^\/+|\/+$/g, ''))) };
  });
  return (path) => isIgnored(path, compiled);
}

/** The last match wins, whether it names the entry itself or an ancestor. */
export function isIgnored(path: string, patterns: readonly Readonly<{ excluded: boolean; regex: RegExp }>[]): boolean {
  if (!patterns.length) {return false;}
  const parents = [path];
  for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {parents.push(path.slice(0, end));}
  for (let i = patterns.length - 1; i >= 0; i--) {
    const rule = patterns[i]!;
    for (const parent of parents) {if (rule.regex.test(parent)) {return rule.excluded;}}
  }
  return false;
}

/** Tells whether a path names files by a pattern. A character after a backslash stands for itself. */
export function hasWildcard(path: string): boolean {
  return /[*?[]/.test(path.replace(/\\./g, ''));
}

export function globRegex(pattern: string): RegExp {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === '*' && pattern[index + 1] === '*') {
      index += 1;
      if (pattern[index + 1] === '/') {index += 1; expression += '(?:.*/)?';}
      else if (index + 1 === pattern.length) {expression += '.*';}
      else {expression += '(?:.*/)?';}
    } else if (character === '*') {expression += '[^/]*';}
    else if (character === '?') {expression += '[^/]';}
    else if (character === '[') {
      const parsed = globCharacterClass(pattern, index);
      expression += parsed.expression;
      index = parsed.end;
    } else if (character === '\\') {
      const escaped = pattern[index + 1];
      if (escaped === undefined) {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
      expression += escapeRegexLiteral(escaped);
      index += 1;
    } else {expression += escapeRegexLiteral(character);}
  }
  try {return new RegExp(expression + '$', 'u');}
  catch {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
}

function globCharacterClass(pattern: string, start: number): Readonly<{ expression: string; end: number }> {
  let index = start + 1;
  const negated = pattern[index] === '^';
  if (negated) {index += 1;}
  let contents = '';
  let members = 0;
  while (index < pattern.length && pattern[index] !== ']') {
    const lower = readGlobClassRune(pattern, index);
    index = lower.end;
    if (pattern[index] === '-' && pattern[index + 1] !== undefined && pattern[index + 1] !== ']') {
      const upper = readGlobClassRune(pattern, index + 1);
      contents += escapeRegexClassRune(lower.value, true) + '-' + escapeRegexClassRune(upper.value, true);
      index = upper.end;
    } else {
      contents += escapeRegexClassRune(lower.value);
    }
    members += 1;
  }
  if (members === 0 || pattern[index] !== ']') {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
  return { expression: '(?!/)[' + (negated ? '^' : '') + contents + ']', end: index };
}

function readGlobClassRune(pattern: string, start: number): Readonly<{ value: string; end: number }> {
  let index = start;
  const escaped = pattern[index] === '\\';
  if (escaped) {index += 1;}
  const value = pattern[index];
  if (value === undefined || (!escaped && (value === '-' || value === ']'))) {
    throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);
  }
  return { value, end: index + 1 };
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeRegexClassRune(value: string, rangeEndpoint = false): string {
  let escaped = '';
  for (const character of value) {
    escaped += ['\\', ']', '[', '^', ...(rangeEndpoint ? [] : ['-'])].includes(character) ? '\\' + character : character;
  }
  return escaped;
}
