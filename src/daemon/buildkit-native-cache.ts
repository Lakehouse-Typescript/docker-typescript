import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, readlink, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { buildkitDigest, buildkitOutputKey, type BuildkitCacheMap } from './buildkit-cache-keys.js';
import type { OciDescriptor, OciPlatform, StoredImage } from '../images/types.js';
import { ProvenanceError } from './buildkit-provenance.js';
import { readOwnership } from '../images/root-ownership.js';

type NativeLayer = { blob: string; parent?: number; annotations?: { mediaType?: string; diffID?: string; size?: number } };
type NativeInput = { selector?: string; link: number };
type NativeRecord = { digest: string; inputs?: NativeInput[][]; layers?: Array<{ layer: number }>; chains?: Array<{ layers: number[] }> };
export type NativeCacheConfig = { layers?: NativeLayer[]; records?: NativeRecord[] };
export type NativeCacheLink = Readonly<{ node: NativeCacheNode; selector: string }>;
export type NativeCacheNode = { digest: string; inputs: NativeCacheLink[][]; result?: readonly NativeCacheBlob[];
  inlineResult?: readonly NativeCacheBlob[] };
export type NativeCacheBlob = Readonly<{ descriptor: OciDescriptor; diffId: string }>;

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const invalid = (): never => {throw new ProvenanceError(3, 'Invalid BuildKit cache graph');};

// A record can have several links for an input. A match requires a matching
// dependency for every input, including the selector on that dependency.
export class NativeCacheGraph {
  private readonly byDigest = new Map<string, number[]>();
  private readonly layers: NativeLayer[];
  private readonly records: NativeRecord[];

  constructor(config: NativeCacheConfig, private readonly descriptors: ReadonlyMap<string, OciDescriptor>) {
    this.layers = config.layers ?? [];
    this.records = config.records ?? [];
    if (!Array.isArray(this.layers) || !Array.isArray(this.records) || this.layers.length > 100000 || this.records.length > 100000) {invalid();}
    for (const layer of this.layers) {
      if (!layer || !digestPattern.test(layer.blob) || !descriptors.has(layer.blob)
        || (layer.parent !== undefined && (!Number.isSafeInteger(layer.parent) || layer.parent < -1 || layer.parent >= this.layers.length))) {invalid();}
      const desc = descriptors.get(layer.blob)!;
      if (layer.annotations?.size !== undefined && layer.annotations.size !== 0 && layer.annotations.size !== desc.size) {invalid();}
      if (layer.annotations?.diffID && !digestPattern.test(layer.annotations.diffID)) {invalid();}
    }
    for (const [index, record] of this.records.entries()) {
      if (!record || !digestPattern.test(record.digest)) {invalid();}
      if (record.inputs && (!Array.isArray(record.inputs) || record.inputs.length > 4096)) {invalid();}
      for (const links of record.inputs ?? []) {
        if (!Array.isArray(links) || !links.length) {invalid();}
        for (const link of links) {
          if (!link || !Number.isSafeInteger(link.link) || link.link < 0 || link.link >= this.records.length
            || (link.selector && !digestPattern.test(link.selector))) {invalid();}
        }
      }
      for (const layer of [...(record.layers ?? []).map((result) => result.layer),
        ...(record.chains ?? []).flatMap((result) => result.layers)]) {
        if (!Number.isSafeInteger(layer) || layer < 0 || layer >= this.layers.length) {invalid();}
      }
      this.byDigest.set(record.digest, [...(this.byDigest.get(record.digest) ?? []), index]);
    }
    // BuildKit may serialize a dependency after the record that references it.
    // Validate both graphs before traversing either of them.
    const validate = (count: number, parents: (index: number) => number[]): void => {
      const remaining = Array<number>(count).fill(0);
      const children: number[][] = Array.from({ length: count }, () => []);
      const depth = Array<number>(count).fill(0);
      for (let index = 0; index < count; index++) {
        const links = parents(index).filter((parent) => parent >= 0);
        remaining[index] = links.length;
        for (const parent of links) {children[parent]!.push(index);}
      }
      const ready = remaining.flatMap((value, index) => value === 0 ? [index] : []);
      let visited = 0;
      while (ready.length) {
        const index = ready.pop()!;
        visited++;
        for (const child of children[index]!) {
          depth[child] = Math.max(depth[child]!, depth[index]! + 1);
          if (depth[child]! > 4096) {invalid();}
          if (--remaining[child]! === 0) {ready.push(child);}
        }
      }
      if (visited !== count) {invalid();}
    };
    validate(this.layers.length, (index) => [this.layers[index]!.parent ?? 0]);
    validate(this.records.length, (index) => (this.records[index]!.inputs ?? []).flatMap((links) => links.map((link) => link.link)));
  }

  find(node: NativeCacheNode): Array<{ descriptor: OciDescriptor; diffId?: string }> | undefined {
    const memo = new Map<NativeCacheNode, Set<number>>();
    const matching = (candidate: NativeCacheNode): Set<number> => {
      const known = memo.get(candidate);
      if (known) {return known;}
      const matches = new Set<number>();
      memo.set(candidate, matches);
      for (const index of this.byDigest.get(candidate.digest) ?? []) {
        const record = this.records[index]!;
        const inputs = record.inputs ?? [];
        if (inputs.length !== candidate.inputs.length) {continue;}
        if (inputs.every((links, i) => links.some((link) => candidate.inputs[i]!.some((possible) =>
          (link.selector ?? '') === possible.selector && matching(possible.node).has(link.link))))) {matches.add(index);}
      }
      return matches;
    };
    for (const index of matching(node)) {
      const record = this.records[index]!;
      const result = record.layers?.[0];
      const chain = record.chains?.[0];
      let indexes: number[] | undefined;
      if (result) {
        indexes = [];
        let current = result.layer;
        while (current >= 0) {
          indexes.unshift(current);
          current = this.layers[current]!.parent ?? 0;
        }
      } else if (chain) {indexes = chain.layers;}
      if (indexes) {
        return indexes.map((i) => {
          const layer = this.layers[i]!;
          return { descriptor: this.descriptors.get(layer.blob)!, ...(layer.annotations?.diffID ? { diffId: layer.annotations.diffID } : {}) };
        });
      }
    }
    return undefined;
  }
}

// BuildKit hashes a directory's header and its sorted children recursively.
// Paths outside the snapshot and unsupported file types use the regular key.
async function buildkitContentDigest(root: string, path: string, follow: boolean, local: boolean,
  include?: (path: string) => boolean): Promise<string | undefined> {
  const owners = local ? new Map() : await readOwnership(root);
  if (!path.startsWith('/') || path.includes('\0') || /[*?[]/.test(path)) {return undefined;}
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => part === '..')) {return undefined;}
  let target = root;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const stat = await lstat(target).catch(() => undefined);
    if (!stat || (index < parts.length - 1 && !stat.isDirectory()) || (follow && stat.isSymbolicLink())) {return undefined;}
  }
  const entries: string[] = [];
  const included = new Set<string>();
  const scan = async (entry: string): Promise<boolean> => {
    const stat = await lstat(entry);
    const visible = entry === root || !include || include(relative(root, entry).split(sep).join('/'));
    if (!visible && !stat.isDirectory()) {return true;}
    if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) {return false;}
    if (stat.isDirectory()) {
      for (const name of await readdir(entry)) {if (!await scan(join(entry, name))) {return false;}}
    }
    if (visible || (stat.isDirectory() && (await readdir(entry)).some((name) => included.has(join(entry, name))))) {
      included.add(entry);
      entries.push(entry);
    }
    return true;
  };
  if (!await scan(target) || !included.has(target)) {return undefined;}
  const attributes = await readBuildkitAttributes(entries);
  if (!attributes) {return undefined;}
  const checksum = async (entry: string): Promise<string> => {
    const stat = await lstat(entry);
    // BuildKit uses an empty header for the snapshot root.
    if (entry === root) {
      const children = createHash('sha256').update('\0').update(buildkitDigest(''));
      const names = (await readdir(entry)).filter((name) => included.has(join(entry, name))).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      for (const name of names) {children.update('\0').update(name).update(await checksum(join(entry, name)));}
      return 'sha256:' + children.digest('hex');
    }
    const link = stat.isSymbolicLink() ? await readlink(entry) : '';
    const type = stat.isDirectory() ? '5' : stat.isSymbolicLink() ? '2' : '0';
    const mode = stat.isSymbolicLink() ? 0o777 : stat.mode & 0o7777;
    const size = stat.isFile() ? stat.size : 0;
    const owner = owners.get(relative(root, entry).split(sep).join('/'));
    const uid = owner?.uid ?? (local || stat.uid === process.getuid?.() ? 0 : stat.uid);
    const gid = owner?.gid ?? (local || stat.gid === process.getgid?.() ? 0 : stat.gid);
    const header = 'namemode' + mode + 'uid' + uid + 'gid' + gid + 'size' + size
      + 'typeflag' + type + 'linkname' + link + 'unamegname' + 'devmajor0devminor0';
    const hash = createHash('sha256').update(header);
    for (const [name, value] of attributes.get(entry) ?? []) {hash.update(name).update(value);}
    if (stat.isFile()) {for await (const chunk of createReadStream(entry)) {hash.update(chunk);}}
    const headerDigest = 'sha256:' + hash.digest('hex');
    if (!stat.isDirectory()) {return headerDigest;}
    const children = createHash('sha256').update('\0').update(headerDigest);
    const names = (await readdir(entry)).filter((name) => included.has(join(entry, name))).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const name of names) {children.update('\0').update(name).update(await checksum(join(entry, name)));}
    return 'sha256:' + children.digest('hex');
  };
  return await checksum(target);
}

export async function buildkitOperationNode(map: BuildkitCacheMap, output: number,
  inputs: readonly Readonly<{ root: string; nodes: readonly NativeCacheNode[]; local?: boolean; include?: (path: string) => boolean }>[]): Promise<NativeCacheNode | undefined> {
  const links: NativeCacheLink[][] = [];
  for (const [index, input] of inputs.entries()) {
    const alternatives: NativeCacheLink[] = input.nodes.map((node) => ({ node, selector: map.selectors[index] ?? '' }));
    const selectors = map.content[index];
    if (selectors?.length) {
      const digests: string[] = [];
      for (const selector of selectors) {
        const digest = await buildkitContentDigest(input.root, selector.path, selector.follow, !!input.local, input.include);
        if (!digest) {break;}
        digests.push(digest);
      }
      if (digests.length === selectors.length) {
        alternatives.push({ node: { digest: buildkitOutputKey(buildkitDigest(digests.join('\0')), -1), inputs: [] }, selector: '' });
      }
    }
    if (!alternatives.length) {return undefined;}
    links.push(alternatives);
  }
  return { digest: buildkitOutputKey(map.digest, output), inputs: links };
}

export function buildkitImageSourceNodes(image: StoredImage, platform: OciPlatform, limit?: number): NativeCacheNode[] {
  const manifest = { Digest: image.manifestDigest, OS: platform.os, Arch: platform.architecture,
    ...(platform.variant ? { Variant: platform.variant } : {}), ...(platform.osVersion ? { OSVersion: platform.osVersion } : {}),
    ...(platform.osFeatures?.length ? { OSFeatures: platform.osFeatures } : {}), ...(limit === undefined ? {} : { Limit: limit }) };
  const keys = [buildkitDigest(JSON.stringify(manifest))];
  const diffIds = (image.config.rootfs?.diff_ids ?? []).slice(0, limit);
  if (diffIds.length) {
    let chain = diffIds[0]!;
    for (const diff of diffIds.slice(1)) {chain = buildkitDigest(chain + ' ' + diff);}
    keys.push(chain);
  }
  return [...new Set(keys.map((key) => buildkitOutputKey(buildkitDigest('buildkit.source.v0:' + key), 0)))]
    .map((digest) => ({ digest, inputs: [] }));
}

async function readBuildkitAttributes(paths: readonly string[]): Promise<Map<string, Array<[string, Buffer]>> | undefined> {
  const program = 'import os, sys, json, base64\n'
    + 'result = {}\n'
    + 'for path in json.load(sys.stdin):\n'
    + '    values = []\n'
    + '    for name in sorted(os.listxattr(path, follow_symlinks=False)):\n'
    + "        if name == 'security.capability' or not name.startswith(('security.', 'system.')):\n"
    + "            values.append([name, base64.b64encode(os.getxattr(path, name, follow_symlinks=False)).decode()])\n"
    + '    result[path] = values\n'
    + 'json.dump(result, sys.stdout)';
  const child = spawn('python3', ['-c', program], { stdio: ['pipe', 'pipe', 'ignore'] });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify(paths));
  const ok = await new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  if (!ok) {return undefined;}
  try {
    const values = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, Array<[string, string]>>;
    return new Map(Object.entries(values).map(([path, attrs]) => [path, attrs.map(([name, value]) => [name, Buffer.from(value, 'base64')])]));
  } catch {return undefined;}
}

export function marshalNativeCache(roots: readonly NativeCacheNode[]): NativeCacheConfig {
  const layers: NativeLayer[] = [];
  const records: NativeRecord[] = [];
  const recordIndexes = new Map<NativeCacheNode, number>();
  const layerIndexes = new Map<string, number>();
  const visiting = new Set<NativeCacheNode>();
  const createdAt = new Date().toISOString();
  const visit = (node: NativeCacheNode): number => {
    const previous = recordIndexes.get(node);
    if (previous !== undefined) {return previous;}
    if (visiting.has(node)) {return invalid();}
    visiting.add(node);
    const inputs = node.inputs.map((links) => links.map(({ node: parent, selector }) => ({
      link: visit(parent), ...(selector ? { selector } : {}),
    })));
    const results: Array<{ layer: number }> = [];
    let parent = -1;
    for (const { descriptor, diffId } of node.result ?? []) {
      const key = descriptor.digest + '@' + parent;
      let index = layerIndexes.get(key);
      if (index === undefined) {
        index = layers.length;
        layers.push({ blob: descriptor.digest, parent, annotations: { mediaType: descriptor.mediaType, diffID: diffId, size: descriptor.size } });
        layerIndexes.set(key, index);
      }
      parent = index;
    }
    if (parent >= 0) {results.push({ layer: parent });}
    const index = records.length;
    records.push({ digest: node.digest, ...(inputs.length ? { inputs } : {}),
      ...(results.length ? { layers: results.map((result) => ({ ...result, createdAt })) } : {}) });
    recordIndexes.set(node, index);
    visiting.delete(node);
    return index;
  };
  for (const root of roots) {visit(root);}
  return { layers, records };
}

export function nativeCacheDescriptors(roots: readonly NativeCacheNode[]): OciDescriptor[] {
  const blobs = new Map<string, OciDescriptor>();
  const seen = new Set<NativeCacheNode>();
  const visit = (node: NativeCacheNode): void => {
    if (seen.has(node)) {return;}
    seen.add(node);
    for (const blob of node.result ?? []) {
      blobs.set(blob.descriptor.digest, { ...blob.descriptor, annotations: { ...blob.descriptor.annotations,
        'containerd.io/uncompressed': blob.diffId, 'buildkit/createdat': new Date().toISOString() } });
    }
    for (const links of node.inputs) {for (const link of links) {visit(link.node);}}
  };
  for (const root of roots) {visit(root);}
  return [...blobs.values()];
}
