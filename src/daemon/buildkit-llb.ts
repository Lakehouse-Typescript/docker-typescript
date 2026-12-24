import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { chmod, chown, copyFile, lchown, link, lstat, lutimes, mkdir, mkdtemp, readFile, readlink, readdir, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative as pathRelative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { EngineConfig } from './config.js';
import type { BuildSessionManager } from './build-session.js';
import type { ContainerEngine } from '../containers/engine.js';
import { llbDefinitionCodec, llbOpCodec } from './buildkit-codec.js';
import { applySnapshotLayer, copyArchiveEntry, type Snapshot, type SnapshotLayer } from './buildkit-snapshot.js';
import { buildkitOperationCacheMap } from './buildkit-cache-keys.js';
import { buildkitImageSourceNodes, buildkitOperationNode, type NativeCacheBlob, type NativeCacheNode } from './buildkit-native-cache.js';
import { gitSource } from './buildkit-git.js';
import { loadOciLayout } from './buildkit-oci-layout.js';
import { buildkitBlobSource } from './buildkit-blob.js';
import { evaluateSource, type SourceEvaluator, type SourcePolicies } from './buildkit-source-policy.js';
import { applyImageLayerContents, unpackImageLayer } from '../containers/rootfs.js';
import { saveFilesystemImage, saveLayeredBuildImage, type BuildImageLayer } from '../images/create.js';
import { saveFilesystemDiff } from '../images/layer-diff.js';
import { acquireRunCacheMountLock, activateRunCacheMount, globRegex, isRunCacheMountActive } from '../images/build.js';
import { BuildCommandError, ImageEngineError } from '../images/errors.js';
import { applyArchiveOwnership, copyOwnership, readOwnership, removeOwnership, removeOwnershipFile, rootlessOwnership, setOwnership,
  writeOwnership, type Ownership } from '../images/root-ownership.js';
import { pullImage } from '../images/pull.js';
import { parseImageReference } from '../images/reference.js';
import type { ImageStore } from '../images/store.js';
import type { OciPlatform, StoredImage } from '../images/types.js';
import { applyCopyMode } from '../images/copy-mode.js';
import { buildEmulatorTarget, nativeBuildArchitecture, prepareBuildEmulator } from '../containers/build-platform.js';
import { LlbError } from '../error-definitions.js';


type Input = { digest?: string; index?: number };
type User = { byID?: number; byName?: { name?: string; input?: number } };
type Owner = { user?: User; group?: User };
type FileOptions = { path?: string; mode?: number; data?: Buffer; owner?: Owner; timestamp?: number; makeParents?: boolean };
type Copy = { src?: string; dest?: string; owner?: Owner; mode?: number; followSymlink?: boolean; dirCopyContents?: boolean;
  attemptUnpackDockerCompatibility?: boolean; createDestPath?: boolean; allowWildcard?: boolean; allowEmptyWildcard?: boolean;
  timestamp?: number; includePatterns?: string[]; excludePatterns?: string[]; alwaysReplaceExistingDestPaths?: boolean;
  modeStr?: string; requiredPaths?: string[] };
type Action = { input?: number; secondaryInput?: number; output?: number; copy?: Copy; mkfile?: FileOptions; mkdir?: FileOptions;
  rm?: { path?: string; allowNotFound?: boolean; allowWildcard?: boolean };
  symlink?: { oldpath?: string; newpath?: string; owner?: Owner; timestamp?: number } };
type Secret = { id?: string; uid?: number; gid?: number; mode?: number; optional?: boolean };
type Mount = { input?: number; selector?: string; dest?: string; output?: number; readonly?: boolean; mountType?: number;
  secretOpt?: Secret; sshOpt?: Secret; cacheOpt?: { id?: string; sharing?: number }; tmpfsOpt?: { size?: number } };
type Exec = { meta?: { args?: string[]; env?: string[]; cwd?: string; user?: string; hostname?: string;
  extraHosts?: Array<{ host?: string; ip?: string }>; ulimit?: Array<{ name?: string; soft?: number; hard?: number }>;
  proxyEnv?: { httpProxy?: string; httpsProxy?: string; ftpProxy?: string; noProxy?: string; allProxy?: string };
  cgroupParent?: string; validExitCodes?: number[] }; mounts?: Mount[]; network?: number; security?: number;
  secretEnv?: Array<{ id?: string; name?: string; optional?: boolean }>; cdiDevices?: unknown[] };
type Op = { inputs?: Input[]; source?: { identifier?: string; attrs?: Record<string, string> };
  file?: { actions?: Action[] }; exec?: Exec; merge?: { inputs?: Array<{ input?: number }> };
  diff?: { lower?: { input?: number }; upper?: { input?: number } }; platform?: OciPlatform; op?: string };
type Context = { images: ImageStore; containers: ContainerEngine; config: EngineConfig; sessions: BuildSessionManager;
  session: string; signal: AbortSignal; sourcePolicy?: SourcePolicies; evaluateSource?: SourceEvaluator;
  nativeCache?: { import?: (node: NativeCacheNode) => Promise<readonly NativeCacheBlob[] | undefined>;
    exportMode?: 'min' | 'max'; onExport?: (nodes: readonly NativeCacheNode[]) => void } };

export { LlbError } from '../error-definitions.js';

function invalid(message: string): never {throw new LlbError(3, message);}
function unsupported(message: string): never {throw new LlbError(12, message);}
const hash = (data: Buffer): string => 'sha256:' + createHash('sha256').update(data).digest('hex');
const platformDefault = (): OciPlatform => ({ os: 'linux', architecture: nativeBuildArchitecture() });

export async function solveLlbDefinition(context: Context, definition: Buffer): Promise<StoredImage> {
  return context.images.withBlobLease((retain) => solveLlbDefinitionWithLease(context, definition, retain));
}

async function solveLlbDefinitionWithLease(context: Context, definition: Buffer, retain: (digest: string) => void): Promise<StoredImage> {
  const decoded = llbDefinitionCodec.requestDeserialize(definition) as { def?: Buffer[] };
  const entries = decoded.def ?? [];
  if (!entries.length || entries.length > 4096) {invalid('Invalid BuildKit definition size');}
  const ops = new Map<string, Op>();
  for (const data of entries) {
    const digest = hash(data);
    if (ops.has(digest)) {invalid('Duplicate BuildKit operation');}
    ops.set(digest, llbOpCodec.requestDeserialize(data) as Op);
  }
  const terminal = ops.get(hash(entries[entries.length - 1]!))!;
  if (terminal.op || terminal.inputs?.length !== 1) {invalid('BuildKit definition has no terminal operation');}
  const directory = await mkdtemp(join(context.images.dataRoot, '.llb-'));
  let sequence = 0;
  const roots = new Map<string, Promise<readonly Snapshot[]>>();
  const nativeNodes = new Map<string, NativeCacheNode[]>();
  const localSources = new Set<string>();
  const cacheEmpty = join(directory, 'cache-empty');
  let cacheEmptyReady: Promise<unknown> | undefined;
  const saveNativeResult = async (node: NativeCacheNode, snapshot: Snapshot): Promise<void> => {
    if (node.result) {return;}
    cacheEmptyReady ??= mkdir(cacheEmpty);
    await cacheEmptyReady;
    const layer = await saveFilesystemDiff(context.images, cacheEmpty, snapshot.root, [], context.signal);
    retain(layer.digest);
    node.result = [{ descriptor: { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }, diffId: layer.digest }];
  };
  const restoreNative = async (blobs: readonly NativeCacheBlob[], root: string): Promise<Snapshot> => {
    await mkdir(root);
    const layers: SnapshotLayer[] = [];
    for (const { descriptor, diffId } of blobs) {
      context.signal.throwIfAborted();
      retain(descriptor.digest);
      const imageLayer = fresh();
      await unpackImageLayer(context.images, descriptor, imageLayer);
      await applyImageLayerContents(imageLayer, root);
      layers.push({ imageLayer, descriptor, diffId });
    }
    return { root, layers };
  };
  const cacheEnabled = !!context.nativeCache;
  const active = new Set<string>();
  const fresh = (): string => join(directory, String(sequence++));
  const evaluate = async (edge: Input): Promise<Snapshot> => {
    context.signal.throwIfAborted();
    const index = edge.index ?? 0;
    if (!Number.isSafeInteger(index) || index < 0) {invalid('Invalid BuildKit operation output index');}
    const select = (outputs: readonly Snapshot[]): Snapshot => outputs[index] ?? invalid('BuildKit operation output was not found');
    const digest = edge.digest ?? '';
    if (active.has(digest)) {invalid('BuildKit operation cycle');}
    const cached = roots.get(digest);
    if (cached) {return select(await cached);}
    const op = ops.get(digest);
    if (!op) {invalid('BuildKit operation was not found');}
    active.add(digest);
    const operation = (async (): Promise<readonly Snapshot[]> => {
      const states: Snapshot[] = [];
      for (const input of op.inputs ?? []) {states.push(await evaluate(input));}
      const inputs = states.map((state) => state.root);
      const root = fresh();
      const singleOutput = !op.file || (op.file.actions ?? []).filter((action) => (action.output ?? 0) !== -1).length === 1;
      const execSingle = !op.exec || (op.exec.mounts ?? []).filter((mount) => (mount.output ?? 0) >= 0
        && (mount.mountType ?? 0) === 0).length === 1;
      if (cacheEnabled && singleOutput && execSingle) {
        const map = buildkitOperationCacheMap(op);
        if (map) {
          const node = await buildkitOperationNode(map, 0, states.map((state, index) => {
            const input = op.inputs![index]!;
            const key = (input.digest ?? '') + '@' + (input.index ?? 0);
            return { root: state.root, nodes: nativeNodes.get(key) ?? [], ...(localSources.has(key) ? { local: true } : {}) };
          }));
          if (node) {
            nativeNodes.set(digest + '@0', [node]);
            const hit = await context.nativeCache?.import?.(node);
            if (hit) {
              node.result = hit;
              return [await restoreNative(hit, root)];
            }
          }
        }
      }
      if (op.source) {
        if (inputs.length) {invalid('BuildKit source cannot have inputs');}
        const { identifier, attrs } = await evaluateSource(context.sourcePolicy, context.evaluateSource, {
          identifier: op.source.identifier ?? '', attrs: op.source.attrs ?? {},
        }, op.platform);
        if (identifier.startsWith('local://')) {
          let name = identifier.slice('local://'.length);
          if (!name || name.includes('/') || name.includes('\0')) {invalid('Invalid BuildKit local source');}
          const allowed = new Set(['local.session', 'local.unique', 'local.sharedkeyhint', 'local.followpaths',
            'local.includepattern', 'local.excludepatterns', 'local.differ']);
          if (Object.keys(attrs).some((key) => !allowed.has(key))) {unsupported('BuildKit local source attributes are not supported');}
          if (attrs['local.session']) {
            const [prefix, id] = attrs['local.session'].split(':', 2);
            if ((id ?? prefix) !== context.session) {invalid('BuildKit local source uses a different session');}
            if (id) {name = prefix + '-' + name;}
          }
          const list = (key: string): string[] => {
            if (!attrs[key]) {return [];}
            let values: unknown;
            try {values = JSON.parse(attrs[key]);} catch {return invalid('Invalid BuildKit local source patterns');}
            if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {return invalid('Invalid BuildKit local source patterns');}
            return values as string[];
          };
          await context.sessions.receiveFiles(context.session, name, root, list('local.followpaths'), context.signal,
            { include: list('local.includepattern'), exclude: list('local.excludepatterns') });
          if (cacheEnabled) {localSources.add(digest + '@0');}
        } else if (identifier.startsWith('git://')) {
          await gitSource(identifier, attrs, root, context.sessions, context.session, context.signal,
            { insecureRegistries: context.config.insecureRegistries });
        } else if (/^https?:\/\//.test(identifier)) {
          await httpSource(context, identifier, attrs, root);
        } else if (/^(?:docker-image|oci-layout)\+blob:\/\//.test(identifier)) {
          await buildkitBlobSource(context, identifier, attrs, root);
        } else if (identifier.startsWith('docker-image://') || identifier.startsWith('oci-layout://')) {
          const oci = identifier.startsWith('oci-layout://');
          if (!oci && Object.keys(attrs).some((key) => !['image.resolvemode', 'image.recordtype', 'image.layerlimit', 'image.checksum'].includes(key))) {
            unsupported('BuildKit image source attributes are not supported');
          }
          const platform = op.platform?.os && op.platform.architecture
            ? [op.platform.os, op.platform.architecture, op.platform.variant].filter(Boolean).join('/') : undefined;
          let image: StoredImage | undefined;
          if (oci) {image = (await loadOciLayout(context.images, context.sessions, context.session, identifier, attrs, platform, context.signal)).image;}
          else {
            const reference = identifier.slice('docker-image://'.length);
            const parsed = parseImageReference(reference);
            if (attrs['image.resolvemode'] !== 'pull') {
              try {image = await context.images.findForBuild(reference, platform, attrs['image.checksum']);}
              catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
            }
            if (!image) {
              const auth = await context.sessions.registryAuth(context.session, parsed.registryHost);
              image = (await pullImage(context.images, parsed.tag || parsed.digest ? reference : reference + ':latest', {
                ...(platform ? { platform } : {}), ...(auth ? { auth } : {}),
                insecureRegistries: context.config.insecureRegistries, signal: context.signal,
              }))[0];
            }
          }
          if (!image) {invalid('BuildKit image source could not be resolved');}
          if (cacheEnabled) {
            const platform = op.platform?.os && op.platform.architecture ? op.platform : platformDefault();
            const limit = attrs['image.layerlimit'] ?? attrs['oci.layerlimit'];
            nativeNodes.set(digest + '@0', buildkitImageSourceNodes(image, platform, limit === undefined ? undefined : Number(limit)));
          }
          if (attrs['image.checksum'] && attrs['image.checksum'] !== (image.indexDigest ?? image.manifestDigest)) {
            invalid('BuildKit image source checksum mismatch');
          }
          await context.images.withBlobTransaction(async () => {
            for (const layer of image!.manifest.layers) {retain(layer.digest);}
          });
          await mkdir(root);
          let current = root;
          const layers: SnapshotLayer[] = [];
          const diffIds = image.config.rootfs?.diff_ids ?? [];
          if (diffIds.length !== image.manifest.layers.length) {invalid('BuildKit image source has inconsistent layers');}
          const layerLimit = attrs[oci ? 'oci.layerlimit' : 'image.layerlimit'];
          const limit = layerLimit === undefined ? diffIds.length : Number(layerLimit);
          if (layerLimit !== undefined && (!/^[1-9][0-9]*$/.test(layerLimit)
            || !Number.isSafeInteger(limit) || limit > diffIds.length)) {invalid('Invalid BuildKit image layer limit');}
          const history = [...(image.config.history ?? [])];
          let historyIndex = 0;
          for (const [index, descriptor] of image.manifest.layers.slice(0, limit).entries()) {
            context.signal.throwIfAborted();
            const layer = fresh();
            await unpackImageLayer(context.images, descriptor, layer);
            const next = fresh();
            await cloneRoot(current, next, context.signal);
            await applyImageLayerContents(layer, next);
            const layerHistory: typeof history = [];
            while (historyIndex < history.length) {
              const item = history[historyIndex++]!;
              layerHistory.push(item);
              if (!item.empty_layer) {break;}
            }
            if (!layerHistory.some((item) => !item.empty_layer)) {layerHistory.push({ created_by: 'BuildKit image source' });}
            layers.push({ imageLayer: layer, descriptor, diffId: diffIds[index]!, history: layerHistory });
            current = next;
          }
          if (limit === diffIds.length && historyIndex < history.length) {layers.push({ history: history.slice(historyIndex) });}
          return [{ root: current, layers }];
        } else {unsupported('Unsupported BuildKit source: ' + identifier);}
        return [{ root, layers: [{ upper: root }] }];
      } else if (op.merge || op.diff) {
        const stateAt = (index: number): Snapshot | undefined => {
          if (index === -1) {return undefined;}
          if (!Number.isSafeInteger(index) || index < 0 || !states[index]) {return invalid('BuildKit snapshot input was not found');}
          return states[index];
        };
        let layers: readonly SnapshotLayer[];
        if (op.merge) {
          const refs = op.merge.inputs ?? [];
          if (refs.length < 2) {invalid('BuildKit merge requires at least two inputs');}
          layers = refs.flatMap((ref) => stateAt(ref.input ?? 0)?.layers ?? []);
        } else {
          if (!op.diff?.lower || !op.diff.upper) {invalid('BuildKit diff requires lower and upper inputs');}
          const lower = stateAt(op.diff.lower.input ?? 0);
          const upper = stateAt(op.diff.upper.input ?? 0);
          if (!lower && upper) {return [upper];}
          const prefix = !!lower && !!upper && lower.layers.length <= upper.layers.length
            && lower.layers.every((layer, index) => layer === upper.layers[index]);
          layers = prefix ? upper!.layers.slice(lower!.layers.length)
            : lower ? [{ lower: lower.root, ...(upper ? { upper: upper.root } : {}) }] : [];
        }
        await mkdir(root);
        for (const layer of layers) {await applySnapshotLayer(layer, root, context.signal);}
        return [{ root, layers }];
      } else if (op.exec) {
        const results = await executeOp(context, op, inputs, root, directory);
        return results.map((result) => {
          const parent = result.input === -1 ? undefined : states[result.input];
          if (result.unchanged && parent) {return parent;}
          return { root: result.root, layers: [...(parent?.layers ?? []),
            { ...(parent ? { lower: parent.root } : {}), upper: result.root }] };
        });
      } else if (op.file) {
        const actions = op.file.actions ?? [];
        if (!actions.length || actions.length > 4096) {invalid('Invalid BuildKit file operation');}
        const intermediate: string[] = [];
        const origins: Array<Snapshot | undefined> = [];
        const results = new Map<number, Snapshot>();
        const inputRoot = (index: number): string | undefined => {
          if (index === -1) {return undefined;}
          if (!Number.isSafeInteger(index) || index < 0) {return invalid('Invalid BuildKit file input');}
          const selected = index < inputs.length ? inputs[index] : intermediate[index - inputs.length];
          if (!selected) {return invalid('BuildKit file input was not found');}
          return selected;
        };
        for (const action of actions) {
          context.signal.throwIfAborted();
          const input = action.input ?? 0;
          const origin = input < 0 ? undefined : input < states.length ? states[input] : origins[input - states.length];
          const destination = fresh();
          await cloneRoot(inputRoot(input), destination, context.signal);
          const owners = rootlessOwnership() ? await readOwnership(destination) : undefined;
          if (action.copy) {
            const source = inputRoot(action.secondaryInput ?? 0);
            if (!source) {invalid('BuildKit copy requires a source');}
            const owner = await resolveOwner(action.copy.owner, inputRoot);
            await copyAction(source, destination, { ...action.copy, ...(owner ? { owner } : {}) }, context.signal, owners);
          } else if (action.mkdir || action.mkfile) {
            const spec = (action.mkdir ?? action.mkfile)!;
            const target = await rootedPath(destination, spec.path ?? '', true);
            const mode = (spec.mode ?? 0) & 0o777;
            const owner = await resolveOwner(spec.owner, inputRoot);
            if (action.mkdir) {
              if (spec.makeParents) {
                const missing: string[] = [];
                let current = target;
                while (true) {
                  const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') {return undefined;} throw error;
                  });
                  if (info) {
                    if (!info.isDirectory()) {invalid('BuildKit directory path is not a directory');}
                    break;
                  }
                  if (current === destination) {invalid('BuildKit snapshot root was not found');}
                  missing.push(current);
                  current = dirname(current);
                }
                for (const path of missing.reverse()) {
                  await mkdir(path, { mode });
                  await chmod(path, mode);
                  await attributes(path, owner, spec.timestamp ?? 0, false, destination, owners);
                }
              } else {
                const created = await mkdir(target, { mode }).then(() => true, (error: NodeJS.ErrnoException) => {
                  if (error.code === 'EEXIST') {return false;} throw error;
                });
                if (created) {await attributes(target, owner, spec.timestamp ?? 0, false, destination, owners);}
              }
            } else {
              await writeFile(target, spec.data ?? Buffer.alloc(0), { mode });
              await attributes(target, owner, spec.timestamp ?? 0, false, destination, owners);
            }
          } else if (action.rm) {
            const path = action.rm.path ?? '';
            const paths = action.rm.allowWildcard && /[*?\[]/.test(path) ? await expandSources(destination, path) : [path];
            for (const match of paths) {
              const target = await rootedPath(destination, match, false);
              if (target === destination) {invalid('BuildKit cannot remove the root directory');}
              if (!action.rm.allowNotFound && !await lstat(target).catch(() => undefined)) {invalid('BuildKit removal path was not found');}
              await rm(target, { recursive: true, force: true });
              if (owners) {removeOwnership(owners, pathRelative(destination, target).split(sep).join('/'));}
            }
          } else if (action.symlink) {
            const target = await rootedPath(destination, action.symlink.newpath ?? '', false);
            await symlink(action.symlink.oldpath ?? '', target);
            await attributes(target, await resolveOwner(action.symlink.owner, inputRoot), action.symlink.timestamp ?? 0, true, destination, owners);
          } else {unsupported('Unsupported BuildKit file action');}
          if (owners) {await writeOwnership(destination, owners);}
          intermediate.push(destination);
          origins.push(origin);
          const output = action.output ?? 0;
          if (output !== -1) {
            if (!Number.isSafeInteger(output) || output < 0 || results.has(output)) {invalid('Invalid or duplicate BuildKit file output');}
            results.set(output, { root: destination, layers: [...(origin?.layers ?? []),
              { ...(origin ? { lower: origin.root } : {}), upper: destination }] });
          }
        }
        if (!results.size) {invalid('BuildKit file operation has no output');}
        return Array.from({ length: results.size }, (_, index) => results.get(index) ?? invalid('Missing BuildKit file output'));
      } else {unsupported('Unsupported BuildKit operation: ' + (op.op ?? 'unknown'));}
    })();
    roots.set(digest, operation);
    try {
      const outputs = await operation;
      if (context.nativeCache?.exportMode === 'max') {
        const nodes = nativeNodes.get(digest + '@0');
        if (nodes?.[0] && outputs[0]) {
          await saveNativeResult(nodes[0], outputs[0]);
          for (const node of nodes.slice(1)) {node.result = nodes[0].result!;}
        }
      }
      return select(outputs);
    } finally {active.delete(digest);}
  };
  try {
    const snapshot = await evaluate(terminal.inputs![0]!);
    if (context.nativeCache?.exportMode) {
      const edge = terminal.inputs![0]!;
      const nodes = nativeNodes.get((edge.digest ?? '') + '@' + (edge.index ?? 0));
      if (!nodes?.length) {unsupported('This build has no reusable BuildKit cache key');}
      await saveNativeResult(nodes[0]!, snapshot);
      context.nativeCache.onExport?.(nodes);
    }
    const platformFor = (edge: Input, seen = new Set<string>()): OciPlatform | undefined => {
      const digest = edge.digest ?? '';
      if (seen.has(digest)) {return undefined;}
      seen.add(digest);
      const op = ops.get(digest);
      if (op?.platform?.os && op.platform.architecture) {return op.platform;}
      for (const input of op?.inputs ?? []) {
        const platform = platformFor(input, seen);
        if (platform) {return platform;}
      }
      return undefined;
    };
    const emptyRoot = join(directory, 'empty-output');
    await mkdir(emptyRoot);
    const layers: BuildImageLayer[] = snapshot.layers.map((layer) => {
      if (layer.descriptor && layer.diffId) {
        return { createdBy: 'BuildKit image source', descriptor: layer.descriptor, diffId: layer.diffId,
          ...(layer.history ? { history: layer.history } : {}) };
      }
      if (layer.lower || layer.upper) {
        return { createdBy: 'BuildKit filesystem', lower: layer.lower ?? emptyRoot, rootfs: layer.upper ?? emptyRoot };
      }
      return { createdBy: 'BuildKit metadata', ...(layer.history ? { history: layer.history } : {}) };
    });
    const image = await saveLayeredBuildImage(context.images, { emptyRoot, layers,
      platform: platformFor(terminal.inputs![0]!) ?? platformDefault(), config: {}, tags: [], signal: context.signal });
    if (context.nativeCache?.exportMode) {
      const edge = terminal.inputs![0]!;
      const nodes = nativeNodes.get((edge.digest ?? '') + '@' + (edge.index ?? 0));
      for (const node of nodes ?? []) {
        node.inlineResult = image.manifest.layers.map((descriptor, index) => ({
          descriptor, diffId: image.config.rootfs!.diff_ids[index]!,
        }));
      }
    }
    return image;
  } finally {await rm(directory, { recursive: true, force: true });}
}

export async function httpSource(context: Pick<Context, 'sessions' | 'session' | 'signal'> & Partial<Context>, identifier: string, attrs: Record<string, string>, root: string): Promise<string> {
  const url = new URL(identifier);
  const sessionSource = url.host === 'buildkit-session';
  if (url.hostname === 'buildkit-session' && !sessionSource) {invalid('Invalid BuildKit session source');}
  const allowed = new Set(['http.checksum', 'http.filename', 'http.perm', 'http.uid', 'http.gid', 'http.authheadersecret']);
  if (Object.keys(attrs).some((key) => !allowed.has(key) && !key.startsWith('http.header.'))) {
    unsupported('BuildKit HTTP source attributes are not supported');
  }
  const checksum = attrs['http.checksum'];
  const checksumParts = checksum ? /^(sha256|sha384|sha512):([a-f0-9]+)$/.exec(checksum) : undefined;
  const checksumLengths: Record<string, number> = { sha256: 64, sha384: 96, sha512: 128 };
  if (checksum && (!checksumParts || checksumParts[2]!.length !== checksumLengths[checksumParts[1]!])) {
    invalid('Invalid BuildKit HTTP checksum');
  }
  const number = (value: string | undefined, fallback: number): number => {
    if (value === undefined) {return fallback;}
    if (!/^(?:0[0-7]*|[1-9][0-9]*|0x[0-9a-f]+)$/i.test(value)) {return invalid('Invalid BuildKit HTTP file attributes');}
    const parsed = Number(/^0[0-7]+$/.test(value) ? '0o' + value.slice(1) : value);
    if (!Number.isSafeInteger(parsed) || parsed > 0xffffffff) {return invalid('Invalid BuildKit HTTP file attributes');}
    return parsed;
  };
  const mode = number(attrs['http.perm'], 0o600) || 0o600;
  if (mode > 0o7777) {invalid('Invalid BuildKit HTTP file mode');}
  const uid = number(attrs['http.uid'], 0);
  const gid = number(attrs['http.gid'], 0);
  const headers = new Headers();
  for (const [name, value] of Object.entries(attrs)) {
    if (/^http\.header\.(accept|user-agent)$/i.test(name)) {headers.set(name.slice('http.header.'.length), value);}
  }
  const explicit = attrs['http.authheadersecret'];
  for (const [id, token] of sessionSource ? [] : explicit ? [[explicit, false] as const]
    : [['HTTP_AUTH_HEADER_' + url.hostname, false] as const, ['HTTP_AUTH_TOKEN_' + url.hostname, true] as const]) {
    const secret = await context.sessions.getSecret(context.session, id);
    if (!secret) {
      if (explicit) {invalid('Required BuildKit HTTP auth secret is unavailable: ' + id);}
      continue;
    }
    try {headers.set('Authorization', (token ? 'Bearer ' : '') + secret.toString('utf8'));} finally {secret.fill(0);}
  }
  const response = sessionSource ? undefined : await fetch(url, { headers, signal: context.signal });
  if (response && (!response.ok || !response.body)) {
    await response.body?.cancel();
    throw new Error('BuildKit HTTP source returned status ' + response.status);
  }
  const disposition = response?.headers.get('content-disposition') ?? '';
  const headerName = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition);
  const candidate = attrs['http.filename'] || headerName?.[1] || headerName?.[2]?.trim()
    || posix.basename(decodeURIComponent(url.pathname));
  const name = posix.basename(candidate.trim());
  const filename = !name || name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name) ? 'download' : name;
  await mkdir(root);
  const path = join(root, filename);
  const algorithm = checksumParts?.[1] ?? 'sha256';
  const digest = createHash(algorithm);
  const chunks = async function* (): AsyncGenerator<Buffer> {
    const source = sessionSource ? context.sessions.receiveUpload(context.session, url, context.signal) : Readable.from(response!.body!);
    for await (const chunk of source) {
      const bytes = Buffer.from(chunk as Uint8Array);
      digest.update(bytes);
      yield bytes;
    }
  };
  await pipeline(Readable.from(chunks()), createWriteStream(path, { flags: 'wx', mode }), { signal: context.signal });
  if (checksum && algorithm + ':' + digest.digest('hex') !== checksum) {invalid('BuildKit HTTP source checksum mismatch');}
  await chmod(path, mode);
  if (uid || gid) {await chown(path, uid, gid);}
  const modified = Date.parse(response?.headers.get('last-modified') ?? '');
  const time = Number.isFinite(modified) ? modified / 1000 : 0;
  await utimes(path, time, time);
  return path;
}

async function executeOp(context: Context, op: Op, inputs: string[], destination: string, directory: string): Promise<Array<{ root: string; input: number; unchanged?: boolean }>> {
  const exec = op.exec!;
  const meta = exec.meta;
  if (!meta?.args?.length) {invalid('BuildKit execution requires arguments');}
  if (exec.security || exec.cdiDevices?.length) {
    unsupported('BuildKit execution options are not supported');
  }
  if (exec.network !== undefined && exec.network !== 0 && exec.network !== 1 && exec.network !== 2) {
    unsupported('BuildKit network mode is not supported');
  }
  const platform = op.platform?.os && op.platform.architecture ? op.platform : platformDefault();
  if (platform.os !== 'linux') {unsupported('BuildKit execution requires a Linux platform');}
  const mounts = exec.mounts ?? [];
  const root = mounts.find((mount) => mount.dest === '/');
  if (!root || root.mountType || root.selector) {
    invalid('BuildKit execution requires a bind root');
  }
  const inputRoot = (index = 0): string | undefined => {
    if (index === -1) {return undefined;}
    if (!Number.isSafeInteger(index) || index < 0 || !inputs[index]) {return invalid('BuildKit mount input was not found');}
    return inputs[index];
  };
  const base = inputRoot(root.input);
  const scratch = join(directory, 'exec-' + randomUUID());
  await cloneRoot(base, scratch, context.signal);
  const outputs = new Map<number, { root: string; input: number; unchanged?: boolean }>();
  const addOutput = (mount: Mount, path: string, input: number, unchanged = false): void => {
    const index = mount.output ?? 0;
    if (index === -1) {return;}
    if (!Number.isSafeInteger(index) || index < 0 || outputs.has(index)) {invalid('Invalid or duplicate BuildKit mount output');}
    outputs.set(index, { root: path, input, ...(unchanged ? { unchanged } : {}) });
  };
  addOutput(root, destination, root.input ?? 0);
  const env = [...(meta.env ?? [])];
  for (const [name, value] of Object.entries(meta.proxyEnv ?? {})) {
    if (value) {
      const key = name.replace(/([A-Z])/g, '_$1').toUpperCase();
      env.push(key + '=' + value, key.toLowerCase() + '=' + value);
    }
  }
  const hostMounts: Array<Record<string, unknown>> = [];
  const tmpfs: Record<string, string> = {};
  const cleanups: Array<() => void | Promise<void>> = [];
  const lockedCaches = new Set<string>();
  let emulator: Awaited<ReturnType<typeof prepareBuildEmulator>>;
  const secret = async (id: string, optional?: boolean): Promise<Buffer | undefined> => {
    if (!id) {return invalid('BuildKit secret requires an ID');}
    const value = await context.sessions.getSecret(context.session, id);
    if (!value && !optional) {invalid('Required BuildKit secret is unavailable: ' + id);}
    return value;
  };
  try {
    emulator = await prepareBuildEmulator(platform);
    if (emulator) {
      cleanups.push(emulator.cleanup);
      hostMounts.push({ Type: 'bind', Source: emulator.source, Target: buildEmulatorTarget, ReadOnly: true });
    }
    for (const item of exec.secretEnv ?? []) {
      if (!item.name) {invalid('BuildKit secret environment requires a name');}
      const value = await secret(item.id ?? '', item.optional);
      if (value) {
        try {env.push(item.name + '=' + value.toString('utf8'));} finally {value.fill(0);}
      }
    }
    const destinations = new Set<string>(['/']);
    for (const mount of mounts) {
      if (mount === root) {continue;}
      if (!mount.dest?.startsWith('/') || destinations.has(mount.dest)) {invalid('Invalid BuildKit mount destination');}
      destinations.add(mount.dest);
      if (mount.mountType === 1) {
        const options = mount.secretOpt;
        if (!options) {invalid('BuildKit secret mount has no options');}
        const value = await secret(options.id ?? '', options.optional);
        if (!value) {continue;}
        const path = join(directory, 'secret-' + randomUUID());
        cleanups.push(() => rm(path, { force: true }));
        const mode = options.mode ?? 0;
        try {await writeFile(path, value, { mode });} finally {value.fill(0);}
        await chmod(path, mode);
        if ((process.getuid?.() ?? 0) === 0) {await chown(path, options.uid ?? 0, options.gid ?? 0);}
        else if (options.uid || options.gid) {unsupported('BuildKit secret ownership requires a rootful daemon');}
        hostMounts.push({ Type: 'bind', Source: path, Target: mount.dest, ReadOnly: true });
      } else if (mount.mountType === 2) {
        const options = mount.sshOpt;
        if (!options?.id) {invalid('BuildKit SSH mount requires an ID');}
        const directory = await mkdtemp(join(tmpdir(), 'dts-ssh-'));
        cleanups.push(() => rm(directory, { recursive: true, force: true }));
        const path = join(directory, 'agent.sock');
        const close = await context.sessions.listenSshAgent(context.session, options.id, path, {
          uid: options.uid ?? 0, gid: options.gid ?? 0, mode: options.mode ?? 0,
        });
        if (!close) {
          if (!options.optional) {invalid('Required BuildKit SSH agent is unavailable: ' + options.id);}
          continue;
        }
        cleanups.push(close);
        hostMounts.push({ Type: 'bind', Source: path, Target: mount.dest, ReadOnly: true });
      } else if (mount.mountType === 3) {
        const options = mount.cacheOpt;
        if (!options || (options.sharing ?? 0) < 0 || (options.sharing ?? 0) > 2) {invalid('Invalid BuildKit cache mount');}
        const id = options.id || mount.dest;
        const seedInput = mount.input ?? 0;
        const seedRoot = inputRoot(seedInput);
        if (seedRoot) {addOutput(mount, seedRoot, seedInput, true);}
        const cacheRoot = join(context.images.dataRoot, 'build-cache-v2', 'run-mounts');
        await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
        const cachePath = (slot: number): string => join(cacheRoot, createHash('sha256')
          .update(slot ? id + '\0private\0' + slot : id).digest('hex'));
        let slot = 0;
        if (options.sharing === 1) {while (isRunCacheMountActive(cachePath(slot))) {slot++;}}
        const path = cachePath(slot);
        if (options.sharing === 2 && !lockedCaches.has(path)) {
          cleanups.push(await acquireRunCacheMountLock(path, context.signal));
          lockedCaches.add(path);
        }
        cleanups.push(activateRunCacheMount(path));
        const unlock = await acquireRunCacheMountLock('init:' + path, context.signal);
        try {
          const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') {return undefined;} throw error;
          });
          if (existing && !existing.isDirectory()) {invalid('Invalid BuildKit cache storage');}
          if (!existing) {
            await mkdir(path, { mode: 0o755 });
            try {
              const seed = inputRoot(mount.input ?? -1);
              if (seed) {
                const source = mount.selector ? await rootedPath(seed, mount.selector, true) : seed;
                await copyArchiveEntry(source + '/.', path, context.signal);
              }
            } catch (error) {await rm(path, { recursive: true, force: true }); throw error;}
          }
        } finally {unlock();}
        hostMounts.push({ Type: 'bind', Source: path, Target: mount.dest, ReadOnly: false });
      } else if (mount.mountType === 4) {
        const size = mount.tmpfsOpt?.size ?? 0;
        // Builds can run files from a tmpfs mount, unlike containers, which default to noexec.
        tmpfs[mount.dest] = size ? 'exec,size=' + size : 'exec';
      } else if (!mount.mountType) {
        const input = mount.input ?? 0;
        const source = inputRoot(input);
        let mountRoot: string;
        if (mount.readonly && source) {
          mountRoot = source;
          addOutput(mount, source, input, true);
        } else {
          mountRoot = join(directory, 'mount-' + randomUUID());
          await cloneRoot(source, mountRoot, context.signal);
          addOutput(mount, mountRoot, input);
        }
        const path = mount.selector ? await rootedPath(mountRoot, mount.selector, true) : mountRoot;
        if (!await lstat(path).catch(() => undefined)) {invalid('BuildKit mount selector was not found');}
        hostMounts.push({ Type: 'bind', Source: path, Target: mount.dest, ReadOnly: !!mount.readonly });
      } else {unsupported('BuildKit mount type is not supported');}
    }
    const orderedOutputs = Array.from({ length: outputs.size }, (_, index) => outputs.get(index) ?? invalid('Missing BuildKit mount output'));
    const image = await saveFilesystemImage(context.images, { rootfsPath: scratch, platform, config: {}, tags: [],
      history: [], createdBy: 'BuildKit execution input ' + randomUUID(), signal: context.signal });
    let containerId: string | undefined;
    const cancel = (): void => {if (containerId) {void context.containers.kill(containerId).catch(() => undefined);}};
    try {
      context.signal.throwIfAborted();
      const created = await context.containers.create({ Image: image.id,
        Entrypoint: emulator ? [buildEmulatorTarget, ...meta.args] : meta.args, Cmd: [], Env: env,
        WorkingDir: meta.cwd || '/', User: meta.user || '', ...(meta.hostname ? { Hostname: meta.hostname } : {}),
        HostConfig: { NetworkMode: exec.network === 2 ? 'none' : exec.network === 1 ? 'host' : 'bridge', Mounts: hostMounts, Tmpfs: tmpfs,
          ...(root.readonly ? { ReadonlyRootfs: true } : {}),
          ...(meta.extraHosts?.length ? { ExtraHosts: meta.extraHosts.map((host) => (host.host ?? '') + ':' + (host.ip ?? '')) } : {}),
          ...(meta.ulimit?.length ? { Ulimits: meta.ulimit.map((limit) => ({ Name: limit.name ?? '', Soft: limit.soft ?? 0, Hard: limit.hard ?? 0 })) } : {}),
          ...(meta.cgroupParent ? { CgroupParent: meta.cgroupParent } : {}) } }, 'llb-' + randomUUID());
      containerId = created.Id;
      context.signal.addEventListener('abort', cancel, { once: true });
      context.signal.throwIfAborted();
      await context.containers.start(containerId);
      const result = await context.containers.wait(containerId, 'not-running', context.signal);
      if (!(meta.validExitCodes?.length ? meta.validExitCodes : [0]).includes(result.StatusCode)) {
        throw new BuildCommandError(result.StatusCode, 'BuildKit execution failed with exit code ' + result.StatusCode);
      }
      const record = await context.containers.containers.get(containerId);
      if ((root.output ?? 0) !== -1) {
        await cloneRoot(record.rootfsPath, destination, context.signal);
        const temporaryPaths = ['/proc', '/dev', '/sys', '/etc/hostname', '/etc/hosts', '/etc/resolv.conf',
          ...mounts.filter((mount) => mount !== root).map((mount) => mount.dest!)];
        for (const path of temporaryPaths) {await restorePath(scratch, destination, path, context.signal);}
      }
    } finally {
      context.signal.removeEventListener('abort', cancel);
      try {if (containerId) {await context.containers.remove(containerId, true, true);}}
      finally {await context.images.remove(image.id, true).catch(() => undefined);}
    }
    return orderedOutputs;
  } finally {
    for (const cleanup of cleanups.reverse()) {await Promise.resolve().then(cleanup).catch(() => undefined);}
  }
}

async function restorePath(sourceRoot: string, targetRoot: string, path: string, signal: AbortSignal): Promise<void> {
  const source = await rootedPath(sourceRoot, path, false);
  const target = await rootedPath(targetRoot, path, false);
  if (target === targetRoot) {invalid('BuildKit cannot restore the root as a mount');}
  await rm(target, { recursive: true, force: true });
  const original = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {return undefined;} throw error;
  });
  if (original) {
    await mkdir(dirname(target), { recursive: true });
    await copyArchiveEntry(source, target, signal);
  } else {
    let parent = dirname(target);
    while (parent !== targetRoot) {
      const relative = parent.slice(targetRoot.length);
      const previous = await rootedPath(sourceRoot, relative, false);
      if (await lstat(previous).catch(() => undefined)) {break;}
      try {await rmdir(parent);} catch {break;}
      parent = dirname(parent);
    }
  }
}

async function cloneRoot(source: string | undefined, destination: string, signal: AbortSignal): Promise<void> {
  await mkdir(destination);
  if (!source) {return;}
  await copyArchiveEntry(source + '/.', destination, signal);
  await copyOwnership(source, destination);
}

async function rootedPath(root: string, path: string, followFinal: boolean): Promise<string> {
  if (!path || path.includes('\0')) {invalid('Invalid BuildKit filesystem path');}
  const pending = path.split('/').filter(Boolean);
  const parts: string[] = [];
  let links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === '.') {continue;}
    if (part === '..') {
      if (!parts.length) {invalid('BuildKit path escapes the root');}
      parts.pop();
      continue;
    }
    parts.push(part);
    const target = join(root, ...parts);
    if (!pending.length && !followFinal) {continue;}
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {return undefined;} throw error;
    });
    if (info?.isSymbolicLink()) {
      if (++links > 40) {invalid('Too many BuildKit symbolic links');}
      const link = await readlink(target);
      parts.pop();
      if (link.startsWith('/')) {parts.length = 0;}
      pending.unshift(...link.split('/').filter(Boolean));
    } else if (info && pending.length && !info.isDirectory()) {invalid('BuildKit path traverses a non-directory');}
  }
  return join(root, ...parts);
}

async function resolveOwner(owner: Owner | undefined, inputRoot: (index: number) => string | undefined): Promise<Owner | undefined> {
  if (!owner) {return undefined;}
  let uid = 0;
  let gid = 0;
  const lookup = async (user: User, group: boolean): Promise<number[] | undefined> => {
    if (!user.byName) {return undefined;}
    const root = inputRoot(user.byName.input ?? 0);
    if (!root) {return invalid('BuildKit named ownership requires an input');}
    const path = await rootedPath(root, group ? '/etc/group' : '/etc/passwd', true);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {return undefined;} throw error;
    });
    if (!info) {return undefined;}
    if (!info.isFile() || info.size > 10 * 1024 * 1024) {return invalid('Invalid BuildKit ownership file');}
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      const fields = line.split(':');
      if (fields[0] !== (user.byName.name ?? '')) {continue;}
      const ids = (group ? [fields[2]] : [fields[2], fields[3]]).map((value) => /^\d+$/.test(value ?? '') ? Number(value) : NaN);
      if (ids.some((id) => !Number.isSafeInteger(id) || id > 0xffffffff)) {return invalid('Invalid BuildKit ownership ID');}
      return ids;
    }
    return undefined;
  };
  if (owner.user?.byID !== undefined) {uid = gid = owner.user.byID;}
  else if (owner.user?.byName) {
    const ids = await lookup(owner.user, false);
    if (ids) {[uid, gid] = ids as [number, number];}
  }
  if (owner.group?.byID !== undefined) {gid = owner.group.byID;}
  else if (owner.group?.byName) {gid = (await lookup(owner.group, true))?.[0] ?? 0;}
  return { user: { byID: uid }, group: { byID: gid } };
}

async function attributes(path: string, owner?: Owner, timestamp?: number, link = false, root?: string, owners?: Ownership): Promise<void> {
  if (root && owners) {
    const name = pathRelative(root, path).split(sep).join('/');
    const previous = owners.get(name);
    const uid = owner?.user?.byID ?? previous?.uid ?? 0;
    const gid = owner?.group?.byID ?? previous?.gid ?? 0;
    setOwnership(owners, name, { uid, gid }, (await lstat(path)).isDirectory());
  } else if (owner?.user || owner?.group) {
    const info = await lstat(path);
    const uid = owner.user?.byID ?? info.uid;
    const gid = owner.group?.byID ?? info.gid;
    if (uid !== info.uid || gid !== info.gid) {
      if (link) {await lchown(path, uid, gid);} else {await chown(path, uid, gid);}
    }
  }
  if (timestamp !== undefined && timestamp !== -1) {
    const time = timestamp / 1e9;
    if (link) {await lutimes(path, time, time);} else {await utimes(path, time, time);}
  }
}

async function copyAction(sourceRoot: string, targetRoot: string, spec: Copy, signal: AbortSignal, owners?: Ownership): Promise<void> {
  const sourceOwners = owners ? await readOwnership(sourceRoot) : undefined;
  for (const path of spec.requiredPaths ?? []) {
    const required = await rootedPath(sourceRoot, path, !!spec.followSymlink);
    if (!await lstat(required).catch(() => undefined)) {invalid('Required BuildKit copy path was not found: ' + path);}
  }
  const includes = copyPatterns(spec.includePatterns ?? []);
  const excludes = copyPatterns(spec.excludePatterns ?? []);
  const hardlinks = new Map<string, string>();
  const paths = spec.allowWildcard ? await expandSources(sourceRoot, spec.src ?? '') : [spec.src ?? ''];
  if (!paths.length && !spec.allowEmptyWildcard) {invalid('BuildKit copy source was not found');}
  const copy = async (from: string, to: string, relative = ''): Promise<boolean> => {
    const selected = !relative || ((!includes.length || matchesCopyPatterns(includes, relative)) && !matchesCopyPatterns(excludes, relative));
    const sourceInfo = await lstat(from);
    const targetPath = to.slice(targetRoot.length).replace(/^\/+/, '');
    to = await rootedPath(targetRoot, '/' + targetPath, sourceInfo.isDirectory());
    const previous = await lstat(to).catch(() => undefined);
    if (selected && previous && previous.isDirectory() !== sourceInfo.isDirectory()) {
      if (!spec.alwaysReplaceExistingDestPaths) {invalid('BuildKit copy destination has a different type');}
      if (to === targetRoot) {invalid('BuildKit cannot replace the root directory');}
      await rm(to, { recursive: true, force: true });
    }
    let mode: number;
    try {mode = applyCopyMode(spec.modeStr || (spec.mode ?? 0), sourceInfo.mode, sourceInfo.isDirectory());}
    catch {return invalid('Invalid BuildKit copy mode');}
    if (sourceInfo.isDirectory()) {
      if (selected) {await mkdir(to, { recursive: true, mode });}
      let copied = selected;
      for (const name of await readdir(from)) {
        if (await copy(join(from, name), join(to, name), relative ? relative + '/' + name : name)) {copied = true;}
      }
      if (!copied) {return false;}
      if (!selected && previous) {return true;}
    } else {
      if (!selected) {return false;}
      await mkdir(dirname(to), { recursive: true });
      if (previous) {await rm(to, { recursive: true, force: true });}
      if (sourceInfo.isSymbolicLink()) {await symlink(await readlink(from), to);}
      else if (sourceInfo.isFile()) {
        const key = sourceInfo.nlink > 1 ? sourceInfo.dev + ':' + sourceInfo.ino : undefined;
        const previousLink = key ? hardlinks.get(key) : undefined;
        if (previousLink) {await link(previousLink, to);}
        else {
          await copyFile(from, to);
          if (key) {hardlinks.set(key, to);}
        }
      }
      else {unsupported('BuildKit copy of special files is not supported');}
    }
    const logical = sourceOwners?.get(pathRelative(sourceRoot, from).split(sep).join('/'));
    const uid = logical?.uid ?? (owners && sourceInfo.uid === process.getuid?.() ? 0 : sourceInfo.uid);
    const gid = logical?.gid ?? (owners && sourceInfo.gid === process.getgid?.() ? 0 : sourceInfo.gid);
    const owner = spec.owner ?? { user: { byID: uid }, group: { byID: gid } };
    await attributes(to, owner, spec.timestamp === -1
      ? Math.round(sourceInfo.mtimeMs * 1e6) : spec.timestamp ?? 0, sourceInfo.isSymbolicLink(), targetRoot, owners);
    if (!sourceInfo.isSymbolicLink()) {await chmod(to, mode);}
    return true;
  };
  for (const path of paths) {
    const source = await rootedPath(sourceRoot, path, !!spec.followSymlink);
    const info = await lstat(source);
    if (spec.attemptUnpackDockerCompatibility && info.isFile()
      && await unpackCopyArchive(source, targetRoot, spec, signal, owners)) {continue;}
    let target = await rootedPath(targetRoot, spec.dest ?? '', true);
    const existing = await lstat(target).catch(() => undefined);
    if ((!info.isDirectory() && (existing?.isDirectory() || spec.dest?.endsWith('/')))
      || (info.isDirectory() && !spec.dirCopyContents && existing?.isDirectory())) {
      target = await rootedPath(targetRoot, (spec.dest ?? '').replace(/\/$/, '') + '/' + posix.basename(path), false);
    }
    if (spec.createDestPath) {await mkdir(dirname(target), { recursive: true });}
    await copy(source, target);
  }
}

async function unpackCopyArchive(source: string, targetRoot: string, spec: Copy, signal: AbortSignal, owners?: Ownership): Promise<boolean> {
  const tar = async (args: string[], countEntries: boolean): Promise<{ code: number | null; entries: boolean; error: string }> => {
    const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let entries = false;
    let error = '';
    child.stdout.on('data', () => {entries = true;});
    child.stderr.on('data', (chunk: Buffer) => {if (error.length < 8192) {error += chunk.toString();}});
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { code, entries: countEntries && entries, error };
  };
  const listing = await tar(['--list', '--file=' + source], true);
  if (listing.code !== 0 || !listing.entries) {return false;}
  const temporary = await mkdtemp(join(dirname(targetRoot), 'archive-'));
  try {
    await chmod(temporary, 0o755);
    const extracted = await tar(['--extract', '--file=' + source, '--directory=' + temporary,
      '--numeric-owner', '--same-permissions', '--delay-directory-restore', '--warning=no-unknown-keyword'], false);
    if (extracted.code !== 0) {invalid('Could not unpack BuildKit archive: ' + extracted.error.trim());}
    if (owners) {
      const archiveOwners: Ownership = new Map();
      await applyArchiveOwnership(source, archiveOwners, '');
      await writeOwnership(temporary, archiveOwners);
    }
    const target = await rootedPath(targetRoot, spec.dest ?? '', true);
    await mkdir(target, { recursive: true, mode: 0o755 });
    await copyAction(temporary, targetRoot, { src: '/', dest: spec.dest ?? '/', mode: -1, dirCopyContents: true,
      createDestPath: true, ...(spec.owner ? { owner: spec.owner } : {}),
      ...(spec.timestamp !== undefined ? { timestamp: spec.timestamp } : {}) }, signal, owners);
    return true;
  } finally {await rm(temporary, { recursive: true, force: true }); await removeOwnershipFile(temporary);}
}

function copyPatterns(patterns: readonly string[]): Array<{ negative: boolean; expression: RegExp }> {
  return patterns.map((pattern) => {
    const negative = pattern.startsWith('!');
    const path = posix.normalize((negative ? pattern.slice(1) : pattern).replace(/^\/+|\/+$/g, ''));
    if (!path || path === '.' || path === '..' || path.startsWith('../')) {return invalid('Invalid BuildKit copy pattern');}
    return { negative, expression: globRegex(path) };
  });
}

function matchesCopyPatterns(patterns: ReturnType<typeof copyPatterns>, path: string): boolean {
  const parts = path.split('/');
  let matched = false;
  for (const pattern of patterns) {
    if (parts.some((_, index) => pattern.expression.test(parts.slice(0, index + 1).join('/')))) {
      matched = !pattern.negative;
    }
  }
  return matched;
}

async function expandSources(root: string, path: string): Promise<string[]> {
  if (!path || path.includes('\0') || path.split('/').includes('..')) {return invalid('Invalid BuildKit copy source');}
  if (!/[*?\[]/.test(path)) {return [path];}
  const parts = path.split('/').filter((part) => part && part !== '.');
  let candidates = ['/'];
  for (const part of parts) {
    const matcher = globRegex(part.replace(/\*\*/g, '*'));
    const next: string[] = [];
    for (const candidate of candidates) {
      const directory = await rootedPath(root, candidate, true);
      const info = await lstat(directory).catch(() => undefined);
      if (!info?.isDirectory()) {continue;}
      for (const entry of (await readdir(directory)).sort()) {
        if (matcher.test(entry)) {next.push(posix.join(candidate, entry));}
      }
    }
    candidates = next;
  }
  return candidates;
}
