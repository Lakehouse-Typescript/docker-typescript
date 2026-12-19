import { ImageEngineError } from '../images/errors.js';

export type SyslogAddress = Readonly<{ protocol: 'udp' | 'tcp' | 'tcp+tls' | 'unix' | 'unixgram'; host: string; port?: number }>;
export type SyslogFormat = '' | 'rfc3164' | 'rfc5424' | 'rfc5424micro';
export type SyslogConfig = Readonly<{ address?: SyslogAddress; facility: number; format: SyslogFormat }>;

const facilities: Readonly<Record<string, number>> = {
  kern: 0, user: 1, mail: 2, daemon: 3, auth: 4, syslog: 5, lpr: 6, news: 7,
  uucp: 8, cron: 9, authpriv: 10, ftp: 11,
  local0: 16, local1: 17, local2: 18, local3: 19, local4: 20, local5: 21, local6: 22, local7: 23,
};

export function parseSyslogConfig(options: Readonly<Record<string, string>>): SyslogConfig {
  const raw = options['syslog-facility'] ?? '';
  const facility = raw === '' ? 3 : facilities[raw] ?? (/^\d+$/.test(raw) ? Number(raw) : -1);
  if (!Number.isInteger(facility) || facility < 0 || facility > 23) {
    throw new ImageEngineError(400, 'invalid syslog facility');
  }
  const format = options['syslog-format'] ?? '';
  if (format !== '' && format !== 'rfc3164' && format !== 'rfc5424' && format !== 'rfc5424micro') {
    throw new ImageEngineError(400, 'Invalid syslog format');
  }
  const address = options['syslog-address'] ? parseAddress(options['syslog-address']) : undefined;
  return { ...(address ? { address } : {}), facility, format };
}

function parseAddress(value: string): SyslogAddress {
  let url: URL;
  try {url = new URL(value);} catch {throw new ImageEngineError(400, 'invalid syslog address: ' + value);}
  const protocol = url.protocol.slice(0, -1);
  if (protocol === 'unix' || protocol === 'unixgram') {
    let path: string;
    try {path = decodeURIComponent(url.pathname);} catch {throw new ImageEngineError(400, 'invalid syslog address: ' + value);}
    if (url.host || !path.startsWith('/') || url.search || url.hash) {throw new ImageEngineError(400, 'invalid syslog address: ' + value);}
    return { protocol, host: path };
  }
  if (protocol !== 'udp' && protocol !== 'tcp' && protocol !== 'tcp+tls') {
    throw new ImageEngineError(400, 'unsupported syslog scheme: ' + protocol);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : 514;
  if (!host || port < 1 || port > 65535 || url.username || url.password || url.pathname || url.search || url.hash) {
    throw new ImageEngineError(400, 'invalid syslog address: ' + value);
  }
  return { protocol, host, port };
}
