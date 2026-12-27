import { RE2JS } from 're2js';
import { ImageEngineError } from '../images/errors.js';

const strftime: Record<string, string> = {
  a: '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)', A: '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)',
  w: '[0-6]', d: '(?:0[1-9]|[1,2][0-9]|3[0,1])', b: '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)',
  B: '(?:January|February|March|April|May|June|July|August|September|October|November|December)',
  m: '(?:0[1-9]|1[0-2])', Y: '\\d{4}', y: '\\d{2}', H: '(?:[0,1][0-9]|2[0-3])', I: '(?:0[0-9]|1[0-2])',
  p: '[A,P]M', M: '[0-5][0-9]', S: '[0-5][0-9]', f: '\\d{6}', z: '[+-]\\d{4}', Z: '[A-Z]{1,4}T',
  j: '(?:0[0-9][1-9]|[1,2][0-9][0-9]|3[0-5][0-9]|36[0-6])', L: '\\.\\d{3}',
};

export type AwsConfig = Readonly<{
  group: string; stream?: string; region?: string; endpoint?: string; credentialsEndpoint?: string;
  createGroup: boolean; createStream: boolean; interval: number; maxBuffered: number; pattern?: RE2JS;
  service?: string; environment?: string; attributes?: Record<string, string>; emf: boolean;
}>;

function parseAttributes(raw: string): Record<string, string> | undefined {
  if (!raw) {return undefined;}
  const pairs: string[] = [];
  let field = '', quoted = false, afterQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (quoted) {
      if (char === '"' && raw[i + 1] === '"') {field += '"'; i++;}
      else if (char === '"') {quoted = false; afterQuote = true;}
      else {field += char;}
    } else if (char === ',') {pairs.push(field); field = ''; afterQuote = false;}
    else if (char === '"' && !field.trim() && !afterQuote) {field = ''; quoted = true;}
    else if (afterQuote || char === '\n' || char === '\r' || char === '"') {throw new ImageEngineError(400, 'Invalid awslogs-entity-attributes');}
    else {field += char;}
  }
  if (quoted) {throw new ImageEngineError(400, 'Invalid awslogs-entity-attributes');}
  pairs.push(field);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const pair of pairs) {
    if (!pair.trim()) {continue;}
    const index = pair.indexOf('=');
    const key = pair.slice(0, index).trim(), value = pair.slice(index + 1).trim();
    if (index < 1 || !key || !value || [...key].length > 256 || [...value].length > 512 || key in result) {
      throw new ImageEngineError(400, 'Invalid awslogs-entity-attributes');
    }
    result[key] = value;
  }
  if (Object.keys(result).length > 10) {throw new ImageEngineError(400, 'Too many awslogs entity attributes');}
  return Object.keys(result).length ? result : undefined;
}

export function parseAwsLogsConfig(options: Readonly<Record<string, string>>): AwsConfig {
  const group = options['awslogs-group'];
  if (!group) {throw new ImageEngineError(400, 'awslogs-group is required');}
  const bool = (key: string, fallback: boolean): boolean => {
    const value = options[key];
    if (!value) {return fallback;}
    if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) {return true;}
    if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) {return false;}
    throw new ImageEngineError(400, 'Invalid ' + key);
  };
  const positive = (key: string, fallback: number, max: number): number => {
    const value = options[key];
    if (!value) {return fallback;}
    const number = Number(value);
    if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
      throw new ImageEngineError(400, 'Invalid ' + key);
    }
    return number;
  };
  const date = options['awslogs-datetime-format'], rawPattern = options['awslogs-multiline-pattern'];
  const format = options['awslogs-format'];
  if (date !== undefined && rawPattern !== undefined || format && (format !== 'json/emf' || date !== undefined || rawPattern !== undefined)) {
    throw new ImageEngineError(400, 'Incompatible awslogs format options');
  }
  let pattern: RE2JS | undefined;
  const expression = date ? date.replace(/%(.)/g, (_, key: string) => strftime[key] ?? '') : rawPattern;
  if (expression) {try {pattern = RE2JS.compile(expression);} catch {throw new ImageEngineError(400, 'Invalid awslogs multiline pattern');}}
  const service = options['awslogs-entity-service-name'], environment = options['awslogs-entity-environment'];
  const attributes = parseAttributes(options['awslogs-entity-attributes'] ?? '');
  if ((service || environment || attributes) && (!service || !environment)) {
    throw new ImageEngineError(400, 'CloudWatch entity service name and environment are required together');
  }
  const endpoint = options['awslogs-endpoint'];
  if (endpoint) {
    try {const url = new URL(endpoint); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {throw new Error();}}
    catch {throw new ImageEngineError(400, 'Invalid awslogs-endpoint');}
  }
  const credentialsEndpoint = options['awslogs-credentials-endpoint'];
  if (credentialsEndpoint !== undefined && !/^\/(?!\/)[^\r\n]*$/.test(credentialsEndpoint)) {
    throw new ImageEngineError(400, 'Invalid awslogs-credentials-endpoint');
  }
  return { group, ...(options['awslogs-stream'] ? { stream: options['awslogs-stream'] } : {}),
    ...(options['awslogs-region'] ? { region: options['awslogs-region'] } : {}), ...(endpoint ? { endpoint } : {}),
    ...(credentialsEndpoint ? { credentialsEndpoint } : {}), createGroup: bool('awslogs-create-group', false),
    createStream: bool('awslogs-create-stream', true), interval: positive('awslogs-force-flush-interval-seconds', 5, 2147483) * 1000,
    maxBuffered: positive('awslogs-max-buffered-events', 4096, 2147483647), ...(pattern ? { pattern } : {}),
    ...(service ? { service } : {}), ...(environment ? { environment } : {}), ...(attributes ? { attributes } : {}), emf: format === 'json/emf' };
}
