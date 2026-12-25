// Times of log lines are milliseconds with a fraction, which a number holds down to a microsecond.
let offset = Date.now() - performance.now();

/** The time of the system clock, with microseconds. */
export function logTime(): number {
  const wall = Date.now();
  const time = offset + performance.now();
  // The system clock was set, or the computer slept.
  if (time < wall || time >= wall + 1) {offset = wall - performance.now();}
  return roundLogTime(Math.max(wall, Math.min(time, wall + 0.999)));
}

/** Makes times that were calculated in different ways comparable. */
export function roundLogTime(time: number): number {
  return Math.round(time * 1000) / 1000;
}

export function logTimeNanoseconds(time: number): bigint {
  const milliseconds = Math.floor(time);
  return BigInt(milliseconds) * 1_000_000n + BigInt(Math.round((time - milliseconds) * 1000)) * 1000n;
}

export function logTimeFromNanoseconds(value: bigint): number {
  return Number(value / 1000n) / 1000;
}

/** Formats a time like RFC3339 with a fixed number of digits, as the log lines of the API have it. */
export function formatLogTime(time: number): string {
  const microseconds = Math.round((time - Math.floor(time)) * 1000);
  return new Date(Math.floor(time)).toISOString().slice(0, -1) + String(microseconds).padStart(3, '0') + '000Z';
}

/** Formats a time without the zeros at the end, as the json-file driver writes it. */
export function formatShortLogTime(time: number): string {
  return formatLogTime(time).replace(/\.?0+Z$/, 'Z');
}

export function parseLogTime(value: string): number | undefined {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) {return undefined;}
  const microseconds = /\.\d{3}(\d{1,3})/.exec(value)?.[1];
  return microseconds ? Math.floor(time) + Number(microseconds.padEnd(3, '0')) / 1000 : time;
}
