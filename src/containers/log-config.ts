import { ImageEngineError } from '../images/errors.js';
import { RE2 } from 're2-wasm';
import { parseGelfConfig } from './gelf.js';
import { parseFluentConfig } from './fluentd.js';
import { parseSplunkConfig } from './splunk.js';
import { parseAwsLogsConfig } from './awslogs-config.js';
import { parseSyslogConfig } from './syslog-config.js';
import { type StoredContainer } from './types.js';

export type LogConfig = Readonly<{
  type: 'json-file' | 'local' | 'none' | 'syslog' | 'journald' | 'gelf' | 'fluentd' | 'splunk' | 'awslogs' | 'gcplogs' | 'plugin';
  driverName: string;
  storageType: 'json-file' | 'local' | undefined;
  options: Readonly<Record<string, string>>;
  maxSize: number;
  maxFiles: number;
  compress: boolean;
  mode: 'blocking' | 'non-blocking';
  bufferSize: number;
}>;

export function containerLogConfig(container: Pick<StoredContainer, 'hostConfig' | 'logPluginRead'>): LogConfig {
  const config = parseLogConfig(container.hostConfig?.LogConfig, true);
  return config.type === 'plugin' && container.logPluginRead ? { ...config, storageType: undefined } : config;
}

export function mergeLogConfig(value: unknown, defaults?: unknown, allowPlugin = false): LogConfig {
  const base = parseLogConfig(defaults, allowPlugin);
  if (value === undefined || value === null) {return base;}
  if (typeof value !== 'object' || Array.isArray(value)) {return parseLogConfig(value, allowPlugin);}
  const requested = value as Record<string, unknown>;
  const type = requested.Type === undefined || requested.Type === '' ? base.driverName : requested.Type;
  const options = requested.Config ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) {return parseLogConfig({ Type: type, Config: options }, allowPlugin);}
  return parseLogConfig({ Type: type, Config: { ...(type === base.driverName ? base.options : {}), ...options } }, allowPlugin);
}

export function parseLogConfig(value: unknown, allowPlugin = false): LogConfig {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw new ImageEngineError(400, 'HostConfig.LogConfig must be an object');
  }
  const config = (value ?? {}) as Record<string, unknown>;
  const driverName = config.Type === undefined || config.Type === '' ? 'json-file' : config.Type;
  if (typeof driverName !== 'string' || !['json-file', 'local', 'none', 'syslog', 'journald', 'gelf', 'fluentd', 'splunk', 'awslogs', 'gcplogs'].includes(driverName) && !allowPlugin) {
    throw new ImageEngineError(400, 'logger: no log driver named ' + String(driverName) + ' is registered');
  }
  const type = driverName === 'json-file' || driverName === 'local' || driverName === 'none' || driverName === 'syslog' || driverName === 'journald' || driverName === 'gelf' || driverName === 'fluentd' || driverName === 'splunk' || driverName === 'awslogs' || driverName === 'gcplogs'
    ? driverName : 'plugin';
  const raw = config.Config ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw) || !Object.values(raw).every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, 'HostConfig.LogConfig.Config must contain string values');
  }
  const options = raw as Record<string, string>;
  if (type === 'none') {return { type, driverName, storageType: undefined, options, maxSize: -1, maxFiles: 1, compress: false, mode: 'blocking', bufferSize: 0 };}
  const allowed = new Set([
    'mode', 'max-buffer-size', 'env', 'env-regex', 'labels', 'labels-regex', 'tag',
    ...(type === 'gcplogs' ? ['gcp-project', 'gcp-log-cmd', 'gcp-meta-zone', 'gcp-meta-name', 'gcp-meta-id',
      'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : type === 'awslogs' ? ['awslogs-group', 'awslogs-stream', 'awslogs-region', 'awslogs-endpoint', 'awslogs-credentials-endpoint',
        'awslogs-create-group', 'awslogs-create-stream', 'awslogs-datetime-format', 'awslogs-multiline-pattern',
        'awslogs-force-flush-interval-seconds', 'awslogs-max-buffered-events', 'awslogs-format', 'awslogs-entity-service-name',
        'awslogs-entity-environment', 'awslogs-entity-attributes', 'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : type === 'gelf'
      ? ['gelf-address', 'gelf-compression-type', 'gelf-compression-level', 'gelf-tcp-max-reconnect',
        'gelf-tcp-reconnect-delay', 'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : type === 'splunk' ? ['splunk-url', 'splunk-token', 'splunk-source', 'splunk-sourcetype', 'splunk-index',
        'splunk-capath', 'splunk-caname', 'splunk-insecureskipverify', 'splunk-format', 'splunk-verify-connection',
        'splunk-gzip', 'splunk-gzip-level', 'splunk-index-acknowledgment', 'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : type === 'fluentd' ? ['fluentd-address', 'fluentd-async', 'fluentd-async-reconnect-interval', 'fluentd-buffer-limit',
        'fluentd-max-retries', 'fluentd-request-ack', 'fluentd-retry-wait', 'fluentd-sub-second-precision',
        'fluentd-write-timeout', 'fluentd-read-timeout', 'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : type === 'journald' ? [] : type === 'syslog'
      ? ['syslog-address', 'syslog-facility', 'syslog-format', 'syslog-tls-ca-cert', 'syslog-tls-cert',
        'syslog-tls-key', 'syslog-tls-skip-verify', 'cache-disabled', 'cache-max-size', 'cache-max-file', 'cache-compress']
      : ['max-size', 'max-file', 'compress']),
  ]);
  for (const key of Object.keys(options)) {
    const unsupportedCommon = type === 'gcplogs' && key === 'tag' || type === 'awslogs' && ['env', 'env-regex', 'labels', 'labels-regex'].includes(key);
    if (type !== 'plugin' && (!allowed.has(key) || unsupportedCommon)) {throw new ImageEngineError(400, "unknown log opt '" + key + "' for " + type + ' log driver');}
  }
  const mode = options.mode || 'blocking';
  if (mode !== 'blocking' && mode !== 'non-blocking') {throw new ImageEngineError(400, 'logger: logging mode not supported: ' + mode);}
  if (options['max-buffer-size'] !== undefined && mode !== 'non-blocking') {
    throw new ImageEngineError(400, 'max-buffer-size requires mode=non-blocking');
  }
  const bufferSize = options['max-buffer-size'] === undefined ? 1_000_000 : parseLogSize(options['max-buffer-size'], true);
  if (type === 'syslog') {parseSyslogConfig(options);}
  if (type === 'gelf') {parseGelfConfig(options);}
  if (type === 'fluentd') {parseFluentConfig(options);}
  if (type === 'splunk') {parseSplunkConfig(options);}
  if (type === 'awslogs') {parseAwsLogsConfig(options);}
  const remote = type === 'syslog' || type === 'gelf' || type === 'fluentd' || type === 'splunk' || type === 'awslogs' || type === 'gcplogs' || type === 'plugin';
  const cacheDisabled = remote && options['cache-disabled'] !== undefined && parseLogBoolean(options['cache-disabled'], 'cache-disabled');
  const storageType = type === 'journald' ? undefined : remote ? (cacheDisabled ? undefined : 'local') : type;
  const size = remote ? options['cache-max-size'] : options['max-size'];
  const maxSize = size === undefined ? (type === 'local' || remote ? 20 * 1024 * 1024 : -1) : parseLogSize(size);
  if (type === 'json-file' && options['max-size'] !== undefined && maxSize <= 0) {
    throw new ImageEngineError(400, 'max-size must be a positive number');
  }
  const count = remote ? options['cache-max-file'] : options['max-file'];
  if (count !== undefined && !/^\+?\d+$/.test(count)) {throw new ImageEngineError(400, 'invalid value for max-file');}
  const maxFiles = count === undefined ? (storageType === 'local' || remote ? 5 : 1) : Number(count);
  if (!Number.isSafeInteger(maxFiles) || maxFiles < (storageType === 'local' || remote ? 0 : 1)) {
    throw new ImageEngineError(400, 'invalid max-file');
  }
  const compression = remote ? options['cache-compress'] : options.compress;
  const compress = compression === undefined ? storageType === 'local' || remote : parseLogBoolean(compression, 'compress');
  if (compress && (maxFiles < 2 || maxSize < 0)) {
    throw new ImageEngineError(400, 'compress cannot be true when max-file is less than 2 or max-size is not set');
  }
  for (const key of ['env-regex', 'labels-regex']) {
    if (options[key]) {try {new RE2(options[key], 'u');} catch {throw new ImageEngineError(400, 'invalid ' + key);}}
  }
  return { type, driverName, storageType, options, maxSize, maxFiles, compress, mode, bufferSize };
}

export function parseLogSize(value: string, binary = false): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgtp]?)(?:i?b)?\s*$/i.exec(value);
  if (!match) {throw new ImageEngineError(400, 'invalid log size: ' + value);}
  const power = ' kmgtp'.indexOf((match[2] ?? '').toLowerCase() || ' ');
  const result = Math.floor(Number(match[1]) * (binary ? 1024 : 1000) ** power);
  if (power < 0 || !Number.isSafeInteger(result)) {throw new ImageEngineError(400, 'invalid log size: ' + value);}
  return result;
}

function parseLogBoolean(value: string, key = 'compress'): boolean {
  if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) {return true;}
  if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) {return false;}
  throw new ImageEngineError(400, 'invalid boolean value for ' + key);
}
