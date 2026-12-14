import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, chown, copyFile, lchown, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, statfs, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { arch as hostArch, tmpdir } from 'node:os';
import { ContainerEngine } from '../containers/engine.js';
import { type EngineConfig } from '../daemon/config.js';
import { ImageEngineError } from './errors.js';
import { pullImage } from './pull.js';
import { decodeRegistryAuthHeader } from './registry-auth.js';
import { parseImageReference } from './reference.js';
import { saveFilesystemImage } from './create.js';
import { ImageStore } from './store.js';
import { prepareContainerRootfs } from '../containers/rootfs.js';
import { type OciImageConfiguration, type OciPlatform, type RegistryAuth, type StoredImage } from './types.js';

const MAX_CONTEXT_INDEX_BYTES = 128 * 1024 * 1024;

export type BuildProgress = (event: Readonly<{ stream?: string; aux?: Readonly<{ ID: string }>; error?: string; errorDetail?: Readonly<{ message: string }> }>) => void | Promise<void>;

export type BuildImageOptions = Readonly<{
  dockerfile: string;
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
  cacheFrom?: readonly string[];
  removeIntermediateContainers?: boolean;
  forceRemoveIntermediateContainers?: boolean;
  auth?: Readonly<Record<string, unknown>>;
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
};
type BuildIgnorePattern = Readonly<{ pattern: string; excluded: boolean; regex: RegExp }>;
type BuildContext = Readonly<{ root: string; archive: string; ignored: readonly BuildIgnorePattern[]; fingerprint: string; cleanup: () => Promise<void> }>;
type ParsedFrom = Readonly<{ image: string; name?: string; platform?: string }>;
type BuildCacheMetadata = Readonly<{
  version: 1;
  key: string;
  imageId: string;
}>;
type BuildInstructionCacheMetadata = Readonly<{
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
const BUILD_CACHE_ANNOTATION = 'io.docker-typescript.build-cache.v1';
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
  const context = await readBuildContext(images, source, options.dockerfile, options.signal);
  const buildId = randomUUID();
  const temporaryImages = new Set<string>();
  const intermediateContainers: BuildIntermediateContainer[] = [];
  const stageRoots: string[] = [];
  let buildSucceeded = false;
  try {
    const dockerfilePath = contextPath(context.root, options.dockerfile);
    const instructions = parseDockerfile(await readFile(dockerfilePath, 'utf8'));
    const firstFrom = instructions.findIndex((instruction) => instruction.name === 'FROM');
    if (firstFrom < 0 || instructions.slice(0, firstFrom).some((instruction) => instruction.name !== 'ARG')) {
      throw new ImageEngineError(400, 'Dockerfile must contain a FROM instruction');
    }
    const buildArgs = new Map<string, string>(Object.entries(options.buildArgs));
    const globalArgs = new Map(buildArgs);
    const cacheKey = await buildImageCacheKey(images, instructions, globalArgs, context.fingerprint, options, engineConfig);
    if (cacheKey && !options.noCache) {
      const cached = await readBuildCache(images.dataRoot, cacheKey, images)
        ?? await findBuildCacheFrom(images, options.cacheFrom ?? [], cacheKey, options, engineConfig);
      if (cached) {
        for (const tag of options.tags) {await images.tag(cached.id, tag);}
        await writeBuildCache(images.dataRoot, cacheKey, cached.id);
        const result = await images.find(cached.id);
        if (!options.quiet) {await options.onProgress({ stream: 'Using cache\n' });}
        await options.onProgress({ stream: 'Successfully built ' + result.id.replace(/^sha256:/, '').slice(0, 12) + '\n' });
        await options.onProgress({ aux: { ID: result.id } });
        return result;
      }
    }
    const completedStages: BuildStage[] = [];
    const rootDirectory = await mkdtemp(join(images.dataRoot, '.build-stages-'));
    stageRoots.push(rootDirectory);
    let current: BuildStage | undefined;
    let currentInstruction = 0;

    for (const instruction of instructions) {
      if (options.signal?.aborted) {throw abortError();}
      if (instruction.name === 'FROM' && current && options.target
        && (current.name === options.target || String(current.index) === options.target)) {
        break;
      }
      currentInstruction += 1;
      if (!current && instruction.name === 'ARG') {
        const [name, defaultValue] = splitAssignment(instruction.value);
        if (!validEnvName(name)) {throw dockerfileError(instruction, 'ARG requires a valid variable name');}
        if (!globalArgs.has(name) && defaultValue !== undefined) {globalArgs.set(name, expand(defaultValue, globalArgs));}
        buildArgs.set(name, globalArgs.get(name) ?? '');
        continue;
      }
      if (instruction.name === 'FROM') {
        if (current) {completedStages.push(current);}
        const from = parseFrom(expand(instruction.value, globalArgs), instruction.line);
        const nextStageIndex = completedStages.length;
        const rootfs = join(rootDirectory, 'stage-' + nextStageIndex);
        stageRoots.push(rootfs);
        if (from.name && completedStages.some((stage) => stage.name === from.name)) {throw dockerfileError(instruction, 'Duplicate stage name: ' + from.name);}
        current = await createStage(images, from, nextStageIndex, buildId, rootfs, completedStages, globalArgs, options, engineConfig);
        if (from.name) {current.name = from.name;}
        const sourceStage = completedStages.find((stage) => stage.name === from.image || String(stage.index) === from.image);
        current.cacheKey = hashBuildState({
          from: from.image,
          base: sourceStage?.cacheKey ?? current.parentId ?? 'scratch',
          platform: current.platform,
          buildArgs: [...globalArgs].sort(([left], [right]) => left.localeCompare(right)),
          config: current.config,
        });
        if (!options.quiet) {await options.onProgress({ stream: 'Step ' + currentInstruction + '/' + instructions.length + ' : FROM ' + from.image + '\n' });}
        const onBuild = stringArray(current.config, 'OnBuild');
        if (onBuild.length > 0) {
          delete current.config.OnBuild;
          for (const trigger of onBuild) {
            const triggered = parseInstruction(trigger, instruction.line);
            await applyBuildInstructionWithCache(
              images, containers, engineConfig, context, current, triggered, buildArgs, completedStages,
              options, temporaryImages, intermediateContainers,
            );
          }
        }
        continue;
      }
      if (!current) {throw new ImageEngineError(400, 'Dockerfile instruction appears before FROM at line ' + instruction.line);}
      await applyBuildInstructionWithCache(
        images, containers, engineConfig, context, current, instruction, buildArgs, completedStages,
        options, temporaryImages, intermediateContainers,
      );
      if (!options.quiet) {
        await options.onProgress({ stream: 'Step ' + currentInstruction + '/' + instructions.length + ' : ' + instruction.name + ' ' + instruction.value + '\n' });
      }
    }
    if (current) {completedStages.push(current);}
    if (options.target && !completedStages.some((stage) => stage.name === options.target || String(stage.index) === options.target)) {
      throw new ImageEngineError(400, 'Build target not found: ' + options.target);
    }
    const selected = options.target ? completedStages.find((stage) => stage.name === options.target || String(stage.index) === options.target) : completedStages.at(-1);
    if (!selected) {throw new ImageEngineError(400, 'Dockerfile did not produce a build stage');}
    if (Object.keys(options.labels).length > 0) {
      selected.config.Labels = { ...objectValue(selected.config.Labels), ...options.labels };
    }
    const final = await saveStageImage(
      images,
      selected,
      options.tags,
      'docker-typescript build',
      options.signal,
      cacheKey ? { [BUILD_CACHE_ANNOTATION]: cacheKey } : undefined,
    );
    if (cacheKey) {await writeBuildCache(images.dataRoot, cacheKey, final.id);}
    await options.onProgress({ stream: 'Successfully built ' + final.id.replace(/^sha256:/, '').slice(0, 12) + '\n' });
    await options.onProgress({ aux: { ID: final.id } });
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
    for (const id of temporaryImages) {
      if (removeIntermediateContainers || !retainedImages.has(id)) {await images.remove(id, true).catch(() => undefined);}
    }
    const privateMounts = privateRunCacheMounts.get(buildId) ?? new Set<string>();
    privateRunCacheMounts.delete(buildId);
    for (const path of privateMounts) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    for (const path of stageRoots) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    await context.cleanup();
  }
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
  }
  return { CachesDeleted: deleted, SpaceReclaimed: spaceReclaimed };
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
  return {
    source: tar.stdout!,
    finished,
    cleanup: async () => {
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
  const value = expand(instruction.value, environment);
  switch (instruction.name) {
    case 'ARG': {
      const [name, defaultValue] = splitAssignment(value);
      if (!validEnvName(name)) {throw dockerfileError(instruction, 'ARG requires a valid variable name');}
      if (!stage.buildArgs.has(name)) {
        const userValue = options.buildArgs[name];
        const inheritedValue = buildArgs.get(name);
        const selected = userValue ?? inheritedValue ?? (defaultValue === undefined ? '' : expand(defaultValue, environment));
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
      const pairs = parseAssignments(value, instruction);
      for (const [name, item] of pairs) {stage.environment.set(name, expand(item, environment));}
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
      for (const port of parseWords(value, instruction)) {
        const formatted = port.includes('/') ? port : port + '/tcp';
        if (!/^\d{1,5}\/(?:tcp|udp|sctp)$/.test(formatted)) {throw dockerfileError(instruction, 'EXPOSE contains an invalid port: ' + port);}
        ports[formatted] = {};
      }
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
      stage.config.Healthcheck = parseHealthcheck(value, instruction);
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
  const value = expand(instruction.value, buildEnvironment(stage.buildArgs, stage.environment));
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
      if (!options.quiet) {await options.onProgress({ stream: 'Using cache\n' });}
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
  });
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
          const sourceStage = completedStages.find((candidate) => candidate.name === mount.from
            || String(candidate.index) === mount.from);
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
          const sourceStage = completedStages.find((candidate) => candidate.name === mount.from
            || String(candidate.index) === mount.from);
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
      const sourceStage = completedStages.find((candidate) => candidate.name === parsed.from
        || String(candidate.index) === parsed.from);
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
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
    const matches = await expandContextPattern(context.root, source, context.ignored, dockerfile);
    for (const path of matches) {
      const contextPath = relative(context.root, path).split(sep).join('/');
      await fingerprintContextCopyEntry(path, contextPath, context.ignored, dockerfile, hash);
    }
  }
  return hash.digest('hex');
}

async function fingerprintContextCopyEntry(
  path: string,
  contextPath: string,
  ignored: readonly BuildIgnorePattern[],
  dockerfile: string,
  hash: ReturnType<typeof createHash>,
): Promise<boolean> {
  const info = await lstat(path);
  const excluded = contextPath !== '' && isIgnored(contextPath, ignored);
  if (info.isDirectory()) {
    let includedChild = false;
    for (const name of (await readdir(path)).sort((left, right) => left.localeCompare(right))) {
      const childPath = contextPath ? contextPath + '/' + name : name;
      if (childPath === '.dockerignore' || childPath === dockerfile.replace(/\\/g, '/')) {continue;}
      if (await fingerprintContextCopyEntry(join(path, name), childPath, ignored, dockerfile, hash)) {includedChild = true;}
    }
    if (excluded && !includedChild) {return false;}
    hash.update(JSON.stringify([contextPath, 'directory', info.mode & 0o777]));
    return true;
  }
  if (excluded || contextPath === '.dockerignore' || contextPath === dockerfile.replace(/\\/g, '/')) {return false;}
  if (info.isSymbolicLink()) {
    hash.update(JSON.stringify([contextPath, 'symlink', info.mode & 0o777, await readlink(path)]));
  } else if (info.isFile()) {
    hash.update(JSON.stringify([contextPath, 'file', info.mode & 0o777, info.size]));
    for await (const chunk of createReadStream(path)) {hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
  } else {
    hash.update(JSON.stringify([contextPath, 'special', info.mode & 0o777, info.rdev]));
  }
  return true;
}

async function resolveCopySourceImage(
  images: ImageStore,
  reference: string,
  engineConfig: EngineConfig,
  options: BuildImageOptions,
): Promise<StoredImage> {
  try {return await images.find(reference);}
  catch (error) {
    if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
  }
  const auth = options.auth ? registryAuthForImage(options.auth, reference) : undefined;
  await pullImage(images, reference, {
    ...(options.platform ? { platform: options.platform } : {}),
    ...(auth ? { auth } : {}),
    insecureRegistries: engineConfig.insecureRegistries,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return images.find(reference);
}

function buildInstructionCacheRecordPath(dataRoot: string, key: string): string {
  return join(dataRoot, 'build-cache-v2', 'records', key + '.json');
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
  const snapshotRoot = join(dataRoot, 'build-cache-v2', 'snapshots');
  await mkdir(snapshotRoot, { recursive: true, mode: 0o700 });
  const temporaryPath = join(snapshotRoot, '.snapshot-' + randomUUID());
  const tar = spawn('tar', ['--create', '--file=-', '--directory=' + rootfs, '--numeric-owner', '--sort=name', '.'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const meter = new BuildCacheSnapshotMeter();
  const closed = waitForChild(tar);
  try {
    await pipeline(tar.stdout!, meter, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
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
}

async function restoreBuildCacheSnapshot(dataRoot: string, digest: string, rootfs: string): Promise<void> {
  const source = join(dataRoot, 'build-cache-v2', 'snapshots', digest + '.tar');
  const temporaryRoot = rootfs + '.restore-' + randomUUID();
  await mkdir(temporaryRoot, { recursive: true, mode: 0o755 });
  const tar = spawn('tar', ['--extract', '--file=' + source, '--directory=' + temporaryRoot, '--numeric-owner', '--same-permissions', '--warning=no-unknown-keyword'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  try {
    const code = await waitForChild(tar);
    if (code !== 0) {throw new ImageEngineError(500, Buffer.concat(errors).toString('utf8').trim() || 'Could not restore build cache state');}
    await rm(rootfs, { recursive: true, force: true });
    await rename(temporaryRoot, rootfs);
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
  const baseStage = from.image.toLowerCase() === 'scratch' ? undefined : stages.find((stage) => stage.name === from.image || String(stage.index) === from.image);
  let image: StoredImage | undefined;
  const platformValue = from.platform ?? options.platform;
  if (from.image.toLowerCase() !== 'scratch' && !baseStage) {
    const pullBase = async (): Promise<StoredImage> => {
      await pullImage(images, from.image, {
        ...(platformValue ? { platform: platformValue } : {}),
        ...(options.auth ? (() => {
          const auth = registryAuthForImage(options.auth, from.image);
          return auth ? { auth } : {};
        })() : {}),
        insecureRegistries: engineConfig.insecureRegistries,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return images.find(from.image);
    };
    if (options.pull) {image = await pullBase();}
    else {
      image = await images.find(from.image).catch(async (error: unknown) => {
        if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
        return pullBase();
      });
      if (from.platform && !platformMatches(image.platform, parseRequestedPlatform(from.platform))) {image = await pullBase();}
    }
    if (platformValue && !platformMatches(image.platform, parseRequestedPlatform(platformValue))) {
      throw new ImageEngineError(400, 'Base image platform does not match requested platform ' + platformValue);
    }
    await prepareContainerRootfs(images, image, rootfs);
  } else if (baseStage) {
    await copyTree(baseStage.rootfs, rootfs);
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
  try {
    const runnerImage = await saveStageImage(images, stage, [], 'build step', options.signal);
    temporaryImages.add(runnerImage.id);
    const runtimeEnvironment = new Map(stage.buildArgs);
    for (const [key, item] of stage.environment) {runtimeEnvironment.set(key, item);}
    for (const [key, item] of preparedMounts.environment) {runtimeEnvironment.set(key, item);}
    const configEnv = [...runtimeEnvironment].map(([key, item]) => key + '=' + item);
    const existingMounts = options.runHostConfig?.Mounts;
    const hostConfig = {
      ...options.runHostConfig,
      NetworkMode: networkMode,
      ...(preparedMounts.mounts.length > 0 || Array.isArray(existingMounts)
        ? { Mounts: [...(Array.isArray(existingMounts) ? existingMounts : []), ...preparedMounts.mounts] }
        : {}),
    };
    const createBody = {
      Image: runnerImage.id,
      Entrypoint: command.entrypoint,
      Cmd: command.cmd,
      Env: configEnv,
      WorkingDir: stage.config.WorkingDir ?? '/',
      User: stage.config.User ?? '',
      Tty: true,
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
      const logs = await containers.logs(created.Id, new URLSearchParams('stdout=1&stderr=1'));
      if (!options.quiet && logs.length > 0) {await options.onProgress({ stream: logs.toString('utf8') });}
      if (result.StatusCode !== 0) {
        throw new ImageEngineError(500, 'RUN failed at Dockerfile line ' + line + ' with exit code ' + result.StatusCode);
      }
      const record = await containers.containers.get(created.Id);
      await rm(stage.rootfs, { recursive: true, force: true });
      await copyTree(record.rootfsPath, stage.rootfs);
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      await containers.kill(created.Id).catch(() => undefined);
      if (started) {
        await containers.wait(created.Id).catch(() => undefined);
      }
    }
  } finally {
    await preparedMounts.cleanup();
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
            ...(mount.size !== undefined ? { size: mount.size } : {}),
            ...(mount.mode !== undefined ? { mode: mount.mode } : {}),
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
        if (mount.sharing === 'locked') {releaseLocks.push(await acquireRunCacheMountLock(cachePath));}
        if (mount.sharing === 'private') {
          let privatePaths = privateRunCacheMounts.get(stage.buildId);
          if (!privatePaths) {privatePaths = new Set<string>(); privateRunCacheMounts.set(stage.buildId, privatePaths);}
          privatePaths.add(cachePath);
        }
        releaseLocks.push(activateRunCacheMount(cachePath));
        let cacheInfo = await lstatOrUndefined(cachePath);
        let createdCache = false;
        if (!cacheInfo) {
          try {
            await mkdir(cachePath, { mode: mount.mode ?? 0o755 });
            createdCache = true;
          } catch (error) {
            if (!isAlreadyExists(error)) {throw error;}
          }
          cacheInfo = await lstatOrUndefined(cachePath);
          if (!cacheInfo) {throw new ImageEngineError(500, 'Could not create RUN cache mount storage');}
          if (createdCache && cacheInfo.isDirectory() && !cacheInfo.isSymbolicLink()) {
            if (mount.source && !mount.from) {
              throw dockerfileError(instruction, 'RUN cache mount source requires from=');
            }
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
                if (!resolvedInfo.isDirectory()) {
                  throw dockerfileError(instruction, 'RUN cache mount source must be a directory');
                }
                if (seed.isContext) {
                  const logicalName = relative(context.root, sourcePathValue).split(sep).join('/');
                  const contextName = relative(resolvedRoot, resolvedSource).split(sep).join('/');
                  const dockerfileName = options.dockerfile.replace(/\\/g, '/').replace(/^\.\//, '');
                  if (logicalName === dockerfileName || logicalName === '.dockerignore'
                    || contextName === dockerfileName || contextName === '.dockerignore') {
                    throw dockerfileError(instruction, 'RUN cache mount cannot use the Dockerfile or .dockerignore');
                  }
                  if (logicalName && isIgnored(logicalName, context.ignored)) {
                    throw dockerfileError(instruction, 'RUN cache mount source is excluded from the build context');
                  }
                  const copied = await copyContextEntry(resolvedSource, cachePath, contextName, context.ignored, dockerfileName);
                  if (!copied) {throw dockerfileError(instruction, 'RUN cache mount source is excluded from the build context');}
                } else {
                  await copyTree(resolvedSource, cachePath);
                }
              } finally {
                if (seed.cleanup) {await rm(seed.cleanup, { recursive: true, force: true }).catch(() => undefined);}
              }
            }
            await chmod(cachePath, mount.mode ?? 0o755);
            const daemonUid = process.getuid?.() ?? 0;
            const daemonGid = process.getgid?.() ?? daemonUid;
            if (daemonUid === 0) {await chown(cachePath, mount.uid ?? 0, mount.gid ?? 0);}
            else if ((mount.uid ?? 0) !== 0 || (mount.gid ?? 0) !== 0) {
              throw new ImageEngineError(501, 'RUN cache mount ownership requires a rootful daemon');
            }
          }
        }
        if (!cacheInfo.isDirectory() || cacheInfo.isSymbolicLink()) {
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
          const dockerfileName = options.dockerfile.replace(/\\/g, '/').replace(/^\.\//, '');
          if (logicalName === dockerfileName || logicalName === '.dockerignore'
            || contextName === dockerfileName || contextName === '.dockerignore') {
            throw dockerfileError(instruction, 'RUN --mount cannot expose the Dockerfile or .dockerignore');
          }
          if (logicalName && isIgnored(logicalName, context.ignored)) {
            throw dockerfileError(instruction, 'RUN --mount source is excluded from the build context');
          }
          const copied = await copyContextEntry(resolvedSource, bindSource, contextName, context.ignored, dockerfileName);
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
  if (!from || from === 'context') {return { root: context.root, isContext: true };}
  const sourceStage = completedStages.find((candidate) => candidate.name === from || String(candidate.index) === from);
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

function activateRunCacheMount(path: string): () => void {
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

async function acquireRunCacheMountLock(key: string): Promise<() => void> {
  const previous = lockedRunCacheMounts.get(key) ?? Promise.resolve();
  let releaseCurrent = (): void => undefined;
  const current = new Promise<void>((resolveCurrent) => {releaseCurrent = resolveCurrent;});
  lockedRunCacheMounts.set(key, current);
  await previous;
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
  const heredocs = instruction.heredocs ?? [];
  const owner = parsed.owner ? await resolveOwnership(stage.rootfs, parsed.owner, instruction) : undefined;
  const fromStage = parsed.from ? completedStages.find((candidate) => candidate.name === parsed.from || String(candidate.index) === parsed.from) : undefined;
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
        const response = await fetch(url, options.signal ? { signal: options.signal } : {});
        if (!response.ok || !response.body) {throw new ImageEngineError(response.status || 502, 'ADD could not fetch ' + url.toString());}
        const name = basename(decodeURIComponent(url.pathname)) || 'download';
        const destination = join(context.root, '.add-download-' + randomUUID());
        await pipeline(Readable.from(response.body), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), options.signal ? { signal: options.signal } : {});
        sourcePaths.push({ path: destination, name, remote: true, sourceRelativePath: name, sourcePattern: name });
        continue;
      }
      if (fromImageSource) {
        const candidate = sourcePath(sourceRoot, source);
        await ensureNoSymlinkParents(sourceRoot, candidate);
        if (!await fileExists(candidate)) {throw dockerfileError(instruction, 'COPY source does not exist: ' + source);}
        sourcePaths.push({
          path: candidate,
          name: basename(candidate),
          remote: false,
          sourceRelativePath: relative(sourceRoot, candidate).split(sep).join('/'),
          sourcePattern: source,
        });
      } else {
        const matches = await expandContextPattern(context.root, source, context.ignored, options.dockerfile);
        if (matches.length === 0) {throw dockerfileError(instruction, 'COPY source did not match any files: ' + source);}
        sourcePaths.push(...matches.map((path) => {
          const contextPath = relative(context.root, path).split(sep).join('/');
          return {
            path,
            name: contextPath.split('/').at(-1) || '.',
            remote: false,
            contextPath,
            sourceRelativePath: contextPath,
            sourcePattern: source,
          };
        }));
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
    if (destinationIsDirectory) {await ensureDirectory(stage.rootfs, destination);}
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
      if (sourceInfo.isDirectory() && targetInfo && (!targetInfo.isDirectory() || targetInfo.isSymbolicLink())) {
        throw dockerfileError(instruction, 'Cannot copy a directory over a non-directory destination');
      }
      if (archive) {
        await mkdir(targetPath, { recursive: true, mode: 0o755 });
        await extractTarInto(sourceEntry.path, targetPath);
        if (owner) {await chownTree(targetPath, owner);}
      } else if (sourceEntry.contextPath !== undefined) {
        await copyContextEntry(sourceEntry.path, targetPath, sourceEntry.contextPath, context.ignored, options.dockerfile, parsed.mode, owner, excludePatterns);
      } else {
        await copyEntry(sourceEntry.path, targetPath, parsed.mode, owner, excludePatterns, sourceEntry.sourceRelativePath ?? sourceEntry.name);
      }
    }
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
): Promise<string | undefined> {
  const baseImages: string[] = [];
  const copySourceImages: string[] = [];
  const stages = new Set<string>();
  let stageIndex = 0;
  let currentStageName = '';
  let hasFrom = false;
  for (const instruction of instructions) {
    if (!hasFrom && instruction.name === 'ARG') {
      const [name, defaultValue] = splitAssignment(instruction.value);
      if (!globalArgs.has(name) && defaultValue !== undefined) {globalArgs.set(name, expand(defaultValue, globalArgs));}
      continue;
    }
    if (instruction.name === 'FROM') {
      if (stageIndex > 0 && options.target
        && (currentStageName === options.target || String(stageIndex - 1) === options.target)) {
        break;
      }
      hasFrom = true;
      const from = parseFrom(expand(instruction.value, globalArgs), instruction.line);
      const priorStage = stages.has(from.image) || (/^\d+$/.test(from.image) && Number(from.image) < stageIndex);
      if (!priorStage) {
        if (from.image.toLowerCase() === 'scratch') {baseImages.push('scratch');}
        else {
          const image = await findBuildCacheBaseImage(images, from, options, engineConfig);
          if (!image) {return undefined;}
          baseImages.push(image.id);
        }
      }
      if (from.name) {stages.add(from.name);}
      currentStageName = from.name ?? '';
      stageIndex += 1;
      continue;
    }
    if (instruction.name === 'ADD' && (/https?:\/\//i.test(instruction.value) || instruction.value.includes('$'))) {
      return undefined;
    }
    if (instruction.name === 'COPY' && /(?:^|\s)--from(?:=|\s)/.test(instruction.value)) {
      const parsed = parseCopyArguments(instruction.value, instruction);
      if (!parsed.from || parsed.from.includes('$')) {return undefined;}
      const sourceIsStage = stages.has(parsed.from) || (/^\d+$/.test(parsed.from) && Number(parsed.from) < stageIndex);
      if (!sourceIsStage) {
        const image = await findBuildCacheBaseImage(images, { image: parsed.from }, options, engineConfig);
        if (!image) {return undefined;}
        copySourceImages.push(image.id);
      }
    }
  }
  const input = {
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
  const pullBase = async (): Promise<StoredImage> => {
    const auth = options.auth ? registryAuthForImage(options.auth, from.image) : undefined;
    await pullImage(images, from.image, {
      ...(platformValue ? { platform: platformValue } : {}),
      ...(auth ? { auth } : {}),
      insecureRegistries: engineConfig.insecureRegistries,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return images.find(from.image);
  };
  let image: StoredImage;
  if (options.pull) {image = await pullBase();}
  else {
    try {image = await images.find(from.image);}
    catch (error) {
      if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
      image = await pullBase();
    }
    if (from.platform && !platformMatches(image.platform, parseRequestedPlatform(from.platform))) {image = await pullBase();}
  }
  if (platformValue && !platformMatches(image.platform, parseRequestedPlatform(platformValue))) {return undefined;}
  return image;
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
    try {image = await images.find(reference);}
    catch (error) {
      if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
      const auth = options.auth ? registryAuthForImage(options.auth, reference) : undefined;
      await pullImage(images, reference, {
        ...(options.platform ? { platform: options.platform } : {}),
        ...(auth ? { auth } : {}),
        insecureRegistries: engineConfig.insecureRegistries,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      image = await images.find(reference);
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

async function readBuildContext(images: ImageStore, source: NodeJS.ReadableStream, dockerfile: string, signal?: AbortSignal): Promise<BuildContext> {
  const transfer = await mkdtemp(join(images.dataRoot, '.build-context-'));
  const root = join(transfer, 'context');
  const archive = join(transfer, 'context.tar');
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await pipeline(Readable.from(source), createWriteStream(archive, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
    const entries = await listArchiveEntries(archive);
    const tar = spawn('tar', ['--extract', '--file=' + archive, '--directory=' + root, '--no-same-owner', '--same-permissions', '--warning=no-unknown-keyword'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const errors: Buffer[] = [];
    tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
    const code = await waitForChild(tar);
    if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Build context is not a valid tar archive');}
    const dockerfileName = safeContextName(dockerfile);
    if (!entries.has(dockerfileName)) {throw new ImageEngineError(400, 'Build context is missing Dockerfile: ' + dockerfileName);}
    const ignorePath = join(root, '.dockerignore');
    const ignored = await readFile(ignorePath, 'utf8').then(parseIgnorePatterns).catch((error: unknown) => {
      if (isMissing(error)) {return [];}
      throw error;
    });
    return { root, archive, ignored, fingerprint: await fingerprintBuildContext(root), cleanup: () => rm(transfer, { recursive: true, force: true }) };
  } catch (error) {
    await rm(transfer, { recursive: true, force: true });
    throw error;
  }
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
    if (!pending && /^\s*#/.test(line)) {continue;}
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

function parseHealthcheck(value: string, instruction: DockerInstruction): Readonly<Record<string, unknown>> {
  const trimmed = value.trim();
  if (/^NONE$/i.test(trimmed)) {return { Test: ['NONE'] };}
  const words = parseWords(trimmed, instruction);
  const index = words.findIndex((word) => word === 'CMD' || word === 'CMD-SHELL');
  if (index < 0 || index === words.length - 1) {throw dockerfileError(instruction, 'HEALTHCHECK requires CMD or CMD-SHELL followed by a command');}
  const command = words.slice(index + 1).join(' ');
  return { Test: words[index] === 'CMD' ? ['CMD', ...parseJsonOrWords(command, instruction)] : ['CMD-SHELL', command] };
}

function parseCopyArguments(value: string, instruction: DockerInstruction): Readonly<{
  sources: readonly string[];
  destination: string;
  from?: string;
  mode?: number;
  owner?: string;
  excludes: readonly string[];
  parents: boolean;
  link: boolean;
  unpack?: boolean;
}> {
  const words = value.trim().startsWith('[') ? parseJsonArray(value, instruction) : parseWords(value, instruction);
  let from: string | undefined;
  let mode: number | undefined;
  let owner: string | undefined;
  let unpack: boolean | undefined;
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
        const numeric = word.slice('--chmod='.length);
        if (!/^[0-7]{3,4}$/.test(numeric)) {throw dockerfileError(instruction, 'COPY --chmod requires an octal mode');}
        mode = Number.parseInt(numeric, 8);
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

function parseAssignments(value: string, instruction: DockerInstruction): Array<[string, string]> {
  const words = parseWords(value, instruction);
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

function parseWords(value: string, instruction: DockerInstruction): string[] {
  const words: string[] = [];
  let current = '';
  let quote = '';
  let escaped = false;
  for (const character of value.trim()) {
    if (escaped) {current += character; escaped = false; continue;}
    if (character === '\\' && quote !== "'") {escaped = true; continue;}
    if (quote) {
      if (character === quote) {quote = '';}
      else {current += character;}
      continue;
    }
    if (character === '"' || character === "'") {quote = character; continue;}
    if (/\s/.test(character)) {
      if (current) {words.push(current); current = '';}
    } else {current += character;}
  }
  if (escaped) {current += '\\';}
  if (quote) {throw dockerfileError(instruction, 'Unterminated quoted value');}
  if (current) {words.push(current);}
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
    await ensureSafeParents(root, dirname(containerPath));
    return rootPath(root, containerPath);
  }
  const pending = containerPath.split('/').filter(Boolean);
  const resolved: string[] = [];
  let symlinkCount = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (!part || part === '.') {continue;}
    if (part === '..') {
      if (resolved.length === 0) {throw new ImageEngineError(400, 'Dockerfile path escapes the image root: ' + containerPath);}
      resolved.pop();
      continue;
    }
    resolved.push(part);
    const candidatePath = rootPath(root, '/' + resolved.join('/'));
    const info = await lstatOrUndefined(candidatePath);
    if (info?.isSymbolicLink()) {
      symlinkCount += 1;
      if (symlinkCount > 40) {throw new ImageEngineError(400, 'Dockerfile destination contains too many symbolic links: ' + containerPath);}
      const target = await readlink(candidatePath);
      resolved.pop();
      if (target.startsWith('/')) {resolved.length = 0;}
      pending.unshift(...target.split('/').filter(Boolean));
      continue;
    }
    if (info && pending.length > 0 && !info.isDirectory()) {
      throw new ImageEngineError(400, 'Dockerfile destination traverses a non-directory image entry: ' + containerPath);
    }
  }
  const resolvedContainerPath = '/' + resolved.join('/');
  await ensureSafeParents(root, dirname(resolvedContainerPath));
  return rootPath(root, resolvedContainerPath);
}

function sourcePath(root: string, value: string): string {
  const normalized = value.replace(/^\/+/, '');
  const source = resolve(root, normalized);
  if (source !== root && !source.startsWith(root + sep)) {throw new ImageEngineError(400, 'COPY source escapes its build stage: ' + value);}
  return source;
}

async function ensureDirectory(rootfs: string, containerPath: string): Promise<void> {
  const relativePath = containerPath.replace(/^\/+/, '');
  let current = rootfs;
  for (const part of relativePath.split('/').filter(Boolean)) {
    current = join(current, part);
    const existing = await lstatOrUndefined(current);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {throw new ImageEngineError(400, 'Dockerfile path traverses a non-directory image entry: ' + containerPath);}
    if (!existing) {await mkdir(current, { mode: 0o755 });}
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

async function expandContextPattern(root: string, source: string, ignored: readonly BuildIgnorePattern[], dockerfile: string): Promise<string[]> {
  const input = source.replace(/^\/+/, '');
  if (input.split('/').some((part) => part === '..')) {throw new ImageEngineError(400, 'COPY source escapes the build context: ' + source);}
  const pattern = normalize(input).replace(/^\.\//, '').replace(/\/+$/, '');
  if (pattern === '' || pattern === '.') {return [root];}
  const candidates: Array<Readonly<{ path: string; contextPath: string; directory: boolean }>> = [];
  await walk(root, async (path, relativePath, directory) => {
    if (relativePath !== '.dockerignore' && relativePath !== dockerfile.replace(/\\/g, '/')) {
      candidates.push({ path, contextPath: relativePath, directory });
    }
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
  dockerfile: string,
  mode?: number,
  owner?: Readonly<{ uid: number; gid: number }>,
  excludes: readonly RegExp[] = [],
): Promise<boolean> {
  const info = await lstat(source);
  const excluded = contextPath !== '' && (isIgnored(contextPath, ignored) || isCopyExcluded(contextPath, excludes));
  if (!info.isDirectory()) {
    if (excluded) {return false;}
    await copyEntry(source, destination, mode, owner, excludes, contextPath);
    return true;
  }

  let includedChild = false;
  for (const entry of await readdir(source)) {
    const childPath = contextPath ? contextPath + '/' + entry : entry;
    if (childPath === '.dockerignore' || childPath === dockerfile.replace(/\\/g, '/')) {continue;}
    if (await copyContextEntry(join(source, entry), join(destination, entry), childPath, ignored, dockerfile, mode, owner, excludes)) {
      includedChild = true;
    }
  }
  if (excluded && !includedChild) {return false;}
  await mkdir(destination, { recursive: true, mode: mode ?? (info.mode & 0o777) });
  await chmod(destination, mode ?? (info.mode & 0o777));
  if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
  await utimes(destination, info.atime, info.mtime);
  return true;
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

async function copyTree(source: string, destination: string): Promise<void> {
  const sourceInfo = await lstat(source);
  if (sourceInfo.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: sourceInfo.mode & 0o7777 });
    for (const entry of await readdir(source)) {await copyTree(join(source, entry), join(destination, entry));}
    await chmod(destination, sourceInfo.mode & 0o7777);
    if ((process.getuid?.() ?? 1) === 0) {await chown(destination, sourceInfo.uid, sourceInfo.gid);}
    await utimes(destination, sourceInfo.atime, sourceInfo.mtime);
    return;
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
  if (sourceInfo.isSymbolicLink()) {
    await symlink(await readlink(source), destination);
  } else if (sourceInfo.isFile()) {
    await copyFile(source, destination);
    await chmod(destination, sourceInfo.mode & 0o7777);
    if ((process.getuid?.() ?? 1) === 0) {await chown(destination, sourceInfo.uid, sourceInfo.gid);}
    await utimes(destination, sourceInfo.atime, sourceInfo.mtime);
  } else if (sourceInfo.isFIFO()) {
    await runSimpleCommand('mkfifo', ['-m', (sourceInfo.mode & 0o7777).toString(8), '--', destination]);
  } else if (sourceInfo.isCharacterDevice() || sourceInfo.isBlockDevice()) {
    const [major, minor] = deviceNumbers(sourceInfo.rdev);
    await runSimpleCommand('mknod', ['--mode=' + (sourceInfo.mode & 0o7777).toString(8), '--', destination,
      sourceInfo.isCharacterDevice() ? 'c' : 'b', String(major), String(minor)]);
  }
}

async function copyEntry(
  source: string,
  destination: string,
  mode?: number,
  owner?: Readonly<{ uid: number; gid: number }>,
  excludes: readonly RegExp[] = [],
  relativeSourcePath = '',
): Promise<void> {
  if (relativeSourcePath && isCopyExcluded(relativeSourcePath, excludes)) {return;}
  const info = await lstat(source);
  if (info.isDirectory()) {
    const existing = await lstatOrUndefined(destination);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {await rm(destination, { recursive: true, force: true });}
    await mkdir(destination, { recursive: true, mode: mode ?? (info.mode & 0o777) });
    for (const entry of await readdir(source)) {
      const childPath = relativeSourcePath ? relativeSourcePath + '/' + entry : entry;
      await copyEntry(join(source, entry), join(destination, entry), mode, owner, excludes, childPath);
    }
    await chmod(destination, mode ?? (info.mode & 0o777));
    if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
    await utimes(destination, info.atime, info.mtime);
    return;
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
  const existing = await lstatOrUndefined(destination);
  if (existing) {await rm(destination, { recursive: true, force: true });}
  if (info.isSymbolicLink()) {
    await symlink(await readlink(source), destination);
    if (owner && (process.getuid?.() ?? 1) === 0) {await lchown(destination, owner.uid, owner.gid);}
    return;
  }
  if (info.isFile()) {
    await copyFile(source, destination);
    await chmod(destination, mode ?? (info.mode & 0o777));
    if (owner && (process.getuid?.() ?? 1) === 0) {await chown(destination, owner.uid, owner.gid);}
    await utimes(destination, info.atime, info.mtime);
  }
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
  const user = userValue ? passwd.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === userValue || parts[2] === userValue) : undefined;
  const group = groupValue ? groups.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === groupValue || parts[2] === groupValue) : undefined;
  const uid = userValue ? user ? Number(user[2]) : Number(userValue) : 0;
  const gid = groupValue ? group ? Number(group[2]) : Number(groupValue) : user ? Number(user[3]) : 0;
  if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(gid) || gid < 0) {
    throw dockerfileError(instruction, 'COPY --chown user and group must exist in the image or be numeric IDs');
  }
  return { uid, gid };
}

async function chownTree(path: string, owner: Readonly<{ uid: number; gid: number }>): Promise<void> {
  if ((process.getuid?.() ?? 1) !== 0) {return;}
  const info = await lstat(path);
  if (info.isDirectory()) {for (const entry of await readdir(path)) {await chownTree(join(path, entry), owner);}}
  if (info.isSymbolicLink()) {await lchown(path, owner.uid, owner.gid);}
  else {await chown(path, owner.uid, owner.gid);}
}

async function extractTarInto(source: string, destination: string): Promise<void> {
  await listArchiveEntries(source);
  const tar = spawn('tar', ['--extract', '--file=' + source, '--directory=' + destination, '--no-same-owner', '--same-permissions', '--warning=no-unknown-keyword'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(tar);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'ADD could not unpack archive ' + basename(source));}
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

function globRegex(pattern: string): RegExp {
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
  if (!value) {return { os: 'linux', architecture: normalizeArchitecture(hostArch()) };}
  const [os = 'linux', architecture = normalizeArchitecture(hostArch()), variant] = value.split('/');
  if (!/^[a-z0-9_.-]+$/i.test(os) || !/^[a-z0-9_.-]+$/i.test(architecture)) {throw new ImageEngineError(400, 'Invalid build platform: ' + value);}
  return { os: os.toLowerCase(), architecture: normalizeArchitecture(architecture), ...(variant ? { variant } : {}) };
}

function normalizeArchitecture(value: string): string {
  const architecture = value.toLowerCase();
  if (architecture === 'x64' || architecture === 'x86_64') {return 'amd64';}
  if (architecture === 'aarch64') {return 'arm64';}
  if (architecture === 'i386' || architecture === 'i686') {return '386';}
  return architecture;
}

function platformMatches(actual: OciPlatform, expected: OciPlatform): boolean {
  return actual.os === expected.os && actual.architecture === expected.architecture
    && (!expected.variant || expected.variant === actual.variant);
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

function canonicalTag(value: string): string {
  const reference = parseImageReference(value);
  return reference.familiarName + ':' + (reference.tag ?? 'latest');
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

async function fileExists(path: string): Promise<boolean> {return lstatOrUndefined(path).then(Boolean);}

async function lstatOrUndefined(path: string) {
  try {return await lstat(path);}
  catch (error) {if (isMissing(error)) {return undefined;} throw error;}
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

function deviceNumbers(device: number): readonly [number, number] {
  const major = ((device >> 8) & 0xfff) | ((device >> 32) & ~0xfff);
  const minor = (device & 0xff) | ((device >> 12) & ~0xff);
  return [major, minor];
}

function digest(bytes: Uint8Array): string {return 'sha256:' + createHash('sha256').update(bytes).digest('hex');}

function abortError(): Error {return new DOMException('The operation was aborted', 'AbortError');}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

function isRecord(value: unknown): value is Record<string, unknown> {return typeof value === 'object' && value !== null && !Array.isArray(value);}
