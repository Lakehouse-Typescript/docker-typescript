import { parseJsonForm, splitFlags } from './dockerfile-words.js';
import { ImageEngineError } from './errors.js';
import { withSuggestion } from './suggestions.js';

const durationFields: Readonly<Record<string, string>> = {
  interval: 'Interval', timeout: 'Timeout', 'start-period': 'StartPeriod', 'start-interval': 'StartInterval',
};
const durationUnits: ReadonlyMap<string, bigint> = new Map([
  ['ns', 1n], ['us', 1_000n], ['µs', 1_000n], ['μs', 1_000n], ['ms', 1_000_000n],
  ['s', 1_000_000_000n], ['m', 60_000_000_000n], ['h', 3_600_000_000_000n],
]);
const MAX_DURATION = 2n ** 63n - 1n;

export function parseHealthcheckInstruction(value: string): Record<string, unknown> {
  const { flags, rest } = splitFlags(value);
  const result: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const flag of flags) {
    const separator = flag.indexOf('=');
    const name = flag.slice(2, separator < 0 ? undefined : separator);
    const field = Object.hasOwn(durationFields, name) ? durationFields[name] : undefined;
    if (!field && name !== 'retries') {throw new ImageEngineError(400, withSuggestion('unknown flag: --' + name, name, [...Object.keys(durationFields), 'retries']));}
    if (separator < 0) {throw new ImageEngineError(400, 'missing a value on flag: --' + name);}
    if (seen.has(name)) {throw new ImageEngineError(400, 'duplicate flag specified: --' + name);}
    seen.add(name);
    const argument = flag.slice(separator + 1);
    if (field) {
      const duration = parseDuration(name, argument);
      if (duration) {result[field] = duration;}
      continue;
    }
    if (!/^[+-]?\d+$/.test(argument)) {throw new ImageEngineError(400, 'strconv.ParseInt: parsing ' + JSON.stringify(argument) + ': invalid syntax');}
    if (Math.abs(Number(argument)) > 2_147_483_647) {
      throw new ImageEngineError(400, 'strconv.ParseInt: parsing ' + JSON.stringify(argument) + ': value out of range');
    }
    if (Number(argument) < 0) {throw new ImageEngineError(400, '--retries cannot be negative (' + Number(argument) + ')');}
    if (Number(argument)) {result.Retries = Number(argument);}
  }
  const [, word = '', body = ''] = /^(\S*)\s*([\s\S]*)$/.exec(rest)!;
  const type = word.toUpperCase();
  if (!type) {throw new ImageEngineError(400, 'HEALTHCHECK requires at least one argument');}
  if (type === 'NONE') {
    if (body) {throw new ImageEngineError(400, 'HEALTHCHECK NONE takes no arguments');}
    return { Test: ['NONE'] };
  }
  if (type !== 'CMD') {throw new ImageEngineError(400, 'Unknown type ' + JSON.stringify(type) + ' in HEALTHCHECK (try CMD)');}
  const command = parseJsonForm(body);
  if (!body || command?.length === 0) {throw new ImageEngineError(400, 'Missing command after HEALTHCHECK CMD');}
  return { Test: command ? ['CMD', ...command] : ['CMD-SHELL', body], ...result };
}

function parseDuration(name: string, value: string): number {
  const unsigned = value.replace(/^[+-]/, '');
  if (unsigned === '0') {return 0;}
  const problem = (text: string): ImageEngineError => new ImageEngineError(400, 'time: ' + text + 'duration ' + JSON.stringify(value));
  if (!unsigned) {throw problem('invalid ');}
  let total = 0n;
  for (let rest = unsigned; rest;) {
    const [text, whole = '', fraction = '', name = ''] = /^(\d*)(?:\.(\d*))?([^\d.]*)/.exec(rest)!;
    if (!whole && !fraction) {throw problem('invalid ');}
    if (!name) {throw problem('missing unit in ');}
    const unit = durationUnits.get(name);
    if (!unit) {throw problem('unknown unit ' + JSON.stringify(name) + ' in ');}
    total += BigInt(whole || 0) * unit + BigInt(fraction || 0) * unit / 10n ** BigInt(fraction.length);
    if (total > MAX_DURATION) {throw problem('invalid ');}
    rest = rest.slice(text.length);
  }
  if (total !== 0n && (value.startsWith('-') || total < 1_000_000n)) {
    throw new ImageEngineError(400, 'Interval ' + JSON.stringify(name) + ' cannot be less than 1ms');
  }
  return Number(total);
}
