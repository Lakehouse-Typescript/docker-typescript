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
  filters: Readonly<Record<string, readonly string[]>>,
): boolean {
  const required = filters.label ?? [];
  const excluded = filters['label!'] ?? [];
  return required.every((filter) => matchesLabel(labels, filter))
    && (excluded.length === 0 || !excluded.every((filter) => matchesLabel(labels, filter)));
}
