import { RE2JS, RE2JSSyntaxException } from 're2js';
import { ImageEngineError } from '../images/errors.js';

type Filters = Readonly<Record<string, readonly string[]>>;

/** Rejects misspelled filters. An ignored filter widens a list or prune to unrelated objects. */
export function assertSupportedFilters(filters: Readonly<Record<string, unknown>>, supported: readonly string[]): void {
  const unknown = Object.keys(filters).find((name) => !supported.includes(name));
  if (unknown !== undefined) {throw new ImageEngineError(400, "invalid filter '" + unknown + "'");}
}

/** Compile each expression once for all the names in a request. */
export function nameMatcher(patterns: readonly string[]): (candidate: string) => boolean {
  const exact = new Set(patterns);
  const literals: string[] = [];
  const expressions: RE2JS[] = [];
  for (const pattern of exact) {
    if (!/[.*+?^${}()|[\]\\]/.test(pattern)) {literals.push(pattern); continue;}
    // An invalid expression can still match a name literally.
    try {expressions.push(RE2JS.compile(pattern));}
    catch (error) {if (!(error instanceof RE2JSSyntaxException)) {throw error;}}
  }
  return (candidate) => exact.has(candidate) || literals.some((literal) => candidate.includes(literal))
    || expressions.some((expression) => expression.test(candidate));
}

export function matchesNamePattern(candidates: readonly string[], patterns: readonly string[]): boolean {
  return candidates.some(nameMatcher(patterns));
}

export function filterValues(value: unknown): readonly string[] | undefined {
  if (Array.isArray(value)) {
    return value.every((item): item is string => typeof item === 'string') ? value : undefined;
  }
  if (typeof value !== 'object' || value === null) {return undefined;}
  const entries = Object.entries(value);
  if (!entries.every(([, enabled]) => typeof enabled === 'boolean')) {return undefined;}
  return entries.filter(([, enabled]) => enabled).map(([name]) => name);
}

export function matchesLabel(labels: Readonly<Record<string, unknown>>, filter: string): boolean {
  const separator = filter.indexOf('=');
  const key = separator < 0 ? filter : filter.slice(0, separator);
  return Object.prototype.hasOwnProperty.call(labels, key)
    && (separator < 0 || labels[key] === filter.slice(separator + 1));
}

export function matchesLabelFilters(
  labels: Readonly<Record<string, unknown>>,
  filters: Filters,
): boolean {
  const required = filters.label ?? [];
  const excluded = filters['label!'] ?? [];
  return required.every((filter) => matchesLabel(labels, filter))
    && (excluded.length === 0 || !excluded.every((filter) => matchesLabel(labels, filter)));
}

/** Parses a timestamp or an age such as `24h` into Unix seconds. */
export function parseUntilFilter(value: string): number {
  if (/^\d+$/.test(value)) {
    const timestamp = Number(value);
    if (Number.isSafeInteger(timestamp)) {return timestamp;}
    throw new ImageEngineError(400, 'until filter must be a timestamp or duration');
  }
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) {return Math.floor(timestamp / 1000);}
  const duration = /^(\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|d))+$/i;
  if (!duration.test(value)) {throw new ImageEngineError(400, 'until filter must be a timestamp or duration');}
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d)/gi)];
  const milliseconds = parts.reduce((total, part) => {
    const factor = part[2]!.toLowerCase() === 'd' ? 86_400_000 : part[2]!.toLowerCase() === 'h' ? 3_600_000
      : part[2]!.toLowerCase() === 'm' ? 60_000 : part[2]!.toLowerCase() === 's' ? 1000
        : part[2]!.toLowerCase() === 'ms' ? 1 : part[2]!.toLowerCase() === 'us' || part[2] === 'µs' ? 0.001 : 0.000001;
    return total + Number(part[1]) * factor;
  }, 0);
  return Math.floor((Date.now() - milliseconds) / 1000);
}
