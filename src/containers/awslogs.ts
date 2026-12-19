import { CloudWatchLogsClient, CreateLogGroupCommand, CreateLogStreamCommand, PutLogEventsCommand,
  type Entity, type InputLogEvent } from '@aws-sdk/client-cloudwatch-logs';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import { getInstanceMetadataEndpoint } from '@aws-sdk/credential-provider-imds';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { logAttributes } from './log-format.js';
import { parseAwsLogsConfig, type AwsConfig } from './awslogs-config.js';
import { type ContainerLogStream } from './log-writer.js';
import { type StoredContainer } from './types.js';
export { parseAwsLogsConfig } from './awslogs-config.js';

const eventLimit = 262144 - 26;
const batchLimit = 1048576;

async function instanceRegion(): Promise<string> {
  if (process.env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === 'true') {throw new Error('AWS instance metadata is disabled');}
  const endpoint = await getInstanceMetadataEndpoint();
  const authority = endpoint.hostname.includes(':') ? '[' + endpoint.hostname + ']' : endpoint.hostname;
  const base = endpoint.protocol + '//' + authority + (endpoint.port ? ':' + endpoint.port : '');
  let token: string | undefined;
  try {
    const response = await fetch(base + '/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' }, signal: AbortSignal.timeout(1000) });
    if (response.ok) {token = await response.text();} else {await response.body?.cancel();}
  } catch { /* IMDSv1 may be available. */ }
  if (!token && process.env.AWS_EC2_METADATA_V1_DISABLED?.toLowerCase() === 'true') {throw new Error('AWS instance metadata token is unavailable');}
  const response = await fetch(base + '/latest/dynamic/instance-identity/document', {
    ...(token ? { headers: { 'X-aws-ec2-metadata-token': token } } : {}), signal: AbortSignal.timeout(1000),
  });
  if (!response.ok) {throw new Error('Cannot determine AWS region from instance metadata');}
  const document = await response.json() as { region?: unknown };
  if (typeof document.region !== 'string' || !document.region) {throw new Error('Invalid AWS instance identity document');}
  return document.region;
}

function splitEvent(text: string): string[] {
  const result: string[] = [];
  let part = '', size = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > eventLimit) {result.push(part); part = ''; size = 0;}
    part += char; size += bytes;
  }
  if (part) {result.push(part);}
  return result;
}

export class AwsLogsTransport {
  private readonly events: InputLogEvent[] = [];
  private bytes = 0;
  private multiline = '';
  private multilineTime = 0;
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private initializing: Promise<void> | undefined;
  private closed = false;
  private ready = false;
  private readonly shutdown = new AbortController();
  private readonly retryStop = new AbortController();
  private sequenceToken: string | undefined;
  private entity: Entity | undefined;
  private constructor(private readonly config: AwsConfig, private readonly client: CloudWatchLogsClient,
    private readonly stream: string, entity?: Entity, private readonly nonBlocking = false) {this.entity = entity;}

  static async open(options: Readonly<Record<string, string>>, container: StoredContainer, attributes: Readonly<Record<string, string>>,
    nonBlocking = false): Promise<AwsLogsTransport> {
    const config = parseAwsLogsConfig(options);
    let region = config.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
    const credentials = config.credentialsEndpoint ? fromHttp({ awsContainerCredentialsRelativeUri: config.credentialsEndpoint }) : undefined;
    const settings = { ...(config.endpoint ? { endpoint: config.endpoint } : {}), ...(credentials ? { credentials } : {}) };
    if (!region) {
      const probe = new CloudWatchLogsClient(settings);
      try {region = await probe.config.region();} catch {region = await instanceRegion();} finally {probe.destroy();}
    }
    const client = new CloudWatchLogsClient({ ...settings, region, customUserAgent: [['Docker', 'typescript']] });
    if (config.emf) {
      client.middlewareStack.add((next) => async (args) => {
        const request = args.request as { headers?: Record<string, string> };
        if (request.headers) {request.headers['x-amzn-logs-format'] = 'json/emf';}
        return next(args);
      }, { step: 'build', name: 'dockerLogsFormat' });
    }
    const expand = (template: string): string => logAttributes({ tag: template }, container).tag ?? '';
    let entity: Entity | undefined;
    try {
      if (config.service && config.environment) {
        const name = expand(config.service), environment = expand(config.environment);
        if (!name || !environment || [...name].length > 512 || [...environment].length > 512) {throw new ImageEngineError(400, 'Invalid CloudWatch entity');}
        entity = { keyAttributes: { Type: 'Service', Name: name, Environment: environment },
          ...(config.attributes ? { attributes: config.attributes } : {}) };
      }
      const stream = config.stream || attributes.tag || container.id;
      const transport = new AwsLogsTransport(config, client, stream, entity, nonBlocking);
      if (nonBlocking) {transport.initializing = transport.initializeWithRetry();}
      else {await transport.initialize();}
      transport.timer = setInterval(() => {void transport.flushTimed();}, config.interval);
      transport.timer.unref();
      return transport;
    } catch (error) {client.destroy(); throw error;}
  }

  private async initialize(): Promise<void> {
    if (!this.config.createStream) {this.ready = true; return;}
    const createStream = (): Promise<unknown> => this.client.send(new CreateLogStreamCommand({
      logGroupName: this.config.group, logStreamName: this.stream,
    }), { abortSignal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30000)]) });
    try {await createStream(); this.ready = true;}
    catch (error) {
      const name = (error as Error).name;
      if (name === 'ResourceAlreadyExistsException') {this.ready = true; return;}
      if (name !== 'ResourceNotFoundException' || !this.config.createGroup) {throw error;}
      try {await this.client.send(new CreateLogGroupCommand({ logGroupName: this.config.group }),
        { abortSignal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30000)]) });}
      catch (groupError) {if ((groupError as Error).name !== 'ResourceAlreadyExistsException') {throw groupError;}}
      try {await createStream();} catch (streamError) {if ((streamError as Error).name !== 'ResourceAlreadyExistsException') {throw streamError;}}
      this.ready = true;
    }
  }

  private async initializeWithRetry(): Promise<void> {
    for (let backoff = 1000; !this.closed; backoff = Math.min(backoff * 2, 32000)) {
      try {await this.initialize(); return;}
      catch (error) {
        if (this.closed) {return;}
        console.error('CloudWatch initialization failed:', error instanceof Error ? error.message : String(error));
        try {await delay(backoff, undefined, { signal: this.retryStop.signal });} catch {return;}
      }
    }
  }

  async send(_stream: ContainerLogStream, data: Buffer, time: number): Promise<void> {
    if (this.closed) {throw new Error('CloudWatch logging stopped');}
    const line = (data.at(-1) === 0x0a ? data.subarray(0, -1) : data).toString('utf8');
    if (this.config.pattern) {
      if (this.multiline && (this.config.pattern.test(line) || Buffer.byteLength(this.multiline) + Buffer.byteLength(line) > eventLimit)) {
        const previous = this.multiline, time = this.multilineTime;
        this.multiline = '';
        await this.add(previous, time);
      }
      if (!this.multiline) {this.multilineTime = time;}
      this.multiline += line + (Buffer.byteLength(line) < eventLimit ? '\n' : '');
    } else {await this.add(line, time);}
  }

  private async add(text: string, time: number): Promise<void> {
    for (const message of splitEvent(text)) {
      if (this.shutdown.signal.aborted) {return;}
      const size = Buffer.byteLength(message) + 26;
      while (this.events.length && (this.bytes + size > batchLimit || this.events.length >= 10000 || this.events.length >= this.config.maxBuffered)) {
        if (this.shutdown.signal.aborted || this.nonBlocking && !this.ready) {return;}
        await this.flush();
      }
      this.events.push({ message, timestamp: time }); this.bytes += size;
    }
  }

  private flush(): Promise<void> {
    if (this.flushing) {return this.flushing;}
    const operation = (async () => {
      if (this.initializing) {await this.initializing; this.initializing = undefined;}
      if (!this.events.length || this.closed && this.shutdown.signal.aborted) {return;}
      const events = this.events.splice(0).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
      this.bytes = 0;
      const put = (): Promise<unknown> => this.client.send(new PutLogEventsCommand({ logGroupName: this.config.group,
        logStreamName: this.stream, logEvents: events, ...(this.sequenceToken ? { sequenceToken: this.sequenceToken } : {}),
        ...(this.entity ? { entity: this.entity } : {}) }), { abortSignal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30000)]) });
      try {
        let response;
        try {response = await put();}
        catch (error) {
          const failure = error as Error & { expectedSequenceToken?: string };
          if (failure.name !== 'InvalidSequenceTokenException' || !failure.expectedSequenceToken) {throw error;}
          this.sequenceToken = failure.expectedSequenceToken; response = await put();
        }
        const result = response as { nextSequenceToken?: string; rejectedEntityInfo?: unknown };
        this.sequenceToken = result.nextSequenceToken;
        if (result.rejectedEntityInfo) {this.entity = undefined;}
      } catch (error) {console.error('CloudWatch delivery failed:', error instanceof Error ? error.message : String(error));}
    })();
    this.flushing = operation.finally(() => {this.flushing = undefined;});
    return this.flushing;
  }

  private async flushTimed(): Promise<void> {
    if (this.closed) {return;}
    if (this.multiline && Date.now() - this.multilineTime >= this.config.interval) {
      const previous = this.multiline, time = this.multilineTime;
      this.multiline = '';
      await this.add(previous, time);
    }
    await this.flush();
  }

  async close(): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    if (this.timer) {clearInterval(this.timer);}
    if (this.initializing) {
      this.retryStop.abort();
      await this.initializing; this.initializing = undefined;
      if (!this.ready) {this.shutdown.abort();}
    }
    try {
      if (this.multiline && !this.shutdown.signal.aborted) {await this.add(this.multiline, this.multilineTime);}
      await this.flushing;
      await this.flush();
    } finally {this.shutdown.abort(); this.client.destroy();}
  }
}
