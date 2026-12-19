import { GoogleAuth, type AuthClient } from 'google-auth-library';
import * as metadata from 'gcp-metadata';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageEngineError } from '../images/errors.js';
import { type StoredContainer } from './types.js';
import { type ContainerLogStream } from './log-writer.js';
import { parseGcpLogsConfig, type Instance } from './gcplogs-config.js';
export { parseGcpLogsConfig } from './gcplogs-config.js';

type Resource = { type: string; labels: Record<string, string> };
type Entry = { timestamp: string; jsonPayload: Record<string, unknown> };
type Discovery = { project?: string; instance?: Instance };
let instanceDiscovery: Promise<Discovery> | undefined;

async function discoverInstance(): Promise<Discovery> {
  if (!await metadata.isAvailable()) {return {};}
  return instanceDiscovery ??= readInstance();
}

async function readInstance(): Promise<Discovery> {
  const [project, zone, name, id] = await Promise.all([
    metadata.project<unknown>('project-id').catch(() => undefined), metadata.instance<unknown>('zone').catch(() => undefined),
    metadata.instance<unknown>('name').catch(() => undefined), metadata.instance<unknown>('id').catch(() => undefined),
  ]);
  const string = (value: unknown): string | undefined => value === undefined || value === null || value === '' ? undefined : String(value);
  const projectId = string(project), zoneName = string(zone)?.split('/').at(-1), instanceName = string(name), instanceId = string(id);
  return { ...(projectId ? { project: projectId } : {}), instance: { ...(zoneName ? { zone: zoneName } : {}),
    ...(instanceName ? { name: instanceName } : {}), ...(instanceId ? { id: instanceId } : {}) } };
}

export class GcpLogsTransport {
  private readonly entries: Entry[] = [];
  private bytes = 0;
  private readonly timer: NodeJS.Timeout;
  private flushing: Promise<void> | undefined;
  private closed = false;
  private dropped = 0;
  private constructor(private readonly client: AuthClient, private readonly parent: string, private readonly endpoint: string,
    private readonly resource: Resource, private readonly instance: Instance | undefined,
    private readonly container: Record<string, unknown>) {
    this.timer = setInterval(() => {void this.flush();}, 1000);
    this.timer.unref();
  }

  static async open(options: Readonly<Record<string, string>>, container: StoredContainer,
    attributes: Readonly<Record<string, string>>, endpoint = 'https://logging.googleapis.com'): Promise<GcpLogsTransport> {
    const config = parseGcpLogsConfig(options);
    const discovered = await discoverInstance();
    const project = config.project ?? discovered.project;
    if (!project) {throw new ImageEngineError(400, 'A Google Cloud project is required');}
    const parent = project.includes('/') ? project : 'projects/' + project;
    if (!/^(projects|folders|billingAccounts|organizations)\/[^/]+$/.test(parent)) {
      throw new ImageEngineError(400, 'Invalid Google Cloud project');
    }
    const instance = discovered.instance ?? config.instance;
    const [parentType, parentId] = parent.split('/') as [string, string];
    const resourceTypes: Record<string, [string, string]> = { projects: ['project', 'project_id'], folders: ['folder', 'folder_id'],
      organizations: ['organization', 'organization_id'], billingAccounts: ['billing_account', 'account_id'] };
    const [resourceType, label] = resourceTypes[parentType]!;
    const defaultResource: Resource = { type: resourceType, labels: { [label]: parentId } };
    const resource: Resource = instance ? { type: 'gce_instance', labels: { project_id: parentId,
      instance_id: instance.id ?? '', zone: instance.zone ?? '' } } : defaultResource;
    const auth = new GoogleAuth({ projectId: parentId, scopes: ['https://www.googleapis.com/auth/logging.write'] });
    const client = await auth.getClient();
    const transport = new GcpLogsTransport(client, parent, endpoint, resource, instance, {
      name: '/' + container.name.replace(/^\//, ''), id: container.id, imageName: container.imageReference,
      imageId: container.imageId, created: container.createdAt,
      ...(config.logCommand ? { command: [container.path, ...container.args].join(' ') } : {}),
      ...(Object.keys(attributes).length ? { metadata: attributes } : {}),
    });
    try {
      await transport.write('ping', defaultResource, [{ timestamp: '1970-01-01T00:00:00.000Z', insertId: 'ping', textPayload: 'ping' }]);
      return transport;
    } catch (error) {clearInterval(transport.timer); throw new Error('Unable to connect or authenticate with Google Cloud Logging', { cause: error });}
  }

  send(_stream: ContainerLogStream, data: Buffer, time: number): void {
    if (this.closed) {throw new Error('Google Cloud logging stopped');}
    if (this.entries.length >= 10000 || this.bytes >= 64 * 1024 * 1024) {
      this.dropped++;
      if (this.dropped % 1000 === 1) {console.error('Google Cloud logging buffer is full');}
      return;
    }
    const message = (data.at(-1) === 0x0a ? data.subarray(0, -1) : data).toString('utf8');
    const entry = { timestamp: new Date(time).toISOString(), jsonPayload: {
      ...(this.instance ? { instance: this.instance } : {}), container: this.container, ...(message ? { message } : {}),
    } };
    this.entries.push(entry);
    this.bytes += Buffer.byteLength(JSON.stringify(entry));
    if (this.entries.length >= 1000 || this.bytes >= 8 * 1024 * 1024) {void this.flush();}
  }

  private flush(): Promise<void> {
    if (this.flushing) {return this.flushing;}
    const operation = (async () => {
      while (this.entries.length) {
        const batch: Entry[] = [];
        let size = 0;
        while (this.entries.length && batch.length < 1000) {
          const next = this.entries[0]!;
          const length = Buffer.byteLength(JSON.stringify(next));
          if (batch.length && size + length > 8 * 1024 * 1024) {break;}
          batch.push(this.entries.shift()!); size += length; this.bytes -= length;
        }
        try {await this.write('gcplogs-docker-driver', this.resource, batch);}
        catch (error) {console.error('Google Cloud log delivery failed:', error instanceof Error ? error.message : String(error));}
      }
    })();
    this.flushing = operation.finally(() => {this.flushing = undefined;});
    return this.flushing;
  }

  private async write(log: string, resource: Resource, entries: readonly (Entry | { timestamp: string; insertId: string; textPayload: string })[]): Promise<void> {
    const data = { logName: this.parent + '/logs/' + log, resource, entries };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.request({ url: this.endpoint + '/v2/entries:write', method: 'POST', data, timeout: 30000, retry: false });
        return;
      } catch (error) {
        const status = (error as { response?: { status?: number } }).response?.status;
        if (attempt >= 2 || status !== undefined && status !== 429 && status < 500) {throw error;}
        await delay(100 * 2 ** attempt);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    clearInterval(this.timer);
    await this.flushing;
    await this.flush();
  }
}
