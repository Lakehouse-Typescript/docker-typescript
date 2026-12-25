import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { ImageEngineError } from '../images/errors.js';

export type LinkedHostEntry = Readonly<{ aliases: readonly string[]; ipv4: string; ipv6: string }>;
export type ResolverConfig = Readonly<{ nameservers: readonly string[]; search: readonly string[]; options: readonly string[] }>;

/** The resolver that slirp4netns offers to a rootless network. It asks the resolver of the host. */
export const SLIRP_NAMESERVER = '10.0.2.3';
export const FALLBACK_NAMESERVER = '1.1.1.1';

const LOCAL_HOSTS = [
  '127.0.0.1\tlocalhost',
  '::1\tlocalhost ip6-localhost ip6-loopback',
  'fe00::\tip6-localnet',
  'ff00::\tip6-mcastprefix',
  'ff02::1\tip6-allnodes',
  'ff02::2\tip6-allrouters',
];

export function hostsFile(options: Readonly<{
  hostname: string;
  domainname: string;
  /** The hosts file to extend, for a container that uses the network of the host. */
  base?: string;
  extraHosts: readonly string[];
  gateway: string;
  endpoints: readonly Readonly<{ addresses: readonly string[]; aliases: readonly string[] }>[];
  links: readonly LinkedHostEntry[];
}>): string {
  const lines = options.base === undefined ? [...LOCAL_HOSTS] : [options.base.replace(/\n+$/, '')];
  for (const entry of options.extraHosts) {
    const separator = entry.indexOf(':');
    const host = entry.slice(0, separator);
    const requested = entry.slice(separator + 1);
    const address = requested === 'host-gateway' ? options.gateway : requested;
    if (separator < 1 || !host || /\s/.test(host) || isIP(address) === 0) {
      throw new ImageEngineError(400, 'ExtraHosts entries must use hostname:ip-address format');
    }
    lines.push(address + '\t' + host);
  }
  const fullName = options.hostname + (options.domainname ? '.' + options.domainname : '');
  const shortName = fullName.split('.')[0]!;
  const names = shortName && shortName !== fullName ? fullName + ' ' + shortName : fullName;
  for (const endpoint of options.endpoints) {
    for (const address of endpoint.addresses) {lines.push(address + '\t' + [names, ...endpoint.aliases].join(' '));}
  }
  for (const link of options.links) {
    for (const address of [link.ipv4, link.ipv6]) {
      if (address) {lines.push(address + '\t' + link.aliases.join(' '));}
    }
  }
  return lines.join('\n') + '\n';
}

export function resolverFile(config: ResolverConfig): string {
  return [
    ...config.nameservers.map((server) => 'nameserver ' + server),
    ...(config.search.length > 0 ? ['search ' + config.search.join(' ')] : []),
    ...(config.options.length > 0 ? ['options ' + config.options.join(' ')] : []),
  ].join('\n') + '\n';
}

export function parseResolverFile(contents: string): ResolverConfig {
  const nameservers: string[] = [];
  let search: readonly string[] = [];
  const options: string[] = [];
  for (const line of contents.split('\n')) {
    const [keyword, ...values] = line.replace(/[#;].*$/, '').trim().split(/\s+/);
    if (keyword === 'nameserver' && values[0] && isIP(values[0]) !== 0) {nameservers.push(values[0]);}
    else if (keyword === 'search' || keyword === 'domain') {search = values;}
    else if (keyword === 'options') {options.push(...values);}
  }
  return { nameservers: [...new Set(nameservers)], search, options };
}

/**
 * Reads the resolver of the host as a container with its own network can use it. Such a container cannot reach
 * a loopback address of the host. systemd-resolved listens on one, and lists its real servers in a second file.
 */
export async function reachableHostResolver(
  files: readonly string[] = ['/etc/resolv.conf', '/run/systemd/resolve/resolv.conf'],
): Promise<ResolverConfig> {
  let first: ResolverConfig | undefined;
  for (const file of files) {
    const config = parseResolverFile(await readFile(file, 'utf8').catch(() => ''));
    const nameservers = config.nameservers.filter((server) => !server.startsWith('127.') && server !== '::1');
    if (nameservers.length > 0) {return { ...config, nameservers };}
    first ??= config;
  }
  return { search: first?.search ?? [], options: first?.options ?? [], nameservers: [FALLBACK_NAMESERVER] };
}
