import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { ImageEngineError } from '../images/errors.js';
import { type ContainerLogStream } from './log-writer.js';

const compress = promisify(gzip);
const batchSize = 1000;
const bufferLimit = 10000;
const flushInterval = 5000;

type SplunkConfig = Readonly<{
  url: URL; token: string; source: string; sourceType: string; index: string; caPath?: string; caName?: string;
  insecure: boolean; verify: boolean; gzip: boolean; gzipLevel: number; indexAck: boolean;
  format: 'inline' | 'json' | 'raw'; tagDisabled: boolean;
}>;
type SplunkEvent = { event: unknown; time: string; host: string; source?: string; sourcetype?: string; index?: string };

export function parseSplunkConfig(options: Readonly<Record<string, string>>): SplunkConfig {
  let url: URL;
  try {url = new URL(options['splunk-url'] ?? '');} catch {throw new ImageEngineError(400, 'Invalid splunk-url');}
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ImageEngineError(400, 'Invalid splunk-url');
  }
  url.pathname = '/services/collector/event/1.0';
  if (options['splunk-token'] === undefined) {throw new ImageEngineError(400, 'splunk-token is required');}
  const bool = (key: string, fallback: boolean): boolean => {
    const value = options[key];
    if (value === undefined) {return fallback;}
    if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) {return true;}
    if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) {return false;}
    throw new ImageEngineError(400, 'Invalid ' + key);
  };
  const level = options['splunk-gzip-level'] ?? '-1';
  if (!/^[+-]?\d+$/.test(level) || Number(level) < -1 || Number(level) > 9) {
    throw new ImageEngineError(400, 'Invalid splunk-gzip-level');
  }
  const format = options['splunk-format'] ?? 'inline';
  if (format !== 'inline' && format !== 'json' && format !== 'raw') {throw new ImageEngineError(400, 'Invalid splunk-format');}
  return { url, token: options['splunk-token']!, source: options['splunk-source'] ?? '',
    sourceType: options['splunk-sourcetype'] ?? '', index: options['splunk-index'] ?? '',
    ...(options['splunk-capath'] === undefined ? {} : { caPath: options['splunk-capath'] }),
    ...(options['splunk-caname'] === undefined ? {} : { caName: options['splunk-caname'] }),
    insecure: bool('splunk-insecureskipverify', false), verify: bool('splunk-verify-connection', true),
    gzip: bool('splunk-gzip', false), gzipLevel: Number(level), indexAck: bool('splunk-index-acknowledgment', false),
    format, tagDisabled: options.tag === '' };
}

export class SplunkTransport {
  private readonly events: SplunkEvent[] = [];
  private readonly timer: NodeJS.Timeout;
  private flushing: Promise<void> | undefined;
  private closed = false;
  private readonly host = hostname();
  private readonly agent: HttpAgent | HttpsAgent;
  private constructor(private readonly config: SplunkConfig, private readonly tag: string,
    private readonly attrs: Readonly<Record<string, string>>, ca?: Buffer) {
    this.agent = config.url.protocol === 'https:' ? new HttpsAgent({ keepAlive: true, ca,
      rejectUnauthorized: !config.insecure, ...(config.caName ? { servername: config.caName } : {}) }) : new HttpAgent({ keepAlive: true });
    this.timer = setInterval(() => {void this.flush();}, flushInterval);
    this.timer.unref();
  }

  static async open(options: Readonly<Record<string, string>>, attributes: Readonly<Record<string, string>>, defaultTag: string): Promise<SplunkTransport> {
    const config = parseSplunkConfig(options);
    const ca = config.caPath === undefined ? undefined : await readFile(config.caPath);
    const attrs = Object.fromEntries(Object.entries(attributes).filter(([key]) => key !== 'tag'));
    const transport = new SplunkTransport(config, config.tagDisabled ? '' : attributes.tag ?? defaultTag, attrs, ca);
    try {if (config.verify) {await transport.request('OPTIONS');} return transport;}
    catch (error) {clearInterval(transport.timer); transport.agent.destroy(); throw error;}
  }

  send(stream: ContainerLogStream, data: Buffer, time: number): void {
    if (this.closed) {throw new Error('Splunk logging stopped');}
    const line = (data.at(-1) === 0x0a ? data.subarray(0, -1) : data).toString('utf8');
    if (this.config.format === 'raw' && !line.trim()) {return;}
    if (this.events.length >= bufferLimit) {return;}
    const source = stream === 1 ? 'stdout' : 'stderr';
    let event: unknown;
    if (this.config.format === 'raw') {
      const prefix = [this.tag, ...Object.entries(this.attrs).map(([key, value]) => key + '=' + value)].filter(Boolean).join(' ');
      event = (prefix ? prefix + ' ' : '') + line;
    } else {
      let value: unknown = line;
      if (this.config.format === 'json') {try {value = JSON.parse(line) as unknown;} catch { /* Keep plain text. */ }}
      event = { line: value, source, ...(this.tag ? { tag: this.tag } : {}),
        ...(Object.keys(this.attrs).length ? { attrs: this.attrs } : {}) };
    }
    this.events.push({ event, time: (time / 1000).toFixed(6), host: this.host,
      ...(this.config.source ? { source: this.config.source } : {}),
      ...(this.config.sourceType ? { sourcetype: this.config.sourceType } : {}),
      ...(this.config.index ? { index: this.config.index } : {}) });
    if (this.events.length % batchSize === 0) {void this.flush();}
  }

  async close(): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    clearInterval(this.timer);
    try {await this.flushing; await this.flush(true);} finally {this.agent.destroy();}
  }

  private flush(last = false): Promise<void> {
    if (this.flushing) {return this.flushing;}
    const operation = (async () => {
      let remaining = this.events.length;
      while (remaining > 0) {
        const batch = this.events.slice(0, Math.min(batchSize, remaining));
        try {
          const body = Buffer.from(batch.map((event) => JSON.stringify(event)).join(''));
          await this.request('POST', this.config.gzip ? await compress(body, { level: this.config.gzipLevel }) : body);
          this.events.splice(0, batch.length);
          remaining -= batch.length;
        } catch (error) {
          console.error('Splunk delivery failed:', error instanceof Error ? error.message : String(error));
          if (last) {this.events.length = 0;}
          else if (this.events.length >= bufferLimit) {this.events.splice(0, batch.length);}
          break;
        }
      }
    })();
    this.flushing = operation.finally(() => {this.flushing = undefined;});
    return this.flushing;
  }

  private request(method: 'OPTIONS' | 'POST', body?: Buffer): Promise<void> {
    const headers: Record<string, string> = {};
    if (method === 'POST') {
      headers.Authorization = 'Splunk ' + this.config.token;
      if (this.config.gzip) {headers['Content-Encoding'] = 'gzip';}
      if (this.config.indexAck) {headers['X-Splunk-Request-Channel'] = randomUUID();}
      if (body) {headers['Content-Length'] = String(body.length);}
    }
    return new Promise((resolve, reject) => {
      const request = (this.config.url.protocol === 'https:' ? httpsRequest : httpRequest)(this.config.url,
        { method, headers, agent: this.agent, timeout: 30000 }, (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            if (size < 1024) {const part = chunk.subarray(0, 1024 - size); chunks.push(part); size += part.length;}
          });
          response.once('error', reject);
          response.once('end', () => {
            if (response.statusCode !== 200) {
              reject(new Error('Splunk returned HTTP ' + response.statusCode + ': ' + Buffer.concat(chunks).toString('utf8')));
            } else {resolve();}
          });
        });
      request.once('timeout', () => request.destroy(new Error('Splunk request timed out')));
      request.once('error', reject);
      request.end(body);
    });
  }
}
