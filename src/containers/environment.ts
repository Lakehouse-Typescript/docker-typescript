export const DEFAULT_CONTAINER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function mergeEnvironment(base: readonly string[], overrides: readonly string[]): readonly string[] {
  const values = new Map<string, string>();
  for (const entry of [...base, ...overrides]) {
    const separator = entry.indexOf('=');
    const key = separator < 0 ? entry : entry.slice(0, separator);
    if (!key) {continue;}
    if (separator < 0) {values.delete(key);}
    else {values.set(key, entry.slice(separator + 1));}
  }
  return [...values].map(([key, value]) => key + '=' + value);
}
