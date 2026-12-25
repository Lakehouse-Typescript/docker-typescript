import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipLayer, readLayer } from './layer-stream.js';
import { tarMetadata, tarPath, type FileOwner, type TarEntry } from './tar-metadata.js';
import { canChangeOwners } from '../engine/privileges.js';

export type Ownership = Map<string, FileOwner>;
export const rootlessOwnership = (): boolean => !canChangeOwners();
const sidecar = (root: string): string => root + '.ownership.json';
const descendantCounts = new WeakMap<Ownership, Map<string, number>>();

function counts(owners: Ownership): Map<string, number> {
  let result = descendantCounts.get(owners);
  if (!result) {
    result = new Map();
    for (const path of owners.keys()) {countParents(result, path, 1);}
    descendantCounts.set(owners, result);
  }
  return result;
}

function countParents(index: Map<string, number>, path: string, delta: number): void {
  let parent = posix.dirname(path);
  while (parent !== '.') {
    const count = (index.get(parent) ?? 0) + delta;
    if (count) {index.set(parent, count);} else {index.delete(parent);}
    parent = posix.dirname(parent);
  }
}

function validOwner(owner: unknown): owner is FileOwner {
  if (!owner || typeof owner !== 'object') {return false;}
  const { uid, gid } = owner as FileOwner;
  return [uid, gid].every((id) => Number.isSafeInteger(id) && id >= 0 && id <= 0xfffffffe);
}

export async function readOwnership(root: string): Promise<Ownership> {
  if (!rootlessOwnership()) {return new Map();}
  let data: string;
  try {data = await readFile(sidecar(root), 'utf8');}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return new Map();}
    throw error;
  }
  return parseOwnership(data);
}

export function parseOwnership(data: string): Ownership {
  const entries: unknown = JSON.parse(data);
  if (!Array.isArray(entries)) {throw new Error('Invalid root filesystem ownership');}
  const result: Ownership = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || tarPath(entry[0]) !== entry[0] || !validOwner(entry[1])) {
      throw new Error('Invalid root filesystem ownership');
    }
    result.set(entry[0], entry[1]);
  }
  return result;
}

export function setOwnership(owners: Ownership, path: string, owner: FileOwner, directory = false): void {
  const name = tarPath(path);
  if (!name) {return;}
  const index = counts(owners);
  if (!directory) {removeOwnership(owners, name);}
  if (owner.uid || owner.gid) {
    if (!owners.has(name)) {countParents(index, name, 1);}
    owners.set(name, owner);
  } else if (owners.delete(name)) {countParents(index, name, -1);}
}

export function removeOwnership(owners: Ownership, path: string, descendantsOnly = false): void {
  const index = counts(owners);
  if (!descendantsOnly && owners.delete(path)) {countParents(index, path, -1);}
  if (path && !index.has(path)) {return;}
  for (const key of owners.keys()) {
    if (!path || key.startsWith(path + '/')) {owners.delete(key); countParents(index, key, -1);}
  }
}

export async function writeOwnership(root: string, owners: Ownership): Promise<void> {
  if (!rootlessOwnership()) {return;}
  const path = sidecar(root);
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify([...owners]), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {await rm(temporary, { force: true });}
}

export async function hasOwnership(root: string): Promise<boolean> {
  if (!rootlessOwnership()) {return false;}
  try {await access(sidecar(root)); return true;}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return false;} throw error;}
}

export async function copyOwnership(source: string, destination: string): Promise<void> {
  if (!rootlessOwnership()) {return;}
  try {await copyFile(sidecar(source), sidecar(destination));}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    await rm(sidecar(destination), { force: true });
  }
}

export async function moveOwnership(source: string, destination: string): Promise<void> {
  try {await rename(sidecar(source), sidecar(destination));}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    await rm(sidecar(destination), { force: true });
  }
}

export async function removeOwnershipFile(root: string): Promise<void> {
  await rm(sidecar(root), { force: true });
}

export function ownedTar(source: Readable, owners: Ownership, prefix = ''): Readable {
  if (!owners.size) {return source;}
  return Readable.from(tarMetadata(source, ({ path }) => owners.get(posix.join(prefix, path))));
}

// OCI whiteouts apply before entries in the same layer, regardless of tar order.
export async function applyTarOwnership(source: AsyncIterable<Buffer>, owners: Ownership, prefix = '',
  options: Readonly<{ whiteouts?: boolean; owner?: FileOwner }> = {}): Promise<void> {
  const entries: TarEntry[] = [];
  for await (const _ of tarMetadata(source, (entry) => {entries.push(entry);}, options.whiteouts !== false)) { /* drain */ }
  const pathFor = (path: string): string => tarPath(posix.join(prefix, tarPath(path)));
  for (const entry of options.whiteouts === false ? [] : entries) {
    const path = pathFor(entry.path);
    const name = posix.basename(path);
    const parent = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    if (name === '.wh..wh..opq') {removeOwnership(owners, parent, true);}
    else if (name.startsWith('.wh.')) {removeOwnership(owners, posix.join(parent, name.slice(4)));}
  }
  for (const entry of entries) {
    const path = pathFor(entry.path);
    if (!path || (options.whiteouts !== false && posix.basename(path).startsWith('.wh.'))) {continue;}
    const owner = options.owner ?? (entry.type === '1' ? owners.get(pathFor(entry.link)) ?? entry.owner : entry.owner);
    setOwnership(owners, path, owner, entry.type === '5');
  }
}

export async function applyArchiveOwnership(path: string, owners: Ownership, prefix: string, owner?: FileOwner): Promise<void> {
  await withArchive(path, (stream) => applyTarOwnership(stream, owners, prefix, { whiteouts: false, ...(owner ? { owner } : {}) }));
}

/** Reads a tar archive that may be compressed. */
export async function withArchive(path: string, consume: (stream: AsyncIterable<Buffer>) => Promise<void>): Promise<void> {
  const file = await open(path, 'r');
  const magic = Buffer.alloc(6);
  try {await file.read(magic, 0, magic.length, 0);} finally {await file.close();}
  const source = readLayer(path);
  if (magic.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) {await pipeline(source, gunzipLayer(), consume); return;}
  const decoder = magic.subarray(0, 3).toString('ascii') === 'BZh' ? 'bzip2'
    : magic.equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) ? 'xz'
    : magic.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])) ? 'zstd' : undefined;
  if (!decoder) {await pipeline(source, consume); return;}
  source.destroy();
  const child = spawn(decoder, ['-d', '-c', '--', path], { stdio: ['ignore', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Could not read the archive: ' + error.trim())));
  });
  try {await Promise.all([consume(child.stdout), closed]);}
  catch (failure) {child.kill(); await closed.catch(() => undefined); throw failure;}
}

export async function applyLayerOwnership(path: string, mediaType: string, owners: Ownership, zstdBinary = 'zstd'): Promise<void> {
  if (mediaType.toLowerCase().includes('zstd')) {
    const child = spawn(zstdBinary, ['-d', '-c', '--quiet', path], { stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '';
    child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
    const closed = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Could not read layer ownership: ' + error.trim())));
    });
    try {await Promise.all([applyTarOwnership(child.stdout, owners), closed]);}
    catch (failure) {child.kill(); await closed.catch(() => undefined); throw failure;}
    return;
  }
  const source = readLayer(path);
  const consume = async (stream: AsyncIterable<Buffer>): Promise<void> => applyTarOwnership(stream, owners);
  if (mediaType.toLowerCase().includes('gzip')) {await pipeline(source, gunzipLayer(), consume);}
  else {await pipeline(source, consume);}
}
