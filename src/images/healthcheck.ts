import { ImageEngineError } from './errors.js';

const durationFields: Readonly<Record<string, string>> = {
  interval: 'Interval', timeout: 'Timeout', 'start-period': 'StartPeriod', 'start-interval': 'StartInterval',
};
const durationUnits: Readonly<Record<string, bigint>> = {
  ns: 1n, us: 1_000n, 'µs': 1_000n, 'μs': 1_000n, ms: 1_000_000n,
  s: 1_000_000_000n, m: 60_000_000_000n, h: 3_600_000_000_000n,
};

export function parseHealthcheckInstruction(value: string): Record<string, unknown> {
  let rest = value.trim();
  const result: Record<string, unknown> = {};
  const seen = new Set<string>();
  while (rest.startsWith('--')) {
    const flag = /^--([a-z-]+)(?:=([^\s]+)|\s+([^\s]+))(?:\s+|$)/i.exec(rest);
    if (!flag?.[1]) {throw new ImageEngineError(400, 'Invalid HEALTHCHECK option');}
    const name = flag[1].toLowerCase();
    const argument = flag[2] ?? flag[3]!;
    if (seen.has(name)) {throw new ImageEngineError(400, 'Duplicate HEALTHCHECK option: ' + name);}
    seen.add(name);
    if (name === 'retries') {
      if (!/^\d+$/.test(argument) || Number(argument) > 2_147_483_647) {
        throw new ImageEngineError(400, 'HEALTHCHECK retries must be a non-negative integer');
      }
      result.Retries = Number(argument);
    } else {
      const field = Object.hasOwn(durationFields, name) ? durationFields[name] : undefined;
      if (!field) {throw new ImageEngineError(400, 'Unknown HEALTHCHECK option: ' + name);}
      result[field] = parseDuration(argument);
    }
    rest = rest.slice(flag[0].length).trimStart();
  }
  if (/^NONE$/i.test(rest) && seen.size === 0) {return { Test: ['NONE'] };}
  const command = /^(CMD(?:-SHELL)?)\s+([\s\S]+)$/i.exec(rest);
  if (!command?.[1] || !command[2]) {throw new ImageEngineError(400, 'HEALTHCHECK requires CMD followed by a command');}
  const body = command[2].trim();
  if (command[1].toUpperCase() === 'CMD' && body.startsWith('[')) {
    let args: unknown;
    try {args = JSON.parse(body) as unknown;}
    catch {throw new ImageEngineError(400, 'HEALTHCHECK CMD must contain a JSON string array');}
    if (!Array.isArray(args) || args.length === 0 || !args.every((arg) => typeof arg === 'string')) {
      throw new ImageEngineError(400, 'HEALTHCHECK CMD must contain a nonempty JSON string array');
    }
    result.Test = ['CMD', ...args];
  } else {
    result.Test = ['CMD-SHELL', body];
  }
  return result;
}

function parseDuration(value: string): number {
  if (value === '0') {return 0;}
  const unsigned = value.startsWith('+') ? value.slice(1) : value;
  const parts = [...unsigned.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join('') !== unsigned) {
    throw new ImageEngineError(400, 'Invalid HEALTHCHECK duration: ' + value);
  }
  let total = 0n;
  for (const part of parts) {
    const unit = durationUnits[part[2]!]!;
    const [whole = '0', fraction = ''] = part[1]!.split('.');
    const integer = whole.replace(/^0+/, '') || '0';
    if (integer.length > 16) {throw new ImageEngineError(400, 'HEALTHCHECK duration is too large');}
    total += BigInt(integer) * unit;
    const digits = fraction.slice(0, 19);
    if (digits) {total += BigInt(digits) * unit / (10n ** BigInt(digits.length));}
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || (total !== 0n && total < 1_000_000n)) {
    throw new ImageEngineError(400, 'HEALTHCHECK duration must be zero or at least 1ms and within the supported range');
  }
  return Number(total);
}
