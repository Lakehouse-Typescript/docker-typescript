import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, chmod, chown, copyFile, lchown, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, statfs, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { PassThrough, Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { ContainerEngine } from '../containers/engine.js';
import { type EngineConfig } from '../daemon/config.js';
import { BuildCommandError, ImageEngineError } from './errors.js';
import { normalizeOciPlatform } from './platform.js';
import { parseHealthcheckInstruction } from './healthcheck.js';
import { dockerfileLintError, dockerfileWarnings, lintDockerfile, type DockerfileWarning } from './dockerfile-lint.js';
import { exposedPortKeys } from './ports.js';
import { pullImage } from './pull.js';
import { decodeRegistryAuthHeader } from './registry-auth.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { saveFilesystemImage, saveLayeredBuildImage, type BuildImageLayer } from './create.js';
import { saveFilesystemDiff } from './layer-diff.js';
import { applyArchiveOwnership, applyLayerOwnership, copyOwnership, ownedTar, readOwnership, removeOwnershipFile,
  rootlessOwnership, setOwnership, writeOwnership, type Ownership } from './root-ownership.js';
import { withTarRootOwnership } from './tar-ownership.js';
import { ImageStore } from './store.js';
import { prepareContainerRootfs, removeImageRootfsCacheIfUnused } from '../containers/rootfs.js';
import { type OciImageConfiguration, type OciPlatform, type RegistryAuth, type StoredImage } from './types.js';
import { buildkitOperationCacheMap } from '../daemon/buildkit-cache-keys.js';
import { buildkitImageSourceNodes, buildkitOperationNode, type NativeCacheBlob, type NativeCacheNode } from '../daemon/buildkit-native-cache.js';
import { applyImageLayerContents, unpackImageLayer } from '../containers/rootfs.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative } from '../containers/rootfs-path.js';
import { applyCopyMode, parseCopyMode, type CopyMode } from './copy-mode.js';
import { buildEmulatorTarget, nativeBuildArchitecture, prepareBuildEmulator } from '../containers/build-platform.js';

const MAX_CONTEXT_INDEX_BYTES = 128 * 1024 * 1024;

export type BuildProgress = (event: Readonly<{ stream?: string; aux?: Readonly<{ ID: string }>; error?: string; errorDetail?: Readonly<{ message: string }> }>) => void | Promise<void>;

export type BuildImageOptions = Readonly<{
  dockerfile: string;
  dockerfileContent?: string;
  dockerignoreContent?: string;
  tags: readonly string[];
  quiet: boolean;
  buildArgs: Readonly<Record<string, string>>;
  labels: Readonly<Record<string, string>>;
  target?: string;
  platform?: string;
  networkMode?: string;
  runHostConfig?: Readonly<Record<string, unknown>>;
  buildSession?: Readonly<{
    getSecret: (id: string) => Promise<Buffer | undefined>;
    listenSshAgent: (
      id: string,
      socketPath: string,
      options: Readonly<{ uid: number; gid: number; mode: number }>,
    ) => Promise<(() => Promise<void>) | undefined>;
  }>;
  pull: boolean;
  noCache?: boolean;
  pruneStages?: boolean;
  cacheFrom?: readonly string[];
  remoteCache?: (key: string) => Promise<StoredImage | undefined>;
  remoteInstructionCache?: (key: string) => Promise<void>;
  onInstructionCache?: (key: string) => void;
  nativeCache?: { import?: (node: NativeCacheNode) => Promise<readonly NativeCacheBlob[] | undefined>;
    exportMode?: 'min' | 'max'; onExport?: (nodes: readonly NativeCacheNode[]) => void };
  exportBuildCache?: boolean;
  namedContexts?: Readonly<Record<string, () => Promise<Readonly<{ root: string; image?: StoredImage }>>>>;
  removeIntermediateContainers?: boolean;
  forceRemoveIntermediateContainers?: boolean;
  auth?: Readonly<Record<string, unknown>>;
  registryAuth?: (image: string) => Promise<RegistryAuth | undefined>;
  resolveSourceImage?: (reference: string, platform?: string) => Promise<{ reference: string; pull?: boolean; checksum?: string }> | { reference: string; pull?: boolean; checksum?: string };
  fetchRemoteSource?: (source: string, checksum: string | undefined, directory: string) => Promise<string>;
  authorizeBuildContext?: () => Promise<void> | void;
  onSourceImage?: (reference: string, image: StoredImage) => void;
  signal?: AbortSignal;
  onProgress: BuildProgress;
}>;

export type RemoteBuildContext = Readonly<{
  source: Readable;
  finished: Promise<void>;
  dockerfile?: string;
  cleanup: () => Promise<void>;
}>;

type DockerfileHeredoc = Readonly<{ marker: string; delimiter: string; content: string; stripTabs: boolean; expand: boolean }>;
type DockerInstruction = Readonly<{ name: string; value: string; line: number; heredocs?: readonly DockerfileHeredoc[] }>;
type RunMount = Readonly<{
  type: 'bind' | 'cache' | 'tmpfs' | 'secret' | 'ssh';
  target: string;
  source?: string;
  from?: string;
  readOnly: boolean;
  id?: string;
  sharing?: 'shared' | 'private' | 'locked';
  size?: number;
  mode?: number;
  uid?: number;
  gid?: number;
  required?: boolean;
  env?: string;
}>;
type ParsedRunOptions = Readonly<{ command: string; networkMode?: string; mounts: readonly RunMount[] }>;
type BuildStage = {
  index: number;
  name: string;
  buildId: string;
  rootfs: string;
  parentId?: string;
  cacheKey?: string;
  snapshotDigest?: string;
  cacheRecordKey?: string;
  cacheable?: boolean;
  config: Record<string, unknown>;
  platform: OciPlatform;
  shell: readonly string[];
  environment: Map<string, string>;
  buildArgs: Map<string, string>;
  history: string[];
  layerBase?: StoredImage;
  layerDirectory?: string;
  retainLayer?: (digest: string) => void;
  layerSteps?: BuildImageLayer[];
  nativeNodes?: NativeCacheNode[];
  nativeEnvironment?: Map<string, string>;
};

function matchesBuildStage(stage: Pick<BuildStage, 'name' | 'index'>, reference: string | undefined): boolean {
  return reference !== undefined && ((!!stage.name && stage.name === reference.toLowerCase()) || String(stage.index) === reference);
}
type BuildIgnorePattern = Readonly<{ pattern: string; excluded: boolean; regex: RegExp }>;
type BuildContext = Readonly<{ root: string; archive: string; ignored: readonly BuildIgnorePattern[]; fingerprint: string; cleanup: () => Promise<void> }>;
type ParsedFrom = Readonly<{ image: string; name?: string; platform?: string }>;
type BuildCacheMetadata = Readonly<{
  version: 1;
  key: string;
  imageId: string;
}>;
export type BuildInstructionCacheMetadata = Readonly<{
  version: 1;
  key: string;
  snapshotDigest: string;
  snapshotSize: number;
  config: Record<string, unknown>;
  platform: OciPlatform;
  shell: readonly string[];
  history: readonly string[];
  parentKey?: string;
  description: string;
  createdAt: string;
  lastUsedAt: string;
  usageCount: number;
}>;
export type BuildCachePruneOptions = Readonly<{
  all?: boolean;
  reservedSpace?: number;
  maxUsedSpace?: number;
  minFreeSpace?: number;
  until?: readonly number[];
  filters?: Readonly<Record<string, readonly string[]>>;
  onDeleted?: (record: DeletedBuildCacheRecord) => void;
}>;
export type DeletedBuildCacheRecord = Readonly<{
  id: string; type: string; description: string; parents: readonly string[]; shared: boolean;
  size: number; createdAt: number; lastUsedAt: number;
}>;
type BuildCachePruneRecord = {
  key: string;
  recordPath: string;
  recordSize: number;
  type: string;
  description: string;
  createdAt: number;
  lastUsedAt: number;
  parents: readonly string[];
  snapshotDigest?: string;
  snapshotSize: number;
  shared: boolean;
  inUse: boolean;
};
type BuildIntermediateContainer = Readonly<{ containerId: string; imageId: string; sensitive?: boolean }>;
export const BUILD_CACHE_ANNOTATION = 'io.docker-typescript.build-cache.v1';
const buildCacheLocks = new Map<string, Promise<void>>();
const lockedRunCacheMounts = new Map<string, Promise<void>>();
const privateRunCacheMounts = new Map<string, Set<string>>();
const activeRunCacheMounts = new Map<string, number>();

export async function buildImage(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  source: NodeJS.ReadableStream,
  options: BuildImageOptions,
): Promise<StoredImage> {
  return images.withBlobLease((retain) => buildImageWithStages(images, containers, engineConfig, source, options, new Map(), retain));
}

async function buildImageWithStages(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  source: NodeJS.ReadableStream,
  options: BuildImageOptions,
  extraDependencies: ReadonlyMap<number, readonly string[]>,
  retain: (digest: string) => void,
): Promise<StoredImage> {
  const context = await readBuildContext(images, source, options.dockerfile, options.signal,
    options.dockerfileContent !== undefined, options.dockerignoreContent);
  const buildId = randomUUID();
  const temporaryImages = new Set<string>();
  const intermediateContainers: BuildIntermediateContainer[] = [];
  const stageRoots: string[] = [];
  let buildSucceeded = false;
  try {
    const dockerfilePath = contextPath(context.root, options.dockerfile);
    const instructions = parseDockerfile(options.dockerfileContent ?? await readFile(dockerfilePath, 'utf8'));
    const firstFrom = instructions.findIndex((instruction) => instruction.name === 'FROM');
    if (firstFrom < 0 || instructions.slice(0, firstFrom).some((instruction) => instruction.name !== 'ARG')) {
      throw new ImageEngineError(400, 'Dockerfile must contain a FROM instruction');
    }
    const buildPlatform = parseRequestedPlatform();
    const targetPlatform = parseRequestedPlatform(options.platform);
    const platformArgs = (prefix: 'BUILD' | 'TARGET', platform: OciPlatform): Record<string, string> => ({
      [prefix + 'PLATFORM']: [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/'),
      [prefix + 'OS']: platform.os, [prefix + 'ARCH']: platform.architecture, [prefix + 'VARIANT']: platform.variant ?? '',
    });
    const buildArgs = new Map<string, string>(Object.entries({ ...platformArgs('BUILD', buildPlatform),
      ...platformArgs('TARGET', targetPlatform), ...options.buildArgs }));
    const globalArgs = new Map(buildArgs);
    const stagePlan = options.pruneStages ? planBuildStages(instructions, globalArgs, options.target, extraDependencies) : undefined;
    const stageIndices = new Map(instructions.filter((instruction) => instruction.name === 'FROM').map((instruction, index) => [instruction, index]));
    const instructionIndices = new Map(instructions.map((instruction, index) => [instruction, index + 1]));
    const namedStages: BuildStage[] = [];
    const namedSources = new Map<string, BuildStage>();
    const contextName = (name: string): string => {
      try {
        const ref = parseImageReference(name);
        return ref.familiarName + (ref.digest ? '@' + ref.digest : ref.tag && ref.tag !== 'latest' ? ':' + ref.tag : '');
      } catch {return name;}
    };
    const loadNamed = async (name: string | undefined): Promise<BuildStage | undefined> => {
      if (!name || !options.namedContexts) {return undefined;}
      const key = Object.keys(options.namedContexts).find((candidate) => contextName(candidate) === contextName(name));
      if (!key) {return undefined;}
      const existing = namedStages.find((stage) => stage.name === name);
      if (existing) {return existing;}
      const source = namedSources.get(key);
      if (source) {
        const alias = { ...source, name };
        namedStages.push(alias);
        return alias;
      }
      const entry = await options.namedContexts[key]!();
      const config = entry.image?.config.config ?? {};
      const fingerprint = entry.image?.manifestDigest ?? await fingerprintBuildContext(entry.root);
      const stage: BuildStage = { index: -1, name, buildId, rootfs: entry.root, config,
        platform: entry.image?.platform ?? parseRequestedPlatform(options.platform),
        ...(entry.image ? { parentId: entry.image.id } : {}),
        cacheKey: hashBuildState({ name, fingerprint, config, image: entry.image?.id }),
        shell: stringArray(config, 'Shell').length ? stringArray(config, 'Shell') : ['/bin/sh', '-c'],
        environment: new Map(), buildArgs: new Map(), history: [], cacheable: true };
      namedStages.push(stage);
      namedSources.set(key, stage);
      return stage;
    };
    const loadNamedInstruction = async (stage: BuildStage, instruction: DockerInstruction): Promise<void> => {
      if (!options.namedContexts) {return;}
      const value = expandsInstructionValue(instruction.name)
        ? expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment)) : instruction.value;
      if (instruction.name === 'COPY' || instruction.name === 'ADD') {await loadNamed(parseCopyArguments(value, instruction).from);}
      else if (instruction.name === 'RUN') {
        for (const mount of parseRunOptions(value, instruction).mounts) {await loadNamed(mount.from);}
      }
    };
    const cacheKey = Object.keys(options.namedContexts ?? {}).length || (stagePlan && !options.remoteCache && !options.exportBuildCache)
      ? undefined
      : await buildImageCacheKey(images, stagePlan ?? instructions, globalArgs, context.fingerprint, options, engineConfig, stageIndices, !!stagePlan);
    if (cacheKey && !options.noCache && !options.onInstructionCache && !options.nativeCache) {
      const cached = await readBuildCache(images.dataRoot, cacheKey, images)
        ?? await options.remoteCache?.(cacheKey)
        ?? await findBuildCacheFrom(images, options.cacheFrom ?? [], cacheKey, options, engineConfig);
      if (cached) {
        for (const tag of options.tags) {await images.tag(cached.id, tag);}
        await writeBuildCache(images.dataRoot, cacheKey, cached.id);
        const result = await images.find(cached.id);
        if (!options.quiet) {await options.onProgress({ stream: ' ---> Using cache\n' });}
        await reportBuiltImage(options, result.id);
        return result;
      }
    }
    const completedStages: BuildStage[] = [];
    const rootDirectory = await mkdtemp(join(images.dataRoot, '.build-stages-'));
    stageRoots.push(rootDirectory);
    const emptyRoot = join(rootDirectory, 'empty');
    await mkdir(emptyRoot);
    let current: BuildStage | undefined;
    let currentInstruction = 0;
    const replanForSources = (sources: readonly string[], index: number): Promise<StoredImage> | undefined => {
      if (!options.pruneStages) {return undefined;}
      const previous = extraDependencies.get(index) ?? [];
      const additions = sources.filter((source) => {
        if (previous.includes(source) || [...namedStages, ...completedStages].some((stage) => matchesBuildStage(stage, source))) {return false;}
        return instructions.some((instruction) => {
          const stageIndex = stageIndices.get(instruction);
          if (stageIndex === undefined) {return false;}
          const name = parseFrom(expand(instruction.value, globalArgs), instruction.line).name;
          return matchesBuildStage({ name: name ?? '', index: stageIndex }, source);
        });
      });
      if (!additions.length) {return undefined;}
      const updated = new Map(extraDependencies);
      updated.set(index, [...previous, ...new Set(additions)]);
      return buildImageWithStages(images, containers, engineConfig, createReadStream(context.archive), options, updated, retain);
    };
    for (const instruction of stagePlan ?? instructions) {
      if (options.signal?.aborted) {throw abortError();}
      if (!stagePlan && instruction.name === 'FROM' && current && options.target
        && matchesBuildStage(current, options.target)) {
        break;
      }
      currentInstruction = instructionIndices.get(instruction)!;
      if (instruction.name === 'FROM') {
        if (current) {completedStages.push(current); current = undefined;}
      }
      if (!current && instruction.name === 'ARG') {
        const [name, defaultValue] = splitAssignment(instruction.value);
        if (!validEnvName(name)) {throw dockerfileError(instruction, 'ARG requires a valid variable name');}
        if (!globalArgs.has(name) && defaultValue !== undefined) {globalArgs.set(name, expandArgument(defaultValue, instruction, globalArgs));}
        buildArgs.set(name, globalArgs.get(name) ?? '');
        continue;
      }
      if (instruction.name === 'FROM') {
        const from = parseFrom(expand(instruction.value, globalArgs), instruction.line);
        if (!options.quiet) {await options.onProgress({ stream: 'Step ' + currentInstruction + '/' + instructions.length + ' : FROM ' + from.image + '\n' });}
        const nextStageIndex = stageIndices.get(instruction)!;
        const rootfs = join(rootDirectory, 'stage-' + nextStageIndex);
        stageRoots.push(rootfs);
        if (from.name && completedStages.some((stage) => stage.name === from.name)) {throw dockerfileError(instruction, 'Duplicate stage name: ' + from.name);}
        const override = await loadNamed(from.name);
        if (!override) {await loadNamed(from.image);}
        current = await createStage(images, override ? { ...from, image: override.name } : from, nextStageIndex, buildId, rootfs,
          [...namedStages, ...completedStages], globalArgs, options, engineConfig);
        if (from.name) {current.name = from.name;}
        const sourceStage = [...namedStages, ...completedStages].find((stage) => matchesBuildStage(stage, override?.name ?? from.image));
        if (options.nativeCache) {
          if (sourceStage?.nativeNodes) {current.nativeNodes = sourceStage.nativeNodes;}
          else if (from.image.toLowerCase() === 'scratch' && !sourceStage) {current.nativeNodes = [];}
          current.nativeEnvironment = new Map(sourceStage?.nativeEnvironment ?? current.environment);
          if (!current.nativeEnvironment.has('PATH') && current.platform.os !== 'windows') {
            current.nativeEnvironment.set('PATH', '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
          }
        }
        current.layerDirectory = rootDirectory;
        current.retainLayer = retain;
        current.layerSteps = [...(sourceStage?.layerSteps ?? [])];
        if (sourceStage?.layerSteps) {
          if (sourceStage.layerBase) {current.layerBase = sourceStage.layerBase;}
        } else if (current.parentId) {
          current.layerBase = await images.withBlobTransaction(async () => {
            const base = await images.find(current!.parentId!);
            for (const layer of base.manifest.layers) {retain(layer.digest);}
            return base;
          });
        } else if (sourceStage) {
          current.layerSteps.push(await captureBuildLayer(images, emptyRoot, current.rootfs, 'FROM ' + from.image, retain, options.signal));
        }
        if (options.nativeCache && !sourceStage && current.layerBase) {
          current.nativeNodes = buildkitImageSourceNodes(current.layerBase, current.platform);
        }
        current.cacheKey = hashBuildState({
          from: from.image,
          base: sourceStage?.cacheKey ?? current.parentId ?? 'scratch',
          platform: current.platform,
          buildArgs: [...globalArgs].sort(([left], [right]) => left.localeCompare(right)),
          config: current.config,
        });
        const onBuild = override ? [] : stringArray(current.config, 'OnBuild');
        if (onBuild.length && options.pruneStages) {
          const sources = onBuild.flatMap((trigger) => {
            const parsed = parseInstruction(trigger, instruction.line);
            const value = expandsInstructionValue(parsed.name)
              ? expand(parsed.value, buildEnvironment(current!.buildArgs, current!.environment)) : parsed.value;
            return buildStageSources({ ...parsed, value });
          });
          const replanned = replanForSources(sources, nextStageIndex);
          if (replanned) {return await replanned;}
        }
        if (onBuild.length > 0) {
          delete current.config.OnBuild;
          for (const trigger of onBuild) {
            const triggered = parseInstruction(trigger, instruction.line);
            await loadNamedInstruction(current, triggered);
            await applyBuildInstructionWithCache(
              images, containers, engineConfig, context, current, triggered, buildArgs, [...namedStages, ...completedStages],
              options, temporaryImages, intermediateContainers,
            );
          }
        }
        continue;
      }
      if (!current) {throw new ImageEngineError(400, 'Dockerfile instruction appears before FROM at line ' + instruction.line);}
      if (namedStages.some((stage) => stage.name === current!.name)) {continue;}
      await loadNamedInstruction(current, instruction);
      if (options.pruneStages && (instruction.name === 'COPY' || instruction.name === 'ADD') && instruction.value.includes('$')) {
        const value = expand(instruction.value, buildEnvironment(current.buildArgs, current.environment));
        const replanned = replanForSources(buildStageSources({ ...instruction, value }), current.index);
        if (replanned) {return await replanned;}
      }
      if (!options.quiet) {
        await options.onProgress({ stream: 'Step ' + currentInstruction + '/' + instructions.length + ' : ' + instruction.name + ' ' + instruction.value + '\n' });
      }
      await applyBuildInstructionWithCache(
        images, containers, engineConfig, context, current, instruction, buildArgs, [...namedStages, ...completedStages],
        options, temporaryImages, intermediateContainers,
      );
    }
    if (current) {completedStages.push(current);}
    if (options.target && !completedStages.some((stage) => matchesBuildStage(stage, options.target))) {
      throw new ImageEngineError(400, 'Build target not found: ' + options.target);
    }
    const selected = options.target ? completedStages.find((stage) => matchesBuildStage(stage, options.target)) : completedStages.at(-1);
    if (!selected) {throw new ImageEngineError(400, 'Dockerfile did not produce a build stage');}
    if (Object.keys(options.labels).length > 0) {
      selected.config.Labels = { ...objectValue(selected.config.Labels), ...options.labels };
    }
    const base = selected.layerBase;
    if (options.nativeCache?.exportMode && selected.nativeNodes?.length) {
      await saveNativeStage(images, selected.nativeNodes[0]!, selected.rootfs, retain, options.signal);
      options.nativeCache.onExport?.(selected.nativeNodes);
    }
    const cachedImage = cacheKey && !options.noCache && options.nativeCache ? await options.remoteCache?.(cacheKey) : undefined;
    if (cachedImage) {
      for (const tag of options.tags) {await images.tag(cachedImage.id, tag);}
    }
    const final = cachedImage ?? await saveLayeredBuildImage(images, {
      ...(base ? { base } : {}), emptyRoot, layers: selected.layerSteps ?? [],
      platform: options.platform ? parseRequestedPlatform(options.platform) : selected.platform,
      config: selected.config, tags: options.tags, ...(options.signal ? { signal: options.signal } : {}),
      ...(cacheKey ? { annotations: { [BUILD_CACHE_ANNOTATION]: cacheKey } } : {}),
    });
    if (cacheKey) {await writeBuildCache(images.dataRoot, cacheKey, final.id);}
    await reportBuiltImage(options, final.id);
    buildSucceeded = true;
    return final;
  } finally {
    const removeIntermediateContainers = options.forceRemoveIntermediateContainers === true
      || (buildSucceeded && options.removeIntermediateContainers !== false);
    const retainedImages = new Set<string>();
    for (const intermediate of intermediateContainers) {
      if (removeIntermediateContainers || intermediate.sensitive) {
        await containers.remove(intermediate.containerId, true, true).catch(() => undefined);
      } else {
        retainedImages.add(intermediate.imageId);
      }
    }
    const temporaryRootfsCaches = new Set<string>();
    for (const id of temporaryImages) {
      if (removeIntermediateContainers || !retainedImages.has(id)) {
        const temporaryImage = await images.find(id).catch(() => undefined);
        if (temporaryImage) {temporaryRootfsCaches.add(temporaryImage.manifestDigest);}
        await images.remove(id, true).catch(() => undefined);
      }
    }
    for (const digest of temporaryRootfsCaches) {
      await removeImageRootfsCacheIfUnused(images, digest).catch(() => undefined);
    }
    const privateMounts = privateRunCacheMounts.get(buildId) ?? new Set<string>();
    privateRunCacheMounts.delete(buildId);
    for (const path of privateMounts) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    for (const path of stageRoots) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    await context.cleanup();
  }
}

// A quiet build prints only the image ID, which clients pass on as the result of the command.
async function reportBuiltImage(options: BuildImageOptions, id: string): Promise<void> {
  if (options.quiet) {await options.onProgress({ stream: id + '\n' });}
  else {
    await options.onProgress({ stream: 'Successfully built ' + id.replace(/^sha256:/, '').slice(0, 12) + '\n' });
    for (const tag of options.tags) {
      await options.onProgress({ stream: 'Successfully tagged ' + imageReferenceTag(parseImageReference(tag)) + '\n' });
    }
  }
  await options.onProgress({ aux: { ID: id } });
}

export async function pruneBuildCache(
  dataRoot: string,
  options: BuildCachePruneOptions = {},
): Promise<Readonly<{ CachesDeleted: readonly string[]; SpaceReclaimed: number }>> {
  return withBuildCacheLock(dataRoot, () => pruneBuildCacheUnlocked(dataRoot, options));
}

async function pruneBuildCacheUnlocked(
  dataRoot: string,
  options: BuildCachePruneOptions,
): Promise<Readonly<{ CachesDeleted: readonly string[]; SpaceReclaimed: number }>> {
  const records = await readBuildCachePruneRecords(dataRoot);
  const snapshotReferences = new Map<string, number>();
  const snapshotSizes = new Map<string, number>();
  let totalSize = 0;
  for (const record of records) {
    totalSize += record.recordSize;
    if (record.snapshotDigest) {
      snapshotReferences.set(record.snapshotDigest, (snapshotReferences.get(record.snapshotDigest) ?? 0) + 1);
      snapshotSizes.set(record.snapshotDigest, record.snapshotSize);
    }
  }
  for (const size of snapshotSizes.values()) {totalSize += size;}

  const filters = options.filters ?? {};
  const candidates = records.filter((record) => !record.inUse && (options.all === true || record.type === 'regular')
    && buildCacheRecordMatches(record, filters, options.until ?? []));
  candidates.sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.createdAt - right.createdAt || left.key.localeCompare(right.key));

  const hasCapacityTarget = options.maxUsedSpace !== undefined || options.minFreeSpace !== undefined;
  const keepToReservedSpace = options.reservedSpace !== undefined && !hasCapacityTarget;
  let freeSpace = options.minFreeSpace !== undefined ? await availableBytes(dataRoot) : 0;
  const thresholdsSatisfied = (): boolean => (options.maxUsedSpace === undefined || totalSize <= options.maxUsedSpace)
    && (options.minFreeSpace === undefined || freeSpace >= options.minFreeSpace)
    && (!keepToReservedSpace || totalSize <= options.reservedSpace!);
  const constrainPruning = hasCapacityTarget || keepToReservedSpace;
  const deleted: string[] = [];
  let spaceReclaimed = 0;
  for (const record of candidates) {
    if (constrainPruning && thresholdsSatisfied()) {break;}
    const snapshotIsLastReference = Boolean(record.snapshotDigest
      && snapshotReferences.get(record.snapshotDigest) === 1);
    const snapshotBytes = snapshotIsLastReference ? record.snapshotSize : 0;
    const recordBytes = record.recordSize + snapshotBytes;
    if (options.reservedSpace !== undefined && totalSize - recordBytes < options.reservedSpace) {continue;}

    await rm(record.recordPath, { recursive: record.type === 'exec.cachemount', force: true });
    deleted.push(record.key);
    totalSize -= record.recordSize;
    spaceReclaimed += record.recordSize;
    if (record.snapshotDigest) {
      const remaining = (snapshotReferences.get(record.snapshotDigest) ?? 0) - 1;
      snapshotReferences.set(record.snapshotDigest, remaining);
      if (remaining === 0) {
        const snapshotPath = join(dataRoot, 'build-cache-v2', 'snapshots', record.snapshotDigest + '.tar');
        const info = await lstatOrUndefined(snapshotPath);
        if (info?.isFile()) {
          await rm(snapshotPath, { force: true });
          totalSize -= info.size;
          freeSpace += info.size;
          spaceReclaimed += info.size;
        }
      }
    }
    freeSpace += record.recordSize;
    options.onDeleted?.({ id: record.key, type: record.type, description: record.description, parents: record.parents,
      shared: record.shared, size: recordBytes, createdAt: record.createdAt, lastUsedAt: record.lastUsedAt });
  }
  return { CachesDeleted: deleted, SpaceReclaimed: spaceReclaimed };
}

/** Returns the IDs of the build cache records that match the filters. */
export async function matchingBuildCacheRecords(dataRoot: string, options: Pick<BuildCachePruneOptions, 'filters' | 'until'>):
  Promise<ReadonlySet<string>> {
  const records = await readBuildCachePruneRecords(dataRoot);
  return new Set(records.filter((record) => buildCacheRecordMatches(record, options.filters ?? {}, options.until ?? []))
    .map((record) => record.key));
}

async function readBuildCachePruneRecords(dataRoot: string): Promise<BuildCachePruneRecord[]> {
  const records: BuildCachePruneRecord[] = [];
  const legacyRoot = join(dataRoot, 'build-cache-v1');
  const legacyEntries = await readdir(legacyRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  for (const entry of legacyEntries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) {continue;}
    const key = entry.name.slice(0, -'.json'.length);
    const recordPath = join(legacyRoot, entry.name);
    const info = await lstatOrUndefined(recordPath);
    if (!info?.isFile()) {continue;}
    const metadata = await readFile(recordPath, 'utf8').then((value) => JSON.parse(value) as unknown).catch(() => undefined);
    const validMetadata = isBuildCacheMetadata(metadata, key) ? metadata : undefined;
    const modifiedAt = info.mtimeMs / 1000;
    records.push({
      key,
      recordPath,
      recordSize: info.size,
      type: 'regular',
      description: validMetadata ? 'Build result ' + validMetadata.imageId : 'Build cache record',
      createdAt: modifiedAt,
      lastUsedAt: modifiedAt,
      parents: [],
      snapshotSize: 0,
      shared: false,
      inUse: false,
    });
  }

  const instructionRoot = join(dataRoot, 'build-cache-v2');
  const recordRoot = join(instructionRoot, 'records');
  const snapshotRoot = join(instructionRoot, 'snapshots');
  const instructionEntries = await readdir(recordRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  for (const entry of instructionEntries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) {continue;}
    const key = entry.name.slice(0, -'.json'.length);
    const recordPath = join(recordRoot, entry.name);
    const info = await lstatOrUndefined(recordPath);
    if (!info?.isFile()) {continue;}
    const value = await readFile(recordPath, 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => undefined);
    const metadata = isBuildInstructionCacheMetadata(value, key) ? value : undefined;
    const snapshotInfo = metadata
      ? await lstatOrUndefined(join(snapshotRoot, metadata.snapshotDigest + '.tar'))
      : undefined;
    const hasSnapshot = snapshotInfo?.isFile() === true;
    const createdAt = metadata ? Date.parse(metadata.createdAt) / 1000 : Number.NaN;
    const lastUsedAt = metadata ? Date.parse(metadata.lastUsedAt) / 1000 : Number.NaN;
    const fallbackTime = info.mtimeMs / 1000;
    records.push({
      key,
      recordPath,
      recordSize: info.size,
      type: 'regular',
      description: metadata?.description ?? 'Build cache record',
      createdAt: Number.isFinite(createdAt) ? createdAt : fallbackTime,
      lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : fallbackTime,
      parents: metadata?.parentKey ? [metadata.parentKey] : [],
      ...(hasSnapshot && metadata ? { snapshotDigest: metadata.snapshotDigest } : {}),
      snapshotSize: hasSnapshot ? (snapshotInfo?.size ?? 0) : 0,
      shared: false,
      inUse: false,
    });
  }

  const runMountRoot = join(instructionRoot, 'run-mounts');
  const runMountEntries = await readdir(runMountRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  for (const entry of runMountEntries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) {continue;}
    const recordPath = join(runMountRoot, entry.name);
    const info = await lstatOrUndefined(recordPath);
    if (!info?.isDirectory() || info.isSymbolicLink()) {continue;}
    const measured = await measureRunCacheMount(recordPath);
    records.push({
      key: entry.name,
      recordPath,
      recordSize: measured.size,
      type: 'exec.cachemount',
      description: 'RUN cache mount',
      createdAt: info.birthtimeMs / 1000,
      lastUsedAt: measured.modifiedAt / 1000,
      parents: [],
      snapshotSize: 0,
      shared: false,
      inUse: (activeRunCacheMounts.get(recordPath) ?? 0) > 0,
    });
  }

  const snapshotReferences = new Map<string, number>();
  for (const record of records) {
    if (record.snapshotDigest) {
      snapshotReferences.set(record.snapshotDigest, (snapshotReferences.get(record.snapshotDigest) ?? 0) + 1);
    }
  }
  for (const record of records) {
    if (record.snapshotDigest) {record.shared = (snapshotReferences.get(record.snapshotDigest) ?? 0) > 1;}
  }
  return records;
}

function buildCacheRecordMatches(
  record: BuildCachePruneRecord,
  filters: Readonly<Record<string, readonly string[]>>,
  until: readonly number[],
): boolean {
  if (until.length > 0 && !until.some((timestamp) => record.lastUsedAt <= timestamp)) {return false;}
  for (const [name, values] of Object.entries(filters)) {
    if (values.length === 0) {continue;}
    const matches = values.some((value) => {
      if (name === 'id') {return record.key.startsWith(value);}
      if (name === 'parent') {return record.parents.some((parent) => parent.startsWith(value));}
      if (name === 'type') {return record.type === value;}
      if (name === 'description') {return record.description.includes(value);}
      const expected = value === 'true' || value === '1';
      if (name === 'inuse') {return record.inUse === expected;}
      if (name === 'shared') {return record.shared === expected;}
      if (name === 'private') {return !record.shared === expected;}
      return false;
    });
    if (!matches) {return false;}
  }
  return true;
}

async function availableBytes(dataRoot: string): Promise<number> {
  const filesystem = await statfs(dataRoot);
  return Number(filesystem.bavail) * Number(filesystem.bsize);
}

export async function buildCacheUsage(dataRoot: string): Promise<Readonly<{
  ActiveCount: number;
  TotalCount: number;
  Reclaimable: number;
  TotalSize: number;
  Items: readonly Record<string, unknown>[];
}>> {
  const cacheRoot = join(dataRoot, 'build-cache-v1');
  const entries = await readdir(cacheRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  let totalCount = 0;
  let totalSize = 0;
  let activeCount = 0;
  let reclaimable = 0;
  const items: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) {continue;}
    const recordPath = join(cacheRoot, entry.name);
    const info = await lstatOrUndefined(recordPath);
    if (!info?.isFile()) {continue;}
    const key = entry.name.slice(0, -'.json'.length);
    const metadata = await readFile(recordPath, 'utf8').then((value) => JSON.parse(value) as unknown).catch(() => undefined);
    if (!isBuildCacheMetadata(metadata, key)) {continue;}
    totalCount += 1;
    totalSize += info.size;
    reclaimable += info.size;
    items.push({
      ID: key,
      Parents: [],
      Type: 'regular',
      Description: 'Build result ' + metadata.imageId,
      InUse: false,
      Shared: false,
      Size: info.size,
      CreatedAt: new Date(info.mtimeMs).toISOString(),
      LastUsedAt: new Date(info.mtimeMs).toISOString(),
      UsageCount: 1,
    });
  }
  const instructionCacheRoot = join(dataRoot, 'build-cache-v2');
  const recordRoot = join(instructionCacheRoot, 'records');
  const snapshotRoot = join(instructionCacheRoot, 'snapshots');
  const instructionEntries = await readdir(recordRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  const instructionRecords: Array<Readonly<{ key: string; metadata: BuildInstructionCacheMetadata; recordSize: number }>> = [];
  const snapshotInfo = new Map<string, number>();
  for (const entry of instructionEntries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) {continue;}
    const key = entry.name.slice(0, -'.json'.length);
    const recordPath = join(recordRoot, entry.name);
    const [metadataValue, recordInfo] = await Promise.all([
      readFile(recordPath, 'utf8').then((value) => JSON.parse(value) as unknown).catch(() => undefined),
      lstatOrUndefined(recordPath),
    ]);
    const metadata = metadataValue;
    if (!isBuildInstructionCacheMetadata(metadata, key)) {continue;}
    if (!recordInfo?.isFile()) {continue;}
    const snapshotPath = join(snapshotRoot, metadata.snapshotDigest + '.tar');
    const info = await lstatOrUndefined(snapshotPath);
    if (!info?.isFile()) {continue;}
    instructionRecords.push({ key, metadata, recordSize: recordInfo.size });
    snapshotInfo.set(metadata.snapshotDigest, info.size);
  }
  const snapshotReferences = new Map<string, number>();
  for (const { metadata } of instructionRecords) {
    snapshotReferences.set(metadata.snapshotDigest, (snapshotReferences.get(metadata.snapshotDigest) ?? 0) + 1);
  }
  const countedSnapshots = new Set<string>();
  for (const { key, metadata, recordSize } of instructionRecords) {
    const size = snapshotInfo.get(metadata.snapshotDigest);
    if (size === undefined) {continue;}
    totalCount += 1;
    totalSize += recordSize;
    reclaimable += recordSize;
    if (!countedSnapshots.has(metadata.snapshotDigest)) {
      totalSize += size;
      reclaimable += size;
      countedSnapshots.add(metadata.snapshotDigest);
    }
    items.push({
      ID: key,
      Parents: metadata.parentKey ? [metadata.parentKey] : [],
      Type: 'regular',
      Description: metadata.description,
      InUse: false,
      Shared: (snapshotReferences.get(metadata.snapshotDigest) ?? 0) > 1,
      Size: recordSize + size,
      CreatedAt: metadata.createdAt,
      LastUsedAt: metadata.lastUsedAt,
      UsageCount: metadata.usageCount,
    });
  }
  const runMountRoot = join(instructionCacheRoot, 'run-mounts');
  const runMountEntries = await readdir(runMountRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) {return [];}
    throw error;
  });
  for (const entry of runMountEntries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) {continue;}
    const path = join(runMountRoot, entry.name);
    const info = await lstatOrUndefined(path);
    if (!info?.isDirectory() || info.isSymbolicLink()) {continue;}
    const measured = await measureRunCacheMount(path);
    const inUse = (activeRunCacheMounts.get(path) ?? 0) > 0;
    totalCount += 1;
    totalSize += measured.size;
    if (inUse) {activeCount += 1;}
    else {reclaimable += measured.size;}
    items.push({
      ID: entry.name,
      Parents: [],
      Type: 'exec.cachemount',
      Description: 'RUN cache mount',
      InUse: inUse,
      Shared: false,
      Size: measured.size,
      CreatedAt: new Date(info.birthtimeMs).toISOString(),
      LastUsedAt: new Date(measured.modifiedAt).toISOString(),
      UsageCount: 0,
    });
  }
  return { ActiveCount: activeCount, TotalCount: totalCount, Reclaimable: reclaimable, TotalSize: totalSize, Items: items };
}

export async function openRemoteBuildContext(dataRoot: string, remote: string, signal?: AbortSignal): Promise<RemoteBuildContext> {
  const transfer = await mkdtemp(join(dataRoot, '.remote-build-'));
  let tar: ReturnType<typeof spawn> | undefined;
  let finished: Promise<void> = Promise.resolve();
  try {
    const [remoteAddress, fragment = ''] = remote.split('#', 2);
    if (!remoteAddress) {throw new ImageEngineError(400, 'remote must contain a context URL');}
    if (looksLikeGit(remoteAddress)) {
      const repository = join(transfer, 'repository');
      const [reference, subdirectory] = fragment.split(':', 2);
      const args = ['clone', '--depth=1'];
      if (reference && !/^[a-f0-9]{7,40}$/i.test(reference)) {args.push('--branch', reference);}
      args.push(remoteAddress.replace(/^git\+/, ''), repository);
      await runCommand(args, signal);
      if (reference && /^[a-f0-9]{7,40}$/i.test(reference)) {await runCommand(['-C', repository, 'checkout', reference], signal);}
      const context = subdirectory ? safeContextName(subdirectory) : '';
      const contextRoot = context ? resolve(repository, context) : repository;
      if (contextRoot !== repository && !contextRoot.startsWith(repository + sep)) {throw new ImageEngineError(400, 'Remote Git context path escapes its repository');}
      const info = await lstat(contextRoot).catch(() => undefined);
      if (!info?.isDirectory()) {throw new ImageEngineError(400, 'Remote Git context directory does not exist: ' + context);}
      tar = spawn('tar', ['--create', '--file=-', '--directory=' + contextRoot, '--exclude=.git', '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
      finished = waitForChild(tar).then((code) => {
        if (code !== 0) {throw new ImageEngineError(500, 'Could not package remote Git context');}
      });
      return remoteContext(tar, finished, transfer);
    }
    const url = new URL(remoteAddress);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {throw new ImageEngineError(400, 'Remote context must use HTTP, HTTPS, or Git');}
    const response = await fetch(url, signal ? { signal } : {});
    if (!response.ok || !response.body) {throw new ImageEngineError(response.status || 502, 'Could not fetch remote build context: HTTP ' + response.status);}
    const archivePath = join(transfer, 'remote-context.tar');
    const tarLike = /\.(?:tar|tgz|tar\.gz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(url.pathname)
      || /(?:x-tar|tar\+gzip|tar\+bzip2|tar\+xz)/i.test(response.headers.get('content-type') ?? '');
    if (tarLike) {
      await pipeline(Readable.from(response.body), createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
      return { source: createReadStream(archivePath), finished: Promise.resolve(), cleanup: () => rm(transfer, { recursive: true, force: true }) };
    }
    const contextRoot = join(transfer, 'context');
    await mkdir(contextRoot, { recursive: true, mode: 0o700 });
    const dockerfilePath = join(contextRoot, 'Dockerfile');
    await pipeline(Readable.from(response.body), new ByteLimit(16 * 1024 * 1024, 'Remote Dockerfile exceeded the 16 MiB limit'), createWriteStream(dockerfilePath, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
    return { ...startTarContext(contextRoot, transfer, 'Could not package remote Dockerfile'), dockerfile: 'Dockerfile' };
  } catch (error) {
    tar?.kill('SIGTERM');
    await finished.catch(() => undefined);
    await rm(transfer, { recursive: true, force: true });
    throw error;
  }
}

export async function openTextBuildContext(dataRoot: string, source: NodeJS.ReadableStream, signal?: AbortSignal): Promise<RemoteBuildContext> {
  const transfer = await mkdtemp(join(dataRoot, '.text-build-'));
  const contextRoot = join(transfer, 'context');
  try {
    await mkdir(contextRoot, { recursive: true, mode: 0o700 });
    await pipeline(Readable.from(source), new ByteLimit(16 * 1024 * 1024, 'Dockerfile exceeded the 16 MiB limit'),
      createWriteStream(join(contextRoot, 'Dockerfile'), { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
    return { ...startTarContext(contextRoot, transfer, 'Could not package Dockerfile'), dockerfile: 'Dockerfile' };
  } catch (error) {
    await rm(transfer, { recursive: true, force: true });
    throw error;
  }
}

function startTarContext(contextRoot: string, transfer: string, failureMessage: string): RemoteBuildContext {
  const tar = spawn('tar', ['--create', '--file=-', '--directory=' + contextRoot, '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const finished = waitForChild(tar).then((code) => {
    if (code !== 0) {throw new ImageEngineError(500, failureMessage);}
  });
  return remoteContext(tar, finished, transfer);
}

class ByteLimit extends Transform {
  private size = 0;
  constructor(private readonly maximum: number, private readonly message: string) {super();}
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.maximum) {callback(new ImageEngineError(413, this.message)); return;}
    callback(null, chunk);
  }
}

class BuildCacheSnapshotMeter extends Transform {
  private readonly hash = createHash('sha256');
  size = 0;
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    this.hash.update(chunk);
    callback(null, chunk);
  }
  digest(): string {return this.hash.digest('hex');}
}

function remoteContext(tar: ReturnType<typeof spawn>, finished: Promise<void>, directory: string): RemoteBuildContext {
  const source = new PassThrough();
  tar.stdout!.on('error', (error) => source.destroy(error));
  tar.stdout!.pipe(source);
  return {
    source,
    finished,
    cleanup: async () => {
      source.destroy();
      if (tar.exitCode === null && tar.signalCode === null) {tar.kill('SIGTERM');}
      await finished.catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function looksLikeGit(value: string): boolean {
  return /^(?:git\+)?(?:https?:\/\/.*\.git(?:$|#)|git:\/\/|ssh:\/\/|[^/]+@[^:]+:.+\.git(?:$|#))/.test(value);
}

async function runCommand(args: readonly string[], signal?: AbortSignal): Promise<void> {
  const child = spawn('git', args, { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}) });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Remote Git context operation failed');}
}

async function applyInstruction(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  buildArgs: Map<string, string>,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  temporaryImages: Set<string>,
  intermediateContainers: BuildIntermediateContainer[],
): Promise<void> {
  const environment = buildEnvironment(stage.buildArgs, stage.environment);
  const value = expandsInstructionValue(instruction.name) ? expand(instruction.value, environment) : instruction.value;
  switch (instruction.name) {
    case 'ARG': {
      const [name, defaultValue] = splitAssignment(value);
      if (!validEnvName(name)) {throw dockerfileError(instruction, 'ARG requires a valid variable name');}
      if (!stage.buildArgs.has(name)) {
        const userValue = options.buildArgs[name];
        const inheritedValue = buildArgs.get(name);
        const selected = userValue ?? inheritedValue ?? (defaultValue === undefined ? '' : expandArgument(defaultValue, instruction, environment));
        stage.buildArgs.set(name, selected);
      }
      return;
    }
    case 'RUN': {
      await runBuildCommand(images, containers, engineConfig, context, stage, value, completedStages, options,
        temporaryImages, intermediateContainers, instruction.line, instruction.heredocs);
      return;
    }
    case 'COPY':
    case 'ADD': {
      await copyInstruction(images, engineConfig, context, stage, value, instruction, completedStages, options);
      return;
    }
    case 'ENV': {
      const pairs = parseAssignments(value, instruction, environment);
      for (const [name, item] of pairs) {stage.environment.set(name, item);}
      writeEnvironment(stage);
      return;
    }
    case 'WORKDIR': {
      const directory = resolveContainerPath(stage, value);
      await ensureDirectory(stage.rootfs, directory);
      stage.config.WorkingDir = directory;
      return;
    }
    case 'USER':
      stage.config.User = value.trim();
      return;
    case 'LABEL': {
      const labels = objectValue(stage.config.Labels);
      for (const [key, item] of parseAssignments(value, instruction)) {labels[key] = item;}
      stage.config.Labels = labels;
      for (const [key, item] of Object.entries(options.labels)) {labels[key] = item;}
      return;
    }
    case 'EXPOSE': {
      const ports = objectValue(stage.config.ExposedPorts);
      try {for (const port of exposedPortKeys(parseWords(value, instruction))) {ports[port] = {};}}
      catch (error) {throw dockerfileError(instruction, error instanceof Error ? error.message : String(error));}
      stage.config.ExposedPorts = ports;
      return;
    }
    case 'VOLUME': {
      const volumes = objectValue(stage.config.Volumes);
      for (const path of parseJsonOrWords(value, instruction)) {volumes[resolveContainerPath(stage, path)] = {};}
      stage.config.Volumes = volumes;
      return;
    }
    case 'CMD':
      stage.config.Cmd = parseCommand(value, instruction, stage.shell);
      return;
    case 'ENTRYPOINT':
      stage.config.Entrypoint = parseCommand(value, instruction, stage.shell);
      return;
    case 'SHELL': {
      const shell = parseJsonArray(value, instruction);
      if (shell.length === 0) {throw dockerfileError(instruction, 'SHELL must provide an executable');}
      stage.shell = shell;
      stage.config.Shell = shell;
      return;
    }
    case 'STOPSIGNAL':
      stage.config.StopSignal = value.trim();
      return;
    case 'MAINTAINER':
      stage.config.Maintainer = value.trim();
      return;
    case 'ONBUILD': {
      const triggers = stringArray(stage.config, 'OnBuild');
      triggers.push(value.trim());
      stage.config.OnBuild = triggers;
      return;
    }
    case 'HEALTHCHECK':
      try {stage.config.Healthcheck = parseHealthcheckInstruction(value);}
      catch (error) {throw dockerfileError(instruction, error instanceof Error ? error.message : String(error));}
      return;
    case 'COMMENT':
      return;
    default:
      throw dockerfileError(instruction, 'Dockerfile instruction is not supported: ' + instruction.name);
  }
}

async function applyBuildInstructionWithCache(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  buildArgs: Map<string, string>,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  temporaryImages: Set<string>,
  intermediateContainers: BuildIntermediateContainer[],
): Promise<void> {
  const record = stage.layerSteps && stage.layerDirectory && stage.retainLayer && instruction.name !== 'COMMENT';
  const before = record && instructionChangesRootfs(instruction.name)
    ? await snapshotBuildLayer(stage.layerDirectory!, stage.rootfs, options.signal) : undefined;
  try {
    const native = options.nativeCache && stage.nativeNodes
      ? await nativeDockerfileOperation(context, stage, instruction, completedStages, options) : undefined;
    if (native) {
      const hit = options.noCache ? undefined : await options.nativeCache?.import?.(native);
      if (hit) {
        await restoreNativeStage(images, stage.rootfs, hit, options.signal);
        native.result = hit;
        if (instruction.name === 'WORKDIR') {
          stage.config.WorkingDir = resolveContainerPath(stage, expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment)));
        }
        stage.history.push(instruction.name + ' ' + instruction.value);
        delete stage.snapshotDigest;
        delete stage.cacheRecordKey;
        stage.cacheKey = hashBuildState({ parent: stage.cacheKey ?? '', instruction: [instruction.name, instruction.value] });
        if (!options.quiet) {await options.onProgress({ stream: ' ---> Using cache\n' });}
      } else {
        await applyBuildInstructionWithCacheInternal(images, containers, engineConfig, context, stage, instruction, buildArgs,
          completedStages, options, temporaryImages, intermediateContainers);
      }
      stage.nativeNodes = [native];
      if (options.nativeCache?.exportMode === 'max' && stage.retainLayer) {
        await saveNativeStage(images, native, stage.rootfs, stage.retainLayer, options.signal);
      }
    } else {
      await applyBuildInstructionWithCacheInternal(images, containers, engineConfig, context, stage, instruction, buildArgs,
        completedStages, options, temporaryImages, intermediateContainers);
      if (instructionChangesRootfs(instruction.name) && !(instruction.name === 'WORKDIR'
        && resolveContainerPath(stage, expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment))) === '/')) {delete stage.nativeNodes;}
    }
    if (stage.nativeEnvironment && instruction.name === 'ENV') {
      for (const [name, value] of stage.environment) {stage.nativeEnvironment.set(name, value);}
    } else if (stage.nativeEnvironment && instruction.name === 'ARG') {
      const [name] = splitAssignment(instruction.value);
      const value = stage.buildArgs.get(name);
      if (value !== undefined) {stage.nativeEnvironment.set(name, value);}
    }
    if (!record) {return;}
    const createdBy = instruction.name + ' ' + instruction.value;
    stage.layerSteps!.push(before
      ? await captureBuildLayer(images, before, stage.rootfs, createdBy, stage.retainLayer!, options.signal)
      : { createdBy });
    if (native) {
      const base = stage.layerBase;
      const layers: NativeCacheBlob[] = (base?.manifest.layers ?? []).map((descriptor, index) => ({
        descriptor, diffId: base!.config.rootfs!.diff_ids[index]!,
      }));
      for (const step of stage.layerSteps!) {
        if (step.descriptor && step.diffId) {layers.push({ descriptor: step.descriptor, diffId: step.diffId });}
      }
      native.inlineResult = layers;
    }
  } finally {
    if (before) {await rm(before, { recursive: true, force: true });}
  }
}

async function nativeDockerfileOperation(context: BuildContext, stage: BuildStage, instruction: DockerInstruction,
  completedStages: readonly BuildStage[], options: BuildImageOptions): Promise<NativeCacheNode | undefined> {
  if (instruction.name === 'COPY' || instruction.name === 'ADD') {
    return await nativeDockerfileCopy(context, stage, instruction, completedStages);
  }
  const nodes = stage.nativeNodes ?? [];
  const inputs = nodes.length ? [{ root: stage.rootfs, nodes }] : [];
  let operation: unknown;
  if (instruction.name === 'WORKDIR') {
    const path = resolveContainerPath(stage, expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment)));
    if (path === '/' || stage.config.User) {return undefined;}
    operation = { inputs, file: { actions: [{ input: nodes.length ? 0 : -1, secondaryInput: -1, output: 0,
      mkdir: { path, mode: 0o755, makeParents: true, timestamp: -1 } }] } };
  } else if (instruction.name === 'RUN') {
    const parsed = parseRunOptions(instruction.value, instruction);
    if (parsed.mounts.length || instruction.heredocs?.length || Object.keys(options.runHostConfig ?? {}).length) {return undefined;}
    const network = parsed.networkMode ?? options.networkMode ?? 'default';
    if (!['default', 'bridge', 'host', 'none'].includes(network)) {return undefined;}
    const env = [...(stage.nativeEnvironment ?? [])].map(([name, value]) => name + '=' + value);
    const cwd = typeof stage.config.WorkingDir === 'string' && stage.config.WorkingDir ? stage.config.WorkingDir : '/';
    const user = typeof stage.config.User === 'string' ? stage.config.User : '';
    operation = { inputs, platform: stage.platform, exec: {
      meta: { args: parseCommand(parsed.command, instruction, stage.shell), env, cwd, ...(user ? { user } : {}), removeMountStubsRecursive: true },
      mounts: [{ input: nodes.length ? 0 : -1, dest: '/' }],
      ...(network === 'host' ? { network: 1 } : network === 'none' ? { network: 2 } : {}),
    } };
  } else {return undefined;}
  const map = buildkitOperationCacheMap(operation);
  return map ? await buildkitOperationNode(map, 0, inputs) : undefined;
}

async function nativeDockerfileCopy(context: BuildContext, stage: BuildStage, instruction: DockerInstruction,
  completedStages: readonly BuildStage[]): Promise<NativeCacheNode | undefined> {
  const value = expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment));
  const parsed = parseCopyArguments(value, instruction);
  if (parsed.parents || parsed.link || parsed.excludes.length || parsed.checksum || instruction.heredocs?.length
    || parsed.sources.some((source) => /[*?[\]{}]/.test(source)
      || /^https?:|^git@/i.test(source))) {return undefined;}
  const sourceStage = parsed.from ? completedStages.find((candidate) => matchesBuildStage(candidate, parsed.from)) : undefined;
  if (parsed.from && !sourceStage) {return undefined;}
  const hasBase = !!stage.nativeNodes?.length;
  let owner: Record<string, unknown> | undefined;
  if (parsed.owner) {
    owner = nativeCopyOwner(parsed.owner, hasBase);
    if (!owner) {return undefined;}
    await resolveOwnership(stage.rootfs, parsed.owner, instruction);
  }
  const sourceIndex = hasBase ? 1 : 0;
  const count = sourceIndex + 1;
  const destination = resolveContainerPath(stage, parsed.destination);
  const dest = destination !== '/' && parsed.destination.endsWith('/') ? destination + '/' : destination;
  const actions = parsed.sources.map((source, index) => ({ input: index ? count + index - 1 : hasBase ? 0 : -1,
    secondaryInput: sourceIndex, output: index === parsed.sources.length - 1 ? 0 : -1,
    copy: { src: normalize('/' + source).split(sep).join('/'), dest, ...(owner ? { owner } : {}),
      ...(typeof parsed.mode === 'string' ? { modeStr: parsed.mode } : { mode: parsed.mode ?? -1 }), timestamp: -1,
      followSymlink: true, dirCopyContents: true, attemptUnpackDockerCompatibility: instruction.name === 'ADD' && (parsed.unpack ?? true),
      createDestPath: true, allowWildcard: true, allowEmptyWildcard: true } }));
  const map = buildkitOperationCacheMap({ inputs: Array(count).fill({}), file: { actions } });
  if (!map) {return undefined;}
  const inputs: Array<{ root: string; nodes: readonly NativeCacheNode[]; local?: boolean; include?: (path: string) => boolean }> = [];
  if (hasBase) {inputs.push({ root: stage.rootfs, nodes: stage.nativeNodes! });}
  inputs.push({ root: sourceStage?.rootfs ?? context.root, nodes: sourceStage?.nativeNodes ?? [],
    ...(!sourceStage ? { local: true, ...(context.ignored.length ? { include: (path: string) => !isIgnored(path, context.ignored) } : {}) } : {}) });
  return await buildkitOperationNode(map, 0, inputs);
}

function nativeCopyOwner(value: string, hasBase: boolean): Record<string, unknown> | undefined {
  const parts = value.split(':');
  if (parts.length > 2 || parts.some((part) => !part)) {return undefined;}
  const options: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (part === 'root' || /^\d+$/.test(part)) {
      const id = part === 'root' ? 0 : Number(part);
      if (!Number.isSafeInteger(id) || id > 0xffffffff) {return undefined;}
      options.push({ byID: id });
    } else {
      if (!hasBase) {return undefined;}
      options.push({ byName: { name: part, input: 0 } });
    }
  }
  return { user: options[0], ...(options[1] ? { group: options[1] } : {}) };
}

async function saveNativeStage(images: ImageStore, node: NativeCacheNode, root: string, retain: (digest: string) => void,
  signal?: AbortSignal): Promise<void> {
  if (node.result) {return;}
  const empty = await mkdtemp(join(images.dataRoot, '.native-cache-'));
  try {
    await images.withBlobTransaction(async () => {
      const layer = await saveFilesystemDiff(images, empty, root, [], signal);
      retain(layer.digest);
      node.result = [{ descriptor: { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }, diffId: layer.digest }];
    });
  } finally {await rm(empty, { recursive: true, force: true });}
}

async function restoreNativeStage(images: ImageStore, root: string, blobs: readonly NativeCacheBlob[], signal?: AbortSignal): Promise<void> {
  const directory = await mkdtemp(join(images.dataRoot, '.native-restore-'));
  const restored = join(directory, 'root');
  await mkdir(restored);
  try {
    for (const [index, { descriptor }] of blobs.entries()) {
      signal?.throwIfAborted();
      const layer = join(directory, 'layer-' + index);
      await unpackImageLayer(images, descriptor, layer);
      await applyImageLayerContents(layer, restored);
    }
    const owners = await readOwnership(restored);
    await rm(root, { recursive: true, force: true });
    await rename(restored, root);
    await writeOwnership(root, owners);
  } finally {await rm(directory, { recursive: true, force: true});}
}

async function captureBuildLayer(images: ImageStore, lower: string, upper: string, createdBy: string,
  retain: (digest: string) => void, signal?: AbortSignal): Promise<BuildImageLayer> {
  return images.withBlobTransaction(async () => {
    const layer = await saveFilesystemDiff(images, lower, upper, [], signal);
    retain(layer.digest);
    return { createdBy, descriptor: { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }, diffId: layer.digest };
  });
}

async function snapshotBuildLayer(directory: string, rootfs: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const target = await mkdtemp(join(directory, '.layer-'));
  const child = spawn('cp', ['-a', '--reflink=auto', '--', rootfs + '/.', target], {
    stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}),
  });
  const errors: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
  const code = await waitForChild(child);
  if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not snapshot build layer');}
  await copyOwnership(rootfs, target);
  return target;
}

async function applyBuildInstructionWithCacheInternal(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  buildArgs: Map<string, string>,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  temporaryImages: Set<string>,
  intermediateContainers: BuildIntermediateContainer[],
): Promise<void> {
  const value = expandsInstructionValue(instruction.name)
    ? expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment))
    : instruction.value;
  if (instruction.name === 'ARG') {
    await applyInstruction(images, containers, engineConfig, context, stage, instruction, buildArgs,
      completedStages, options, temporaryImages, intermediateContainers);
    stage.history.push(instruction.name + ' ' + instruction.value);
    stage.cacheKey = hashBuildState({
      parent: stage.cacheKey ?? '',
      instruction: [instruction.name, value],
      buildArgs: [...stage.buildArgs].sort(([left], [right]) => left.localeCompare(right)),
      environment: [...stage.environment],
      config: stage.config,
    });
    return;
  }

  const cacheInput = await buildInstructionCacheKey(images, engineConfig, context, stage, instruction, value,
    completedStages, options);
  const parentKey = stage.cacheKey;
  const parentRecordKey = stage.cacheRecordKey;
  const key = cacheInput.cacheable
    ? cacheInput.key
    : hashBuildState({ parent: parentKey ?? '', instruction: [instruction.name, value], nonce: randomUUID() });
  if (cacheInput.cacheable && options.noCache !== true) {
    if (options.remoteInstructionCache && !await readBuildInstructionCache(images.dataRoot, key)) {
      await options.remoteInstructionCache(key);
    }
    const restored = await withBuildCacheLock(images.dataRoot, async () => {
      const cached = await readBuildInstructionCache(images.dataRoot, key);
      if (!cached) {return false;}
      try {
        await restoreBuildCacheSnapshot(images.dataRoot, cached.snapshotDigest, stage.rootfs);
      } catch {
        await rm(buildInstructionCacheRecordPath(images.dataRoot, key), { force: true }).catch(() => undefined);
        return false;
      }
      stage.config = cached.config;
      stage.platform = cached.platform;
      stage.shell = cached.shell;
      stage.history = [...cached.history];
      stage.snapshotDigest = cached.snapshotDigest;
      stage.cacheKey = key;
      stage.cacheRecordKey = key;
      stage.environment = environmentFromConfig(stage.config);
      await touchBuildInstructionCache(images.dataRoot, key, cached);
      return true;
    });
    if (restored) {
      options.onInstructionCache?.(key);
      if (!options.quiet) {await options.onProgress({ stream: ' ---> Using cache\n' });}
      return;
    }
  }

  await applyInstruction(images, containers, engineConfig, context, stage, instruction, buildArgs,
    completedStages, options, temporaryImages, intermediateContainers);
  stage.history.push(instruction.name + ' ' + instruction.value);
  stage.cacheKey = key;
  if (!cacheInput.cacheable) {
    stage.cacheable = false;
    delete stage.snapshotDigest;
    return;
  }
  if (stage.cacheable === false) {return;}

  await withBuildCacheLock(images.dataRoot, async () => {
    const currentSnapshotPath = stage.snapshotDigest
      ? join(images.dataRoot, 'build-cache-v2', 'snapshots', stage.snapshotDigest + '.tar')
      : undefined;
    const currentSnapshot = currentSnapshotPath ? await lstatOrUndefined(currentSnapshotPath) : undefined;
    if (instructionChangesRootfs(instruction.name) || !currentSnapshot?.isFile()) {
      stage.snapshotDigest = (await saveBuildCacheSnapshot(images.dataRoot, stage.rootfs, options.signal)).digest;
    }
    await writeBuildInstructionCache(images.dataRoot, key, stage, parentRecordKey, instruction.name + ' ' + value);
    stage.cacheRecordKey = key;
    options.onInstructionCache?.(key);
  });
}

function expandsInstructionValue(name: string): boolean {
  return name !== 'ENV' && name !== 'ARG' && name !== 'RUN' && name !== 'CMD' && name !== 'ENTRYPOINT' && name !== 'HEALTHCHECK';
}

async function buildInstructionCacheKey(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  value: string,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
): Promise<Readonly<{ key: string; cacheable: boolean }>> {
  let sourceInput: unknown;
  let cacheable = stage.cacheable !== false;
  const optionsInput: Record<string, unknown> = {};
  if (instruction.name === 'RUN') {
    const parsed = parseRunOptions(value, instruction);
    optionsInput.networkMode = parsed.networkMode ?? options.networkMode ?? '';
    optionsInput.hostConfig = options.runHostConfig ?? {};
    optionsInput.heredocs = instruction.heredocs ?? [];
    const mountInputs: unknown[] = [];
    for (const mount of parsed.mounts) {
      if (mount.type === 'bind') {
        if (mount.from === 'context' || !mount.from) {
          const contextHash = await fingerprintBuildCopySources(context, [mount.source ?? '.'], options.dockerfile);
          mountInputs.push({ type: mount.type, from: 'context', context: contextHash, source: mount.source ?? '.' });
        } else if (mount.from.toLowerCase() === 'scratch') {
          mountInputs.push({ type: mount.type, from: 'scratch', source: mount.source ?? '.' });
        } else if (mount.from) {
          const sourceStage = completedStages.find((candidate) => matchesBuildStage(candidate, mount.from));
          if (sourceStage) {
            mountInputs.push({ type: mount.type, from: { stage: sourceStage.cacheKey ?? sourceStage.parentId ?? String(sourceStage.index) }, source: mount.source ?? '.' });
            cacheable = cacheable && sourceStage.cacheable !== false;
          } else {
            const sourceImage = await resolveCopySourceImage(images, mount.from, engineConfig, options);
            mountInputs.push({ type: mount.type, from: { image: sourceImage.id }, source: mount.source ?? '.' });
          }
        }
      } else if (mount.type === 'cache') {
        let fromInput: unknown;
        if (mount.from === 'context') {
          fromInput = { context: await fingerprintBuildCopySources(context, [mount.source ?? '.'], options.dockerfile) };
        } else if (mount.from?.toLowerCase() === 'scratch') {
          fromInput = 'scratch';
        } else if (mount.from) {
          const sourceStage = completedStages.find((candidate) => matchesBuildStage(candidate, mount.from));
          if (sourceStage) {
            fromInput = { stage: sourceStage.cacheKey ?? sourceStage.parentId ?? String(sourceStage.index) };
            cacheable = cacheable && sourceStage.cacheable !== false;
          } else {
            const sourceImage = await resolveCopySourceImage(images, mount.from, engineConfig, options);
            fromInput = { image: sourceImage.id };
          }
        }
        mountInputs.push({ type: mount.type, id: mount.id ?? mount.target, sharing: mount.sharing ?? 'shared', from: fromInput, source: mount.source ?? '.' });
      } else if (mount.type === 'tmpfs') {
        mountInputs.push({ type: mount.type, size: mount.size ?? 0 });
      } else {
        cacheable = false;
      }
    }
    optionsInput.mounts = mountInputs;
  } else if (instruction.name === 'COPY' || instruction.name === 'ADD') {
    const parsed = parseCopyArguments(value, instruction);
    optionsInput.heredocs = instruction.heredocs ?? [];
    if (instruction.name === 'ADD' && parsed.sources.some((source) => /^https?:\/\//i.test(source))) {
      cacheable = false;
    } else if (parsed.from) {
      const sourceStage = completedStages.find((candidate) => matchesBuildStage(candidate, parsed.from));
      if (sourceStage) {
        sourceInput = { stage: sourceStage.cacheKey ?? sourceStage.parentId ?? String(sourceStage.index) };
        cacheable = cacheable && sourceStage.cacheable !== false;
      } else {
        const sourceImage = await resolveCopySourceImage(images, parsed.from, engineConfig, options);
        sourceInput = { image: sourceImage.id };
      }
      optionsInput.from = sourceInput;
    } else {
      const contextSources = parsed.sources.filter((source) => !isHeredocSource(source));
      if (contextSources.length > 0) {
        optionsInput.context = await fingerprintBuildCopySources(context, contextSources, options.dockerfile);
      }
    }
  }
  cacheable = cacheable && stage.cacheable !== false;
  const key = hashBuildState({
    parent: stage.cacheKey ?? '',
    instruction: [instruction.name, value, instruction.heredocs ?? []],
    buildArgs: [...stage.buildArgs].sort(([left], [right]) => left.localeCompare(right)),
    environment: [...stage.environment],
    config: stage.config,
    platform: stage.platform,
    inputs: optionsInput,
  });
  return { key, cacheable };
}

function instructionChangesRootfs(name: string): boolean {
  return name === 'RUN' || name === 'COPY' || name === 'ADD' || name === 'WORKDIR';
}

function hashBuildState(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(['layered-build-v3', value])).digest('hex');
}

async function withBuildCacheLock<T>(dataRoot: string, operation: () => Promise<T>): Promise<T> {
  const previous = buildCacheLocks.get(dataRoot) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolveLock) => {release = resolveLock;});
  buildCacheLocks.set(dataRoot, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (buildCacheLocks.get(dataRoot) === current) {buildCacheLocks.delete(dataRoot);}
  }
}

function environmentFromConfig(config: Readonly<Record<string, unknown>>): Map<string, string> {
  const environment = new Map<string, string>();
  for (const entry of stringArray(config, 'Env')) {
    const separator = entry.indexOf('=');
    if (separator > 0) {environment.set(entry.slice(0, separator), entry.slice(separator + 1));}
  }
  return environment;
}

async function fingerprintBuildCopySources(
  context: BuildContext,
  sources: readonly string[],
  dockerfile: string,
): Promise<string> {
  const hash = createHash('sha256');
  for (const source of sources) {
    hash.update(JSON.stringify(['source', source]));
    for (const { path, contextPath, requestedPath } of await contextCopySources(context, source)) {
      if (requestedPath !== contextPath) {hash.update(JSON.stringify(['link', requestedPath]));}
      await fingerprintContextCopyEntry(path, contextPath, context.ignored, hash);
    }
  }
  return hash.digest('hex');
}

async function fingerprintContextCopyEntry(
  path: string,
  contextPath: string,
  ignored: readonly BuildIgnorePattern[],
  hash: ReturnType<typeof createHash>,
): Promise<boolean> {
  const info = await lstat(path);
  const excluded = contextPath !== '' && isIgnored(contextPath, ignored);
  if (info.isDirectory()) {
    let includedChild = false;
    for (const name of (await readdir(path)).sort((left, right) => left.localeCompare(right))) {
      const childPath = contextPath ? contextPath + '/' + name : name;
      if (await fingerprintContextCopyEntry(join(path, name), childPath, ignored, hash)) {includedChild = true;}
    }
    if (excluded && !includedChild) {return false;}
    hash.update(JSON.stringify([contextPath, 'directory', info.mode & 0o7777]));
    return true;
  }
  if (excluded) {return false;}
  if (info.isSymbolicLink()) {
    hash.update(JSON.stringify([contextPath, 'symlink', info.mode & 0o7777, await readlink(path)]));
  } else if (info.isFile()) {
    hash.update(JSON.stringify([contextPath, 'file', info.mode & 0o7777, info.size]));
    for await (const chunk of createReadStream(path)) {hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
  } else {
    hash.update(JSON.stringify([contextPath, 'special', info.mode & 0o7777, info.rdev]));
  }
  return true;
}

async function resolveCopySourceImage(
  images: ImageStore,
  reference: string,
  engineConfig: EngineConfig,
  options: BuildImageOptions,
): Promise<StoredImage> {
  return resolveBuildBaseImage(images, reference, options.platform, options, engineConfig);
}

function buildInstructionCacheRecordPath(dataRoot: string, key: string): string {
  return join(dataRoot, 'build-cache-v2', 'records', key + '.json');
}

export async function getBuildInstructionCache(dataRoot: string, key: string): Promise<BuildInstructionCacheMetadata | undefined> {
  if (!/^[a-f0-9]{64}$/.test(key)) {return undefined;}
  return await readBuildInstructionCache(dataRoot, key);
}

export async function installBuildInstructionCache(images: ImageStore, key: string, value: unknown): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(key) || !isBuildInstructionCacheMetadata(value, key)) {
    throw new ImageEngineError(400, 'Invalid registry instruction cache metadata');
  }
  const digest = 'sha256:' + value.snapshotDigest;
  if (!await images.hasBlob(digest, value.snapshotSize)) {throw new ImageEngineError(400, 'Registry instruction cache snapshot is missing');}
  await withBuildCacheLock(images.dataRoot, async () => {
    const directory = join(images.dataRoot, 'build-cache-v2', 'snapshots');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = join(directory, value.snapshotDigest + '.tar');
    const temporary = target + '.tmp-' + randomUUID();
    try {
      await copyFile(images.blobPath(digest), temporary);
      await rename(temporary, target);
      await writeBuildInstructionCacheMetadata(images.dataRoot, key, value);
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

async function readBuildInstructionCache(dataRoot: string, key: string): Promise<BuildInstructionCacheMetadata | undefined> {
  const recordPath = buildInstructionCacheRecordPath(dataRoot, key);
  try {
    const value = JSON.parse(await readFile(recordPath, 'utf8')) as unknown;
    if (!isBuildInstructionCacheMetadata(value, key)) {
      await rm(recordPath, { force: true });
      return undefined;
    }
    const snapshotPath = join(dataRoot, 'build-cache-v2', 'snapshots', value.snapshotDigest + '.tar');
    const info = await lstatOrUndefined(snapshotPath);
    if (!info?.isFile() || info.size !== value.snapshotSize) {
      await rm(recordPath, { force: true });
      return undefined;
    }
    return value;
  } catch (error) {
    if (isMissing(error)) {return undefined;}
    await rm(recordPath, { force: true }).catch(() => undefined);
    return undefined;
  }
}

async function writeBuildInstructionCache(
  dataRoot: string,
  key: string,
  stage: BuildStage,
  parentKey: string | undefined,
  description: string,
): Promise<void> {
  if (!stage.snapshotDigest) {return;}
  const snapshotPath = join(dataRoot, 'build-cache-v2', 'snapshots', stage.snapshotDigest + '.tar');
  const snapshotInfo = await lstatOrUndefined(snapshotPath);
  if (!snapshotInfo?.isFile()) {return;}
  const previous = await readBuildInstructionCache(dataRoot, key);
  const now = new Date().toISOString();
  const metadata: BuildInstructionCacheMetadata = {
    version: 1,
    key,
    snapshotDigest: stage.snapshotDigest,
    snapshotSize: snapshotInfo.size,
    config: stage.config,
    platform: stage.platform,
    shell: stage.shell,
    history: stage.history,
    ...(parentKey ? { parentKey } : {}),
    description,
    createdAt: previous?.createdAt ?? now,
    lastUsedAt: previous?.lastUsedAt ?? now,
    usageCount: previous?.usageCount ?? 0,
  };
  await writeBuildInstructionCacheMetadata(dataRoot, key, metadata);
}

async function touchBuildInstructionCache(
  dataRoot: string,
  key: string,
  current: BuildInstructionCacheMetadata,
): Promise<void> {
  await writeBuildInstructionCacheMetadata(dataRoot, key, {
    ...current,
    lastUsedAt: new Date().toISOString(),
    usageCount: current.usageCount + 1,
  });
}

async function writeBuildInstructionCacheMetadata(
  dataRoot: string,
  key: string,
  metadata: BuildInstructionCacheMetadata,
): Promise<void> {
  const recordPath = buildInstructionCacheRecordPath(dataRoot, key);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  const temporaryPath = recordPath + '.tmp-' + randomUUID();
  try {
    await writeFile(temporaryPath, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, recordPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function saveBuildCacheSnapshot(
  dataRoot: string,
  rootfs: string,
  signal?: AbortSignal,
): Promise<Readonly<{ digest: string; size: number }>> {
  return withTarRootOwnership(dataRoot, async (ownership) => {
  const snapshotRoot = join(dataRoot, 'build-cache-v2', 'snapshots');
  await mkdir(snapshotRoot, { recursive: true, mode: 0o700 });
  const temporaryPath = join(snapshotRoot, '.snapshot-' + randomUUID());
  const owners = await readOwnership(rootfs);
  const tar = spawn('tar', ['--create', '--file=-', '--format=pax', '--directory=' + rootfs, '--numeric-owner', ...ownership, '--sort=name',
    '--xattrs', '--xattrs-include=*', '--acls', '--selinux', '--pax-option=delete=atime,delete=ctime', '.'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const meter = new BuildCacheSnapshotMeter();
  const closed = waitForChild(tar);
  try {
    await pipeline(ownedTar(tar.stdout!, owners), meter, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
    const code = await closed;
    if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not snapshot build cache state');}
    const digest = meter.digest();
    await rename(temporaryPath, join(snapshotRoot, digest + '.tar'));
    return { digest, size: meter.size };
  } catch (error) {
    tar.kill('SIGTERM');
    await closed.catch(() => undefined);
    throw error;
  } finally {
    await rm(temporaryPath, { force: true });
  }
  });
}

async function restoreBuildCacheSnapshot(dataRoot: string, digest: string, rootfs: string): Promise<void> {
  const source = join(dataRoot, 'build-cache-v2', 'snapshots', digest + '.tar');
  const temporaryRoot = rootfs + '.restore-' + randomUUID();
  await mkdir(temporaryRoot, { recursive: true, mode: 0o755 });
  const tar = spawn('tar', ['--extract', '--file=' + source, '--directory=' + temporaryRoot, '--numeric-owner', '--same-permissions',
    '--xattrs', '--xattrs-include=*', '--acls', '--selinux', '--warning=no-unknown-keyword'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  try {
    const code = await waitForChild(tar);
    if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not restore build cache state');}
    await rm(rootfs, { recursive: true, force: true });
    await rename(temporaryRoot, rootfs);
    if (rootlessOwnership()) {
      const owners: Ownership = new Map();
      await applyLayerOwnership(source, 'application/vnd.oci.image.layer.v1.tar', owners);
      await writeOwnership(rootfs, owners);
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

function isBuildInstructionCacheMetadata(value: unknown, key: string): value is BuildInstructionCacheMetadata {
  return isRecord(value)
    && value.version === 1
    && value.key === key
    && typeof value.snapshotDigest === 'string'
    && /^[a-f0-9]{64}$/.test(value.snapshotDigest)
    && typeof value.snapshotSize === 'number'
    && Number.isSafeInteger(value.snapshotSize)
    && value.snapshotSize >= 0
    && isRecord(value.config)
    && isRecord(value.platform)
    && typeof value.platform.os === 'string'
    && typeof value.platform.architecture === 'string'
    && Array.isArray(value.shell)
    && value.shell.every((item) => typeof item === 'string')
    && Array.isArray(value.history)
    && value.history.every((item) => typeof item === 'string')
    && (value.parentKey === undefined || typeof value.parentKey === 'string')
    && typeof value.description === 'string'
    && typeof value.createdAt === 'string'
    && typeof value.lastUsedAt === 'string'
    && typeof value.usageCount === 'number'
    && Number.isSafeInteger(value.usageCount)
    && value.usageCount >= 0;
}

async function createStage(
  images: ImageStore,
  from: ParsedFrom,
  index: number,
  buildId: string,
  rootfs: string,
  stages: readonly BuildStage[],
  buildArgs: Map<string, string>,
  options: BuildImageOptions,
  engineConfig: EngineConfig,
): Promise<BuildStage> {
  await mkdir(rootfs, { recursive: true, mode: 0o755 });
  const baseStage = from.image.toLowerCase() === 'scratch' ? undefined : stages.find((stage) => matchesBuildStage(stage, from.image));
  let image: StoredImage | undefined;
  const platformValue = from.platform ?? options.platform;
  if (from.image.toLowerCase() !== 'scratch' && !baseStage) {
    image = await resolveBuildBaseImage(images, from.image, platformValue, options, engineConfig);
    await prepareContainerRootfs(images, image, rootfs);
  } else if (baseStage) {
    await copyTree(baseStage.rootfs, rootfs, true);
  }
  const inherited = baseStage?.config ?? image?.config.config ?? {};
  const config = JSON.parse(JSON.stringify(inherited)) as Record<string, unknown>;
  const platform = (from.platform ? parseRequestedPlatform(from.platform) : undefined)
    ?? image?.platform ?? baseStage?.platform ?? parseRequestedPlatform(options.platform);
  const env = new Map<string, string>();
  for (const entry of stringArray(config, 'Env')) {
    const separator = entry.indexOf('=');
    if (separator > 0) {env.set(entry.slice(0, separator), entry.slice(separator + 1));}
  }
  const stageArgs = new Map(baseStage?.buildArgs ?? []);
  return {
    index,
    name: '',
    buildId,
    rootfs,
    ...((baseStage?.parentId ?? image?.id) ? { parentId: baseStage?.parentId ?? image!.id } : {}),
    config,
    platform,
    shell: stringArray(config, 'Shell').length ? stringArray(config, 'Shell') : ['/bin/sh', '-c'],
    environment: env,
    buildArgs: stageArgs,
    history: [],
    ...(baseStage?.snapshotDigest ? { snapshotDigest: baseStage.snapshotDigest } : {}),
    ...(baseStage?.cacheRecordKey ? { cacheRecordKey: baseStage.cacheRecordKey } : {}),
    cacheable: baseStage?.cacheable !== false,
  };
}

async function runBuildCommand(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  value: string,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  temporaryImages: Set<string>,
  intermediateContainers: BuildIntermediateContainer[],
  line: number,
  heredocs?: readonly DockerfileHeredoc[],
): Promise<void> {
  const instruction = { name: 'RUN', value, line, ...(heredocs ? { heredocs } : {}) };
  const parsed = parseRunOptions(value, instruction);
  const command = parseRunCommand(runCommandWithHeredocs(parsed.command, heredocs, line), stage.shell, line);
  const buildNetworkMode = options.networkMode && options.networkMode !== 'default' ? options.networkMode : 'bridge';
  const networkMode = parsed.networkMode && parsed.networkMode !== 'default' ? parsed.networkMode : buildNetworkMode;
  const preparedMounts = await prepareRunMounts(images, engineConfig, context, stage, parsed.mounts, completedStages, options, instruction);
  let emulator: Awaited<ReturnType<typeof prepareBuildEmulator>>;
  try {
    if (stage.platform.os !== 'linux') {throw new ImageEngineError(501, 'RUN requires a Linux platform');}
    emulator = await prepareBuildEmulator(stage.platform);
    const runnerImage = await saveStageImage(images, stage, [], 'build step ' + randomUUID(), options.signal);
    temporaryImages.add(runnerImage.id);
    const runtimeEnvironment = new Map(stage.buildArgs);
    for (const [key, item] of stage.environment) {runtimeEnvironment.set(key, item);}
    for (const [key, item] of preparedMounts.environment) {runtimeEnvironment.set(key, item);}
    const configEnv = [...runtimeEnvironment].map(([key, item]) => key + '=' + item);
    const existingMounts = options.runHostConfig?.Mounts;
    const hostConfig = {
      ...options.runHostConfig,
      NetworkMode: networkMode,
      ...(preparedMounts.mounts.length > 0 || Array.isArray(existingMounts) || emulator
        ? { Mounts: [...(Array.isArray(existingMounts) ? existingMounts : []), ...preparedMounts.mounts,
          ...(emulator ? [{ Type: 'bind', Source: emulator.source, Target: buildEmulatorTarget, ReadOnly: true }] : [])] }
        : {}),
    };
    const createBody = {
      Image: runnerImage.id,
      Entrypoint: emulator ? [buildEmulatorTarget, ...command.entrypoint] : command.entrypoint,
      Cmd: command.cmd,
      Env: configEnv,
      WorkingDir: stage.config.WorkingDir ?? '/',
      User: stage.config.User ?? '',
      Tty: false,
      OpenStdin: false,
      HostConfig: hostConfig,
    };
    const created = await containers.create(createBody, 'build-' + randomUUID());
    intermediateContainers.push({
      containerId: created.Id,
      imageId: runnerImage.id,
      ...(preparedMounts.sensitive ? { sensitive: true } : {}),
    });
    if (options.signal?.aborted) {throw abortError();}
    const cancel = (): void => {void containers.kill(created.Id).catch(() => undefined);};
    options.signal?.addEventListener('abort', cancel, { once: true });
    let started = false;
    try {
      if (options.signal?.aborted) {cancel(); throw abortError();}
      await containers.start(created.Id);
      started = true;
      const result = await containers.wait(created.Id);
      const logs = await containers.logs(created.Id, new URLSearchParams('stdout=1&stderr=1'), true);
      if ((!options.quiet || result.StatusCode !== 0) && logs.length > 0) {await options.onProgress({ stream: logs.toString('utf8') });}
      if (result.StatusCode !== 0) {
        throw new BuildCommandError(result.StatusCode, 'RUN failed at Dockerfile line ' + line + ' with exit code ' + result.StatusCode);
      }
      const record = await containers.containers.get(created.Id);
      const previousRoot = stage.rootfs + '.previous-' + randomUUID();
      await rename(stage.rootfs, previousRoot);
      await copyOwnership(stage.rootfs, previousRoot);
      try {
        await copyTree(record.rootfsPath, stage.rootfs, true);
        const mountPaths = preparedMounts.mounts.flatMap((mount) => typeof mount.Target === 'string' ? [mount.Target] : []);
        const hostMounts = Array.isArray(options.runHostConfig?.Mounts) ? options.runHostConfig.Mounts : [];
        for (const mount of hostMounts) {
          if (typeof mount === 'object' && mount !== null && 'Target' in mount && typeof mount.Target === 'string') {mountPaths.push(mount.Target);}
        }
        const binds = Array.isArray(options.runHostConfig?.Binds) ? options.runHostConfig.Binds : [];
        for (const bind of binds) {
          if (typeof bind === 'string' && bind.split(':')[1]?.startsWith('/')) {mountPaths.push(bind.split(':')[1]!);}
        }
        await restoreBuildRuntimePaths(previousRoot, stage.rootfs, ['/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/proc', '/dev', '/sys', ...mountPaths]);
      } finally {
        await rm(previousRoot, { recursive: true, force: true });
        await removeOwnershipFile(previousRoot);
      }
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      await containers.kill(created.Id).catch(() => undefined);
      if (started) {
        await containers.wait(created.Id).catch(() => undefined);
      }
    }
  } finally {
    await emulator?.cleanup().catch(() => undefined);
    await preparedMounts.cleanup();
  }
}

async function restoreBuildRuntimePaths(previous: string, current: string, paths: readonly string[]): Promise<void> {
  for (const raw of [...new Set(paths)].sort((left, right) => left.length - right.length)) {
    if (!raw.startsWith('/') || raw.split('/').includes('..')) {throw new ImageEngineError(400, 'Invalid build mount destination: ' + raw);}
    const path = normalize(raw).replace(/^\/+/, '');
    if (!path) {throw new ImageEngineError(400, 'A build mount cannot replace the root filesystem');}
    const parts = path.split(sep);
    for (const root of [previous, current]) {
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        const info = await lstatOrUndefined(parent);
        if (info && (!info.isDirectory() || info.isSymbolicLink())) {
          throw new ImageEngineError(400, 'Build mount destination traverses a non-directory: ' + raw);
        }
      }
    }
    const source = join(previous, path);
    const target = join(current, path);
    await rm(target, { recursive: true, force: true });
    if (await lstatOrUndefined(source)) {await copyTree(source, target);}
    else {
      let parent = dirname(path);
      while (parent !== '.') {
        if (await lstatOrUndefined(join(previous, parent))) {break;}
        try {await rmdir(join(current, parent));}
        catch (error) {
          if (['ENOTEMPTY', 'ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {break;}
          throw error;
        }
        parent = dirname(parent);
      }
    }
  }
}

type PreparedRunMounts = Readonly<{
  mounts: readonly Record<string, unknown>[];
  environment: readonly (readonly [string, string])[];
  sensitive: boolean;
  cleanup: () => Promise<void>;
}>;

async function prepareRunMounts(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  mounts: readonly RunMount[],
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  instruction: DockerInstruction,
): Promise<PreparedRunMounts> {
  const hostMounts: Record<string, unknown>[] = [];
  const environment: Array<readonly [string, string]> = [];
  const temporaryRoots: string[] = [];
  const sshCleanups: Array<() => Promise<void>> = [];
  const releaseLocks: Array<() => void> = [];
  let sensitive = false;
  let sshMountIndex = 0;
  const cleanup = async (): Promise<void> => {
    for (const release of releaseLocks.reverse()) {release();}
    for (const close of sshCleanups.reverse()) {await close().catch(() => undefined);}
    for (const path of temporaryRoots.reverse()) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
  };
  try {
    for (const mount of mounts) {
      if (mount.type === 'secret') {
        sensitive = true;
        const id = mount.id ?? (mount.target ? basename(mount.target) : undefined);
        if (!id) {throw dockerfileError(instruction, 'RUN secret mount requires id= when env= is used without target=');}
        const secret = await options.buildSession?.getSecret(id);
        if (!secret) {
          if (mount.required) {throw new ImageEngineError(400, 'Required build secret is unavailable: ' + id);}
          continue;
        }
        try {
          if (mount.env) {environment.push([mount.env, secret.toString('utf8')]);}
          if (mount.target) {
            const temporaryRoot = await mkdtemp(join(images.dataRoot, '.build-run-secret-'));
            temporaryRoots.push(temporaryRoot);
            const source = join(temporaryRoot, 'secret');
            const mode = mount.mode ?? 0o400;
            await writeFile(source, secret, { mode });
            await chmod(source, mode);
            const daemonUid = process.getuid?.() ?? 0;
            const daemonGid = process.getgid?.() ?? daemonUid;
            if (daemonUid === 0) {await chown(source, mount.uid ?? 0, mount.gid ?? 0);}
            else if ((mount.uid ?? 0) !== 0 || (mount.gid ?? 0) !== 0) {
              throw new ImageEngineError(501, 'RUN secret mount ownership requires a rootful daemon');
            }
            hostMounts.push({ Type: 'bind', Source: source, Target: mount.target, ReadOnly: true, BindOptions: { Propagation: 'rprivate' } });
          }
        } finally {
          secret.fill(0);
        }
        continue;
      }
      if (mount.type === 'ssh') {
        const index = sshMountIndex++;
        const id = mount.id ?? 'default';
        const target = mount.target || '/run/buildkit/ssh_agent.' + index;
        const temporaryRoot = await mkdtemp(join(tmpdir(), 'dts-ssh-'));
        temporaryRoots.push(temporaryRoot);
        const socketPath = join(temporaryRoot, 'agent.sock');
        const closeAgent = await options.buildSession?.listenSshAgent(id, socketPath, {
          uid: mount.uid ?? 0,
          gid: mount.gid ?? 0,
          mode: mount.mode ?? 0o600,
        });
        if (!closeAgent) {
          if (mount.required) {throw new ImageEngineError(400, 'Required SSH agent is unavailable: ' + id);}
          continue;
        }
        sensitive = true;
        sshCleanups.push(closeAgent);
        environment.push(['SSH_AUTH_SOCK', target]);
        hostMounts.push({ Type: 'bind', Source: socketPath, Target: target, ReadOnly: true, BindOptions: { Propagation: 'rprivate' } });
        continue;
      }
      if (mount.type === 'tmpfs') {
        hostMounts.push({
          Type: 'tmpfs',
          Target: mount.target,
          ReadOnly: mount.readOnly,
          TmpfsOptions: {
            ...(mount.size !== undefined ? { SizeBytes: mount.size } : {}),
            ...(mount.mode !== undefined ? { Mode: mount.mode } : {}),
            // Builds can run files from a tmpfs mount, unlike containers, which default to noexec.
            Options: [['exec']],
          },
        });
        continue;
      }
      if (mount.type === 'cache') {
        const id = mount.id ?? mount.target;
        const key = mount.sharing === 'private' ? stage.buildId + '\0' + id : id;
        const cacheRoot = join(images.dataRoot, 'build-cache-v2', 'run-mounts');
        await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
        const cacheHash = createHash('sha256').update(key).digest('hex');
        const cachePath = join(cacheRoot, cacheHash);
        if (mount.sharing === 'locked') {releaseLocks.push(await acquireRunCacheMountLock(cachePath, options.signal));}
        if (mount.sharing === 'private') {
          let privatePaths = privateRunCacheMounts.get(stage.buildId);
          if (!privatePaths) {privatePaths = new Set<string>(); privateRunCacheMounts.set(stage.buildId, privatePaths);}
          privatePaths.add(cachePath);
        }
        releaseLocks.push(activateRunCacheMount(cachePath));
        let cacheInfo = await lstatOrUndefined(cachePath);
        if (!cacheInfo) {
          const releaseInitialization = await acquireRunCacheMountLock(cachePath + '\0initialize', options.signal);
          try {
            cacheInfo = await lstatOrUndefined(cachePath);
            if (!cacheInfo) {
              const staging = await mkdtemp(join(cacheRoot, '.initialize-'));
              try {
                if (mount.source && !mount.from) {throw dockerfileError(instruction, 'RUN cache mount source requires from=');}
                if (mount.from) {
                  const seed = await resolveRunMountRoot(images, engineConfig, context, completedStages, options, mount.from);
                  try {
                    const sourceName = normalizeRunMountSource(mount.source ?? '.', instruction);
                    const sourcePathValue = sourceName ? resolve(seed.root, sourceName) : seed.root;
                    const sourceInfo = await lstatOrUndefined(sourcePathValue);
                    if (!sourceInfo) {throw dockerfileError(instruction, 'RUN cache mount source does not exist: ' + (mount.source ?? '.'));}
                    const resolvedRoot = await realpath(seed.root);
                    const resolvedSource = await realpath(sourcePathValue);
                    const resolvedRelative = relative(resolvedRoot, resolvedSource);
                    if (resolvedRelative === '..' || resolvedRelative.startsWith('..' + sep) || isAbsolute(resolvedRelative)) {
                      throw dockerfileError(instruction, 'RUN cache mount source escapes its root');
                    }
                    const resolvedInfo = await lstat(resolvedSource);
                    if (!resolvedInfo.isDirectory()) {throw dockerfileError(instruction, 'RUN cache mount source must be a directory');}
                    if (seed.isContext) {
                      const logicalName = relative(context.root, sourcePathValue).split(sep).join('/');
                      const contextName = relative(resolvedRoot, resolvedSource).split(sep).join('/');
                      if (logicalName && isIgnored(logicalName, context.ignored)) {
                        throw dockerfileError(instruction, 'RUN cache mount source is excluded from the build context');
                      }
                      const copied = await copyContextEntry(resolvedSource, staging, contextName, context.ignored);
                      if (!copied) {throw dockerfileError(instruction, 'RUN cache mount source is excluded from the build context');}
                    } else {await copyTree(resolvedSource, staging);}
                  } finally {
                    if (seed.cleanup) {await rm(seed.cleanup, { recursive: true, force: true }).catch(() => undefined);}
                  }
                }
                await chmod(staging, mount.mode ?? 0o755);
                const daemonUid = process.getuid?.() ?? 0;
                if (daemonUid === 0) {await chown(staging, mount.uid ?? 0, mount.gid ?? 0);}
                else if ((mount.uid ?? 0) !== 0 || (mount.gid ?? 0) !== 0) {
                  throw new ImageEngineError(501, 'RUN cache mount ownership requires a rootful daemon');
                }
                await rename(staging, cachePath);
              } finally {await rm(staging, { recursive: true, force: true }).catch(() => undefined);}
              cacheInfo = await lstatOrUndefined(cachePath);
            }
          } finally {releaseInitialization();}
        }
        if (!cacheInfo?.isDirectory() || cacheInfo.isSymbolicLink()) {
          throw new ImageEngineError(500, 'RUN cache mount storage is not a directory');
        }
        hostMounts.push({ Type: 'bind', Source: cachePath, Target: mount.target, ReadOnly: mount.readOnly, BindOptions: { Propagation: 'rprivate' } });
        continue;
      }

      const resolvedMountRoot = await resolveRunMountRoot(images, engineConfig, context, completedStages, options, mount.from);
      const sourceRoot = resolvedMountRoot.root;
      const sourceIsContext = resolvedMountRoot.isContext;
      if (resolvedMountRoot.cleanup) {temporaryRoots.push(resolvedMountRoot.cleanup);}
      const sourceName = normalizeRunMountSource(mount.source ?? '.', instruction);
      const sourcePathValue = sourceName ? resolve(sourceRoot, sourceName) : sourceRoot;
      const relativeSource = relative(sourceRoot, sourcePathValue);
      if (relativeSource.startsWith('..') || relativeSource.split(sep).some((part) => part === '..')) {
        throw dockerfileError(instruction, 'RUN --mount source escapes its root');
      }
      const sourceInfo = await lstatOrUndefined(sourcePathValue);
      if (!sourceInfo) {throw dockerfileError(instruction, 'RUN --mount source does not exist: ' + (mount.source ?? '.'));}
      const resolvedRoot = await realpath(sourceRoot);
      const resolvedSource = await realpath(sourcePathValue);
      const resolvedRelative = relative(resolvedRoot, resolvedSource);
      if (resolvedRelative === '..' || resolvedRelative.startsWith('..' + sep) || isAbsolute(resolvedRelative)) {
        throw dockerfileError(instruction, 'RUN --mount source escapes its root');
      }
      let bindSource = resolvedSource;
      if (sourceIsContext || !mount.readOnly) {
        const temporaryRoot = await mkdtemp(join(images.dataRoot, '.build-run-mount-'));
        temporaryRoots.push(temporaryRoot);
        bindSource = join(temporaryRoot, 'source');
        if (sourceIsContext) {
          const logicalName = relative(context.root, sourcePathValue).split(sep).join('/');
          const contextName = relative(resolvedRoot, resolvedSource).split(sep).join('/');
          if (logicalName && isIgnored(logicalName, context.ignored)) {
            throw dockerfileError(instruction, 'RUN --mount source is excluded from the build context');
          }
          const copied = await copyContextEntry(resolvedSource, bindSource, contextName, context.ignored);
          if (!copied) {throw dockerfileError(instruction, 'RUN --mount source is excluded from the build context');}
        } else {await copyTree(resolvedSource, bindSource);}
      }
      hostMounts.push({ Type: 'bind', Source: bindSource, Target: mount.target, ReadOnly: mount.readOnly, BindOptions: { Propagation: 'rprivate' } });
    }
    return { mounts: hostMounts, environment, sensitive, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function normalizeRunMountSource(value: string, instruction: DockerInstruction): string {
  const normalized = value.replace(/\\/g, '/');
  if (normalized.includes('\0') || normalized.split('/').some((part) => part === '..')) {
    throw dockerfileError(instruction, 'RUN --mount source must be a safe path within its root');
  }
  const parts = normalized.replace(/^\/+/, '').split('/').filter((part) => part && part !== '.');
  return parts.join(sep);
}

type ResolvedRunMountRoot = Readonly<{ root: string; isContext: boolean; cleanup?: string }>;

async function resolveRunMountRoot(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  from?: string,
): Promise<ResolvedRunMountRoot> {
  if (!from || from === 'context') {
    await options.authorizeBuildContext?.();
    return { root: context.root, isContext: true };
  }
  const sourceStage = completedStages.find((candidate) => matchesBuildStage(candidate, from));
  if (sourceStage) {return { root: sourceStage.rootfs, isContext: false };}
  const temporaryRoot = await mkdtemp(join(images.dataRoot, '.build-run-source-'));
  const root = join(temporaryRoot, 'rootfs');
  try {
    if (from.toLowerCase() === 'scratch') {await mkdir(root, { recursive: true, mode: 0o755 });}
    else {
      const sourceImage = await resolveCopySourceImage(images, from, engineConfig, options);
      await prepareContainerRootfs(images, sourceImage, root);
    }
    return { root, isContext: false, cleanup: temporaryRoot };
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function activateRunCacheMount(path: string): () => void {
  activeRunCacheMounts.set(path, (activeRunCacheMounts.get(path) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {return;}
    released = true;
    const active = (activeRunCacheMounts.get(path) ?? 1) - 1;
    if (active > 0) {activeRunCacheMounts.set(path, active);}
    else {activeRunCacheMounts.delete(path);}
  };
}

export function isRunCacheMountActive(path: string): boolean {
  return (activeRunCacheMounts.get(path) ?? 0) > 0;
}

async function measureRunCacheMount(root: string): Promise<Readonly<{ size: number; modifiedAt: number }>> {
  let size = 0;
  let modifiedAt = 0;
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path);
    modifiedAt = Math.max(modifiedAt, info.mtimeMs);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const name of await readdir(path)) {await visit(join(path, name));}
    } else if (info.isFile() || info.isSymbolicLink()) {size += info.size;}
  };
  await visit(root);
  return { size, modifiedAt };
}

export async function acquireRunCacheMountLock(key: string, signal?: AbortSignal): Promise<() => void> {
  const previous = lockedRunCacheMounts.get(key) ?? Promise.resolve();
  let releaseCurrent = (): void => undefined;
  const current = new Promise<void>((resolveCurrent) => {releaseCurrent = resolveCurrent;});
  lockedRunCacheMounts.set(key, current);
  if (signal) {
    let cancel = (): void => undefined;
    try {
      await Promise.race([previous, new Promise<never>((_resolve, reject) => {
        cancel = () => reject(signal.reason ?? new Error('Build cache mount wait cancelled'));
        if (signal.aborted) {cancel();} else {signal.addEventListener('abort', cancel, { once: true });}
      })]);
    } catch (error) {
      void previous.then(() => {
        releaseCurrent();
        if (lockedRunCacheMounts.get(key) === current) {lockedRunCacheMounts.delete(key);}
      });
      throw error;
    } finally {signal.removeEventListener('abort', cancel);}
  } else {await previous;}
  let released = false;
  return () => {
    if (released) {return;}
    released = true;
    releaseCurrent();
    if (lockedRunCacheMounts.get(key) === current) {lockedRunCacheMounts.delete(key);}
  };
}

async function copyInstruction(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  value: string,
  instruction: DockerInstruction,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
): Promise<void> {
  const parsed = parseCopyArguments(value, instruction);
  if (parsed.checksum && (parsed.sources.length !== 1 || !/^https?:\/\//i.test(parsed.sources[0] ?? ''))) {
    throw dockerfileError(instruction, 'ADD --checksum requires a single HTTP source');
  }
  const heredocs = instruction.heredocs ?? [];
  const owner = parsed.owner ? await resolveOwnership(stage.rootfs, parsed.owner, instruction) : undefined;
  const owners = rootlessOwnership() ? await readOwnership(stage.rootfs) : undefined;
  const fromStage = parsed.from ? completedStages.find((candidate) => matchesBuildStage(candidate, parsed.from)) : undefined;
  let sourceRoot = fromStage?.rootfs ?? context.root;
  const temporaryRoots: string[] = [];
  try {
    if (parsed.from && !fromStage) {
      const image = await resolveCopySourceImage(images, parsed.from, engineConfig, options);
      const temporaryRoot = await mkdtemp(join(images.dataRoot, '.build-copy-source-'));
      temporaryRoots.push(temporaryRoot);
      sourceRoot = join(temporaryRoot, 'rootfs');
      await prepareContainerRootfs(images, image, sourceRoot);
    }
    const fromImageSource = Boolean(parsed.from);
    const sourcePaths: Array<Readonly<{
      path: string;
      name: string;
      remote: boolean;
      contextPath?: string;
      sourceRelativePath?: string;
      sourcePattern?: string;
    }>> = [];
    const excludePatterns = parsed.excludes.map(globRegex);
    const heredocRoot = heredocs.length > 0 ? await mkdtemp(join(images.dataRoot, '.build-copy-heredoc-')) : undefined;
    if (heredocRoot) {temporaryRoots.push(heredocRoot);}
    let heredocIndex = 0;
    for (const source of parsed.sources) {
      if (heredocs.length > 0 && isHeredocSource(source)) {
        const heredoc = heredocs[heredocIndex++];
        if (!heredoc || !heredocRoot) {throw dockerfileError(instruction, 'COPY heredoc sources do not match their delimiters');}
        const sourcePathValue = join(heredocRoot, 'source-' + heredocIndex);
        const content = heredoc.expand ? expand(heredoc.content, buildEnvironment(stage.buildArgs, stage.environment)) : heredoc.content;
        await writeFile(sourcePathValue, content, { mode: 0o644 });
        await chmod(sourcePathValue, 0o644);
        sourcePaths.push({
          path: sourcePathValue,
          name: heredoc.delimiter,
          remote: false,
          sourceRelativePath: heredoc.delimiter,
          sourcePattern: heredoc.delimiter,
        });
        continue;
      }
      if (instruction.name === 'ADD' && /^https?:\/\//i.test(source)) {
        const url = new URL(source);
        let destination: string;
        let name: string;
        if (options.fetchRemoteSource) {
          const directory = await mkdtemp(join(images.dataRoot, '.build-add-'));
          temporaryRoots.push(directory);
          destination = await options.fetchRemoteSource(source, parsed.checksum, join(directory, 'source'));
          name = basename(destination);
        } else {
          const response = await fetch(url, options.signal ? { signal: options.signal } : {});
          if (!response.ok || !response.body) {throw new ImageEngineError(response.status || 502, 'ADD could not fetch ' + url.toString());}
          name = basename(decodeURIComponent(url.pathname)) || 'download';
          destination = join(context.root, '.add-download-' + randomUUID());
          const hash = createHash('sha256');
          const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {hash.update(chunk); callback(null, chunk);} });
          await pipeline(Readable.from(response.body), meter, createWriteStream(destination, { flags: 'wx', mode: 0o644 }),
            options.signal ? { signal: options.signal } : {});
          if (parsed.checksum && 'sha256:' + hash.digest('hex') !== parsed.checksum) {
            throw dockerfileError(instruction, 'ADD checksum mismatch');
          }
        }
        sourcePaths.push({ path: destination, name, remote: true, sourceRelativePath: name, sourcePattern: name });
        continue;
      }
      if (fromImageSource) {
        const matches = await expandImagePattern(sourceRoot, source);
        if (matches.length === 0) {throw dockerfileError(instruction, 'COPY source does not exist: ' + source);}
        sourcePaths.push(...matches.map(({ path, relativePath }) => ({
          path,
          name: basename(relativePath) || basename(path),
          remote: false,
          sourceRelativePath: relativePath,
          sourcePattern: source,
        })));
      } else {
        await options.authorizeBuildContext?.();
        const matches = await contextCopySources(context, source);
        if (matches.length === 0) {throw dockerfileError(instruction, 'COPY source did not match any files: ' + source);}
        sourcePaths.push(...matches.map(({ path, contextPath, requestedPath }) => ({
          path,
          name: requestedPath.split('/').at(-1) || '.',
          remote: false,
          contextPath,
          sourceRelativePath: requestedPath,
          sourcePattern: source,
        })));
      }
    }
    if (heredocIndex !== heredocs.length) {throw dockerfileError(instruction, 'COPY heredoc sources do not match their delimiters');}
    const destinationValue = parsed.destination;
    const destination = resolveContainerPath(stage, destinationValue);
    const destinationPath = await resolveCopyDestination(stage.rootfs, destination, parsed.link);
    const destinationInfo = await lstatOrUndefined(destinationPath);
    const destinationIsDirectory = parsed.parents || destinationValue.endsWith('/') || destinationValue.endsWith(sep)
      || destinationInfo?.isDirectory() === true;
    if (sourcePaths.length > 1 && !destinationIsDirectory) {
      throw dockerfileError(instruction, 'COPY with multiple sources requires a directory destination');
    }
    if (destinationIsDirectory) {
      const directory = '/' + relative(stage.rootfs, destinationPath).split(sep).join('/');
      if (parsed.link) {await ensureLinkedDirectory(stage.rootfs, directory);}
      else {await ensureDirectory(stage.rootfs, directory);}
    }
    for (const sourceEntry of sourcePaths) {
      const sourceInfo = await lstat(sourceEntry.path);
      const archive = instruction.name === 'ADD' && (parsed.unpack ?? !sourceEntry.remote)
        && sourceInfo.isFile() && isTarFile(sourceEntry.name);
      const preservedPath = parsed.parents
        ? preserveCopySourcePath(sourceEntry.sourcePattern ?? sourceEntry.name, sourceEntry.sourceRelativePath ?? sourceEntry.name)
        : '';
      const target = archive ? destination
        : parsed.parents ? preservedPath ? join(destination, preservedPath) : destination
          : sourceInfo.isDirectory() ? destination
        : destinationIsDirectory ? join(destination, sourceEntry.name) : destination;
      const targetPath = await resolveCopyDestination(stage.rootfs, target, parsed.link);
      const targetInfo = await lstatOrUndefined(targetPath);
      if (!parsed.link && sourceInfo.isDirectory() && targetInfo && (!targetInfo.isDirectory() || targetInfo.isSymbolicLink())) {
        throw dockerfileError(instruction, 'Cannot copy a directory over a non-directory destination');
      }
      if (archive) {
        if (parsed.link) {await ensureLinkedDirectory(stage.rootfs, target);}
        await mkdir(targetPath, { recursive: true, mode: 0o755 });
        await extractTarInto(sourceEntry.path, targetPath, owner);
        if (owners) {await applyArchiveOwnership(sourceEntry.path, owners, relative(stage.rootfs, targetPath).split(sep).join('/'), owner);}
      } else if (sourceEntry.contextPath !== undefined) {
        await copyContextEntry(sourceEntry.path, targetPath, sourceEntry.contextPath, context.ignored, parsed.mode, owner, excludePatterns, stage.rootfs, parsed.link, owners);
      } else {
        await copyEntry(sourceEntry.path, targetPath, parsed.mode, owner, excludePatterns, sourceInfo.isDirectory() ? '' : sourceEntry.name, stage.rootfs, parsed.link, owners);
      }
    }
    if (owners) {await writeOwnership(stage.rootfs, owners);}
  } finally {
    for (const temporaryRoot of temporaryRoots.reverse()) {await rm(temporaryRoot, { recursive: true, force: true });}
  }
}

async function saveStageImage(
  images: ImageStore,
  stage: BuildStage,
  tags: readonly string[],
  createdBy: string,
  signal?: AbortSignal,
  manifestAnnotations?: Readonly<Record<string, string>>,
): Promise<StoredImage> {
  return saveFilesystemImage(images, {
    rootfsPath: stage.rootfs,
    platform: stage.platform,
    config: stage.config,
    tags,
    history: stage.history.map((entry) => ({ created_by: entry, empty_layer: true })),
    createdBy,
    ...(stage.parentId ? { parentId: stage.parentId } : {}),
    ...(manifestAnnotations ? { manifestAnnotations } : {}),
    ...(signal ? { signal } : {}),
  });
}

async function buildImageCacheKey(
  images: ImageStore,
  instructions: readonly DockerInstruction[],
  globalArgs: Map<string, string>,
  contextFingerprint: string,
  options: BuildImageOptions,
  engineConfig: EngineConfig,
  stageIndices: ReadonlyMap<DockerInstruction, number>,
  planned: boolean,
): Promise<string | undefined> {
  const baseImages: string[] = [];
  const copySourceImages: string[] = [];
  const stages = new Set<string>();
  const stageNumbers = new Set<number>();
  let stageIndex = 0;
  let currentStageName = '';
  let hasFrom = false;
  for (const instruction of instructions) {
    if (!hasFrom && instruction.name === 'ARG') {
      const [name, defaultValue] = splitAssignment(instruction.value);
      if (!globalArgs.has(name) && defaultValue !== undefined) {globalArgs.set(name, expandArgument(defaultValue, instruction, globalArgs));}
      continue;
    }
    if (instruction.name === 'FROM') {
      if (!planned && stageIndex > 0 && options.target
        && (currentStageName === options.target.toLowerCase() || String(stageIndex - 1) === options.target)) {
        break;
      }
      hasFrom = true;
      const from = parseFrom(expand(instruction.value, globalArgs), instruction.line);
      const priorStage = stages.has(from.image.toLowerCase()) || (/^\d+$/.test(from.image) && stageNumbers.has(Number(from.image)));
      if (!priorStage) {
        if (from.image.toLowerCase() === 'scratch') {baseImages.push('scratch');}
        else {
          const image = await findBuildCacheBaseImage(images, from, options, engineConfig);
          if (!image) {return undefined;}
          baseImages.push(image.id);
        }
      }
      if (from.name) {stages.add(from.name);}
      const originalIndex = stageIndices.get(instruction);
      if (originalIndex !== undefined) {stageNumbers.add(originalIndex);}
      currentStageName = from.name ?? '';
      stageIndex += 1;
      continue;
    }
    if (instruction.name === 'ADD' && (/https?:\/\//i.test(instruction.value) || instruction.value.includes('$'))) {
      return undefined;
    }
    if (instruction.name === 'RUN' && /(?:^|\s)--mount(?:=|\s)/.test(instruction.value)) {
      return undefined;
    }
    if (instruction.name === 'COPY' && /(?:^|\s)--from(?:=|\s)/.test(instruction.value)) {
      const parsed = parseCopyArguments(instruction.value, instruction);
      if (!parsed.from || parsed.from.includes('$')) {return undefined;}
      const sourceIsStage = stages.has(parsed.from.toLowerCase()) || (/^\d+$/.test(parsed.from) && stageNumbers.has(Number(parsed.from)));
      if (!sourceIsStage) {
        const image = await findBuildCacheBaseImage(images, { image: parsed.from }, options, engineConfig);
        if (!image) {return undefined;}
        copySourceImages.push(image.id);
      }
    }
  }
  const input = {
    format: 'layered-build-v3',
    instructions: instructions.map(({ name, value, heredocs }) => [name, value, heredocs ?? []]),
    contextFingerprint,
    baseImages,
    copySourceImages,
    buildArgs: [...globalArgs].sort(([left], [right]) => left.localeCompare(right)),
    options: {
      buildArgs: options.buildArgs,
      labels: options.labels,
      platform: options.platform ?? '',
      target: options.target ?? '',
      networkMode: options.networkMode ?? '',
      runHostConfig: options.runHostConfig ?? {},
    },
  };
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

async function findBuildCacheBaseImage(
  images: ImageStore,
  from: ParsedFrom,
  options: BuildImageOptions,
  engineConfig: EngineConfig,
): Promise<StoredImage | undefined> {
  const platformValue = from.platform ?? options.platform;
  return resolveBuildBaseImage(images, from.image, platformValue, options, engineConfig);
}

async function resolveBuildBaseImage(images: ImageStore, reference: string, platform: string | undefined,
  options: BuildImageOptions, engineConfig: EngineConfig): Promise<StoredImage> {
  const resolved = await options.resolveSourceImage?.(reference, platform);
  reference = resolved?.reference ?? reference;
  const verify = (image: StoredImage): StoredImage => {
    if (resolved?.checksum && resolved.checksum !== (image.indexDigest ?? image.manifestDigest)) {
      throw new ImageEngineError(400, 'BuildKit image source checksum mismatch');
    }
    return image;
  };
  if (!(resolved?.pull ?? options.pull)) {
    try {
      const image = await images.findForBuild(reference, platform, resolved?.checksum);
      options.onSourceImage?.(reference, image);
      return verify(image);
    }
    catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
  }
  const auth = await resolveBuildRegistryAuth(options, reference);
  const pulled = await pullImage(images, withDefaultImageTag(reference), {
    ...(platform ? { platform } : {}), ...(auth ? { auth } : {}), insecureRegistries: engineConfig.insecureRegistries,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!pulled[0]) {throw new ImageEngineError(404, 'Base image was not found: ' + reference);}
  options.onSourceImage?.(reference, pulled[0]);
  return verify(pulled[0]);
}

async function findBuildCacheFrom(
  images: ImageStore,
  references: readonly string[],
  cacheKey: string,
  options: BuildImageOptions,
  engineConfig: EngineConfig,
): Promise<StoredImage | undefined> {
  for (const reference of references) {
    let image: StoredImage;
    try {image = await images.find(reference, options.platform);}
    catch (error) {
      if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
      const auth = await resolveBuildRegistryAuth(options, reference);
      const pulled = await pullImage(images, withDefaultImageTag(reference), {
        ...(options.platform ? { platform: options.platform } : {}),
        ...(auth ? { auth } : {}),
        insecureRegistries: engineConfig.insecureRegistries,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!pulled[0]) {continue;}
      image = pulled[0];
    }
    if (image.manifest.annotations?.[BUILD_CACHE_ANNOTATION] === cacheKey) {return image;}
  }
  return undefined;
}

async function readBuildCache(dataRoot: string, key: string, images: ImageStore): Promise<StoredImage | undefined> {
  const recordPath = join(dataRoot, 'build-cache-v1', key + '.json');
  try {
    const value = JSON.parse(await readFile(recordPath, 'utf8')) as unknown;
    if (!isBuildCacheMetadata(value, key)) {
      await rm(recordPath, { force: true });
      return undefined;
    }
    try {return await images.find(value.imageId);}
    catch (error) {
      if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
      await rm(recordPath, { force: true });
      return undefined;
    }
  } catch (error) {
    if (isMissing(error)) {return undefined;}
    await rm(recordPath, { force: true }).catch(() => undefined);
    return undefined;
  }
}

async function writeBuildCache(dataRoot: string, key: string, imageId: string): Promise<void> {
  const cacheRoot = join(dataRoot, 'build-cache-v1');
  const recordPath = join(cacheRoot, key + '.json');
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const temporaryPath = recordPath + '.tmp-' + randomUUID();
  try {
    const metadata: BuildCacheMetadata = {
      version: 1,
      key,
      imageId,
    };
    await writeFile(temporaryPath, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, recordPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function isBuildCacheMetadata(value: unknown, key: string): value is BuildCacheMetadata {
  return isRecord(value) && value.version === 1 && value.key === key && typeof value.imageId === 'string';
}

async function readBuildContext(images: ImageStore, source: NodeJS.ReadableStream, dockerfile: string, signal?: AbortSignal,
  externalDockerfile = false, dockerignoreContent?: string): Promise<BuildContext> {
  const transfer = await mkdtemp(join(images.dataRoot, '.build-context-'));
  const root = join(transfer, 'context');
  const archive = join(transfer, 'context.tar');
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await pipeline(Readable.from(source), createWriteStream(archive, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
    await completeTarArchive(archive);
    const entries = await extractBuildContext(archive, root, signal);
    const dockerfileName = safeContextName(dockerfile);
    if (!externalDockerfile && !entries.has(dockerfileName)) {throw new ImageEngineError(400, 'Build context is missing Dockerfile: ' + dockerfileName);}
    const ignorePath = join(root, '.dockerignore');
    const ignored = dockerignoreContent !== undefined ? parseIgnorePatterns(dockerignoreContent)
      : await readFile(ignorePath, 'utf8').then(parseIgnorePatterns).catch((error: unknown) => {
      if (isMissing(error)) {return [];}
      throw error;
    });
    const fingerprint = await fingerprintBuildContext(root);
    return { root, archive, ignored, fingerprint: dockerignoreContent === undefined ? fingerprint
      : createHash('sha256').update(fingerprint).update(dockerignoreContent).digest('hex'),
      cleanup: () => rm(transfer, { recursive: true, force: true }) };
  } catch (error) {
    await rm(transfer, { recursive: true, force: true });
    throw error;
  }
}

// Docker CLI contexts with an external Dockerfile end without the padding and end marker that GNU tar expects.
async function completeTarArchive(archive: string): Promise<void> {
  const { size } = await stat(archive);
  const missing = (512 - size % 512) % 512;
  if (size === 0 || missing === 0 || !await isUncompressedTar(archive)) {return;}
  await appendFile(archive, Buffer.alloc(missing + 1024));
}

async function isUncompressedTar(archive: string): Promise<boolean> {
  const file = await open(archive, 'r');
  try {
    const magic = Buffer.alloc(5);
    await file.read(magic, 0, magic.length, 257);
    return magic.toString('latin1') === 'ustar';
  } finally {await file.close();}
}

export async function extractBuildContext(archive: string, root: string, signal?: AbortSignal): Promise<Set<string>> {
  const entries = await listArchiveEntries(archive);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const tar = spawn('tar', ['--extract', '--file=' + archive, '--directory=' + root, '--no-same-owner', '--same-permissions', '--warning=no-unknown-keyword'],
    { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}) });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(tar);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Build context is not a valid tar archive');}
  return entries;
}

async function fingerprintBuildContext(root: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (directory: string, parent = ''): Promise<void> => {
    const entries = (await readdir(directory)).sort((left, right) => left.localeCompare(right));
    for (const name of entries) {
      const path = join(directory, name);
      const relativePath = parent ? parent + '/' + name : name;
      const info = await lstat(path);
      const kind = info.isDirectory() ? 'directory' : info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : 'special';
      hash.update(JSON.stringify([relativePath, kind, info.mode & 0o7777, info.size, info.mtimeMs]));
      if (info.isSymbolicLink()) {hash.update(await readlink(path));}
      else if (info.isFile()) {
        for await (const chunk of createReadStream(path)) {hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
      } else if (info.isDirectory()) {
        await visit(path, relativePath);
      } else {
        hash.update(String(info.rdev));
      }
    }
  };
  await visit(root);
  return hash.digest('hex');
}

async function listArchiveEntries(archive: string): Promise<Set<string>> {
  const child = spawn('tar', ['--list', '--file=' + archive], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_CONTEXT_INDEX_BYTES) {child.kill('SIGTERM'); return;}
    output.push(Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (size > MAX_CONTEXT_INDEX_BYTES) {throw new ImageEngineError(413, 'Build context contains too many entries');}
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Build context is not a valid tar archive');}
  const entries = new Set<string>();
  for (const line of Buffer.concat(output, size).toString('utf8').split('\n')) {
    if (!line) {continue;}
    const name = safeContextName(line);
    if (name) {entries.add(name);}
  }
  return entries;
}

export function dockerfileBuildWarnings(source: string, options: Readonly<Record<string, string>>): DockerfileWarning[] {
  return dockerfileWarnings(source, parseDockerfile(source), options);
}

export function dockerfileLint(source: string, filename: string, options: Readonly<Record<string, string>>): Readonly<Record<string, Buffer>> {
  try {
    const instructions = parseDockerfile(source);
    const firstFrom = instructions.findIndex((instruction) => instruction.name === 'FROM');
    if (firstFrom < 0 || instructions.slice(0, firstFrom).some((instruction) => instruction.name !== 'ARG')) {
      throw new ImageEngineError(400, 'Dockerfile must contain a FROM instruction');
    }
    for (const instruction of instructions) {
      if (instruction.name === 'FROM') {parseFrom(instruction.value, instruction.line);}
    }
    return lintDockerfile(source, instructions, filename, options);
  } catch (error) {return dockerfileLintError(source, filename, error);}
}

export function dockerfileTargets(source: string): Readonly<Record<string, Buffer>> {
  const instructions = parseDockerfile(source);
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const stages = instructions.filter((instruction) => instruction.name === 'FROM');
  if (!stages.length) {throw new ImageEngineError(400, 'Dockerfile must contain a FROM instruction');}
  const targets = stages.map((instruction, index) => {
    const stage = parseFrom(instruction.value, instruction.line);
    const comments: string[] = [];
    for (let line = instruction.line - 2; line >= 0; line -= 1) {
      const comment = /^\s*#\s?(.*)$/.exec(lines[line] ?? '');
      if (!comment) {break;}
      comments.unshift(comment[1] ?? '');
    }
    const description = stage.name ? comments.find((comment) => comment.startsWith(stage.name + ' '))?.slice(stage.name.length + 1) : undefined;
    let end = instruction.line;
    while (end < lines.length && [String.fromCharCode(92), String.fromCharCode(96)]
      .some((escape) => (lines[end - 1] ?? '').trimEnd().endsWith(escape))) {end += 1;}
    const position = (line: number): object => ({ line, character: 0 });
    return { ...(stage.name ? { name: stage.name } : {}), ...(description ? { description } : {}),
      ...(index === stages.length - 1 ? { default: true } : {}), base: stage.image,
      ...(stage.platform ? { platform: stage.platform } : {}),
      location: { sourceIndex: 0, ranges: [{ start: position(instruction.line), end: position(end) }] } };
  });
  const result = { targets, sources: [Buffer.from(source).toString('base64')] };
  const linesOut = ['TARGET\tDESCRIPTION', ...targets.map((target) =>
    (target.name ? target.name + (target.default ? ' (default)' : '') : '(default)') + '\t' + (target.description ?? ''))];
  return { 'result.json': Buffer.from(JSON.stringify(result, null, 2)), 'result.txt': Buffer.from(linesOut.join('\n') + '\n'),
    version: Buffer.from('1.0.0') };
}

export function dockerfileOutline(source: string, target: string | undefined,
  overrides: Readonly<Record<string, string>>): Readonly<Record<string, Buffer>> {
  const instructions = parseDockerfile(source);
  const lines = source.split(/\r?\n/);
  const location = (line: number): object => ({ sourceIndex: 0, ranges: [{ start: { line, character: 0 }, end: { line, character: 0 } }] });
  const description = (name: string, line: number): string | undefined => {
    for (let index = line - 2; index >= 0; index -= 1) {
      const comment = /^\s*#\s?(.*)$/.exec(lines[index] ?? '')?.[1];
      if (comment === undefined) {break;}
      if (comment.startsWith(name + ' ')) {return comment.slice(name.length + 1);}
    }
    return undefined;
  };
  type Argument = { name: string; value: string; description?: string; line: number; dependencies: string[] };
  type Mount = { name: string; required: boolean; line: number; type: 'secret' | 'ssh' };
  type Stage = { name?: string; description?: string; dependencies: Set<number>; globals: Set<string>;
    args: Argument[]; mounts: Mount[]; environment: Map<string, string> };
  const globals = new Map<string, Argument>();
  const globalValues = new Map<string, string>();
  const stages: Stage[] = [];
  let stage: Stage | undefined;
  const references = (value: string): string[] => [...value.matchAll(/\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]!);
  for (const instruction of instructions) {
    if (instruction.name === 'ARG') {
      const [name, fallback] = splitAssignment(instruction.value);
      if (!validEnvName(name)) {throw dockerfileError(instruction, 'ARG requires a valid variable name');}
      const environment = stage?.environment ?? globalValues;
      const value = overrides[name] ?? (fallback === undefined ? environment.get(name) ?? globalValues.get(name) ?? '' : expandArgument(fallback, instruction, environment));
      const comment = description(name, instruction.line);
      const arg: Argument = { name, value, line: instruction.line, dependencies: references(fallback ?? ''),
        ...(comment ? { description: comment } : {}) };
      environment.set(name, value);
      if (stage) {stage.args.push(arg);}
      else {globals.set(name, arg);}
      continue;
    }
    if (instruction.name === 'FROM') {
      const parsed = parseFrom(expand(instruction.value, globalValues), instruction.line);
      const base = stages.findIndex((entry) => entry.name === parsed.image);
      const comment = parsed.name ? description(parsed.name, instruction.line) : undefined;
      stage = { ...(parsed.name ? { name: parsed.name } : {}), ...(comment ? { description: comment } : {}),
        dependencies: new Set(base >= 0 ? [base] : []), globals: new Set(references(instruction.value)),
        args: [], mounts: [], environment: new Map(base >= 0 ? stages[base]!.environment : []) };
      stages.push(stage);
      continue;
    }
    if (!stage) {continue;}
    if (instruction.name === 'ENV') {
      for (const [name, value] of parseAssignments(instruction.value, instruction, stage.environment)) {
        stage.environment.set(name, value);
      }
    }
    if (instruction.name === 'COPY' || instruction.name === 'ADD') {
      const from = /(?:^|\s)--from=([^\s]+)/.exec(instruction.value)?.[1];
      if (from) {
        const index = stages.findIndex((entry, position) => entry.name === from || String(position) === from);
        if (index >= 0) {stage.dependencies.add(index);}
      }
    }
    if (instruction.name === 'RUN' && instruction.value.trimStart().startsWith('--')) {
      const run = parseRunOptions(expand(instruction.value, stage.environment), instruction);
      for (const mount of run.mounts) {
        if (mount.from) {
          const index = stages.findIndex((entry, position) => entry.name === mount.from || String(position) === mount.from);
          if (index >= 0) {stage.dependencies.add(index);}
        }
        if ((mount.type === 'secret' || mount.type === 'ssh') && mount.id) {
          stage.mounts.push({ name: mount.id, required: mount.required ?? false, line: instruction.line, type: mount.type });
        }
      }
    }
  }
  const selected = target ? stages.findIndex((entry) => entry.name === target) : stages.length - 1;
  if (selected < 0) {throw new ImageEngineError(400, 'Build target not found: ' + (target ?? ''));}
  const visited = new Set<number>();
  const visit = (index: number): void => {
    if (visited.has(index)) {return;}
    visited.add(index);
    for (const dependency of stages[index]?.dependencies ?? []) {visit(dependency);}
  };
  visit(selected);
  const selectedStages = [...visited].sort((left, right) => left - right).map((index) => stages[index]!);
  const needed = new Set(selectedStages.flatMap((entry) => [...entry.globals]));
  for (const name of needed) {for (const dependency of globals.get(name)?.dependencies ?? []) {needed.add(dependency);}}
  const args = [...[...globals.values()].filter((arg) => needed.has(arg.name)), ...selectedStages.flatMap((entry) => entry.args)]
    .sort((left, right) => left.line - right.line);
  const mounts = selectedStages.flatMap((entry) => entry.mounts).sort((left, right) => left.line - right.line);
  const uniqueMounts = mounts.filter((mount, index) => mounts.findIndex((entry) => entry.type === mount.type && entry.name === mount.name) === index);
  const last = stages[selected]!;
  const result = { ...(last.name ? { name: last.name } : {}), ...(last.description ? { description: last.description } : {}),
    sources: [Buffer.from(source).toString('base64')],
    ...(args.length ? { args: args.map((arg) => ({ name: arg.name, ...(arg.value ? { value: arg.value } : {}),
      ...(arg.description ? { description: arg.description } : {}), location: location(arg.line) })) } : {}),
    ...Object.fromEntries((['secret', 'ssh'] as const).flatMap((type) => {
      const entries = uniqueMounts.filter((mount) => mount.type === type);
      return entries.length ? [[type === 'secret' ? 'secrets' : 'ssh', entries.map((mount) => ({
        name: mount.name, ...(mount.required ? { required: true } : {}), location: location(mount.line),
      }))]] : [];
    })) };
  const output: string[] = [];
  if (last.name || last.description) {output.push('TARGET:\t' + (last.name ?? '(default)'));
    if (last.description) {output.push('DESCRIPTION:\t' + last.description);} output.push('');}
  if (args.length) {output.push('BUILD ARG\tVALUE\tDESCRIPTION', ...args.map((arg) => [arg.name, arg.value, arg.description ?? ''].join('\t')), '');}
  for (const type of ['secret', 'ssh'] as const) {
    const entries = uniqueMounts.filter((mount) => mount.type === type);
    if (entries.length) {output.push(type.toUpperCase() + '\tREQUIRED', ...entries.map((mount) => mount.name + '\t' + (mount.required ? 'true' : '')), '');}
  }
  return { 'result.json': Buffer.from(JSON.stringify(result, null, 2)), 'result.txt': Buffer.from(output.join('\n') + '\n'),
    version: Buffer.from('1.0.0') };
}

function parseDockerfile(source: string): DockerInstruction[] {
  const logical: Array<{ text: string; line: number; heredocs?: readonly DockerfileHeredoc[] }> = [];
  let pending = '';
  let startLine = 1;
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let escape = '\\';
  let firstInstructionLine = 0;
  for (; firstInstructionLine < lines.length; firstInstructionLine += 1) {
    const directive = /^\s*#\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*?)\s*$/.exec(lines[firstInstructionLine]!);
    if (!directive?.[1]) {break;}
    const key = directive[1].toLowerCase();
    if (key === 'escape') {
      const value = directive[2];
      if (value !== '\\' && value !== '`') {
        throw new ImageEngineError(400, 'Dockerfile escape parser directive must be \\ or `');
      }
      escape = value;
    } else if (key !== 'syntax' && key !== 'check') {
      break;
    }
  }
  for (let index = firstInstructionLine; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) {continue;}
    if (!pending) {startLine = index + 1;}
    const trimmed = line.replace(/\s+$/, '');
    if (trimmed.endsWith(escape)) {
      pending += trimmed.slice(0, -1) + ' ';
    } else {
      const text = pending + line;
      const header = text.trim();
      const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(header);
      const name = match?.[1]?.toUpperCase() ?? '';
      const markers = match?.[2] ? parseDockerfileHeredocMarkers(name, match[2], escape) : [];
      if (markers.length > 0) {
        const heredocs: DockerfileHeredoc[] = [];
        for (const marker of markers) {
          let content = '';
          let terminated = false;
          while (index + 1 < lines.length) {
            const bodyLine = lines[++index]!;
            const normalizedLine = marker.stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine;
            if (normalizedLine === marker.delimiter) {
              terminated = true;
              break;
            }
            content += normalizedLine + '\n';
          }
          if (!terminated) {
            throw new ImageEngineError(400, 'Unterminated Dockerfile heredoc ' + marker.delimiter + ' at line ' + startLine);
          }
          heredocs.push({ ...marker, content });
        }
        logical.push({ text, line: startLine, heredocs });
      } else {
        logical.push({ text, line: startLine });
      }
      pending = '';
    }
  }
  if (pending) {logical.push({ text: pending, line: startLine });}
  const instructions: DockerInstruction[] = [];
  for (const line of logical) {
    const trimmed = line.text.trim();
    if (!trimmed) {continue;}
    const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match?.[1]) {throw new ImageEngineError(400, 'Invalid Dockerfile instruction at line ' + line.line);}
    const name = match[1].toUpperCase();
    if (name === 'COMMENT') {continue;}
    instructions.push({
      name,
      value: match[2] ?? '',
      line: line.line,
      ...(line.heredocs ? { heredocs: line.heredocs } : {}),
    });
  }
  return instructions;
}

function parseDockerfileHeredocMarkers(
  instruction: string,
  value: string,
  escape: string,
): Array<Omit<DockerfileHeredoc, 'content'>> {
  if (!['RUN', 'COPY', 'ADD'].includes(instruction) || (instruction === 'RUN' && value.trimStart().startsWith('['))) {return [];}
  const markers: Array<Omit<DockerfileHeredoc, 'content'>> = [];
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote) {
      if (character === quote) {quote = '';}
      else if (character === escape && quote !== "'") {index += 1;}
      continue;
    }
    if (character === escape) {index += 1; continue;}
    if (character === "'" || character === '"') {quote = character; continue;}
    if (character !== '<' || value[index + 1] !== '<' || value[index + 2] === '<') {continue;}
    let end = index + 2;
    let stripTabs = false;
    if (value[end] === '-') {stripTabs = true; end += 1;}
    while (/\s/.test(value[end] ?? '') && end < value.length) {end += 1;}
    const delimiterQuote = value[end] === "'" || value[end] === '"' ? value[end]! : '';
    const start = delimiterQuote ? end + 1 : end;
    end = start;
    while (end < value.length && (delimiterQuote ? value[end] !== delimiterQuote : !/\s/.test(value[end]!))) {end += 1;}
    const delimiter = value.slice(start, end);
    if (!delimiter || delimiter.startsWith('<')) {continue;}
    if (delimiterQuote) {
      if (value[end] !== delimiterQuote) {continue;}
      end += 1;
    }
    markers.push({ marker: value.slice(index, end), delimiter, stripTabs, expand: !delimiterQuote });
    index = end - 1;
  }
  return markers;
}

function isHeredocSource(value: string): boolean {
  return /^(?:\d+)?<<-?/.test(value);
}

function parseInstruction(value: string, line: number): DockerInstruction {
  const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(value.trim());
  if (!match?.[1]) {throw new ImageEngineError(400, 'Invalid ONBUILD instruction at line ' + line);}
  const name = match[1].toUpperCase();
  if (name === 'FROM' || name === 'MAINTAINER' || name === 'ONBUILD') {throw new ImageEngineError(400, 'ONBUILD does not support ' + name + ' at line ' + line);}
  return { name, value: match[2] ?? '', line };
}

function buildStageSources(instruction: DockerInstruction): string[] {
  if (instruction.name === 'COPY' || instruction.name === 'ADD') {
    const source = parseCopyArguments(instruction.value, instruction).from;
    return source ? [source] : [];
  }
  if (instruction.name === 'RUN') {
    return parseRunOptions(instruction.value, instruction).mounts.flatMap((mount) => mount.from ? [mount.from] : []);
  }
  return [];
}

function planBuildStages(instructions: readonly DockerInstruction[], suppliedArgs: ReadonlyMap<string, string>, target: string | undefined,
  extraDependencies: ReadonlyMap<number, readonly string[]>): readonly DockerInstruction[] | undefined {
  const globalArgs = new Map(suppliedArgs);
  const stages: Array<{ from: ParsedFrom; instruction: DockerInstruction; instructions: DockerInstruction[] }> = [];
  const names = new Map<string, number>();
  const circular = new ImageEngineError(400, 'Circular dependency detected in build stages');
  try {
    for (const instruction of instructions) {
      if (instruction.name === 'FROM') {
        const from = parseFrom(expand(instruction.value, globalArgs), instruction.line);
        if (from.name && names.has(from.name)) {return undefined;}
        if (from.name) {names.set(from.name, stages.length);}
        stages.push({ from, instruction, instructions: [] });
      } else if (!stages.length && instruction.name === 'ARG') {
        const [name, fallback] = splitAssignment(instruction.value);
        if (!globalArgs.has(name) && fallback !== undefined) {globalArgs.set(name, expandArgument(fallback, instruction, globalArgs));}
      } else {stages.at(-1)?.instructions.push(instruction);}
    }
    const selected = target ? names.get(target.toLowerCase()) ?? (/^\d+$/.test(target) ? Number(target) : -1) : stages.length - 1;
    if (selected < 0 || selected >= stages.length) {return undefined;}
    const visiting = new Set<number>();
    const needed = new Set<number>();
    const order: number[] = [];
    const visit = (index: number): boolean => {
      if (needed.has(index)) {return true;}
      if (visiting.has(index)) {throw circular;}
      visiting.add(index);
      const stage = stages[index]!;
      const dependencies: Array<{ source: string; base?: boolean }> = [{ source: stage.from.image, base: true }];
      const baseIndex = names.get(stage.from.image.toLowerCase()) ?? (/^\d+$/.test(stage.from.image) ? Number(stage.from.image) : undefined);
      if (baseIndex !== undefined && baseIndex < index) {
        for (const instruction of stages[baseIndex]!.instructions) {
          if (instruction.name !== 'ONBUILD') {continue;}
          const trigger = parseInstruction(instruction.value, instruction.line);
          if ((trigger.name === 'COPY' || trigger.name === 'ADD') && trigger.value.includes('$')) {continue;}
          dependencies.push(...buildStageSources(trigger).map((source) => ({ source })));
        }
      }
      for (const instruction of stage.instructions) {
        if ((instruction.name === 'COPY' || instruction.name === 'ADD') && instruction.value.includes('$')) {continue;}
        dependencies.push(...buildStageSources(instruction).map((source) => ({ source })));
      }
      dependencies.push(...(extraDependencies.get(index) ?? []).map((source) => ({ source })));
      for (const { source, base } of dependencies) {
        if (source.toLowerCase() === 'scratch') {continue;}
        const dependency = names.get(source.toLowerCase()) ?? (/^\d+$/.test(source) ? Number(source) : undefined);
        if (dependency === undefined || dependency >= stages.length) {continue;}
        if (base && dependency >= index) {continue;}
        if (!visit(dependency)) {return false;}
      }
      visiting.delete(index);
      needed.add(index);
      order.push(index);
      return true;
    };
    if (!visit(selected) || (order.length === stages.length && order.every((index, position) => index === position))) {return undefined;}
    const firstFrom = instructions.findIndex((instruction) => instruction.name === 'FROM');
    return [...instructions.slice(0, firstFrom), ...order.flatMap((index) => [stages[index]!.instruction, ...stages[index]!.instructions])];
  } catch (error) {if (error === circular) {throw error;} return undefined;}
}

function parseFrom(value: string, line: number): ParsedFrom {
  const words = parseWords(value, { name: 'FROM', value, line });
  const filtered: string[] = [];
  let platform: string | undefined;
  for (const word of words) {
    if (word.startsWith('--platform=')) {platform = word.slice('--platform='.length);}
    else {filtered.push(word);}
  }
  const asIndex = filtered.findIndex((word) => word.toUpperCase() === 'AS');
  if (filtered.length < 1) {throw new ImageEngineError(400, 'FROM requires an image at line ' + line);}
  const image = filtered[0]!;
  const name = asIndex >= 0 ? filtered[asIndex + 1]?.toLowerCase() : undefined;
  if (asIndex >= 0 && (!name || !/^[a-z0-9][a-z0-9_.-]*$/.test(name))) {throw new ImageEngineError(400, 'FROM AS requires a valid stage name at line ' + line);}
  return { image, ...(name ? { name } : {}), ...(platform ? { platform } : {}) };
}

function withDefaultImageTag(reference: string): string {
  if (reference.toLowerCase() === 'scratch') {return reference;}
  const parsed = parseImageReference(reference);
  return parsed.digest !== undefined || parsed.tag !== undefined ? reference : parsed.familiarName + ':latest';
}

function parseRunCommand(value: string, shell: readonly string[], line: number): Readonly<{ entrypoint: readonly string[]; cmd: readonly string[] }> {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {return { entrypoint: [], cmd: parseJsonArray(trimmed, { name: 'RUN', value, line }) };}
  if (!trimmed) {throw new ImageEngineError(400, 'RUN requires a command at line ' + line);}
  return { entrypoint: shell.slice(0, -1), cmd: [...shell.slice(-1), trimmed] };
}

function runCommandWithHeredocs(command: string, heredocs: readonly DockerfileHeredoc[] | undefined, line: number): string {
  if (!heredocs || heredocs.length === 0) {return command;}
  if (heredocs.length === 1) {
    const heredoc = heredocs[0]!;
    const markerIndex = command.indexOf(heredoc.marker);
    if (markerIndex >= 0 && (command.slice(0, markerIndex) + command.slice(markerIndex + heredoc.marker.length)).trim() === '') {
      const shebang = /^#!\s*([^\n]+)(?:\n|$)/.exec(heredoc.content);
      if (shebang?.[1]) {
        const instruction = { name: 'RUN', value: command, line };
        const interpreter = parseWords(shebang[1], instruction).map(shellQuote).join(' ');
        const delimiter = shellQuote(heredoc.delimiter);
        const content = heredoc.content.endsWith('\n') ? heredoc.content : heredoc.content + '\n';
        return interpreter + ' <<' + delimiter + '\n' + content + heredoc.delimiter + '\n';
      }
      return heredoc.content.trim() ? heredoc.content : ':';
    }
  }
  const bodies = heredocs.map((heredoc) => {
    const content = heredoc.content.endsWith('\n') ? heredoc.content : heredoc.content + '\n';
    return content + heredoc.delimiter + '\n';
  }).join('');
  return command + '\n' + bodies;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function parseRunOptions(value: string, instruction: DockerInstruction): ParsedRunOptions {
  let command = value.trimStart();
  let networkMode: string | undefined;
  const mounts: RunMount[] = [];
  const targets = new Set<string>();
  while (true) {
    const leading = readLeadingRunOption(command);
    if (!leading) {break;}
    if (leading.token.startsWith('--network=')) {
      networkMode = leading.token.slice('--network='.length);
      if (!['default', 'none', 'host'].includes(networkMode)) {
        throw dockerfileError(instruction, 'RUN --network must be default, none, or host');
      }
    } else if (leading.token.startsWith('--mount=')) {
      const mount = parseRunMount(leading.token.slice('--mount='.length), instruction);
      if (mount.target && targets.has(mount.target)) {throw dockerfileError(instruction, 'RUN --mount target is repeated: ' + mount.target);}
      if (mount.target) {targets.add(mount.target);}
      mounts.push(mount);
    } else {
      break;
    }
    command = leading.rest.trimStart();
  }
  return { command, ...(networkMode ? { networkMode } : {}), mounts };
}

function readLeadingRunOption(value: string): Readonly<{ token: string; rest: string }> | undefined {
  if (!value.startsWith('--')) {return undefined;}
  let quote = '';
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (escaped) {escaped = false; continue;}
    if (character === '\\' && quote !== "'") {escaped = true; continue;}
    if (quote) {
      if (character === quote) {quote = '';}
      continue;
    }
    if (character === '"' || character === "'") {quote = character; continue;}
    if (/\s/.test(character)) {return { token: value.slice(0, index), rest: value.slice(index + 1) };}
  }
  return { token: value, rest: '' };
}

function parseRunMount(value: string, instruction: DockerInstruction): RunMount {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (const field of splitRunMountCsv(value, instruction)) {
    const separator = field.indexOf('=');
    const key = (separator < 0 ? field : field.slice(0, separator)).toLowerCase();
    if (!key) {throw dockerfileError(instruction, 'RUN --mount contains an empty option');}
    if (separator < 0) {
      if (!['ro', 'readonly', 'rw', 'readwrite'].includes(key)) {
        throw dockerfileError(instruction, 'RUN --mount option requires a value: ' + key);
      }
      if (flags.has(key)) {throw dockerfileError(instruction, 'RUN --mount option is repeated: ' + key);}
      flags.add(key);
      continue;
    }
    if (values.has(key) || flags.has(key)) {throw dockerfileError(instruction, 'RUN --mount option is repeated: ' + key);}
    values.set(key, field.slice(separator + 1));
  }
  if ([...values.values()].some((item) => item.includes('\0'))) {
    throw dockerfileError(instruction, 'RUN --mount option contains an invalid character');
  }

  const typeValue = (values.get('type') ?? 'bind').toLowerCase();
  if (!['bind', 'cache', 'tmpfs', 'secret', 'ssh'].includes(typeValue)) {
    throw dockerfileError(instruction, 'RUN --mount type is not supported: ' + typeValue);
  }
  const type = typeValue as RunMount['type'];
  const aliases = new Map<string, string>();
  for (const [canonical, names] of [
    ['source', ['source', 'src']],
    ['target', ['target', 'dst', 'destination']],
  ] as const) {
    const found = names.flatMap((name) => values.has(name) ? [name] : []);
    if (found.length > 1) {throw dockerfileError(instruction, 'RUN --mount repeats ' + canonical);}
    if (found[0]) {aliases.set(canonical, values.get(found[0])!);}
  }
  const allowed = type === 'bind'
    ? new Set(['type', 'from', 'source', 'src', 'target', 'dst', 'destination', 'readonly', 'ro', 'rw', 'readwrite'])
    : type === 'cache'
      ? new Set(['type', 'from', 'source', 'src', 'target', 'dst', 'destination', 'readonly', 'ro', 'rw', 'readwrite', 'id', 'sharing', 'mode', 'uid', 'gid'])
      : type === 'tmpfs'
        ? new Set(['type', 'target', 'dst', 'destination', 'readonly', 'ro', 'rw', 'readwrite', 'size'])
        : type === 'secret'
          ? new Set(['type', 'id', 'source', 'src', 'target', 'dst', 'destination', 'readonly', 'ro', 'rw', 'readwrite', 'mode', 'uid', 'gid', 'required', 'env'])
          : new Set(['type', 'id', 'target', 'dst', 'destination', 'readonly', 'ro', 'rw', 'readwrite', 'mode', 'uid', 'gid', 'required']);
  for (const key of [...values.keys(), ...flags]) {
    if (!allowed.has(key)) {throw dockerfileError(instruction, 'RUN --mount option is not supported for type ' + type + ': ' + key);}
  }

  const readOnlyValue = values.get('readonly') ?? values.get('ro');
  const readWriteValue = values.get('readwrite') ?? values.get('rw');
  if ((readOnlyValue !== undefined && (values.has('ro') && values.has('readonly')))
    || (readWriteValue !== undefined && values.has('rw') && values.has('readwrite'))
    || ((readOnlyValue !== undefined || flags.has('ro') || flags.has('readonly'))
      && (readWriteValue !== undefined || flags.has('rw') || flags.has('readwrite')))) {
    throw dockerfileError(instruction, 'RUN --mount cannot combine read-only and read-write options');
  }
  const readOnly = readOnlyValue !== undefined ? parseRunMountBoolean(readOnlyValue, instruction, 'readonly')
    : readWriteValue !== undefined ? !parseRunMountBoolean(readWriteValue, instruction, 'readwrite')
      : flags.has('ro') || flags.has('readonly') ? true
        : flags.has('rw') || flags.has('readwrite') ? false
          : type === 'bind' || type === 'secret' || type === 'ssh';

  const targetValue = aliases.get('target') ?? '';
  if (targetValue && (!targetValue.startsWith('/') || targetValue.split('/').includes('..'))) {
    throw dockerfileError(instruction, 'RUN --mount target must be a safe absolute path');
  }
  let target = targetValue ? normalize(targetValue).replace(/\/+$/, '') || '/' : '';
  if (!target && type !== 'secret' && type !== 'ssh') {throw dockerfileError(instruction, 'RUN --mount requires target=');}
  const source = aliases.get('source');
  const from = values.get('from');
  if (values.has('from') && !from) {throw dockerfileError(instruction, 'RUN --mount from must not be empty');}
  if (type === 'cache' && source !== undefined && !from) {
    throw dockerfileError(instruction, 'RUN cache mount source requires from=');
  }
  if (type === 'secret' || type === 'ssh') {
    if (!readOnly) {throw dockerfileError(instruction, 'RUN --mount type=' + type + ' is read-only');}
    if (from) {throw dockerfileError(instruction, 'RUN --mount type=' + type + ' does not support from=');}
    if (type === 'ssh' && source !== undefined) {throw dockerfileError(instruction, 'RUN SSH mount does not support source=');}
    if (type === 'secret' && values.has('id') && source !== undefined) {throw dockerfileError(instruction, 'RUN --mount cannot combine id= and source=');}
    const idValue = values.get('id') ?? source;
    const env = values.get('env');
    if (env !== undefined && !validEnvName(env)) {throw dockerfileError(instruction, 'RUN secret mount env must be a valid variable name');}
    if (type === 'secret') {
      const id = idValue || (target ? basename(target) : '');
      if (!id) {throw dockerfileError(instruction, 'RUN secret mount requires id= when target= and env= are omitted');}
      const required = parseRunMountBoolean(values.get('required') ?? 'false', instruction, 'required');
      if (!target && !env) {target = '/run/secrets/' + id;}
      const modeValue = values.get('mode');
      const mode = modeValue === undefined ? undefined : parseRunMountMode(modeValue, instruction);
      const uid = parseRunMountId(values.get('uid'), instruction, 'uid');
      const gid = parseRunMountId(values.get('gid'), instruction, 'gid');
      return {
        type,
        target,
        readOnly,
        id,
        required,
        ...(env !== undefined ? { env } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(uid !== undefined ? { uid } : {}),
        ...(gid !== undefined ? { gid } : {}),
      };
    }
    const id = idValue || 'default';
    const required = parseRunMountBoolean(values.get('required') ?? 'false', instruction, 'required');
    const modeValue = values.get('mode');
    const mode = modeValue === undefined ? undefined : parseRunMountMode(modeValue, instruction);
    const uid = parseRunMountId(values.get('uid'), instruction, 'uid');
    const gid = parseRunMountId(values.get('gid'), instruction, 'gid');
    return {
      type,
      target,
      readOnly,
      id,
      required,
      ...(mode !== undefined ? { mode } : {}),
      ...(uid !== undefined ? { uid } : {}),
      ...(gid !== undefined ? { gid } : {}),
    };
  }
  if (type === 'tmpfs') {
    const sizeValue = values.get('size');
    return {
      type,
      target,
      readOnly,
      ...(sizeValue !== undefined ? { size: parseRunMountSize(sizeValue, instruction) } : {}),
    };
  }
  if (type === 'bind') {
    return { type, target, readOnly, source: source || '.', ...(from ? { from } : {}) };
  }

  const id = values.get('id') || target;
  const sharingValue = (values.get('sharing') ?? 'shared').toLowerCase();
  if (!['shared', 'private', 'locked'].includes(sharingValue)) {
    throw dockerfileError(instruction, 'RUN --mount sharing must be shared, private, or locked');
  }
  const modeValue = values.get('mode');
  const mode = modeValue === undefined ? undefined : parseRunMountMode(modeValue, instruction);
  const uid = parseRunMountId(values.get('uid'), instruction, 'uid');
  const gid = parseRunMountId(values.get('gid'), instruction, 'gid');
  return {
    type,
    target,
    readOnly,
    ...(source ? { source } : {}),
    ...(from ? { from } : {}),
    id,
    sharing: sharingValue as NonNullable<RunMount['sharing']>,
    ...(mode !== undefined ? { mode } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(gid !== undefined ? { gid } : {}),
  };
}

function splitRunMountCsv(value: string, instruction: DockerInstruction): string[] {
  const fields: string[] = [];
  let current = '';
  let quote = '';
  let escaped = false;
  for (const character of value) {
    if (escaped) {current += character; escaped = false; continue;}
    if (character === '\\' && quote !== "'") {escaped = true; continue;}
    if (quote) {
      if (character === quote) {quote = '';}
      else {current += character;}
      continue;
    }
    if (character === '"' || character === "'") {quote = character; continue;}
    if (character === ',') {fields.push(current.trim()); current = ''; continue;}
    current += character;
  }
  if (quote || escaped) {throw dockerfileError(instruction, 'RUN --mount contains an unterminated quoted value');}
  fields.push(current.trim());
  return fields.filter(Boolean);
}

function parseRunMountBoolean(value: string, instruction: DockerInstruction, option: string): boolean {
  if (['true', '1'].includes(value.toLowerCase())) {return true;}
  if (['false', '0'].includes(value.toLowerCase())) {return false;}
  throw dockerfileError(instruction, 'RUN --mount ' + option + ' must be true or false');
}

function parseRunMountMode(value: string, instruction: DockerInstruction): number {
  if (!/^0?[0-7]{3,4}$/.test(value)) {throw dockerfileError(instruction, 'RUN --mount mode must be an octal file mode');}
  return Number.parseInt(value, 8);
}

function parseRunMountId(value: string | undefined, instruction: DockerInstruction, field: 'uid' | 'gid'): number | undefined {
  if (value === undefined) {return undefined;}
  if (!/^\d+$/.test(value)) {throw dockerfileError(instruction, 'RUN --mount ' + field + ' must be a numeric ID');}
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 0xffff_ffff) {
    throw dockerfileError(instruction, 'RUN --mount ' + field + ' must be an unsigned 32-bit integer');
  }
  return result;
}

function parseRunMountSize(value: string, instruction: DockerInstruction): number {
  const match = /^(\d+)(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i.exec(value);
  if (!match?.[1]) {throw dockerfileError(instruction, 'RUN --mount size must be a byte size');}
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' || suffix === 'kb' || suffix === 'kib' ? 1024
    : suffix === 'm' || suffix === 'mb' || suffix === 'mib' ? 1024 ** 2
      : suffix === 'g' || suffix === 'gb' || suffix === 'gib' ? 1024 ** 3 : 1;
  const size = Number(match[1]) * multiplier;
  if (!Number.isSafeInteger(size) || size <= 0) {throw dockerfileError(instruction, 'RUN --mount size must be a positive safe byte size');}
  return size;
}

function parseCommand(value: string, instruction: DockerInstruction, shell: readonly string[]): readonly string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {return parseJsonArray(trimmed, instruction);}
  return [...shell.slice(0, -1), shell.at(-1) ?? '-c', trimmed];
}

function parseCopyArguments(value: string, instruction: DockerInstruction): Readonly<{
  sources: readonly string[];
  destination: string;
  from?: string;
  mode?: CopyMode;
  owner?: string;
  excludes: readonly string[];
  parents: boolean;
  link: boolean;
  unpack?: boolean;
  checksum?: string;
}> {
  const words = value.trim().startsWith('[') ? parseJsonArray(value, instruction) : parseWords(value, instruction);
  let from: string | undefined;
  let mode: CopyMode | undefined;
  let owner: string | undefined;
  let unpack: boolean | undefined;
  let checksum: string | undefined;
  let parents = false;
  let link = false;
  const excludes: string[] = [];
  const operands: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    let word = words[index]!;
    if ((word === '<<' || word === '<<-') && words[index + 1]) {word += words[++index]!;}
    if (operands.length === 0 && word.startsWith('--')) {
      if (word.startsWith('--from=')) {from = word.slice('--from='.length); continue;}
      if (word.startsWith('--chown=')) {
        owner = word.slice('--chown='.length);
        if (!owner) {throw dockerfileError(instruction, 'COPY --chown requires a user or group');}
        continue;
      }
      if (word.startsWith('--chmod=')) {
        try {mode = parseCopyMode(word.slice('--chmod='.length));}
        catch {throw dockerfileError(instruction, instruction.name + ' --chmod requires a valid mode');}
        continue;
      }
      if (word.startsWith('--exclude=')) {
        const pattern = word.slice('--exclude='.length);
        if (!pattern) {throw dockerfileError(instruction, instruction.name + ' --exclude requires a path pattern');}
        excludes.push(pattern);
        continue;
      }
      if (word === '--parents' || word.startsWith('--parents=')) {
        parents = word === '--parents' || parseDockerfileBoolean(word.slice('--parents='.length), instruction, '--parents');
        continue;
      }
      if (word === '--link' || word.startsWith('--link=')) {
        link = word === '--link' || parseDockerfileBoolean(word.slice('--link='.length), instruction, '--link');
        continue;
      }
      if (word.startsWith('--unpack=')) {
        if (instruction.name !== 'ADD') {throw dockerfileError(instruction, 'COPY does not support --unpack');}
        unpack = parseDockerfileBoolean(word.slice('--unpack='.length), instruction, '--unpack');
        continue;
      }
      if (word.startsWith('--checksum=')) {
        if (instruction.name !== 'ADD' || !/^sha256:[a-f0-9]{64}$/.test(word.slice('--checksum='.length))) {
          throw dockerfileError(instruction, 'ADD --checksum requires a sha256 digest');
        }
        checksum = word.slice('--checksum='.length);
        continue;
      }
      throw dockerfileError(instruction, 'COPY flag is not supported: ' + word);
    }
    operands.push(word);
  }
  if (operands.length < 2) {throw dockerfileError(instruction, instruction.name + ' requires a source and destination');}
  return {
    sources: operands.slice(0, -1),
    destination: operands.at(-1)!,
    ...(from ? { from } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(owner ? { owner } : {}),
    excludes,
    parents,
    link,
    ...(unpack !== undefined ? { unpack } : {}),
    ...(checksum ? { checksum } : {}),
  };
}

function parseDockerfileBoolean(value: string, instruction: DockerInstruction, option: string): boolean {
  if (['true', '1'].includes(value.toLowerCase())) {return true;}
  if (['false', '0'].includes(value.toLowerCase())) {return false;}
  throw dockerfileError(instruction, instruction.name + ' ' + option + ' must be true or false');
}

function preserveCopySourcePath(sourcePattern: string, sourceRelativePath: string): string {
  const pathParts = sourceRelativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const patternParts = sourcePattern.replace(/\\/g, '/').split('/').filter(Boolean);
  if (patternParts[0] === '.') {patternParts.shift();}
  const pivotIndex = patternParts.findIndex((part, index) => part === '.' && index > 0);
  if (pivotIndex < 0) {return pathParts.join('/');}
  const consumed = findCopyPivotPathIndex(patternParts, pathParts, 0, 0);
  if (consumed === undefined) {throw new ImageEngineError(400, 'COPY --parents source does not match its source path');}
  return pathParts.slice(consumed).join('/');
}

function findCopyPivotPathIndex(
  pattern: readonly string[],
  value: readonly string[],
  patternIndex: number,
  valueIndex: number,
): number | undefined {
  if (patternIndex >= pattern.length) {return undefined;}
  if (pattern[patternIndex] === '.') {
    return copyPathPatternMatches(pattern.slice(patternIndex + 1), value.slice(valueIndex)) ? valueIndex : undefined;
  }
  if (pattern[patternIndex] === '**') {
    for (let candidate = valueIndex; candidate <= value.length; candidate += 1) {
      const result = findCopyPivotPathIndex(pattern, value, patternIndex + 1, candidate);
      if (result !== undefined) {return result;}
    }
    return undefined;
  }
  if (valueIndex >= value.length || !globRegex(pattern[patternIndex]!).test(value[valueIndex]!)) {return undefined;}
  return findCopyPivotPathIndex(pattern, value, patternIndex + 1, valueIndex + 1);
}

function copyPathPatternMatches(pattern: readonly string[], value: readonly string[]): boolean {
  if (pattern.length === 0) {return value.length === 0;}
  if (pattern[0] === '**') {
    for (let candidate = 0; candidate <= value.length; candidate += 1) {
      if (copyPathPatternMatches(pattern.slice(1), value.slice(candidate))) {return true;}
    }
    return false;
  }
  return value.length > 0 && globRegex(pattern[0]!).test(value[0]!)
    && copyPathPatternMatches(pattern.slice(1), value.slice(1));
}

function parseAssignments(value: string, instruction: DockerInstruction, environment?: ReadonlyMap<string, string>): Array<[string, string]> {
  const words = parseWords(value, instruction, environment);
  if (words.length === 0) {throw dockerfileError(instruction, instruction.name + ' requires a value');}
  if (words.some((word) => word.includes('='))) {
    return words.map((word) => {
      const separator = word.indexOf('=');
      if (separator <= 0) {throw dockerfileError(instruction, 'Expected KEY=value form');}
      return [word.slice(0, separator), word.slice(separator + 1)];
    });
  }
  if (words.length < 2) {throw dockerfileError(instruction, instruction.name + ' requires a value');}
  return [[words[0]!, words.slice(1).join(' ')]];
}

function splitAssignment(value: string): [string, string | undefined] {
  const separator = value.indexOf('=');
  return separator < 0 ? [value.trim(), undefined] : [value.slice(0, separator).trim(), value.slice(separator + 1)];
}

function parseJsonOrWords(value: string, instruction: DockerInstruction): readonly string[] {
  const trimmed = value.trim();
  return trimmed.startsWith('[') ? parseJsonArray(trimmed, instruction) : parseWords(trimmed, instruction);
}

function parseJsonArray(value: string, instruction: DockerInstruction): readonly string[] {
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw dockerfileError(instruction, 'Expected a valid JSON array');}
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {throw dockerfileError(instruction, 'Expected a JSON array of strings');}
  return parsed;
}

function expandArgument(value: string, instruction: DockerInstruction, environment: ReadonlyMap<string, string>): string {
  return parseWords(value, instruction, environment, false)[0] ?? '';
}

function parseWords(value: string, instruction: DockerInstruction, environment?: ReadonlyMap<string, string>, split = true): string[] {
  const words: string[] = [];
  let current = '';
  let pending = '';
  let quote = '';
  let escaped = false;
  let started = false;
  // Expand source text once. Literal characters and substituted values stay in their word.
  const flush = () => {
    current += environment && quote !== "'" ? expand(pending, environment) : pending;
    pending = '';
  };
  for (const character of split ? value.trim() : value) {
    if (escaped) {current += character; escaped = false; continue;}
    if (split && !quote && /\s/.test(character)) {
      flush();
      if (current || (environment && started)) {words.push(current); current = ''; started = false;}
      continue;
    }
    started = true;
    if (character === '\\' && quote !== "'") {flush(); escaped = true; continue;}
    if (quote ? character === quote : character === '"' || character === "'") {
      flush();
      quote = quote ? '' : character;
      continue;
    }
    pending += character;
  }
  if (quote) {throw dockerfileError(instruction, 'Unterminated quoted value');}
  flush();
  if (escaped) {current += '\\';}
  if (current || (environment && started)) {words.push(current);}
  return words;
}

function expand(value: string, environment: ReadonlyMap<string, string>): string {
  return value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|:\+)([^}]*))?\}/g, (_match, shortName: string | undefined, longName: string | undefined, operator: string | undefined, fallback: string | undefined) => {
    const name = shortName ?? longName ?? '';
    const current = environment.get(name);
    if (operator === ':-') {return current ? current : fallback ?? '';}
    if (operator === ':+') {return current ? fallback ?? '' : '';}
    return current ?? '';
  });
}

function buildEnvironment(args: ReadonlyMap<string, string>, environment?: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...args, ...(environment ?? new Map())]);
}

function writeEnvironment(stage: BuildStage): void {
  stage.config.Env = [...stage.environment].map(([key, value]) => key + '=' + value);
}

function resolveContainerPath(stage: BuildStage, value: string): string {
  const workdir = typeof stage.config.WorkingDir === 'string' ? stage.config.WorkingDir : '/';
  const fullPath = value.startsWith('/') ? value : workdir.replace(/\/$/, '') + '/' + value;
  const parts: string[] = [];
  for (const part of fullPath.split('/')) {
    if (!part || part === '.') {continue;}
    if (part === '..') {
      if (parts.length === 0) {throw new ImageEngineError(400, 'Dockerfile path escapes the image root: ' + value);}
      parts.pop();
    } else {parts.push(part);}
  }
  return '/' + parts.join('/');
}

function rootPath(root: string, containerPath: string): string {
  const destination = resolve(root, '.' + containerPath);
  if (destination !== root && !destination.startsWith(root + sep)) {throw new ImageEngineError(400, 'Dockerfile path escapes the image root: ' + containerPath);}
  return destination;
}

async function resolveCopyDestination(root: string, containerPath: string, link: boolean): Promise<string> {
  if (link) {
    await ensureLinkedDirectory(root, dirname(containerPath));
    return rootPath(root, containerPath);
  }
  rootPath(root, containerPath);
  const destination = await resolveRootfsPath(root, containerPath);
  await ensureSafeParents(root, dirname('/' + rootfsRelative(root, destination)));
  return destination;
}

function sourcePath(root: string, value: string): string {
  const normalized = value.replace(/^\/+/, '');
  const source = resolve(root, normalized);
  if (source !== root && !source.startsWith(root + sep)) {throw new ImageEngineError(400, 'COPY source escapes its build stage: ' + value);}
  return source;
}

async function ensureDirectory(rootfs: string, containerPath: string): Promise<void> {
  await ensureSafeParents(rootfs, '/' + rootfsRelative(rootfs, await resolveRootfsPath(rootfs, containerPath)));
}

async function ensureLinkedDirectory(rootfs: string, containerPath: string): Promise<void> {
  const path = relative(rootfs, rootPath(rootfs, containerPath));
  let current = rootfs;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    const existing = await lstatOrUndefined(current);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
      await rm(current, { recursive: true, force: true });
    }
    if (!existing || !existing.isDirectory() || existing.isSymbolicLink()) {await mkdir(current, { mode: 0o755 });}
  }
}

async function ensureSafeParents(rootfs: string, relativePath: string): Promise<void> {
  const normalized = relative(rootfs, resolve(rootfs, relativePath.replace(/^\/+/, '')));
  if (normalized.startsWith('..') || normalized.split(sep).some((part) => part === '..')) {throw new ImageEngineError(400, 'Dockerfile path escapes the image root');}
  let current = rootfs;
  for (const part of normalized.split(sep).filter(Boolean)) {
    current = join(current, part);
    const existing = await lstatOrUndefined(current);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {throw new ImageEngineError(400, 'Dockerfile path traverses a non-directory image entry');}
    if (!existing) {await mkdir(current, { mode: 0o755 });}
  }
}

async function ensureNoSymlinkParents(root: string, path: string): Promise<void> {
  const relativePath = relative(root, path);
  if (relativePath.startsWith('..') || relativePath.split(sep).some((part) => part === '..')) {
    throw new ImageEngineError(400, 'Dockerfile source escapes its root');
  }
  const parts = relativePath.split(sep).filter(Boolean).slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstatOrUndefined(current);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {
      throw new ImageEngineError(400, 'Dockerfile source traverses a symlink or non-directory path');
    }
  }
}

type ContextCopySource = Readonly<{ path: string; contextPath: string; requestedPath: string }>;

/** Finds COPY sources in the build context. A source that is a link stands for its target, links below it are kept. */
async function contextCopySources(context: BuildContext, source: string): Promise<readonly ContextCopySource[]> {
  let requested = (await expandContextPattern(context.root, source, context.ignored)).map((path) => rootfsRelative(context.root, path));
  // The path may still pass through a linked directory, which the pattern search does not enter.
  const throughLink = requested.length === 0 && !/[*?[\\]/.test(source);
  if (throughLink) {requested = [normalize(source).replace(/^\/+|\/+$/g, '')];}
  const sources: ContextCopySource[] = [];
  for (const requestedPath of requested) {
    const path = await resolveRootfsPath(context.root, requestedPath);
    const contextPath = rootfsRelative(context.root, path);
    const info = await lstatOrUndefined(path);
    if (!info || (throughLink && requestedPath === contextPath)) {continue;}
    if (!info.isDirectory() && isIgnored(contextPath, context.ignored)) {continue;}
    sources.push({ path, contextPath, requestedPath });
  }
  return sources;
}

async function expandContextPattern(root: string, source: string, ignored: readonly BuildIgnorePattern[]): Promise<string[]> {
  const input = source.replace(/^\/+/, '');
  if (input.split('/').some((part) => part === '..')) {throw new ImageEngineError(400, 'COPY source escapes the build context: ' + source);}
  const pattern = normalize(input).replace(/^\.\//, '').replace(/\/+$/, '');
  if (pattern === '' || pattern === '.') {return [root];}
  const candidates: Array<Readonly<{ path: string; contextPath: string; directory: boolean }>> = [];
  await walk(root, async (path, relativePath, directory) => {
    candidates.push({ path, contextPath: relativePath, directory });
  });
  const matcher = globRegex(pattern);
  const includedDescendants = new Set<string>();
  for (const candidate of candidates) {
    if (isIgnored(candidate.contextPath, ignored)) {continue;}
    const components = candidate.contextPath.split('/');
    components.pop();
    while (components.length > 0) {
      includedDescendants.add(components.join('/'));
      components.pop();
    }
  }
  const matching = candidates.filter((candidate) => matcher.test(candidate.contextPath)
    && (!isIgnored(candidate.contextPath, ignored)
      || (candidate.directory && includedDescendants.has(candidate.contextPath))));
  const selected: string[] = [];
  const selectedDirectories = new Set<string>();
  for (const item of matching.sort((left, right) => left.contextPath.localeCompare(right.contextPath))) {
    const components = item.contextPath.split('/');
    let parent = '';
    let coveredByDirectory = false;
    for (const component of components.slice(0, -1)) {
      parent = parent ? parent + '/' + component : component;
      if (selectedDirectories.has(parent)) {coveredByDirectory = true; break;}
    }
    if (coveredByDirectory) {continue;}
    selected.push(item.path);
    if (item.directory) {selectedDirectories.add(item.contextPath);}
  }
  return selected;
}

async function copyContextEntry(
  source: string,
  destination: string,
  contextPath: string,
  ignored: readonly BuildIgnorePattern[],
  mode?: CopyMode,
  owner?: Readonly<{ uid: number; gid: number }>,
  excludes: readonly RegExp[] = [],
  destinationRoot?: string,
  link = false,
  owners?: Ownership,
  copyRelativePath = '',
): Promise<boolean> {
  destination = await resolveCopyFilesystemPath(destinationRoot, destination, link);
  const info = await lstat(source);
  if (link && destinationRoot && info.isDirectory()) {
    await ensureLinkedDirectory(destinationRoot, '/' + relative(destinationRoot, destination).split(sep).join('/'));
  }
  const relativeSource = copyRelativePath || (info.isDirectory() ? '' : basename(source));
  const excluded = (contextPath !== '' && isIgnored(contextPath, ignored)) || isCopyExcluded(relativeSource, excludes);
  if (!info.isDirectory()) {
    if (excluded) {return false;}
    await copyEntry(source, destination, mode, owner, excludes, relativeSource, destinationRoot, link, owners);
    return true;
  }

  let includedChild = false;
  for (const entry of await readdir(source)) {
    const childPath = contextPath ? contextPath + '/' + entry : entry;
    const childCopyPath = relativeSource ? relativeSource + '/' + entry : entry;
    if (await copyContextEntry(join(source, entry), join(destination, entry), childPath, ignored, mode, owner, excludes, destinationRoot, link, owners, childCopyPath)) {
      includedChild = true;
    }
  }
  if (excluded && !includedChild) {return false;}
  const directoryMode = applyCopyMode(mode, contextPath ? info.mode : 0o755, true);
  await mkdir(destination, { recursive: true, mode: directoryMode });
  await chmod(destination, directoryMode);
  if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
  recordCopyOwner(owners, destinationRoot, destination, owner, true);
  await utimes(destination, info.atime, info.mtime);
  return true;
}

/** Finds COPY sources in another stage or image. Links are followed inside that root filesystem. */
async function expandImagePattern(root: string, source: string): Promise<readonly Readonly<{ path: string; relativePath: string }>[]> {
  const pattern = relative(root, sourcePath(root, source)).split(sep).join('/');
  const components = pattern.split('/');
  const firstPattern = components.findIndex((component) => /[*?[\\]/.test(component));
  const literal = (firstPattern < 0 ? components : components.slice(0, firstPattern)).join('/');
  const base = await resolveRootfsPath(root, literal);
  if (firstPattern < 0) {return await lstatOrUndefined(base) ? [{ path: base, relativePath: literal }] : [];}
  if (!(await lstatOrUndefined(base))?.isDirectory()) {return [];}
  const matcher = globRegex(components.slice(firstPattern).join('/'));
  const matches: string[] = [];
  const recursive = pattern.includes('**');
  const depth = components.length - firstPattern;
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(join(base, directory), { withFileTypes: true })) {
      const path = directory ? directory + '/' + entry.name : entry.name;
      if (matcher.test(path)) {matches.push(path); continue;}
      if (entry.isDirectory() && (recursive || path.split('/').length < depth)) {await visit(path);}
    }
  };
  await visit('');
  return matches.sort((left, right) => left.localeCompare(right))
    .map((path) => ({ path: join(base, path), relativePath: literal ? literal + '/' + path : path }));
}

async function walk(root: string, visit: (path: string, relativePath: string, directory: boolean) => Promise<void>, current = ''): Promise<void> {
  const directory = current ? join(root, current) : root;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const relativePath = current ? current + '/' + entry.name : entry.name;
    await visit(path, relativePath, entry.isDirectory());
    if (entry.isDirectory()) {await walk(root, visit, relativePath);}
  }
}

async function copyTree(source: string, destination: string, preserveOwnership = false): Promise<void> {
  const sourceInfo = await lstat(source);
  await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
  if (sourceInfo.isDirectory()) {await mkdir(destination, { recursive: true, mode: 0o755 });}
  await runSimpleCommand('cp', ['-a', '--reflink=auto', '--', sourceInfo.isDirectory() ? source + '/.' : source, destination]);
  if (preserveOwnership) {await copyOwnership(source, destination);}
}

function recordCopyOwner(owners: Ownership | undefined, root: string | undefined, path: string,
  owner: Readonly<{ uid: number; gid: number }> | undefined, directory = false): void {
  if (!owners || !root) {return;}
  setOwnership(owners, relative(root, path).split(sep).join('/'), owner ?? { uid: 0, gid: 0 }, directory);
}

async function copyEntry(
  source: string,
  destination: string,
  mode?: CopyMode,
  owner?: Readonly<{ uid: number; gid: number }>,
  excludes: readonly RegExp[] = [],
  relativeSourcePath = '',
  destinationRoot?: string,
  link = false,
  owners?: Ownership,
): Promise<void> {
  if (relativeSourcePath && isCopyExcluded(relativeSourcePath, excludes)) {return;}
  destination = await resolveCopyFilesystemPath(destinationRoot, destination, link);
  const info = await lstat(source);
  if (info.isDirectory()) {
    const existing = await lstatOrUndefined(destination);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {await rm(destination, { recursive: true, force: true });}
    const directoryMode = applyCopyMode(mode, info.mode, true);
    await mkdir(destination, { recursive: true, mode: directoryMode });
    for (const entry of await readdir(source)) {
      const childPath = relativeSourcePath ? relativeSourcePath + '/' + entry : entry;
      await copyEntry(join(source, entry), join(destination, entry), mode, owner, excludes, childPath, destinationRoot, link, owners);
    }
    await chmod(destination, directoryMode);
    if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
    recordCopyOwner(owners, destinationRoot, destination, owner, true);
    await utimes(destination, info.atime, info.mtime);
    return;
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
  const existing = await lstatOrUndefined(destination);
  if (existing) {await rm(destination, { recursive: true, force: true });}
  if (info.isSymbolicLink()) {
    await symlink(await readlink(source), destination);
    if (owner && (process.getuid?.() ?? 1) === 0) {await lchown(destination, owner.uid, owner.gid);}
    recordCopyOwner(owners, destinationRoot, destination, owner);
    return;
  }
  if (info.isFile()) {
    await copyFile(source, destination);
    await chmod(destination, applyCopyMode(mode, info.mode, false));
    if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
    recordCopyOwner(owners, destinationRoot, destination, owner);
    await utimes(destination, info.atime, info.mtime);
  }
}

async function resolveCopyFilesystemPath(root: string | undefined, destination: string, link: boolean): Promise<string> {
  if (!root) {return destination;}
  const relativeDestination = relative(root, resolve(destination));
  if (relativeDestination === '..' || relativeDestination.startsWith('..' + sep) || isAbsolute(relativeDestination)) {
    throw new ImageEngineError(400, 'Dockerfile destination escapes the image root');
  }
  const containerPath = relativeDestination ? '/' + relativeDestination.split(sep).join('/') : '/';
  return resolveCopyDestination(root, containerPath, link);
}

function isCopyExcluded(path: string, patterns: readonly RegExp[]): boolean {
  if (patterns.length === 0) {return false;}
  const components = path.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
  for (let index = 1; index <= components.length; index += 1) {
    const parent = components.slice(0, index).join('/');
    if (patterns.some((pattern) => pattern.test(parent))) {return true;}
  }
  return false;
}

async function resolveOwnership(rootfs: string, value: string, instruction: DockerInstruction): Promise<Readonly<{ uid: number; gid: number }>> {
  const [userValue, groupValue] = value.split(':', 2);
  if (!userValue && !groupValue) {throw dockerfileError(instruction, 'COPY --chown requires a user or group');}
  const passwd = await readFile(join(rootfs, 'etc', 'passwd'), 'utf8').catch(() => '');
  const groups = await readFile(join(rootfs, 'etc', 'group'), 'utf8').catch(() => '');
  const user = userValue && userValue !== 'root' && !/^\d+$/.test(userValue)
    ? passwd.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === userValue) : undefined;
  const group = groupValue && groupValue !== 'root' && !/^\d+$/.test(groupValue)
    ? groups.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === groupValue) : undefined;
  const uid = userValue === 'root' ? 0 : userValue ? user ? Number(user[2]) : Number(userValue) : 0;
  const gid = groupValue === 'root' ? 0 : groupValue ? group ? Number(group[2]) : Number(groupValue) : user ? Number(user[3]) : uid;
  if (!Number.isSafeInteger(uid) || uid < 0 || uid > 0xfffffffe
    || !Number.isSafeInteger(gid) || gid < 0 || gid > 0xfffffffe) {
    throw dockerfileError(instruction, 'COPY --chown user and group must exist in the image or be numeric IDs');
  }
  return { uid, gid };
}

async function chownEntry(path: string, owner: Readonly<{ uid: number; gid: number }>): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) {await lchown(path, owner.uid, owner.gid);}
  else {await chown(path, owner.uid, owner.gid);}
}

async function extractTarInto(source: string, destination: string, owner?: Readonly<{ uid: number; gid: number }>): Promise<void> {
  const entries = await listArchiveEntries(source);
  const rootful = (process.getuid?.() ?? 1) === 0;
  const tar = spawn('tar', ['--extract', '--file=' + source, '--directory=' + destination,
    rootful && !owner ? '--same-owner' : '--no-same-owner', '--numeric-owner', '--same-permissions', '--warning=no-unknown-keyword'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(tar);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'ADD could not unpack archive ' + basename(source));}
  if (rootful && owner) {
    for (const entry of [...entries].sort((a, b) => b.length - a.length)) {
      const path = join(destination, entry);
      await ensureNoSymlinkParents(destination, path);
      await chownEntry(path, owner);
    }
  }
}

function isTarFile(value: string): boolean {return /\.(?:tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar\.zst|tzst)$/i.test(value);}

function parseIgnorePatterns(value: string): BuildIgnorePattern[] {
  return value.replace(/^\uFEFF/, '').split('\n').flatMap((line, index) => {
    if (line.startsWith('#')) {return [];}
    let pattern = line.trim();
    if (!pattern) {return [];}
    let excluded = true;
    if (pattern.startsWith('!')) {
      excluded = false;
      pattern = pattern.slice(1).trim();
      if (!pattern) {throw new ImageEngineError(400, 'Invalid .dockerignore exclusion pattern on line ' + (index + 1));}
    }
    pattern = normalize(pattern).replace(/^\//, '');
    return [{ pattern, excluded, regex: globRegex(pattern) }];
  });
}

function isIgnored(path: string, patterns: readonly BuildIgnorePattern[]): boolean {
  let ignored = false;
  const components = path.split('/');
  for (const pattern of patterns) {
    let matched = false;
    for (let index = 0; index < components.length; index += 1) {
      if (pattern.regex.test(components.slice(0, index + 1).join('/'))) {matched = true; break;}
    }
    if (matched) {ignored = pattern.excluded;}
  }
  return ignored;
}

export function globRegex(pattern: string): RegExp {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === '*' && pattern[index + 1] === '*') {
      index += 1;
      if (pattern[index + 1] === '/') {index += 1; expression += '(?:.*/)?';}
      else if (index + 1 === pattern.length) {expression += '.*';}
      else {expression += '(?:.*/)?';}
    } else if (character === '*') {expression += '[^/]*';}
    else if (character === '?') {expression += '[^/]';}
    else if (character === '[') {
      const parsed = globCharacterClass(pattern, index);
      expression += parsed.expression;
      index = parsed.end;
    } else if (character === '\\') {
      const escaped = pattern[index + 1];
      if (escaped === undefined) {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
      expression += escapeRegexLiteral(escaped);
      index += 1;
    } else {expression += escapeRegexLiteral(character);}
  }
  try {return new RegExp(expression + '$', 'u');}
  catch {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
}

function globCharacterClass(pattern: string, start: number): Readonly<{ expression: string; end: number }> {
  let index = start + 1;
  const negated = pattern[index] === '^';
  if (negated) {index += 1;}
  let contents = '';
  let members = 0;
  while (index < pattern.length && pattern[index] !== ']') {
    const lower = readGlobClassRune(pattern, index);
    index = lower.end;
    if (pattern[index] === '-' && pattern[index + 1] !== undefined && pattern[index + 1] !== ']') {
      const upper = readGlobClassRune(pattern, index + 1);
      contents += escapeRegexClassRune(lower.value, true) + '-' + escapeRegexClassRune(upper.value, true);
      index = upper.end;
    } else {
      contents += escapeRegexClassRune(lower.value);
    }
    members += 1;
  }
  if (members === 0 || pattern[index] !== ']') {throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);}
  return { expression: '(?!/)[' + (negated ? '^' : '') + contents + ']', end: index };
}

function readGlobClassRune(pattern: string, start: number): Readonly<{ value: string; end: number }> {
  let index = start;
  const escaped = pattern[index] === '\\';
  if (escaped) {index += 1;}
  const value = pattern[index];
  if (value === undefined || (!escaped && (value === '-' || value === ']'))) {
    throw new ImageEngineError(400, 'Invalid path pattern: ' + pattern);
  }
  return { value, end: index + 1 };
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeRegexClassRune(value: string, rangeEndpoint = false): string {
  let escaped = '';
  for (const character of value) {
    escaped += ['\\', ']', '[', '^', ...(rangeEndpoint ? [] : ['-'])].includes(character) ? '\\' + character : character;
  }
  return escaped;
}

function contextPath(root: string, value: string): string {
  const name = safeContextName(value);
  const path = resolve(root, name);
  if (path !== root && !path.startsWith(root + sep)) {throw new ImageEngineError(400, 'Dockerfile path escapes the build context');}
  return path;
}

function safeContextName(value: string): string {
  const name = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!name || name === '.') {return '';}
  if (name.startsWith('/') || name.split('/').some((part) => part === '..' || part === '')) {throw new ImageEngineError(400, 'Build context contains an unsafe path: ' + value);}
  return name;
}

function parseRequestedPlatform(value?: string): OciPlatform {
  if (!value) {return { os: 'linux', architecture: nativeBuildArchitecture() };}
  const parts = value.split('/');
  const [os = 'linux', architecture = nativeBuildArchitecture(), variant] = parts;
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^[a-z0-9_.-]+$/i.test(part))) {
    throw new ImageEngineError(400, 'Invalid build platform: ' + value);
  }
  return normalizeOciPlatform({ os, architecture, ...(variant ? { variant } : {}) });
}

async function resolveBuildRegistryAuth(options: BuildImageOptions, image: string): Promise<RegistryAuth | undefined> {
  return await options.registryAuth?.(image) ?? (options.auth ? registryAuthForImage(options.auth, image) : undefined);
}

function registryAuthForImage(authConfig: Readonly<Record<string, unknown>>, image: string): RegistryAuth | undefined {
  const reference = parseImageReference(image);
  const value = authConfig[reference.registry]
    ?? authConfig['https://' + reference.registry + '/v1/']
    ?? (reference.registry === 'docker.io' ? authConfig['https://index.docker.io/v1/'] : undefined)
    ?? authConfig[reference.registryHost];
  if (!isRecord(value)) {return undefined;}
  return decodeRegistryAuthHeader(Buffer.from(JSON.stringify(value)).toString('base64url'), reference.registry);
}

function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function stringArray(value: Readonly<Record<string, unknown>>, key: string): string[] {
  const result = value[key];
  return Array.isArray(result) ? result.filter((entry): entry is string => typeof entry === 'string') : [];
}

function validEnvName(value: string): boolean {return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);}

function dockerfileError(instruction: DockerInstruction, message: string): ImageEngineError {
  return new ImageEngineError(400, message + ' (line ' + instruction.line + ')');
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolveResult, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveResult(code ?? 1));
  });
}

async function runSimpleCommand(command: string, args: readonly string[]): Promise<void> {
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(child);
  if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || command + ' failed');}
}

function digest(bytes: Uint8Array): string {return 'sha256:' + createHash('sha256').update(bytes).digest('hex');}

function abortError(): Error {return new DOMException('The operation was aborted', 'AbortError');}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {return typeof value === 'object' && value !== null && !Array.isArray(value);}
