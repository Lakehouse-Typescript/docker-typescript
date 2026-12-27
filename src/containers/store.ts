import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ImageEngineError } from '../images/errors.js';
import { MetadataDirectory, PrefixIndex } from '../storage/metadata-directory.js';
import { type JsonObject, type StoredContainer } from './types.js';

const containerNamePattern = /^\/?[A-Za-z0-9][A-Za-z0-9_.-]+$/;
class InvalidContainerMetadataError extends ImageEngineError {}

type ContainerView = Readonly<{
  source: ReadonlyMap<string, StoredContainer>;
  sorted: readonly StoredContainer[];
  names: ReadonlyMap<string, readonly StoredContainer[]>;
  ids: PrefixIndex<StoredContainer>;
}>;

type ListOptions = Readonly<{
  /** Internal readers can share this snapshot when they only return newly constructed values. */
  shared?: boolean;
  filters?: Readonly<Record<string, readonly string[]>>;
}>;

function newestFirst(left: StoredContainer, right: StoredContainer): number {
  return right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id);
}

export class ContainerStore {
  readonly containersDirectory: string;
  readonly bundlesDirectory: string;
  readonly rootfsDirectory: string;
  private readonly quarantineDirectory: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly records: MetadataDirectory<StoredContainer>;
  private view: ContainerView | undefined;

  constructor(readonly dataRoot: string) {
    this.containersDirectory = join(dataRoot, 'containers', 'records');
    this.bundlesDirectory = join(dataRoot, 'containers', 'bundles');
    this.rootfsDirectory = join(dataRoot, 'containers', 'rootfs');
    this.quarantineDirectory = join(dataRoot, 'containers', 'quarantine');
    this.records = new MetadataDirectory(this.containersDirectory, (path) => this.readRecord(path),
      (error, path) => this.skipUnreadableRecord(error, path));
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.containersDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.bundlesDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.rootfsDirectory, { recursive: true, mode: 0o700 }),
    ]);
  }

  async list({ shared, filters }: ListOptions = {}): Promise<readonly StoredContainer[]> {
    const view = await this.containerView();
    let records = view.sorted;
    if (filters?.before?.length || filters?.since?.length) {
      // Resolve the window in the same snapshot, including containers created in the same millisecond.
      let start = 0, end = records.length;
      for (const key of ['before', 'since'] as const) {
        const anchors = filters[key];
        if (!anchors?.length) {continue;}
        let boundary = key === 'before' ? records.length : 0;
        for (const value of anchors) {
          let anchor: StoredContainer;
          try {anchor = resolveContainer(view, value);}
          catch {throw new ImageEngineError(400, key + ' filter references a container that does not exist: ' + value);}
          const position = records.indexOf(anchor);
          boundary = key === 'before' ? Math.min(boundary, position + 1) : Math.max(boundary, position);
        }
        if (key === 'before') {start = boundary;} else {end = boundary;}
      }
      records = records.slice(start, end);
    }
    if (filters?.id?.length) {
      const selected = new Set<StoredContainer>();
      for (const prefix of filters.id) {
        if (!prefix) {continue;}
        const [first, second] = view.ids.matches(prefix, 2);
        if (first && (!second || first.id === prefix)) {selected.add(first);}
      }
      records = records === view.sorted ? [...selected].sort(newestFirst) : records.filter((item) => selected.has(item));
    }
    return shared ? records : structuredClone(records);
  }

  /** The images that containers were created from. The records are shared, so callers must not change them. */
  async images(): Promise<readonly NonNullable<StoredContainer['imageSnapshot']>[]> {
    return (await this.containerView()).sorted.flatMap((container) => container.imageSnapshot ? [container.imageSnapshot] : []);
  }

  async listActive(include: readonly string[] = []): Promise<readonly StoredContainer[]> {
    const ids = new Set(include);
    const records = (await this.records.records()).values();
    return structuredClone([...records].filter((container) => container.state.running || ids.has(container.id))
      .sort(newestFirst));
  }

  async listForNetwork(networkId: string): Promise<readonly StoredContainer[]> {
    const records = (await this.records.records()).values();
    return structuredClone([...records].filter(({ network }) => network.networkId === networkId
      || network.secondaryEndpoints?.some((endpoint) => endpoint.networkId === networkId)));
  }

  /** The containers of each image. */
  async idsByImage(): Promise<ReadonlyMap<string, readonly string[]>> {
    const ids = new Map<string, string[]>();
    for (const container of (await this.containerView()).sorted) {
      if (container.hidden) {continue;}
      const others = ids.get(container.imageId);
      if (others) {others.push(container.id);} else {ids.set(container.imageId, [container.id]);}
    }
    return ids;
  }

  async get(reference: string): Promise<StoredContainer> {
    return structuredClone(resolveContainer(await this.containerView(), reference));
  }

  async ensureNameAvailable(name: string): Promise<void> {
    validateContainerName(name);
    const normalized = name.replace(/^\//, '');
    const owner = (await this.containerView()).names.get(normalized)?.[0];
    if (owner) {throw nameConflict(normalized, owner.id);}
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
      const owner = (await this.containerView()).names.get(container.name)?.[0];
      if (owner) {throw nameConflict(container.name, owner.id);}
      const record: StoredContainer = { ...container, id: container.id ?? this.createId() };
      await this.writeRecord(record);
      return record;
    });
  }

  async remove(reference: string): Promise<StoredContainer> {
    return this.withWriteLock(async () => {
      const container = await this.get(reference);
      const path = this.recordPath(container.id);
      const snapshot = await this.records.beginChange();
      try {
        await rm(path, { force: true });
        await syncDirectory(this.containersDirectory);
        if (snapshot) {await this.records.finishChange(snapshot, basename(path));}
      } finally {if (snapshot) {this.records.endChange(snapshot);}}
      return container;
    });
  }

  async retainedIds(): Promise<ReadonlySet<string>> {
    const ids = new Set((await this.containerView()).sorted.map((container) => container.id));
    // Preserve associated resources while a damaged or unreadable record is awaiting repair.
    for (const directory of [this.containersDirectory, this.quarantineDirectory]) {
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {return [] as string[];} throw error;
      });
      for (const name of names) {
        const match = /^([a-f0-9]{64})\.json(?:\.[a-f0-9-]{36})?$/.exec(name);
        if (match) {ids.add(match[1]!);}
      }
    }
    return ids;
  }

  async rename(reference: string, name: string): Promise<StoredContainer> {
    validateContainerName(name);
    const normalized = name.replace(/^\//, '');
    return this.withWriteLock(async () => {
      const current = await this.get(reference);
      if (current.name === normalized) {
        throw new ImageEngineError(400, 'Renaming a container with the same name as its current name');
      }
      const owner = (await this.containerView()).names.get(normalized)?.find((container) => container.id !== current.id);
      if (owner) {throw nameConflict(normalized, owner.id);}
      const updated = { ...current, name: normalized };
      await this.writeRecord(updated);
      return updated;
    });
  }

  private recordPath(id: string): string {
    return join(this.containersDirectory, id + '.json');
  }

  private async containerView(): Promise<ContainerView> {
    const source = await this.records.records();
    if (this.view?.source === source) {return this.view;}
    const sorted = [...source.values()].sort(newestFirst);
    const names = new Map<string, StoredContainer[]>();
    for (const container of sorted) {
      const matches = names.get(container.name) ?? [];
      matches.push(container);
      names.set(container.name, matches);
    }
    return this.view = { source, sorted, names, ids: new PrefixIndex(sorted, (container) => container.id) };
  }

  private async writeRecord(container: StoredContainer): Promise<void> {
    const path = this.recordPath(container.id);
    const temp = path + '.tmp-' + process.pid + '-' + randomUUID();
    const snapshot = await this.records.beginChange();
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const content = JSON.stringify(container);
      const record = parseContainerRecord(JSON.parse(content) as unknown, path);
      try {
        const file = await open(temp, 'wx', 0o600);
        try {await file.writeFile(content); await file.sync();}
        finally {await file.close();}
        await rename(temp, path);
        await syncDirectory(this.containersDirectory);
      } finally {await rm(temp, { force: true });}
      if (snapshot) {
        try {await this.records.finishChange(snapshot, basename(path), record);}
        catch {this.records.invalidate();}
      }
    } finally {if (snapshot) {this.records.endChange(snapshot);}}
  }

  private async readRecord(path: string): Promise<StoredContainer> {
    let content: string;
    try {
      content = await readFile(path, 'utf8');
    } catch (error) {
      throw new ImageEngineError(500, 'Could not read container metadata: ' + errorMessage(error), { cause: error });
    }
    let value: unknown;
    try {value = JSON.parse(content) as unknown;}
    catch (error) {throw new InvalidContainerMetadataError(500, 'Invalid container metadata: ' + path, { cause: error });}
    return parseContainerRecord(value, path);
  }

  private async skipUnreadableRecord(error: unknown, path: string): Promise<boolean> {
    const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
    if (code === 'ENOENT') {return true;}
    if (code === 'EACCES' || code === 'EPERM') {
      console.error('Could not read container metadata:', path, errorMessage(error));
      return true;
    }
    if (!(error instanceof InvalidContainerMetadataError)) {return false;}
    try {
      await mkdir(this.quarantineDirectory, { recursive: true, mode: 0o700 });
      const destination = join(this.quarantineDirectory, basename(path) + '.' + randomUUID());
      await rename(path, destination);
      await Promise.all([syncDirectory(this.containersDirectory), syncDirectory(this.quarantineDirectory)]);
      console.error('Quarantined invalid container metadata:', destination);
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('Could not quarantine container metadata:', path, errorMessage(failure));
      }
    }
    return true;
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

function resolveContainer(view: ContainerView, reference: string): StoredContainer {
  const value = reference.trim();
  const normalized = value.replace(/^\//, '');
  if (normalized) {
    const ids = value.startsWith('/') ? [] : view.ids.matches(normalized, 2);
    if (ids[0]?.id === normalized) {return ids[0];}
    const matches = view.names.get(normalized) ?? ids;
    if (matches.length === 1) {return matches[0]!;}
    if (matches.length > 1) {throw new ImageEngineError(400, 'multiple IDs found with provided prefix: ' + normalized);}
  }
  throw new ImageEngineError(404, 'No such container: ' + reference);
}

function parseContainerRecord(value: unknown, path: string): StoredContainer {
  if (isJsonObject(value) && value.links === undefined) {value = { ...value, links: [] };}
  if (!isStoredContainer(value)) {throw new InvalidContainerMetadataError(500, 'Container metadata has an invalid shape: ' + path);}
  return value;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredContainer(value: unknown): value is StoredContainer {
  if (!isJsonObject(value)) {return false;}
  return typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.createdAt === 'string' && typeof value.imageReference === 'string'
    && typeof value.imageId === 'string' && isJsonObject(value.imageConfig)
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

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try {await directory.sync();} finally {await directory.close();}
}

function nameConflict(name: string, ownerId: string): ImageEngineError {
  return new ImageEngineError(409, 'Conflict. The container name "/' + name + '" is already in use by container "' + ownerId
    + '". You have to remove (or rename) that container to be able to reuse that name.');
}

function validateContainerName(name: string): void {
  if (containerNamePattern.test(name)) {return;}
  throw new ImageEngineError(400, 'invalid container name (' + name + '): ' + (/^\/?[a-zA-Z0-9]?$/.test(name)
    ? 'name must be at least 2 characters' : 'only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed'));
}
