import { type Stats } from 'node:fs';
import { chmod, chown, copyFile, lchown, link, lstat, lutimes, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { type Readable } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';
import { gunzipLayer, readLayer } from '../images/layer-stream.js';
import { normalizeDigest } from '../images/reference.js';
import { type ImageStore } from '../images/store.js';
import { type OciDescriptor, type StoredImage } from '../images/types.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative } from './rootfs-path.js';
import { moveEntry } from './managed-paths.js';
import { parentsOf } from '../images/filesystem-index.js';
import { copyExtendedAttributes } from './xattrs.js';
import { applyLayerOwnership, copyOwnership, hasOwnership, readOwnership, removeOwnership, moveOwnership, removeOwnershipFile,
  rootlessOwnership, setOwnership, writeOwnership, type Ownership } from '../images/root-ownership.js';
import { canChangeOwners } from '../engine/privileges.js';
import { feedProcess } from '../engine/process-input.js';
import { linuxDeviceNumbers } from './device-numbers.js';

type RootfsOptions = Readonly<{ tarBinary?: string; zstdBinary?: string; containerId?: string }>;
// Changes whenever layers are unpacked differently, so that existing caches are not reused.
export const ROOTFS_CACHE_DIRECTORY = 'image-rootfs-v3';
const LEGACY_ROOTFS_CACHE_DIRECTORIES = ['image-rootfs', 'image-rootfs-v2'];
const rootfsLocks = new Map<string, Promise<void>>();

export async function prepareContainerRootfs(
  images: ImageStore,
  image: StoredImage,
  destination: string,
  options: RootfsOptions = {},
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await rm(destination, { recursive: true, force: true });
  await removeOwnershipFile(destination);
  const copyRootfs = async (source: string): Promise<void> => {
    await copyTree(source, destination);
    await copyOwnership(source, destination);
  };
  if (images.snapshotter && options.containerId) {
    await images.withBlobTransaction(() => images.snapshotter!.createContainerRootfs(images, image, destination, options.containerId!));
    if (rootlessOwnership()) {await writeOwnership(destination, await imageOwnership(images, image, destination, options));}
  } else if (images.snapshotter && image.config.rootfs?.diff_ids.length) {
    await images.withBlobTransaction(() => images.snapshotter!.withRootfs(images, image, copyRootfs));
    if (rootlessOwnership()) {await writeOwnership(destination, await imageOwnership(images, image, destination, options));}
  } else {
    await copyRootfs(await ensureImageRootfsCache(images, image, options));
  }
  const volumes = image.config.config?.['Volumes'];
  if (isRecord(volumes)) {
    for (const volumePath of Object.keys(volumes)) {
      await ensureRootfsDestination(destination, '/' + volumePath.replace(/^\/+/, ''), true);
    }
  }
}

/** Moves a root filesystem and its stored owners to a place where nothing exists yet. */
export async function moveRootfs(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try {
    await moveEntry(source, destination);
    await moveOwnership(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {throw error;}
    await copyTree(source, destination);
    await copyOwnership(source, destination);
    await rm(source, { recursive: true, force: true });
    await removeOwnershipFile(source);
  }
}

async function imageOwnership(images: ImageStore, image: StoredImage, rootfs: string, options: RootfsOptions): Promise<Ownership> {
  const owners: Ownership = new Map();
  for (const layer of image.manifest.layers) {
    await applyLayerOwnership(images.blobPath(layer.digest), layer.mediaType, owners, options.zstdBinary);
  }
  // Entries that a layer stored below a linked directory were unpacked at the target of the link.
  const parents = new Map<string, string>();
  for (const [path, owner] of [...owners]) {
    const parent = posix.dirname(path);
    if (parent === '.') {continue;}
    let target = parents.get(parent);
    if (target === undefined) {
      target = rootfsRelative(rootfs, await resolveRootfsPath(rootfs, parent));
      parents.set(parent, target);
    }
    if (target === parent) {continue;}
    removeOwnership(owners, path);
    setOwnership(owners, posix.join(target, posix.basename(path)), owner, true);
  }
  return owners;
}

export async function resolveImageRootfsSubpath(
  images: ImageStore,
  image: StoredImage,
  subpath: string,
  options: RootfsOptions = {},
): Promise<string> {
  if (subpath.includes('\0') || subpath.startsWith('/') || subpath.split('/').includes('..')) {
    throw new ImageEngineError(400, 'Image mount Subpath must be relative and cannot contain back traversals');
  }
  const cacheDirectory = await ensureImageRootfsCache(images, image, options);
  try {
    const root = await realpath(cacheDirectory);
    const pending = subpath.split('/').filter(Boolean);
    const parts: string[] = [];
    let links = 0;
    while (pending.length) {
      const part = pending.shift()!;
      if (part === '.') {continue;}
      if (part === '..') {parts.pop(); continue;}
      parts.push(part);
      const target = join(root, ...parts);
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        if (++links > 40) {throw new ImageEngineError(400, 'Image mount Subpath contains too many symbolic links');}
        const link = await readlink(target);
        parts.pop();
        if (link.startsWith('/')) {parts.length = 0;}
        pending.unshift(...link.split('/').filter(Boolean));
      } else if (pending.length && !info.isDirectory()) {
        throw new ImageEngineError(400, 'Image mount Subpath traverses a non-directory');
      }
    }
    return join(root, ...parts);
  } catch (error) {
    if (isMissingFile(error)) {throw new ImageEngineError(400, 'Image mount Subpath does not exist: ' + subpath);}
    throw error;
  }
}

async function ensureImageRootfsCache(images: ImageStore, image: StoredImage, options: RootfsOptions): Promise<string> {
  const cacheDirectory = join(images.dataRoot, ROOTFS_CACHE_DIRECTORY, image.manifestDigest.replace(':', '-'));
  return images.withBlobTransaction(() => withRootfsCacheLock(cacheDirectory, async () => {
    if (!await exists(cacheDirectory)) {
      const tempDirectory = await mkdtemp(join(images.dataRoot, '.unpack-'));
      const unpackedRoot = join(tempDirectory, 'rootfs');
      await mkdir(unpackedRoot, { recursive: true, mode: 0o755 });
      try {
        for (const layer of image.manifest.layers) {
          if (!await images.hasBlob(layer.digest, layer.size)) {
            throw new ImageEngineError(500, 'Image layer is missing from local storage: ' + layer.digest);
          }
          await applyLayer(images, layer, unpackedRoot, tempDirectory, options);
        }
        const owners = rootlessOwnership() ? await imageOwnership(images, image, unpackedRoot, options) : undefined;
        await mkdir(dirname(cacheDirectory), { recursive: true, mode: 0o700 });
        await rename(unpackedRoot, cacheDirectory);
        if (owners) {await writeOwnership(cacheDirectory, owners);}
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    } else if (rootlessOwnership() && !await hasOwnership(cacheDirectory)) {
      await writeOwnership(cacheDirectory, await imageOwnership(images, image, cacheDirectory, options));
    }
    return cacheDirectory;
  }));
}

export async function removeImageRootfsCacheIfUnused(images: ImageStore, manifestDigest: string): Promise<void> {
  const normalized = normalizeDigest(manifestDigest);
  const cacheDirectory = join(images.dataRoot, ROOTFS_CACHE_DIRECTORY, normalized.replace(':', '-'));
  await withRootfsCacheLock(cacheDirectory, async () => {
    if ((await images.retainedManifestDigests()).has(normalized)) {return;}
    await rm(cacheDirectory, { recursive: true, force: true });
    await removeOwnershipFile(cacheDirectory);
    for (const name of LEGACY_ROOTFS_CACHE_DIRECTORIES) {
      const legacy = join(images.dataRoot, name, normalized.replace(':', '-'));
      await rm(legacy, { recursive: true, force: true });
      await removeOwnershipFile(legacy);
    }
  });
}

async function withRootfsCacheLock<T>(cacheDirectory: string, operation: () => Promise<T>): Promise<T> {
  const previous = rootfsLocks.get(cacheDirectory) ?? Promise.resolve();
  let release = (): void => undefined;
  const lock = new Promise<void>((resolveLock) => {release = resolveLock;});
  const queued = previous.then(() => lock);
  rootfsLocks.set(cacheDirectory, queued);
  await previous;
  try {return await operation();}
  finally {
    release();
    if (rootfsLocks.get(cacheDirectory) === queued) {rootfsLocks.delete(cacheDirectory);}
  }
}

/**
 * Creates a mount target and returns its host path. Links are followed inside the root filesystem, as the
 * runtime does when it mounts, so a target below a linked directory keeps the link and its contents.
 */
export async function ensureRootfsDestination(
  rootfs: string,
  destination: string,
  directory: boolean,
  followFinalLink = true,
): Promise<string> {
  if (!destination.startsWith('/')) {throw new ImageEngineError(400, 'Mount destination must be an absolute path');}
  safeRootPath(rootfs, destination);
  const target = await resolveRootfsPath(rootfs, destination, followFinalLink);
  await ensureSafeParents(rootfs, dirname(rootfsRelative(rootfs, target)));
  const existing = await lstatOrUndefined(target);
  if (existing && (directory ? !existing.isDirectory() : !existing.isFile())) {
    if (target === rootfs) {throw new ImageEngineError(400, 'Mount destination is the container root filesystem: ' + destination);}
    await rm(target, { recursive: true, force: true });
  }
  if (directory) {await mkdir(target, { recursive: true, mode: 0o755 });}
  else if (!await lstatOrUndefined(target)) {await writeFile(target, Buffer.alloc(0), { mode: 0o644, flag: 'wx' });}
  return target;
}

async function applyLayer(
  images: ImageStore,
  descriptor: OciDescriptor,
  rootfs: string,
  tempDirectory: string,
  options: RootfsOptions,
): Promise<void> {
  const layerDirectory = await mkdtemp(join(tempDirectory, 'layer-'));
  try {
    const { implied, markers } = await extractLayer(images.blobPath(descriptor.digest), layerDirectory, descriptor.mediaType, options);
    await applyWhiteouts(markers, rootfs, implied);
    await mergeDirectory(layerDirectory, rootfs, implied, { move: true, markers });
  } finally {
    await rm(layerDirectory, { recursive: true, force: true });
  }
}

export async function unpackImageLayer(images: ImageStore, descriptor: OciDescriptor, destination: string): Promise<void> {
  if (!await images.hasBlob(descriptor.digest, descriptor.size)) {
    throw new ImageEngineError(500, 'Image layer is missing from local storage: ' + descriptor.digest);
  }
  await mkdir(destination, { recursive: true });
  const { implied } = await extractLayer(images.blobPath(descriptor.digest), destination, descriptor.mediaType, {});
  if (implied.size > 0) {await writeFile(impliedDirectoriesPath(destination), JSON.stringify([...implied]), { mode: 0o600 });}
  if (rootlessOwnership()) {
    const owners: Ownership = new Map();
    await applyLayerOwnership(images.blobPath(descriptor.digest), descriptor.mediaType, owners);
    await writeOwnership(destination, owners);
  }
}

/**
 * Applies an unpacked layer to a root filesystem. With `move`, the layer directory cannot be used again. That is
 * much faster, because the files are not copied.
 */
export async function applyImageLayerContents(layerDirectory: string, rootfs: string, options: Readonly<{ move?: boolean }> = {}): Promise<void> {
  const implied = await readImpliedDirectories(layerDirectory);
  const owners = rootlessOwnership() && await hasOwnership(layerDirectory) ? await readOwnership(rootfs) : undefined;
  const layerOwners = owners ? await readOwnership(layerDirectory) : undefined;
  if (owners && layerOwners) {
    const target = layerPathMapper(rootfs, implied);
    await walk(layerDirectory, async (_source, path, item) => {
      const name = basename(path);
      const parent = posix.dirname(await target(path)).replace(/^\.$/, '');
      if (item.isFile() && name === '.wh..wh..opq') {removeOwnership(owners, parent, true);}
      else if (item.isFile() && name.startsWith('.wh.')) {removeOwnership(owners, posix.join(parent, name.slice(4)));}
    });
    await walk(layerDirectory, async (_source, path, item) => {
      if (basename(path).startsWith('.wh.') || implied.has(path)) {return;}
      setOwnership(owners, await target(path), layerOwners.get(path) ?? { uid: 0, gid: 0 }, item.isDirectory());
    });
  }
  const markers = await findMarkers(layerDirectory);
  await applyWhiteouts(markers, rootfs, implied);
  await mergeDirectory(layerDirectory, rootfs, implied, { ...options, markers });
  if (owners) {await writeOwnership(rootfs, owners);}
}

/** Unpacks an archive below a directory of a root filesystem. Links on the way are followed as the container sees them. */
export async function unpackArchive(archive: string, rootfs: string, directory: string, owner?: Readonly<{ uid: number; gid: number }>): Promise<void> {
  const temporary = await mkdtemp(rootfs + '.archive-');
  try {
    const root = join(temporary, 'root');
    const target = join(root, directory);
    await mkdir(target, { recursive: true, mode: 0o755 });
    const tar = spawn('tar', [...extractArguments(), '--file=' + archive, '--directory=' + target],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
    const members = archiveMembers(tar.stdout);
    const errors = capture(tar.stderr);
    const { code } = await waitForChild(tar, 'tar');
    if (code !== 0) {throw new ImageEngineError(400, errors().trim() || 'Could not unpack archive ' + basename(archive));}
    if (owner && canChangeOwners()) {
      await walk(target, async (path) => {await lchown(path, owner.uid, owner.gid);});
    }
    const implied = new Set([...impliedDirectories(members())].map((path) => posix.join(directory, path)));
    if (directory) {for (const path of [directory, ...parentsOf(directory)]) {implied.add(path);}}
    await mergeDirectory(root, rootfs, implied, { move: true });
  } finally {await rm(temporary, { recursive: true, force: true });}
}

const impliedDirectoriesPath = (layerDirectory: string): string => layerDirectory + '.implied-directories.json';

async function readImpliedDirectories(layerDirectory: string): Promise<ReadonlySet<string>> {
  let data: string;
  try {data = await readFile(impliedDirectoriesPath(layerDirectory), 'utf8');}
  catch (error) {if (isMissingFile(error)) {return new Set();} throw error;}
  const paths: unknown = JSON.parse(data);
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {throw new Error('Invalid layer directory metadata');}
  return new Set(paths);
}

/**
 * Maps layer paths to root filesystem paths. A layer may store `lib/file` without an entry for `lib`. When a
 * lower layer made `lib` a link, such a file belongs to the target of the link. An explicit entry for `lib`
 * replaces the link instead.
 */
function layerPathMapper(rootfs: string, implied: ReadonlySet<string>): (path: string) => Promise<string> {
  const directories = new Map<string, string>();
  const mapDirectory = async (path: string): Promise<string> => {
    if (path === '.') {return '';}
    const known = directories.get(path);
    if (known !== undefined) {return known;}
    let target = posix.join(await mapDirectory(posix.dirname(path)), posix.basename(path));
    if (implied.has(path) && (await lstatOrUndefined(join(rootfs, target)))?.isSymbolicLink()) {
      target = rootfsRelative(rootfs, await resolveRootfsPath(rootfs, target));
    }
    directories.set(path, target);
    return target;
  };
  return async (path) => {
    if (implied.size === 0) {return path;}
    return implied.has(path) ? mapDirectory(path) : posix.join(await mapDirectory(posix.dirname(path)), posix.basename(path));
  };
}

const EXTRACT_ARGUMENTS = ['--extract', '--numeric-owner', '--same-permissions', '--delay-directory-restore', '--warning=no-unknown-keyword',
  '--xattrs', '--xattrs-include=*', '--acls', '--selinux', '--verbose', '--quoting-style=escape'];
// Without this option tar run by UID 0 fails for every owner that the user namespace does not have.
const extractArguments = (): readonly string[] => canChangeOwners() ? EXTRACT_ARGUMENTS : [...EXTRACT_ARGUMENTS, '--no-same-owner'];

type ExtractedLayer = Readonly<{
  /** Directories that the layer contains without an entry of their own. */
  implied: ReadonlySet<string>;
  /** Files that say what the layer deletes. */
  markers: readonly string[];
}>;

async function extractLayer(blobPath: string, destination: string, mediaType: string, options: RootfsOptions): Promise<ExtractedLayer> {
  const names = await extractLayerFiles(blobPath, destination, mediaType, options);
  const markers: string[] = [];
  for (const name of names) {
    if (posix.basename(name).startsWith('.wh.') && (await lstatOrUndefined(join(destination, name)))?.isFile()) {markers.push(name);}
  }
  return { implied: impliedDirectories(names), markers };
}

/** Unpacks a layer and returns the names of its entries. */
async function extractLayerFiles(blobPath: string, destination: string, mediaType: string, options: RootfsOptions): Promise<ReadonlySet<string>> {
  const tar = spawn(options.tarBinary ?? 'tar', [...extractArguments(), '--file=-', '--directory', destination, '--ignore-zeros'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  const members = archiveMembers(tar.stdout);
  const tarStderr = capture(tar.stderr);
  const tarClosed = waitForChild(tar, 'tar');
  const compression = mediaType.toLowerCase();
  try {
    if (compression.includes('zstd')) {
      const decoder = spawn(options.zstdBinary ?? 'zstd', ['-d', '-c', '--quiet', blobPath], { stdio: ['ignore', 'pipe', 'pipe'] });
      const zstdStderr = capture(decoder.stderr);
      const decoderClosed = waitForChild(decoder, 'zstd');
      await feedProcess(tar.stdin, decoder.stdout);
      const [decodeResult, tarResult] = await Promise.all([decoderClosed, tarClosed]);
      // When tar stops first, only tar knows why.
      if (decodeResult.signal !== 'SIGPIPE') {assertChildSuccess('zstd', decodeResult, zstdStderr());}
      assertChildSuccess('tar', tarResult, tarStderr());
      return members();
    }

    if (compression.includes('gzip')) {
      await feedProcess(tar.stdin, readLayer(blobPath), { through: gunzipLayer() });
    } else {
      await feedProcess(tar.stdin, readLayer(blobPath));
    }
    assertChildSuccess('tar', await tarClosed, tarStderr());
    return members();
  } catch (error) {
    tar.kill('SIGTERM');
    throw new ImageEngineError(500, 'Could not unpack image layer ' + basename(blobPath) + ': ' + errorMessage(error), { cause: error });
  }
}

function archiveMembers(stream: Readable): () => ReadonlySet<string> {
  const members = new Set<string>();
  let pending = '';
  const add = (line: string): void => {
    // tar takes a leading slash away.
    const name = posix.normalize(unescapeTarName(line)).replace(/^\/+|\/$/g, '');
    if (name && name !== '.') {members.add(name);}
  };
  stream.setEncoding('latin1');
  stream.on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {add(line);}
  });
  return () => {
    if (pending) {add(pending); pending = '';}
    return members;
  };
}

/** Reads a name that tar printed with `--quoting-style=escape`, as latin1 text. */
export function unescapeTarName(value: string): string {
  if (!value.includes('\\')) {return value;}
  const controls: Readonly<Record<string, string>> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  const bytes = value.replace(/\\([0-7]{3}|.)/g, (_match, escape: string) => escape.length === 3
    ? String.fromCharCode(Number.parseInt(escape, 8)) : controls[escape] ?? escape);
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function impliedDirectories(members: ReadonlySet<string>): ReadonlySet<string> {
  const implied = new Set<string>();
  for (const member of members) {
    let parent = posix.dirname(member);
    while (parent !== '.' && !members.has(parent) && !implied.has(parent)) {
      implied.add(parent);
      parent = posix.dirname(parent);
    }
  }
  return implied;
}

async function findMarkers(layerDirectory: string): Promise<readonly string[]> {
  const markers: string[] = [];
  await walk(layerDirectory, async (_source, path, item) => {
    if (item.isFile() && basename(path).startsWith('.wh.')) {markers.push(path);}
  });
  return markers;
}

/** Removes what a layer deletes. */
async function applyWhiteouts(markers: readonly string[], rootfs: string, implied: ReadonlySet<string>): Promise<void> {
  const whiteouts: string[] = [];
  const opaqueDirectories: string[] = [];
  for (const marker of markers) {
    const name = basename(marker);
    if (name === '.wh..wh..opq') {opaqueDirectories.push(dirname(marker));}
    else {whiteouts.push(join(dirname(marker), name.slice('.wh.'.length)));}
  }

  const mapped = layerPathMapper(rootfs, implied);
  for (const path of opaqueDirectories) {
    const directory = dirname(await mapped(join(path, '.wh..wh..opq')));
    const target = safeRootPath(rootfs, directory);
    await ensureSafeParents(rootfs, directory);
    await removeDirectoryContents(target);
  }
  for (const path of whiteouts) {
    const whiteout = await mapped(path);
    const target = safeRootPath(rootfs, whiteout);
    await ensureSafeParents(rootfs, dirname(whiteout));
    await rm(target, { recursive: true, force: true });
  }
}

async function mergeDirectory(
  sourceRoot: string,
  destinationRoot: string,
  implied: ReadonlySet<string>,
  options: Readonly<{ move?: boolean; markers?: readonly string[] }> = {},
): Promise<void> {
  // Directories with a part that needs its own treatment do not move as a whole.
  const divided = new Set([...implied, ...options.markers ?? []].flatMap((path) => [path, ...parentsOf(path)]));
  const mapped = layerPathMapper(destinationRoot, implied);
  const directories: Array<Readonly<{ source: string; relativePath: string; mode?: number }>> = [];
  // Parents that were checked already. A layer can hold thousands of files in one directory.
  const checked = new Set<string>();
  const hardlinks = new Map<string, string>();
  await walk(sourceRoot, async (source, layerPath, item) => {
    const name = basename(layerPath);
    if (name.startsWith('.wh.')) {return false;}
    const relativePath = await mapped(layerPath);
    const destination = safeRootPath(destinationRoot, relativePath);
    const parent = dirname(relativePath);
    if (!checked.has(parent)) {await ensureSafeParents(destinationRoot, parent); checked.add(parent);}
    if (item.isDirectory()) {
      const existing = await lstatOrUndefined(destination);
      if (implied.has(layerPath) && existing?.isDirectory()) {return true;}
      if (existing && !existing.isDirectory()) {await rm(destination, { recursive: true, force: true });}
      if (options.move && !existing?.isDirectory() && !divided.has(layerPath)) {
        await moveEntry(source, destination);
        return false;
      }
      await mkdir(destination, { recursive: true, mode: 0o700 });
      directories.push({ source, relativePath, ...(implied.has(layerPath) ? { mode: 0o755 } : {}) });
      return true;
    }

    const existing = await lstatOrUndefined(destination);
    if (existing) {
      if (existing.isDirectory()) {checked.clear();}
      await rm(destination, { recursive: true, force: true });
    }
    if (options.move) {
      await rename(source, destination);
      return false;
    }
    if (item.isSymbolicLink()) {
      await symlink(await readlink(source), destination);
      if (canChangeOwners()) {await lchown(destination, item.uid, item.gid);}
      await lutimes(destination, item.atime, item.mtime);
      return false;
    }
    if (item.isFile()) {
      const key = item.nlink > 1 ? item.dev + ':' + item.ino : undefined;
      const previous = key ? hardlinks.get(key) : undefined;
      if (previous) {await link(previous, destination);}
      else {
        await copyFile(source, destination);
        if (key) {hardlinks.set(key, destination);}
      }
      if (canChangeOwners()) {await chown(destination, item.uid, item.gid);}
      await chmod(destination, item.mode & 0o7777);
      await utimes(destination, item.atime, item.mtime);
      return false;
    }
    if (item.isFIFO()) {
      await runSimpleCommand('mkfifo', ['-m', (item.mode & 0o7777).toString(8), '--', destination]);
      return false;
    }
    if (item.isCharacterDevice() || item.isBlockDevice()) {
      const { major, minor } = linuxDeviceNumbers(item.rdev);
      await runSimpleCommand('mknod', [
        '--mode=' + (item.mode & 0o7777).toString(8), '--', destination,
        item.isCharacterDevice() ? 'c' : 'b', String(major), String(minor),
      ]);
    }
    return false;
  });

  for (const directory of directories.reverse()) {
    const target = safeRootPath(destinationRoot, directory.relativePath);
    const metadata = await stat(directory.source);
    if (canChangeOwners()) {await chown(target, metadata.uid, metadata.gid);}
    await chmod(target, directory.mode ?? metadata.mode & 0o7777);
    await utimes(target, metadata.atime, metadata.mtime);
  }
  const moved: Record<string, string> = {};
  for (const path of implied) {
    const target = await mapped(path);
    if (target !== path) {moved[path] = target;}
  }
  if (!options.move || directories.length || implied.size) {await copyExtendedAttributes(sourceRoot, destinationRoot, moved);}
}

async function walk(
  root: string,
  /** Returns false for a directory whose entries are not wanted. */
  visit: (path: string, relativePath: string, item: Stats) => Promise<boolean | void>,
  directory = '',
): Promise<void> {
  const current = directory ? join(root, directory) : root;
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = directory ? join(directory, entry.name) : entry.name;
    const path = join(root, relativePath);
    const item = await lstat(path);
    const enter = await visit(path, relativePath, item);
    if (enter !== false && item.isDirectory()) {
      await walk(root, visit, relativePath);
    }
  }
}

async function copyTree(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  await runSimpleCommand('cp', ['-a', '--reflink=auto', '--', source + '/.', destination]);
}

async function ensureSafeParents(root: string, relativeDirectory: string): Promise<void> {
  if (relativeDirectory === '.' || relativeDirectory === '') {return;}
  const parts = relativeDirectory.split(sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const item = await lstatOrUndefined(current);
    if (item?.isDirectory()) {continue;}
    if (item) {await rm(current, { recursive: true, force: true });}
    await mkdir(current, { recursive: true, mode: 0o755 });
  }
}

function safeRootPath(root: string, relativePath: string): string {
  const normalized = relativePath === '.' ? '' : relativePath.replace(/^\/+/, '');
  const target = resolve(root, normalized);
  const fromRoot = relative(root, target);
  if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || resolve(target) !== target) {
    throw new ImageEngineError(502, 'Image layer contains a path outside its root filesystem');
  }
  return target;
}

async function removeDirectoryContents(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o755 });
  for (const entry of await readdir(path)) {
    await rm(join(path, entry), { recursive: true, force: true });
  }
}

async function exists(path: string): Promise<boolean> {
  return (await lstatOrUndefined(path))?.isDirectory() ?? false;
}

function capture(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (value: Buffer | string) => {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (size < 64 * 1024) {chunks.push(chunk.subarray(0, 64 * 1024 - size));}
    size += chunk.length;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

function waitForChild(child: ReturnType<typeof spawn>, name: string): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  return new Promise((resolveChild, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolveChild({ code, signal }));
    child.once('spawn', () => child.off('error', reject));
    void name;
  });
}

function assertChildSuccess(name: string, result: Readonly<{ code: number | null; signal: NodeJS.Signals | null }>, stderr: string): void {
  if (result.code !== 0) {
    const lines = stderr.trim().split('\n');
    const diagnostic = lines.slice(0, 3).join('\n').slice(0, 2048);
    throw new Error(name + ' exited with ' + (result.code ?? result.signal ?? 'unknown')
      + (diagnostic ? ': ' + diagnostic + (lines.length > 3 ? '\nFurther diagnostics omitted' : '') : ''));
  }
}

async function runSimpleCommand(command: string, args: readonly string[]): Promise<void> {
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr = capture(child.stderr);
  const result = await waitForChild(child, command);
  assertChildSuccess(command, result, stderr());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
