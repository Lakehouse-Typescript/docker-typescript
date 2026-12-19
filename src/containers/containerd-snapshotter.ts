import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, link, copyFile, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { ImageEngineError } from '../images/errors.js';
import { normalizeDigest } from '../images/reference.js';
import { type ImageStore } from '../images/store.js';
import { type StoredImage } from '../images/types.js';

export type ContainerdConfig = Readonly<{ address: string; ctrBinary?: string }>;

const execute = promisify(execFile);

export class ContainerdSnapshotter {
  private readonly namespace: string;
  private readonly prefix: string;
  private readonly active = new Map<string, Promise<unknown>>();

  constructor(private readonly config: ContainerdConfig, private readonly dataRoot: string) {
    if (!isAbsolute(config.address)) {throw new Error('The containerd address must be an absolute socket path');}
    const identity = createHash('sha256').update(resolve(dataRoot)).digest('hex').slice(0, 24);
    this.namespace = 'docker-typescript-' + identity;
    this.prefix = 'docker-typescript.local/' + identity + '/manifest:';
  }

  async initialize(): Promise<void> {
    const key = 'probe-' + randomUUID();
    const committed = key + '-committed';
    const view = key + '-view';
    try {
      const prepared = await this.ctr(['snapshots', '--snapshotter', 'native', 'prepare', '--mounts', key]);
      await access(await this.mountSource(prepared), constants.R_OK | constants.W_OK | constants.X_OK);
      await this.ctr(['snapshots', '--snapshotter', 'native', 'commit', committed, key]);
      const mounts = await this.ctr(['snapshots', '--snapshotter', 'native', 'view', '--mounts', view, committed]);
      await this.mountSource(mounts);
    } finally {
      await this.ctr(['snapshots', '--snapshotter', 'native', 'remove', view]).catch(() => undefined);
      await this.ctr(['snapshots', '--snapshotter', 'native', 'remove', committed]).catch(() => undefined);
      await this.ctr(['snapshots', '--snapshotter', 'native', 'remove', key]).catch(() => undefined);
    }
  }

  async withRootfs<T>(store: ImageStore, image: StoredImage, use: (path: string) => Promise<T>): Promise<T> {
    const digest = normalizeDigest(image.manifestDigest);
    const previous = this.active.get(digest) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const chain = chainId(image.config.rootfs?.diff_ids ?? []);
      if (!chain) {throw new ImageEngineError(500, 'The image has no filesystem layers to unpack');}
      const name = this.imageName(digest);
      if (!await this.exists(['images', 'inspect', name])) {await this.importImage(store, image, name);}
      if (!await this.exists(['snapshots', '--snapshotter', 'native', 'info', chain])) {
        await this.ctr(['snapshots', 'unpack', '--snapshotter', 'native', digest]);
      }
      const view = 'view-' + randomUUID();
      try {
        const mounts = await this.ctr(['snapshots', '--snapshotter', 'native', 'view', '--mounts', view, chain]);
        return await use(await this.mountSource(mounts));
      } finally {
        await this.ctr(['snapshots', '--snapshotter', 'native', 'remove', view]).catch(() => undefined);
      }
    });
    this.active.set(digest, operation);
    try {return await operation;}
    finally {if (this.active.get(digest) === operation) {this.active.delete(digest);}}
  }

  async createContainerRootfs(store: ImageStore, image: StoredImage, destination: string, id: string): Promise<void> {
    const create = async (): Promise<void> => {
      const chain = chainId(image.config.rootfs?.diff_ids ?? []);
      const key = this.containerKey(id);
      const mounts = await this.ctr(['snapshots', '--snapshotter', 'native', 'prepare', '--mounts', key, ...(chain ? [chain] : [])]);
      try {await symlink(await this.mountSource(mounts), destination, 'dir');}
      catch (error) {await this.removeContainerRootfs(id).catch(() => undefined); throw error;}
    };
    if (image.config.rootfs?.diff_ids.length) {await this.withRootfs(store, image, create);}
    else {await create();}
  }

  async removeContainerRootfs(id: string): Promise<void> {
    const key = this.containerKey(id);
    if (await this.exists(['snapshots', '--snapshotter', 'native', 'info', key])) {
      await this.ctr(['snapshots', '--snapshotter', 'native', 'remove', key]);
    }
  }

  async pruneContainers(ids: ReadonlySet<string>): Promise<void> {
    const output = await this.ctr(['snapshots', '--snapshotter', 'native', 'list']);
    for (const line of output.split('\n').slice(1)) {
      const key = line.trim().split(/\s+/)[0] ?? '';
      if (!/^container-[a-f0-9]{64}$/.test(key)) {continue;}
      const id = key.slice('container-'.length);
      if (!ids.has(id)) {await this.removeContainerRootfs(id);}
    }
  }

  private containerKey(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) {throw new Error('Invalid container snapshot identifier');}
    return 'container-' + id;
  }

  async prune(store: ImageStore): Promise<void> {
    const retained = await store.retainedManifestDigests();
    const names = (await this.ctr(['images', 'list', '--quiet'])).trim().split('\n');
    for (const name of names) {
      if (!name.startsWith(this.prefix)) {continue;}
      const digest = 'sha256:' + name.slice(this.prefix.length);
      if (!retained.has(digest) && !this.active.has(digest)) {await this.ctr(['images', 'remove', name]);}
    }
  }

  private imageName(digest: string): string {
    if (!digest.startsWith('sha256:')) {throw new ImageEngineError(400, 'Containerd snapshots require a sha256 manifest');}
    return this.prefix + digest.slice('sha256:'.length);
  }

  private async importImage(store: ImageStore, image: StoredImage, name: string): Promise<void> {
    const directory = await mkdtemp(join(this.dataRoot, '.containerd-import-'));
    try {
      const layout = join(directory, 'layout');
      await mkdir(layout);
      const descriptors = [image.manifest.config, ...image.manifest.layers,
        { digest: image.manifestDigest, size: 0, mediaType: '' }];
      for (const descriptor of descriptors) {
        const digest = normalizeDigest(descriptor.digest);
        const source = store.blobPath(digest);
        const target = join(layout, 'blobs', ...digest.split(':'));
        await mkdir(dirname(target), { recursive: true });
        try {await link(source, target);}
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') {continue;}
          if (code !== 'EXDEV') {throw error;}
          await copyFile(source, target);
        }
      }
      const manifestSize = (await stat(store.blobPath(image.manifestDigest))).size;
      await writeFile(join(layout, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
      await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [{
          mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
          digest: image.manifestDigest, size: manifestSize, platform: image.platform,
          annotations: { 'org.opencontainers.image.ref.name': name },
        }] }));
      const tar = spawn('tar', ['--create', '--file=-', '--directory=' + layout, '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
      const ctr = spawn(this.config.ctrBinary ?? 'ctr', this.arguments(['images', 'import', '--local', '--all-platforms', '--no-unpack', '-']),
        { stdio: ['pipe', 'ignore', 'pipe'] });
      let errors = '';
      for (const stream of [tar.stderr, ctr.stderr]) {stream.on('data', (chunk: Buffer) => {if (errors.length < 64 * 1024) {errors += chunk.toString();}});}
      const closed = (child: ReturnType<typeof spawn>): Promise<number | null> => new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      const tarClosed = closed(tar);
      const ctrClosed = closed(ctr);
      const processes = Promise.allSettled([tarClosed, ctrClosed]);
      let transferError: unknown;
      try {
        try {await pipeline(tar.stdout, ctr.stdin);}
        catch (error) {transferError = error;}
        const timeout = transferError ? setTimeout(() => {tar.kill('SIGTERM'); ctr.kill('SIGTERM');}, 30_000) : undefined;
        timeout?.unref();
        let results: Awaited<typeof processes>;
        try {results = await processes;} finally {if (timeout) {clearTimeout(timeout);}}
        const [tarResult, ctrResult] = results;
        if (tarResult.status === 'rejected') {throw tarResult.reason;}
        if (ctrResult.status === 'rejected') {throw ctrResult.reason;}
        const code = (transferError as NodeJS.ErrnoException | undefined)?.code;
        const closedAfterImport = ctrResult.value === 0 && (code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE');
        if (transferError && !closedAfterImport) {throw transferError;}
        if (ctrResult.value !== 0 || (tarResult.value !== 0 && !closedAfterImport)) {
          throw new Error(errors.trim() || 'Containerd image import failed');
        }
      } catch (error) {
        tar.kill('SIGTERM');
        const timeout = setTimeout(() => ctr.kill('SIGTERM'), 2000);
        timeout.unref();
        try {await Promise.allSettled([tarClosed, ctrClosed]);}
        finally {clearTimeout(timeout);}
        throw new ImageEngineError(500, 'Containerd image import failed: ' + (errors.trim() || String(error)), { cause: error });
      }
    } finally {await rm(directory, { recursive: true, force: true });}
  }

  private async mountSource(output: string): Promise<string> {
    const mounts: unknown = JSON.parse(output);
    const mount = Array.isArray(mounts) && mounts.length === 1 ? mounts[0] as Record<string, unknown> : undefined;
    if (!mount || mount.Type !== 'bind' || typeof mount.Source !== 'string' || !isAbsolute(mount.Source)
      || !(await stat(mount.Source)).isDirectory()) {
      throw new ImageEngineError(500, 'The containerd native snapshot must be accessible as a local directory');
    }
    return mount.Source;
  }

  private arguments(args: readonly string[]): string[] {
    return ['--address', this.config.address, '--connect-timeout', '5s', '--namespace', this.namespace, ...args];
  }

  private async ctr(args: readonly string[]): Promise<string> {
    try {
      const result = await execute(this.config.ctrBinary ?? 'ctr', this.arguments(args), { maxBuffer: 4 * 1024 * 1024 });
      return result.stdout;
    } catch (error) {
      const detail = error as Error & { stderr?: string };
      throw new ImageEngineError(500, 'Containerd request failed: ' + (detail.stderr?.trim() || detail.message), { cause: error });
    }
  }

  private async exists(args: readonly string[]): Promise<boolean> {
    try {await this.ctr(args); return true;}
    catch (error) {
      if (error instanceof Error && /not found|does not exist/i.test(error.message)) {return false;}
      throw error;
    }
  }
}

function chainId(diffIds: readonly string[]): string | undefined {
  let chain: string | undefined;
  for (const diffId of diffIds) {
    const digest = normalizeDigest(diffId);
    chain = chain ? 'sha256:' + createHash('sha256').update(chain + ' ' + digest).digest('hex') : digest;
  }
  return chain;
}
