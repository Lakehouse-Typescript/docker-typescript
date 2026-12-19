import { ImageEngineError } from './errors.js';

export function exposedPortKeys(values: readonly string[]): readonly string[] {
  const ports = new Set<string>();
  for (const value of values) {
    const match = /^(\d+)(?:-(\d+))?(?:\/(tcp|udp|sctp))?$/i.exec(value);
    if (!match?.[1]) {throw new ImageEngineError(400, 'Invalid exposed port: ' + value);}
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first > last || last > 65_535) {throw new ImageEngineError(400, 'Invalid exposed port range: ' + value);}
    const protocol = (match[3] ?? 'tcp').toLowerCase();
    for (let port = first; port <= last; port += 1) {ports.add(port + '/' + protocol);}
  }
  return [...ports];
}
