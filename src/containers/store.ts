import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { type JsonObject, type StoredContainer } from './types.js';

const containerNamePattern = /^\/?[A-Za-z0-9][A-Za-z0-9_.-]+$/;

export class ContainerStore {
  readonly containersDirectory: string;
  readonly bundlesDirectory: string;
  readonly rootfsDirectory: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(readonly dataRoot: string) {
    this.containersDirectory = join(dataRoot, 'containers', 'records');
    this.bundlesDirectory = join(dataRoot, 'containers', 'bundles');
    this.rootfsDirectory = join(dataRoot, 'containers', 'rootfs');
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.containersDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.bundlesDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.rootfsDirectory, { recursive: true, mode: 0o700 }),
    ]);
  }

  async list(): Promise<readonly StoredContainer[]> {
    const entries = await readdir(this.containersDirectory, { withFileTypes: true });
    const containers: StoredContainer[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        try {containers.push(await this.readRecord(join(this.containersDirectory, entry.name)));}
        catch (error) {
          if (error instanceof ImageEngineError && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {continue;}
          throw error;
        }
      }
    }
    return containers.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async get(reference: string): Promise<StoredContainer> {
    const normalized = reference.trim().replace(/^\//, '');
    if (!normalized) {throw new ImageEngineError(404, 'No such container: ' + reference);}
    const containers = await this.list();
    const matches = containers.filter((container) => container.id.startsWith(normalized)
      || container.name === normalized || '/' + container.name === reference);
    if (matches.length === 1) {return matches[0]!;}
    if (matches.length > 1) {throw new ImageEngineError(409, 'Container identifier is ambiguous: ' + reference);}
    throw new ImageEngineError(404, 'No such container: ' + reference);
  }

  async ensureNameAvailable(name: string): Promise<void> {
    if (!containerNamePattern.test(name)) {
      throw new ImageEngineError(400, 'Invalid container name: ' + name);
    }
    const normalized = name.replace(/^\//, '');
    if ((await this.list()).some((container) => container.name === normalized)) {
      throw new ImageEngineError(409, 'Conflict. The container name ' + normalized + ' is already in use');
    }
  }

  createId(): string {
    return randomBytes(32).toString('hex');
  }

  async save(container: StoredContainer): Promise<void> {
    await this.withWriteLock(async () => this.writeRecord(container));
  }

  async update(reference: string, update: (container: StoredContainer) => StoredContainer): Promise<StoredContainer> {
    return this.withWriteLock(async () => {
      const current = await this.get(reference);
      const next = update(current);
      if (next.id !== current.id) {
        throw new ImageEngineError(400, 'A container update cannot change its identifier');
      }
      await this.writeRecord(next);
      return next;
    });
  }

  async create(container: Omit<StoredContainer, 'id'> & Readonly<{ id?: string }>): Promise<StoredContainer> {
    return this.withWriteLock(async () => {
      const current = await this.list();
      if (current.some((item) => item.name === container.name)) {
        throw new ImageEngineError(409, 'Conflict. The container name ' + container.name + ' is already in use');
      }
      const record: StoredContainer = { ...container, id: container.id ?? this.createId() };
      await this.writeRecord(record);
      return record;
    });
  }

  async remove(reference: string): Promise<StoredContainer> {
    return this.withWriteLock(async () => {
      const container = await this.get(reference);
      await rm(this.recordPath(container.id), { force: true });
      return container;
    });
  }

  async rename(reference: string, name: string): Promise<StoredContainer> {
    if (!containerNamePattern.test(name)) {throw new ImageEngineError(400, 'Invalid container name: ' + name);}
    const normalized = name.replace(/^\//, '');
    return this.withWriteLock(async () => {
      const current = await this.get(reference);
      if ((await this.list()).some((container) => container.name === normalized && container.id !== current.id)) {
        throw new ImageEngineError(409, 'Conflict. The container name ' + normalized + ' is already in use');
      }
      const updated = { ...current, name: normalized };
      await this.writeRecord(updated);
      return updated;
    });
  }

  private recordPath(id: string): string {
    return join(this.containersDirectory, id + '.json');
  }

  private async writeRecord(container: StoredContainer): Promise<void> {
    const path = this.recordPath(container.id);
    const temp = path + '.tmp-' + process.pid + '-' + randomUUID();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify(container), { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async readRecord(path: string): Promise<StoredContainer> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    } catch (error) {
      throw new ImageEngineError(500, 'Could not read container metadata: ' + errorMessage(error), { cause: error });
    }
    if (isJsonObject(value) && value.links === undefined) {
      value = { ...value, links: [] };
    }
    if (!isStoredContainer(value)) {
      throw new ImageEngineError(500, 'Container metadata has an invalid shape: ' + path);
    }
    return value;
  }

  private async withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => {release = resolve;});
    await previous;
    try {return await action();}
    finally {release();}
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredContainer(value: unknown): value is StoredContainer {
  if (!isJsonObject(value)) {return false;}
  return typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.createdAt === 'string' && typeof value.imageReference === 'string'
    && typeof value.imageId === 'string' && typeof value.imageConfig === 'object' && value.imageConfig !== null
    && typeof value.bundlePath === 'string'
    && typeof value.rootfsPath === 'string' && typeof value.stdoutPath === 'string'
    && typeof value.stderrPath === 'string' && typeof value.runtimeLogPath === 'string'
    && typeof value.pidPath === 'string' && isJsonObject(value.config)
    && isJsonObject(value.hostConfig) && isJsonObject(value.networkingConfig)
    && isJsonObject(value.network) && Array.isArray(value.mounts)
    && Array.isArray(value.args) && Array.isArray(value.links)
    && value.links.every((link) => isJsonObject(link) && typeof link.targetId === 'string' && typeof link.alias === 'string')
    && isJsonObject(value.state);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
