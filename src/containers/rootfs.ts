import { createReadStream, type Stats } from 'node:fs';
import { chmod, chown, copyFile, lchown, link, lstat, lutimes, mkdir, mkdtemp, readlink, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { type Readable } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';
import { normalizeDigest } from '../images/reference.js';
import { type ImageStore } from '../images/store.js';
import { type OciDescriptor, type StoredImage } from '../images/types.js';
import { copyExtendedAttributes } from './xattrs.js';
import { applyLayerOwnership, copyOwnership, hasOwnership, readOwnership, removeOwnership, removeOwnershipFile,
  rootlessOwnership, setOwnership, writeOwnership, type Ownership } from '../images/root-ownership.js';

type RootfsOptions = Readonly<{ tarBinary?: string; zstdBinary?: string; containerId?: string }>;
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
    if (rootlessOwnership()) {await writeOwnership(destination, await imageOwnership(images, image, options));}
  } else if (images.snapshotter && image.config.rootfs?.diff_ids.length) {
    await images.withBlobTransaction(() => images.snapshotter!.withRootfs(images, image, copyRootfs));
    if (rootlessOwnership()) {await writeOwnership(destination, await imageOwnership(images, image, options));}
  } else {
    await copyRootfs(await ensureImageRootfsCache(images, image, options));
  }
  const volumes = image.config.config?.['Volumes'];
  if (isRecord(volumes)) {
    for (const volumePath of Object.keys(volumes)) {
      const target = safeRootPath(destination, volumePath);
      await ensureSafeParents(destination, dirname(volumePath));
      await removeExistingNonDirectory(target);
      await mkdir(target, { recursive: true, mode: 0o755 });
    }
  }
}

async function imageOwnership(images: ImageStore, image: StoredImage, options: RootfsOptions): Promise<Ownership> {
  const owners: Ownership = new Map();
  for (const layer of image.manifest.layers) {
    await applyLayerOwnership(images.blobPath(layer.digest), layer.mediaType, owners, options.zstdBinary);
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
  const cacheDirectory = join(images.dataRoot, 'image-rootfs-v2', image.manifestDigest.replace(':', '-'));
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
        const owners = rootlessOwnership() ? await imageOwnership(images, image, options) : undefined;
        await mkdir(dirname(cacheDirectory), { recursive: true, mode: 0o700 });
        await rename(unpackedRoot, cacheDirectory);
        if (owners) {await writeOwnership(cacheDirectory, owners);}
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    } else if (rootlessOwnership() && !await hasOwnership(cacheDirectory)) {
      await writeOwnership(cacheDirectory, await imageOwnership(images, image, options));
    }
    return cacheDirectory;
  }));
}

export async function removeImageRootfsCacheIfUnused(images: ImageStore, manifestDigest: string): Promise<void> {
  const normalized = normalizeDigest(manifestDigest);
  const cacheDirectory = join(images.dataRoot, 'image-rootfs-v2', normalized.replace(':', '-'));
  await withRootfsCacheLock(cacheDirectory, async () => {
    if ((await images.retainedManifestDigests()).has(normalized)) {return;}
    await rm(cacheDirectory, { recursive: true, force: true });
    await removeOwnershipFile(cacheDirectory);
    await rm(join(images.dataRoot, 'image-rootfs', normalized.replace(':', '-')), { recursive: true, force: true });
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

export async function ensureRootfsDestination(rootfs: string, destination: string, directory: boolean): Promise<void> {
  if (!destination.startsWith('/')) {throw new ImageEngineError(400, 'Mount destination must be an absolute path');}
  const relativePath = destination.replace(/^\/+/, '');
  const target = safeRootPath(rootfs, relativePath);
  const parent = dirname(relativePath);
  await ensureSafeParents(rootfs, parent);
  const existing = await lstatOrUndefined(target);
  if (existing && (directory
    ? !existing.isDirectory() || existing.isSymbolicLink()
    : !existing.isFile() || existing.isSymbolicLink())) {
    await rm(target, { recursive: true, force: true });
  }
  if (directory) {
    await mkdir(target, { recursive: true, mode: 0o755 });
  } else {
    const now = await lstatOrUndefined(target);
    if (!now) {
      await writeFile(target, Buffer.alloc(0), { mode: 0o644, flag: 'wx' });
    }
  }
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
    await extractLayer(images.blobPath(descriptor.digest), layerDirectory, descriptor.mediaType, options);
    await applyWhiteouts(layerDirectory, rootfs);
    await mergeDirectory(layerDirectory, rootfs);
  } finally {
    await rm(layerDirectory, { recursive: true, force: true });
  }
}

export async function unpackImageLayer(images: ImageStore, descriptor: OciDescriptor, destination: string): Promise<void> {
  if (!await images.hasBlob(descriptor.digest, descriptor.size)) {
    throw new ImageEngineError(500, 'Image layer is missing from local storage: ' + descriptor.digest);
  }
  await mkdir(destination, { recursive: true });
  await extractLayer(images.blobPath(descriptor.digest), destination, descriptor.mediaType, {});
  if (rootlessOwnership()) {
    const owners: Ownership = new Map();
    await applyLayerOwnership(images.blobPath(descriptor.digest), descriptor.mediaType, owners);
    await writeOwnership(destination, owners);
  }
}

export async function applyImageLayerContents(layerDirectory: string, rootfs: string): Promise<void> {
  const owners = rootlessOwnership() && await hasOwnership(layerDirectory) ? await readOwnership(rootfs) : undefined;
  const layerOwners = owners ? await readOwnership(layerDirectory) : undefined;
  if (owners && layerOwners) {
    await walk(layerDirectory, async (_source, path, item) => {
      const name = basename(path);
      const parent = dirname(path) === '.' ? '' : dirname(path);
      if (item.isFile() && name === '.wh..wh..opq') {removeOwnership(owners, parent, true);}
      else if (item.isFile() && name.startsWith('.wh.')) {removeOwnership(owners, join(parent, name.slice(4)));}
    });
    await walk(layerDirectory, async (_source, path, item) => {
      if (!basename(path).startsWith('.wh.')) {setOwnership(owners, path, layerOwners.get(path) ?? { uid: 0, gid: 0 }, item.isDirectory());}
    });
  }
  await applyWhiteouts(layerDirectory, rootfs);
  await mergeDirectory(layerDirectory, rootfs);
  if (owners) {await writeOwnership(rootfs, owners);}
}

async function extractLayer(blobPath: string, destination: string, mediaType: string, options: RootfsOptions): Promise<void> {
  const tar = spawn(options.tarBinary ?? 'tar', [
    '--extract', '--file=-', '--directory', destination, '--numeric-owner',
    '--same-permissions', '--delay-directory-restore', '--ignore-zeros', '--warning=no-unknown-keyword',
    '--xattrs', '--xattrs-include=*', '--acls', '--selinux',
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  const tarStderr = capture(tar.stderr);
  const tarClosed = waitForChild(tar, 'tar');
  const compression = mediaType.toLowerCase();
  try {
    if (compression.includes('zstd')) {
      const decoder = spawn(options.zstdBinary ?? 'zstd', ['-d', '-c', '--quiet', blobPath], { stdio: ['ignore', 'pipe', 'pipe'] });
      const zstdStderr = capture(decoder.stderr);
      const decoderClosed = waitForChild(decoder, 'zstd');
      await pipeline(decoder.stdout, tar.stdin);
      const [decodeResult, tarResult] = await Promise.all([decoderClosed, tarClosed]);
      assertChildSuccess('zstd', decodeResult, zstdStderr());
      assertChildSuccess('tar', tarResult, tarStderr());
      return;
    }

    if (compression.includes('gzip')) {
      await pipeline(createReadStream(blobPath), createGunzip(), tar.stdin);
    } else {
      await pipeline(createReadStream(blobPath), tar.stdin);
    }
    assertChildSuccess('tar', await tarClosed, tarStderr());
  } catch (error) {
    tar.kill('SIGTERM');
    throw new ImageEngineError(500, 'Could not unpack image layer ' + basename(blobPath) + ': ' + errorMessage(error), { cause: error });
  }
}

async function applyWhiteouts(layerRoot: string, rootfs: string): Promise<void> {
  const whiteouts: string[] = [];
  const opaqueDirectories: string[] = [];
  await walk(layerRoot, async (source, relativePath, item) => {
    if (!item.isFile()) {return;}
    const name = basename(relativePath);
    if (name === '.wh..wh..opq') {
      opaqueDirectories.push(dirname(relativePath));
    } else if (name.startsWith('.wh.')) {
      whiteouts.push(join(dirname(relativePath), name.slice('.wh.'.length)));
    }
  });

  for (const directory of opaqueDirectories) {
    const target = safeRootPath(rootfs, directory);
    await ensureSafeParents(rootfs, directory);
    await removeDirectoryContents(target);
  }
  for (const whiteout of whiteouts) {
    const target = safeRootPath(rootfs, whiteout);
    await ensureSafeParents(rootfs, dirname(whiteout));
    await rm(target, { recursive: true, force: true });
  }
}

async function mergeDirectory(sourceRoot: string, destinationRoot: string): Promise<void> {
  const directories: Array<Readonly<{ source: string; relativePath: string }>> = [];
  const hardlinks = new Map<string, string>();
  await walk(sourceRoot, async (source, relativePath, item) => {
    const name = basename(relativePath);
    if (name.startsWith('.wh.')) {return;}
    const destination = safeRootPath(destinationRoot, relativePath);
    await ensureSafeParents(destinationRoot, dirname(relativePath));
    if (item.isDirectory()) {
      const existing = await lstatOrUndefined(destination);
      if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
        await rm(destination, { recursive: true, force: true });
      }
      await mkdir(destination, { recursive: true, mode: 0o700 });
      directories.push({ source, relativePath });
      return;
    }

    const existing = await lstatOrUndefined(destination);
    if (existing) {await rm(destination, { recursive: true, force: true });}
    if (item.isSymbolicLink()) {
      await symlink(await readlink(source), destination);
      if (process.getuid?.() === 0) {await lchown(destination, item.uid, item.gid);}
      await lutimes(destination, item.atime, item.mtime);
      return;
    }
    if (item.isFile()) {
      const key = item.nlink > 1 ? item.dev + ':' + item.ino : undefined;
      const previous = key ? hardlinks.get(key) : undefined;
      if (previous) {await link(previous, destination);}
      else {
        await copyFile(source, destination);
        if (key) {hardlinks.set(key, destination);}
      }
      if (process.getuid?.() === 0) {await chown(destination, item.uid, item.gid);}
      await chmod(destination, item.mode & 0o7777);
      await utimes(destination, item.atime, item.mtime);
      return;
    }
    if (item.isFIFO()) {
      await runSimpleCommand('mkfifo', ['-m', (item.mode & 0o7777).toString(8), '--', destination]);
      return;
    }
    if (item.isCharacterDevice() || item.isBlockDevice()) {
      const [major, minor] = deviceNumbers(item.rdev);
      await runSimpleCommand('mknod', [
        '--mode=' + (item.mode & 0o7777).toString(8), '--', destination,
        item.isCharacterDevice() ? 'c' : 'b', String(major), String(minor),
      ]);
    }
  });

  for (const directory of directories.reverse()) {
    const target = safeRootPath(destinationRoot, directory.relativePath);
    const metadata = await stat(directory.source);
    if (process.getuid?.() === 0) {await chown(target, metadata.uid, metadata.gid);}
    await chmod(target, metadata.mode & 0o7777);
    await utimes(target, metadata.atime, metadata.mtime);
  }
  await copyExtendedAttributes(sourceRoot, destinationRoot);
}

async function walk(
  root: string,
  visit: (path: string, relativePath: string, item: Stats) => Promise<void>,
  directory = '',
): Promise<void> {
  const current = directory ? join(root, directory) : root;
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = directory ? join(directory, entry.name) : entry.name;
    const path = join(root, relativePath);
    const item = await lstat(path);
    await visit(path, relativePath, item);
    if (item.isDirectory() && !item.isSymbolicLink()) {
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
    if (item && (!item.isDirectory() || item.isSymbolicLink())) {
      await rm(current, { recursive: true, force: true });
    }
    await mkdir(current, { recursive: true, mode: 0o755 });
  }
}

async function removeExistingNonDirectory(path: string): Promise<void> {
  const item = await lstatOrUndefined(path);
  if (item && (!item.isDirectory() || item.isSymbolicLink())) {
    await rm(path, { recursive: true, force: true });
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

async function lstatOrUndefined(path: string) {
  try {return await lstat(path);}
  catch (error) {if (isMissingFile(error)) {return undefined;} throw error;}
}

async function exists(path: string): Promise<boolean> {
  return (await lstatOrUndefined(path))?.isDirectory() ?? false;
}

function deviceNumbers(value: number): readonly [number, number] {
  const device = BigInt(value);
  const major = Number(((device & 0x00000000000fff00n) >> 8n) | ((device & 0xfffff00000000000n) >> 32n));
  const minor = Number((device & 0xffn) | ((device & 0x00000ffffff00000n) >> 12n));
  return [major, minor];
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
