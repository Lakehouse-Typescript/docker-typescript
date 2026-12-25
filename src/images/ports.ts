import { ImageEngineError } from './errors.js';

const MAX_PORT = 65_535;

/**
 * Lists the container ports of `[[address:]host:]container[/protocol]` specifications. EXPOSE takes the form
 * of `docker run --publish`, and ignores the part for the host.
 */
export function exposedPortKeys(values: readonly string[]): readonly string[] {
  const ports = new Set<string>();
  for (const value of values) {
    const [specification = '', protocolText = 'tcp', ...rest] = value.split('/');
    const protocol = protocolText.toLowerCase();
    if (!specification) {throw new ImageEngineError(400, 'no port specified: ' + value + '<empty>');}
    if (rest.length || !['tcp', 'udp', 'sctp'].includes(protocol)) {throw new ImageEngineError(400, 'invalid proto: ' + value.slice(specification.length + 1));}
    const container = specification.slice(specification.lastIndexOf(':') + 1);
    const match = /^(\d+)(?:-(\d+))?$/.exec(container);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? match?.[1]);
    if (!match || first > last || last > MAX_PORT) {throw new ImageEngineError(400, 'invalid containerPort: ' + container);}
    for (let port = first; port <= last; port += 1) {ports.add(port + '/' + protocol);}
  }
  return [...ports];
}
