import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

type Snapshot<T> = Readonly<{ stamp: string; records: ReadonlyMap<string, T> }>;

// Atomic replacements change the directory stamp. Keep parsed records until
// the directory changes, and update the snapshot after our own writes.
export class MetadataDirectory<T> {
  private cached: Snapshot<T> | undefined;
  private loading: Promise<Snapshot<T>> | undefined;
  private changing: Snapshot<T> | undefined;

  constructor(
    private readonly directory: string,
    private readonly readRecord: (path: string) => Promise<T>,
    private readonly skipError: (error: unknown, path: string) => boolean | Promise<boolean> = () => false,
  ) {}

  async records(): Promise<ReadonlyMap<string, T>> {
    const before = this.changingRecords();
    if (before) {return before;}
    const stamp = await this.stamp();
    const after = this.changingRecords();
    if (after) {return after;}
    if (this.cached?.stamp === stamp) {return this.cached.records;}
    if (this.loading) {
      const loaded = await this.loading;
      return loaded.stamp === stamp ? loaded.records : this.records();
    }
    const loading = this.load(stamp).finally(() => {
      if (this.loading === loading) {this.loading = undefined;}
    });
    this.loading = loading;
    return (await loading).records;
  }

  async beginChange(): Promise<Snapshot<T> | undefined> {
    const current = this.cached;
    if (!current) {return undefined;}
    try {
      const stamp = await this.stamp();
      if (this.cached === current && current.stamp === stamp) {
        this.changing = current;
        return current;
      }
    } catch {}
    if (this.cached === current) {this.cached = undefined;}
    return undefined;
  }

  async finishChange(snapshot: Snapshot<T>, name: string, value?: T): Promise<void> {
    if (this.cached !== snapshot) {return;}
    let stamp: string;
    try {stamp = await this.stamp();}
    catch {this.invalidate(); return;}
    if (this.cached !== snapshot) {return;}
    const records = new Map(snapshot.records);
    if (value === undefined) {records.delete(name);}
    else {records.set(name, value);}
    this.cached = { stamp, records };
  }

  endChange(snapshot: Snapshot<T>): void {
    if (this.changing === snapshot) {this.changing = undefined;}
  }

  invalidate(): void {
    this.cached = undefined;
  }

  private changingRecords(): ReadonlyMap<string, T> | undefined {
    return this.changing?.records;
  }

  private async stamp(): Promise<string> {
    const info = await stat(this.directory, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':');
  }

  private async load(stamp: string): Promise<Snapshot<T>> {
    const entries = (await readdir(this.directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    const records = new Map<string, T>();
    // Bound open files while allowing the filesystem to overlap reads.
    for (let offset = 0; offset < entries.length; offset += 32) {
      const batch = await Promise.all(entries.slice(offset, offset + 32).map(async (entry) => {
        try {return [entry.name, await this.readRecord(join(this.directory, entry.name))] as const;}
        catch (error) {if (await this.skipError(error, join(this.directory, entry.name))) {return undefined;} throw error;}
      }));
      for (const entry of batch) {if (entry) {records.set(...entry);}}
    }
    const snapshot = { stamp, records };
    if (await this.stamp() === stamp) {this.cached = snapshot;}
    return snapshot;
  }
}

export class PrefixIndex<T> {
  private readonly entries: Array<readonly [string, T]>;

  constructor(values: readonly T[], key: (value: T) => string) {
    this.entries = values.map((value) => [key(value), value] as const)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  }

  matches(prefix: string, limit = Infinity): T[] {
    let low = 0, high = this.entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.entries[middle]![0] < prefix) {low = middle + 1;}
      else {high = middle;}
    }
    const matches: T[] = [];
    for (let i = low; i < this.entries.length && matches.length < limit && this.entries[i]![0].startsWith(prefix); i++) {
      matches.push(this.entries[i]![1]);
    }
    return matches;
  }
}
