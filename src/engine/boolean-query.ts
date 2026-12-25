/** Reads a query parameter like Docker does: everything is true, except for a missing value and the words for false. */
export function booleanQuery(value: string | null): boolean {
  return value !== null && !['', '0', 'no', 'false', 'none'].includes(value.trim().toLowerCase());
}
