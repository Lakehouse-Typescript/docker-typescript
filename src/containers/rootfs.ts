import { createReadStream, type Stats } from 'node:fs';
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readlink, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { type Readable } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';
import { type ImageStore } from '../images/store.js';
import { type OciDescriptor, type StoredImage } from '../images/types.js';

type RootfsOptions = Readonly<{ tarBinary?: string; zstdBinary?: string }>;
const rootfsLocks = new Map<string, Promise<void>>();

export async function prepareContainerRootfs(
  images: ImageStore,
  image: StoredImage,
  destination: string,
  options: RootfsOptions = {},
): Promise<void> {
  const cacheDirectory = await ensureImageRootfsCache(images, image, options);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await rm(destination, { recursive: true, force: true });
  await copyTree(cacheDirectory, destination);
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
  const target = safeRootPath(cacheDirectory, subpath || '.');
  try {
    const [root, resolvedTarget] = await Promise.all([realpath(cacheDirectory), realpath(target)]);
    const fromRoot = relative(root, resolvedTarget);
    if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || resolve(resolvedTarget) !== resolvedTarget) {
      throw new ImageEngineError(400, 'Image mount Subpath resolves outside the image root filesystem');
    }
    return resolvedTarget;
  } catch (error) {
    if (isMissingFile(error)) {throw new ImageEngineError(400, 'Image mount Subpath does not exist: ' + subpath);}
    throw error;
  }
}

async function ensureImageRootfsCache(images: ImageStore, image: StoredImage, options: RootfsOptions): Promise<string> {
  const cacheDirectory = join(images.dataRoot, 'image-rootfs', image.manifestDigest.replace(':', '-'));
  const previous = rootfsLocks.get(cacheDirectory) ?? Promise.resolve();
  let release = (): void => undefined;
  const lock = new Promise<void>((resolveLock) => {release = resolveLock;});
  const queued = previous.then(() => lock);
  rootfsLocks.set(cacheDirectory, queued);
  await previous;
  try {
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
        await mkdir(dirname(cacheDirectory), { recursive: true, mode: 0o700 });
        await rename(unpackedRoot, cacheDirectory);
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    }
    return cacheDirectory;
  } finally {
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
  if (existing && (directory ? !existing.isDirectory() || existing.isSymbolicLink() : existing.isDirectory())) {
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

async function extractLayer(blobPath: string, destination: string, mediaType: string, options: RootfsOptions): Promise<void> {
  const tar = spawn(options.tarBinary ?? 'tar', [
    '--extract', '--file=-', '--directory', destination, '--numeric-owner',
    '--same-permissions', '--delay-directory-restore', '--warning=no-unknown-keyword',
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
    await removeDirectoryContents(target);
  }
  for (const whiteout of whiteouts) {
    const target = safeRootPath(rootfs, whiteout);
    await rm(target, { recursive: true, force: true });
  }
}

async function mergeDirectory(sourceRoot: string, destinationRoot: string): Promise<void> {
  const directories: Array<Readonly<{ source: string; relativePath: string }>> = [];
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
      return;
    }
    if (item.isFile()) {
      await copyFile(source, destination);
      await chmod(destination, item.mode & 0o7777);
      if (process.getuid?.() === 0) {await chown(destination, item.uid, item.gid);}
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
    await chmod(target, metadata.mode & 0o7777);
    if (process.getuid?.() === 0) {await chown(target, metadata.uid, metadata.gid);}
    await utimes(target, metadata.atime, metadata.mtime);
  }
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
  const sourceStat = await lstat(source);
  await mkdir(destination, { recursive: true, mode: sourceStat.mode & 0o7777 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    const info = await lstat(from);
    if (info.isDirectory()) {
      await copyTree(from, to);
      await chmod(to, info.mode & 0o7777);
      if (process.getuid?.() === 0) {await chown(to, info.uid, info.gid);}
      await utimes(to, info.atime, info.mtime);
    } else if (info.isSymbolicLink()) {
      await symlink(await readlink(from), to);
    } else if (info.isFile()) {
      await copyFile(from, to);
      await chmod(to, info.mode & 0o7777);
      if (process.getuid?.() === 0) {await chown(to, info.uid, info.gid);}
    }
  }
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
    size += chunk.length;
    if (size <= 64 * 1024) {chunks.push(chunk);}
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
    throw new Error(name + ' exited with ' + (result.code ?? result.signal ?? 'unknown') + (stderr ? ': ' + stderr.trim() : ''));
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
