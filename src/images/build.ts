import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import { appendFile, chmod, chown, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat, statfs, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'node:path';
import { PassThrough, Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { ContainerEngine } from '../containers/engine.js';
import { normalizeSignal } from '../containers/runtime.js';
import { type EngineConfig } from '../daemon/config.js';
import { dispositionFileName, UNNAMED_DOWNLOAD, urlFileName } from './download-name.js';
import { BuildCommandError, DockerfileError, ImageEngineError, RegistryRequestError } from './errors.js';
import { normalizeOciPlatform, parseOciPlatform } from './platform.js';
import { parseHealthcheckInstruction } from './healthcheck.js';
import { dockerfileWarnings, failsOnWarnings, lintResult, warningsError, type DockerfileWarning, type LintBaseImage, type LintSource } from './dockerfile-lint.js';
import { exposedPortKeys } from './ports.js';
import { displayInstruction, locateError, RecordedSteps, reportDownload, reportStep, StageSteps, type BuildStep, type BuildStepReporter, type DockerfileLines } from './build-steps.js';
import { DockerfileSyntaxError, expandWord, expandWords, findHeredocMarkers, parseHeredocMarker, parseJsonForm, parseNameValues, quoteGoString,
  splitArguments, splitFlags, splitQuotedWords, type DockerfileEnvironment, type HeredocMarker } from './dockerfile-words.js';
import { fetchImageConfiguration, pullImage, type PullImageOptions, type RegistryManifests } from './pull.js';
import { decodeRegistryAuthHeader } from './registry-auth.js';
import { imageNameProblem, imageReferenceTag, InvalidImageReferenceError, parseImageReference } from './reference.js';
import { saveLayeredBuildImage, type BuildImageLayer } from './create.js';
import { addOwnershipChanges, carryOwnership, filesystemChanges, indexFilesystem, type FilesystemIndex } from './filesystem-index.js';
import { saveFilesystemChanges, saveFilesystemDiff } from './layer-diff.js';
import { applyArchiveOwnership, copyOwnership, readOwnership, removeOwnershipFile,
  rootlessOwnership, setOwnership, writeOwnership, type Ownership } from './root-ownership.js';
import { digestFile, fingerprintTree } from './content-fingerprint.js';
import { type FileOwner } from './tar-metadata.js';
import { describeExtendedAttributes } from '../containers/xattrs.js';
import { ImageStore } from './store.js';
import { RuntimeStartError } from '../containers/command-errors.js';
import { COMMAND_LOG, commandOutput } from '../containers/command-output.js';
import { rootfsImage } from '../containers/image.js';
import { setAsideManagedPaths, type ManagedPaths } from '../containers/managed-paths.js';
import { applyImageLayerContents, prepareContainerRootfs, unescapeTarName, unpackArchive, unpackImageLayer } from '../containers/rootfs.js';
import { type ImagePullProgress, type OciDescriptor, type OciPlatform, type RegistryAuth, type StoredImage } from './types.js';
import { buildkitOperationCacheMap } from '../daemon/buildkit-cache-keys.js';
import { buildkitImageSourceNodes, buildkitOperationNode, type NativeCacheBlob, type NativeCacheNode } from '../daemon/buildkit-native-cache.js';
import { readRootfsFile } from '../containers/container-directories.js';
import { lstatOrUndefined, resolveRootfsPath, rootfsRelative } from '../containers/rootfs-path.js';
import { parseCopyMode, type CopyMode } from './copy-mode.js';
import { copyFiles, createCopyDirectory } from './file-copy.js';
import { globRegex, hasWildcard, pathMatcher } from './path-patterns.js';
import { buildEmulatorTarget, nativeBuildArchitecture, prepareBuildEmulator } from '../containers/build-platform.js';
import { canChangeOwners } from '../engine/privileges.js';
import { mountFields, parseRunMount, type RunMount } from './run-mounts.js';
import { closestName, withSuggestion } from './suggestions.js';

const MAX_CONTEXT_INDEX_BYTES = 128 * 1024 * 1024;
const NO_STAGE = 'no build stage in current context';

export type BuildProgress = (event: Partial<ImagePullProgress> & Readonly<{ stream?: string; aux?: Readonly<{ ID: string }>; error?: string; errorDetail?: Readonly<{ message: string }> }>) => void | Promise<void>;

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
  /** Behave as BuildKit where it differs from the classic builder. */
  buildkit?: boolean;
  auth?: Readonly<Record<string, unknown>>;
  /** Answers of registries that the check of the Dockerfile already got. */
  manifests?: RegistryManifests;
  registryAuth?: (image: string) => Promise<RegistryAuth | undefined>;
  resolveSourceImage?: (reference: string, platform?: string) => Promise<{ reference: string; pull?: boolean; checksum?: string }> | { reference: string; pull?: boolean; checksum?: string };
  fetchRemoteSource?: (source: string, checksum: string | undefined, directory: string) => Promise<string>;
  authorizeBuildContext?: () => Promise<void> | void;
  onSourceImage?: (reference: string, image: StoredImage) => void;
  signal?: AbortSignal;
  onProgress: BuildProgress;
  /** Shows the build as steps instead of text. */
  steps?: BuildStepReporter;
  /** More than one platform is built, so the steps name theirs. */
  multiPlatform?: boolean;
}>;

export type RemoteBuildContext = Readonly<{
  source: Readable;
  finished: Promise<void>;
  dockerfile?: string;
  cleanup: () => Promise<void>;
}>;

type DockerfileHeredoc = HeredocMarker & Readonly<{ content: string }>;
/** The values of the variables, or a function that puts them into a word. */
type WordValues = DockerfileEnvironment | ((word: string) => string);
type DockerInstruction = Readonly<{ name: string; keyword: string; value: string; line: number; endLine?: number; escape?: string;
  heredocs?: readonly DockerfileHeredoc[]; comments?: readonly string[]; emptyContinuation?: number }>;
type ParsedRunOptions = Readonly<{ command: string; networkMode?: string; mounts: readonly RunMount[] }>;
type BuildStage = {
  index: number;
  name: string;
  buildId: string;
  rootfs: string;
  parentId?: string;
  cacheKey?: string;
  /** Identifies the content of `rootfs`. A cached step holds only its own changes, so it fits only the content it was made from. */
  contentKey?: string;
  cacheRecordKey?: string;
  /** What the running ADD downloaded. The files are needed for the cache key and for the step itself. */
  remoteFiles?: ReadonlyMap<string, RemoteFile>;
  config: Record<string, unknown>;
  platform: OciPlatform;
  shell: readonly string[];
  environment: Map<string, string>;
  /** The ARG values that are set. An ARG without a value stays out of the environment. */
  buildArgs: Map<string, string>;
  /** All ARG names, in the order in which the history of a RUN step lists them. */
  declaredArgs: Set<string>;
  /** What the last ARG instruction names, with the values for the history. */
  writtenArgs?: ReadonlyMap<string, string | undefined>;
  /** BuildKit lets an ARG that follows an ENV of the same name win. */
  argsAfterEnvironment: Set<string>;
  history: string[];
  /** The value of MAINTAINER. */
  author?: string;
  /** This stage has its own CMD, so an ENTRYPOINT keeps it. */
  commandIsSet?: boolean;
  layerBase?: StoredImage;
  layerDirectory?: string;
  retainLayer?: (digest: string) => void;
  layerSteps?: BuildImageLayer[];
  nativeNodes?: NativeCacheNode[];
  nativeEnvironment?: Map<string, string>;
  steps?: StageSteps;
  /** The step that runs now. */
  step?: BuildStep;
};

function matchesBuildStage(stage: Pick<BuildStage, 'name' | 'index'>, reference: string | undefined): boolean {
  return reference !== undefined && ((!!stage.name && stage.name === reference.toLowerCase()) || String(stage.index) === reference);
}
type BuildIgnorePattern = Readonly<{ pattern: string; excluded: boolean; regex: RegExp }>;
type BuildContext = Readonly<{ root: string; ignored: readonly BuildIgnorePattern[]; fingerprint: string; cleanup: () => Promise<void>; complete?: () => Promise<void> }>;
type ParsedFrom = Readonly<{ image: string; name?: string; platform?: string }>;
type BuildCacheMetadata = Readonly<{
  version: 1;
  key: string;
  imageId: string;
  /** What a BuildKit client showed when this image was built. */
  steps?: ReadonlyArray<Readonly<{ key: string; name: string }>>;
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
  /** The content that the snapshot changes. */
  baseContentKey?: string;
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
type BuildIntermediateContainer = Readonly<{ containerId: string; sensitive?: boolean }>;
type RemoteFile = Readonly<{ path: string; name: string }>;
type StepLayer = Readonly<Required<Pick<BuildImageLayer, 'descriptor' | 'diffId'>>>;
export const BUILD_CACHE_ANNOTATION = 'io.docker-typescript.build-cache.v1';
const buildCacheLocks = new Map<string, Promise<void>>();
const lockedRunCacheMounts = new Map<string, Promise<void>>();
const privateRunCacheMounts = new Map<string, Set<string>>();
const activeRunCacheMounts = new Map<string, number>();

/**
 * A tar archive, or a directory that the caller keeps unchanged during the build and removes afterwards. A directory
 * with only the paths of `usedContextPaths` has a function that adds all other files.
 */
export type BuildContextSource = NodeJS.ReadableStream | Readonly<{ directory: string; complete?: () => Promise<void> }>;

/**
 * Lists the paths of the build context that a build reads, so that a client does not have to send the others.
 * Returns undefined when it needs the whole context, or when the paths are not known before the build runs.
 */
export function usedContextPaths(dockerfile: string, options: Pick<BuildImageOptions, 'buildArgs' | 'platform' | 'target'>): readonly string[] | undefined {
  let instructions: readonly DockerInstruction[];
  try {
    instructions = readInstructions(dockerfile, { dockerfile: '', buildkit: true });
    instructions = planBuildStages(instructions, options, new Map()) ?? instructions;
  } catch {return [];} // The build finds the same mistake before it reads a file.
  const paths = new Set<string>();
  for (const instruction of instructions) {
    const used = instructionContextPaths(instruction);
    if (!used) {return undefined;}
    for (const path of used) {paths.add(path);}
  }
  return [...paths];
}

function instructionContextPaths(instruction: DockerInstruction): readonly string[] | undefined {
  let sources: readonly string[] = [];
  try {
    if (instruction.name === 'ONBUILD') {return instructionContextPaths(parseInstruction(instruction.value, instruction.line));}
    if (instruction.name === 'COPY' || instruction.name === 'ADD') {
      const { from, sources: named } = parseCopyArguments(instruction);
      // A variable can name a stage that is not part of the plan yet.
      if (from) {return from.includes('$') ? undefined : [];}
      sources = named.filter((source) => !(instruction.heredocs?.length && isHeredocSource(source)) && !/^(?:https?|git|ssh):\/\/|^git@/i.test(source));
    } else if (instruction.name === 'RUN') {
      const { mounts } = parseRunOptions(instruction);
      if (mounts.some((mount) => mount.from?.includes('$'))) {return undefined;}
      sources = mounts.flatMap((mount) => mount.source && (mount.from === 'context' || (!mount.from && mount.type === 'bind')) ? [mount.source] : []);
    }
  } catch {return [];}
  // The value of a variable is not known here, so any file can be needed.
  if (sources.some((source) => source.includes('$'))) {return undefined;}
  const paths = sources.map((source) => posix.join('/', expandWord(source, new Map(), instruction.escape ? { escape: instruction.escape } : {})));
  return paths.includes('/') ? undefined : paths;
}

/** The value that the client gives for an argument. Names such as `constructor` exist on every object. */
function buildArgument(values: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(values, name) ? values[name] : undefined;
}

const PROXY_ARGUMENT = /^(?:https?|ftp|no|all)_proxy$/i;

/**
 * RUN gets the proxy settings of the client without an ARG. They are neither part of the image nor, with BuildKit, a
 * reason to run a step again.
 */
function proxyEnvironment(options: Pick<BuildImageOptions, 'buildArgs' | 'buildkit'>): ReadonlyMap<string, string> {
  const proxies = Object.entries(options.buildArgs).filter(([name]) => PROXY_ARGUMENT.test(name));
  if (!options.buildkit) {return new Map(proxies);}
  return new Map(proxies.filter(([, value]) => value).flatMap(([name, value]) => [[name.toUpperCase(), value], [name.toLowerCase(), value]] as const));
}

/** The variables that FROM can use without an ARG. The client can only change their values. */
function predefinedArguments(options: Pick<BuildImageOptions, 'buildArgs' | 'platform'>, target: string): Map<string, string> {
  const platformArgs = (prefix: 'BUILD' | 'TARGET', platform: OciPlatform): Record<string, string> => ({
    [prefix + 'PLATFORM']: [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/'),
    [prefix + 'OS']: platform.os, [prefix + 'OSVERSION']: platform.osVersion ?? '', [prefix + 'ARCH']: platform.architecture,
    [prefix + 'VARIANT']: platform.variant ?? '',
  });
  const values = { ...platformArgs('BUILD', parseRequestedPlatform()), ...platformArgs('TARGET', parseRequestedPlatform(options.platform)), TARGETSTAGE: target };
  return new Map(Object.entries(values).map(([name, value]) => [name, buildArgument(options.buildArgs, name) ?? value]));
}

function targetName(instructions: readonly DockerInstruction[], target: string | undefined): string {
  const last = instructions.filter(({ name }) => name === 'FROM').at(-1);
  return target || (last && /\sAS\s+(\S+)\s*$/i.exec(last.value)?.[1]?.toLowerCase()) || 'default';
}

export async function buildImage(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  source: BuildContextSource,
  options: BuildImageOptions,
): Promise<StoredImage> {
  const { steps, ...rest } = options;
  const running = steps ? { ...rest, steps: new RecordedSteps(steps) } : rest;
  return images.withBlobLease((retain) => buildImageWithStages(images, containers, engineConfig, source, running, new Map(), retain));
}

async function buildImageWithStages(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  source: BuildContextSource,
  options: Omit<BuildImageOptions, 'steps'> & Readonly<{ steps?: RecordedSteps }>,
  extraDependencies: ReadonlyMap<number, readonly string[]>,
  retain: (digest: string) => void,
): Promise<StoredImage> {
  const context = await readBuildContext(images, source, options.dockerfile, options.signal,
    options.dockerfileContent !== undefined, options.dockerignoreContent);
  const buildId = randomUUID();
  const intermediateContainers: BuildIntermediateContainer[] = [];
  const stageRoots: string[] = [];
  let buildSucceeded = false;
  let running: DockerInstruction | undefined;
  try {
    const instructions = readInstructions(options.dockerfileContent ?? await readContextFile(context.root, safeContextName(options.dockerfile)), options);
    checkFirstStage(instructions);
    const globalArgs = predefinedArguments(options, targetName(instructions, options.target));
    const buildArgs = new Map([...globalArgs, ...Object.entries(options.buildArgs)]);
    if (options.buildkit) {checkStages(instructions, options);}
    checkTarget(instructions, options.target);
    if (!options.buildkit) {await reportEmptyContinuations(options, instructions);}
    const stagePlan = options.pruneStages ? planBuildStages(instructions, options, extraDependencies) : undefined;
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
        contentKey: hashBuildState({ named: fingerprint }),
        shell: stringArray(config, 'Shell').length ? stringArray(config, 'Shell') : ['/bin/sh', '-c'],
        environment: new Map(), buildArgs: new Map(), declaredArgs: new Set(), argsAfterEnvironment: new Set(), history: [] };
      namedStages.push(stage);
      namedSources.set(key, stage);
      return stage;
    };
    const loadNamedInstruction = async (stage: BuildStage, instruction: DockerInstruction): Promise<void> => {
      if (!options.namedContexts) {return;}
      const environment = stageEnvironment(stage);
      if (instruction.name === 'COPY' || instruction.name === 'ADD') {await loadNamed(parseCopyArguments(instruction, environment).from);}
      else if (instruction.name === 'RUN') {
        for (const mount of parseRunOptions(instruction, environment).mounts) {await loadNamed(mount.from);}
      }
    };
    let cacheKey = Object.keys(options.namedContexts ?? {}).length || (stagePlan && !options.remoteCache && !options.exportBuildCache)
      ? undefined
      : await buildImageCacheKey(images, stagePlan ?? instructions, globalArgs, context.fingerprint, options, engineConfig, stageIndices, !!stagePlan)
        // The step with the mistake reports it, after the steps before it.
        .catch((error: unknown) => {
          if (error instanceof DockerfileError || error instanceof InvalidImageReferenceError) {return undefined;}
          throw error;
        });
    if (cacheKey && !options.noCache && !options.onInstructionCache && !options.nativeCache) {
      const local = await readBuildCache(images.dataRoot, cacheKey, images);
      const cached = local?.image
        ?? await options.remoteCache?.(cacheKey)
        ?? await findBuildCacheFrom(images, options.cacheFrom ?? [], cacheKey, options, engineConfig);
      if (cached) {
        for (const tag of options.tags) {await images.tag(cached.id, tag);}
        options.steps?.replay(local?.steps ?? []);
        await writeBuildCache(images.dataRoot, cacheKey, cached.id, options.steps?.shown);
        const result = await images.find(cached.id);
        for (const [index, instruction] of instructionsUntil(instructions, options.target, globalArgs).entries()) {
          await reportText(options, stepText(instructions, index) + (['ARG', 'FROM'].includes(instruction.name) ? '' : ' ---> Using cache\n'));
        }
        await reportUnusedArguments(options, instructionsUntil(instructions, options.target, globalArgs));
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
          const name = parseFrom(instruction, globalArgs).name;
          return matchesBuildStage({ name: name ?? '', index: stageIndex }, source);
        });
      });
      if (!additions.length) {return undefined;}
      const updated = new Map(extraDependencies);
      updated.set(index, [...previous, ...new Set(additions)]);
      return buildImageWithStages(images, containers, engineConfig,
        { directory: context.root, ...(context.complete ? { complete: context.complete } : {}) }, options, updated, retain);
    };
    const announce = (): Promise<void> => reportText(options, stepText(instructions, currentInstruction - 1));
    for (const instruction of stagePlan ?? instructions) {
      if (options.signal?.aborted) {throw abortError();}
      running = instruction;
      if (!stagePlan && instruction.name === 'FROM' && current && options.target
        && matchesBuildStage(current, options.target)) {
        break;
      }
      currentInstruction = instructionIndices.get(instruction)!;
      if (instruction.name === 'FROM') {
        if (current) {completedStages.push(current); current = undefined;}
      }
      if (!current && instruction.name === 'ARG') {
        await announce();
        declareGlobalArguments(instruction, globalArgs, options.buildArgs);
        for (const { name } of parseArguments(instruction)) {
          const value = globalArgs.get(name);
          if (value !== undefined) {buildArgs.set(name, value);}
        }
        continue;
      }
      if (instruction.name === 'FROM') {
        await announce();
        const from = parseFrom(instruction, globalArgs);
        const nextStageIndex = stageIndices.get(instruction)!;
        const rootfs = join(rootDirectory, 'stage-' + nextStageIndex);
        stageRoots.push(rootfs);
        if (!options.buildkit && completedStages.some((stage) => stage.name && stage.name === from.name)) {
          throw new DockerfileError(from.name + ' stage name already used');
        }
        // A repeated name means the newest stage from here on.
        for (const stage of completedStages) {if (from.name && stage.name === from.name) {stage.name = '';}}
        const override = await loadNamed(from.name);
        if (!override) {await loadNamed(from.image);}
        const steps = options.steps && new StageSteps(options.steps, { key: (options.platform ?? '') + ':' + nextStageIndex,
          name: stageIndices.size === 1 ? '' : from.name ?? 'stage-' + nextStageIndex,
          ...(options.multiPlatform && options.platform ? { platform: options.platform } : {}) }, countSteps(instructions, instruction));
        current = await createStage(images, override ? { ...from, image: override.name } : from, nextStageIndex, buildId, rootfs,
          [...namedStages, ...completedStages], globalArgs, options, engineConfig, steps);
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
          current.layerSteps.push({ createdBy: 'FROM ' + from.image, ...await captureRootDifference(images, emptyRoot, current.rootfs, retain, options.signal) });
        }
        if (options.nativeCache && !sourceStage && current.layerBase) {
          current.nativeNodes = buildkitImageSourceNodes(current.layerBase, current.platform);
        }
        current.cacheKey = hashBuildState({
          builder: builderName(options),
          base: sourceStage?.cacheKey ?? current.parentId ?? 'scratch',
          platform: current.platform,
          config: current.config,
        });
        current.contentKey = sourceStage?.contentKey ?? hashBuildState({ layers: current.layerBase?.config.rootfs?.diff_ids ?? [] });
        const onBuild = override ? [] : stringArray(current.config, 'OnBuild');
        if (onBuild.length && options.pruneStages) {
          const sources = onBuild.flatMap((trigger) => {
            return buildStageSources(parseInstruction(trigger, instruction.line), stageEnvironment(current!));
          });
          const replanned = replanForSources(sources, nextStageIndex);
          if (replanned) {return await replanned;}
        }
        if (onBuild.length > 0) {
          if (context.complete && onBuild.some((trigger) => instructionContextPaths(parseInstruction(trigger, instruction.line))?.length !== 0)) {
            await context.complete();
            // The key does not cover the files that were added now.
            cacheKey = undefined;
          }
          delete current.config.OnBuild;
          current.steps?.extend(onBuild.length);
          for (const trigger of onBuild) {
            const triggered = parseInstruction(trigger, instruction.line);
            await loadNamedInstruction(current, triggered);
            await applyBuildInstructionWithCache(
              images, containers, engineConfig, context, current, triggered, buildArgs, [...namedStages, ...completedStages],
              options, intermediateContainers,
            );
          }
        }
        continue;
      }
      if (!current) {throw new ImageEngineError(400, 'Dockerfile instruction appears before FROM at line ' + instruction.line);}
      if (namedStages.some((stage) => stage.name === current!.name)) {continue;}
      await loadNamedInstruction(current, instruction);
      await announce();
      await applyBuildInstructionWithCache(
        images, containers, engineConfig, context, current, instruction, buildArgs, [...namedStages, ...completedStages],
        options, intermediateContainers,
      );
    }
    running = undefined;
    if (current) {completedStages.push(current);}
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
      config: selected.config, tags: options.tags, ...(selected.author ? { author: selected.author } : {}), ...(options.signal ? { signal: options.signal } : {}),
      ...(cacheKey ? { annotations: { [BUILD_CACHE_ANNOTATION]: cacheKey } } : {}),
    });
    if (cacheKey) {await writeBuildCache(images.dataRoot, cacheKey, final.id, options.steps?.shown);}
    await reportUnusedArguments(options, instructionsUntil(instructions, options.target, globalArgs));
    await reportBuiltImage(options, final.id);
    buildSucceeded = true;
    return final;
  } catch (error) {
    throw running ? locateError(error, linesOf(running)) : error;
  } finally {
    // A client can only look at the container of a step that failed by itself, and not in BuildKit.
    const removeIntermediateContainers = options.buildkit === true || options.forceRemoveIntermediateContainers === true || options.signal?.aborted === true
      || (buildSucceeded && options.removeIntermediateContainers !== false);
    for (const intermediate of intermediateContainers) {
      if (removeIntermediateContainers || intermediate.sensitive) {
        await containers.remove(intermediate.containerId, true, true).catch(() => undefined);
      }
    }
    const privateMounts = privateRunCacheMounts.get(buildId) ?? new Set<string>();
    privateRunCacheMounts.delete(buildId);
    for (const path of privateMounts) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    for (const path of stageRoots) {await rm(path, { recursive: true, force: true }).catch(() => undefined);}
    await context.cleanup();
  }
}

/** Sends a line of the text that the classic builder prints. */
async function reportText(options: BuildImageOptions, stream: string): Promise<void> {
  if (!options.quiet && !options.steps) {await options.onProgress({ stream });}
}

function shortId(id: string): string {return id.replace(/^sha256:/, '').slice(0, 12);}

function stepText(instructions: readonly DockerInstruction[], index: number): string {
  const { name, value } = instructions[index]!;
  return 'Step ' + (index + 1) + '/' + instructions.length + ' : ' + name + ' ' + value + '\n';
}

/** The classic builder stops after the target stage. */
function instructionsUntil(instructions: readonly DockerInstruction[], target: string | undefined, globalArgs: DockerfileEnvironment):
  readonly DockerInstruction[] {
  const stages = instructions.flatMap((instruction, index) => instruction.name === 'FROM' ? [{ index, name: parseFrom(instruction, globalArgs).name ?? '' }] : []);
  const selected = stages.findIndex(({ name }, index) => matchesBuildStage({ name, index }, target));
  return instructions.slice(0, selected < 0 ? undefined : stages[selected + 1]?.index);
}

/** Counts the steps of a stage that BuildKit shows, without those of the base image. */
function countSteps(instructions: readonly DockerInstruction[], from: DockerInstruction): number {
  const start = instructions.indexOf(from) + 1;
  const next = instructions.findIndex((instruction, index) => index >= start && instruction.name === 'FROM');
  return instructions.slice(start, next < 0 ? undefined : next).filter((instruction) => instructionChangesRootfs(instruction.name)).length;
}

// A quiet build prints only the image ID, which clients pass on as the result of the command.
/** The classic builder has no list of warnings, but it knows this one. */
async function reportEmptyContinuations(options: BuildImageOptions, instructions: readonly DockerInstruction[]): Promise<void> {
  const found = instructions.filter(({ emptyContinuation }) => emptyContinuation).map(({ keyword, value }) => 'Empty continuation line found in: ' + keyword + ' ' + value);
  for (const warning of found.length ? [...found, 'Empty continuation lines will become errors in a future release.'] : []) {
    await reportText(options, '\x1b[91m[WARNING]: ' + warning + '\n\x1b[0m');
  }
}

/** The classic builder names the arguments of the client that no ARG declares. */
async function reportUnusedArguments(options: BuildImageOptions, instructions: readonly DockerInstruction[]): Promise<void> {
  const declared = new Set(instructions.flatMap((instruction) => instruction.name === 'ARG' ? parseArguments(instruction).map(({ name }) => name) : []));
  const unused = Object.keys(options.buildArgs).filter((name) => !declared.has(name) && !PROXY_ARGUMENT.test(name));
  if (unused.length) {await reportText(options, '[Warning] One or more build-args [' + unused.join(' ') + '] were not consumed\n');}
}

async function reportBuiltImage(options: BuildImageOptions, id: string): Promise<void> {
  if (options.steps) {return;}
  if (options.quiet) {await options.onProgress({ stream: id + '\n' });}
  else {
    await options.onProgress({ stream: 'Successfully built ' + shortId(id) + '\n' });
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
  // `docker system prune` sends its label filter here too, and build cache has no labels.
  if (filters.label?.length) {return false;}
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
  intermediateContainers: BuildIntermediateContainer[],
): Promise<ManagedPaths | undefined> {
  const environment = stageEnvironment(stage);
  const { value } = instruction;
  const expandOne = (word: string): string => expandWord(word, environment, { ...(instruction.escape ? { escape: instruction.escape } : {}) });
  switch (instruction.name) {
    case 'ARG': {
      const written = new Map<string, string | undefined>();
      stage.writtenArgs = written;
      for (const { name, fallback } of parseArguments(instruction)) {
        const argument = expandOne(name);
        // Each argument may use the ones before it. The classic builder reads the whole instruction first.
        const selected = buildArgument(options.buildArgs, argument)
          ?? (fallback === undefined ? buildArgs.get(argument)
            : expandWord(fallback, options.buildkit ? stageEnvironment(stage) : environment, { ...(instruction.escape ? { escape: instruction.escape } : {}) }));
        stage.declaredArgs.add(argument);
        written.set(argument, options.buildkit ? selected : fallback === undefined ? undefined : expandOne(fallback));
        if (selected === undefined) {
          if (!options.buildkit) {stage.buildArgs.delete(argument);}
          continue;
        }
        stage.buildArgs.set(argument, selected);
        if (options.buildkit) {stage.argsAfterEnvironment.add(argument);}
      }
      return undefined;
    }
    case 'RUN':
      return await runBuildCommand(images, containers, engineConfig, context, stage, instruction, completedStages, options, intermediateContainers);
    case 'COPY':
    case 'ADD': {
      await copyInstruction(images, engineConfig, context, stage, instruction, completedStages, options);
      return undefined;
    }
    case 'WORKDIR': {
      const user = options.buildkit && typeof stage.config.User === 'string' ? stage.config.User : '';
      const directory = resolveContainerPath(stage, expandOne(value));
      applyConfiguration(stage, instruction, options);
      await createWorkingDirectory(stage.rootfs, directory, user ? await workingDirectoryOwner(stage.rootfs, user) : undefined);
      return undefined;
    }
    default:
      applyConfiguration(stage, instruction, options);
      return undefined;
  }
}

type ConfiguredStage = Pick<BuildStage, 'config' | 'shell' | 'environment' | 'buildArgs' | 'argsAfterEnvironment' | 'commandIsSet' | 'author'>;

/** Applies an instruction that changes only the configuration of the image. */
function applyConfiguration(stage: ConfiguredStage, instruction: DockerInstruction, options: Pick<BuildImageOptions, 'buildkit' | 'labels'>): void {
  const environment = stageEnvironment(stage);
  const { value } = instruction;
  const expandOne = (word: string): string => expandWord(word, environment, { ...(instruction.escape ? { escape: instruction.escape } : {}) });
  switch (instruction.name) {
    case 'ENV': {
      const pairs = parseAssignments(instruction).map(([name, item]) => [expandOne(name), expandOne(item)] as const);
      for (const [name, item] of pairs) {
        stage.environment.set(name, item);
        stage.argsAfterEnvironment.delete(name);
      }
      writeEnvironment(stage);
      return;
    }
    case 'WORKDIR': {
      const path = expandOne(value);
      if (!path && !options.buildkit) {throw new DockerfileError('cannot normalize nothing');}
      // BuildKit records an absolute path the way it was written.
      stage.config.WorkingDir = options.buildkit && path.startsWith('/') ? path : resolveContainerPath(stage, path);
      return;
    }
    case 'USER':
      stage.config.User = expandOne(value);
      return;
    case 'LABEL': {
      const labels = objectValue(stage.config.Labels);
      for (const [key, item] of parseAssignments(instruction)) {labels[expandOne(key)] = expandOne(item);}
      stage.config.Labels = labels;
      return;
    }
    case 'EXPOSE': {
      const ports = objectValue(stage.config.ExposedPorts);
      for (const port of exposedPorts(instruction, environment)) {ports[port] = {};}
      stage.config.ExposedPorts = ports;
      return;
    }
    case 'VOLUME': {
      const volumes = objectValue(stage.config.Volumes);
      for (const path of volumePaths(instruction, environment)) {volumes[path] = {};}
      stage.config.Volumes = volumes;
      return;
    }
    case 'CMD':
      setCommand(stage.config, 'Cmd', parseCommand(value, stage.shell, options.buildkit === true));
      if (options.buildkit) {stage.config.ArgsEscaped = true;}
      stage.commandIsSet = true;
      return;
    case 'ENTRYPOINT':
      setCommand(stage.config, 'Entrypoint', parseCommand(value, stage.shell, options.buildkit === true));
      if (options.buildkit) {stage.config.ArgsEscaped = true;}
      // The command of the base image belongs to its own entrypoint.
      if (!stage.commandIsSet) {delete stage.config.Cmd;}
      return;
    case 'SHELL': {
      const shell = parseShell(instruction);
      stage.shell = shell;
      stage.config.Shell = shell;
      return;
    }
    case 'STOPSIGNAL':
      stage.config.StopSignal = stopSignal(expandOne(value));
      return;
    case 'MAINTAINER':
      stage.author = value;
      return;
    case 'ONBUILD': {
      const triggers = stringArray(stage.config, 'OnBuild');
      triggers.push(value);
      stage.config.OnBuild = triggers;
      return;
    }
    case 'HEALTHCHECK':
      stage.config.Healthcheck = parseHealthcheck(instruction);
      return;
    default:
      throw unknownInstruction(instruction);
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
  intermediateContainers: BuildIntermediateContainer[],
): Promise<void> {
  const environment = stageEnvironment(stage);
  let previousRoot: string | undefined;
  if (stage.steps && instructionChangesRootfs(instruction.name)) {
    const script = instruction.name === 'RUN' ? onlyHeredoc(splitFlags(instruction.value).rest, instruction.heredocs)?.content : undefined;
    stage.step = stage.steps.begin(displayInstruction(instruction.name, instruction.value, environment,
      { ...(instruction.escape ? { escape: instruction.escape } : {}), ...(script === undefined ? {} : { script }) }));
  }
  try {
    let layer: StepLayer | undefined;
    const native = options.nativeCache && stage.nativeNodes
      ? await nativeDockerfileOperation(context, stage, instruction, completedStages, options) : undefined;
    if (native) {
      const hit = options.noCache ? undefined : await options.nativeCache?.import?.(native);
      if (hit) {
        previousRoot = await copyBuildRoot(stage.layerDirectory!, stage.rootfs, options.signal);
        await restoreNativeStage(images, stage.rootfs, hit, options.signal);
        if (instructionChangesRootfs(instruction.name)) {
          layer = await captureRootDifference(images, previousRoot, stage.rootfs, stage.retainLayer!, options.signal);
        }
        native.result = hit;
        if (instruction.name === 'WORKDIR') {stage.config.WorkingDir = workingDirectory(stage, instruction);}
        stage.history.push(instruction.name + ' ' + instruction.value);
        delete stage.cacheRecordKey;
        stage.contentKey = hashBuildState({ layers: hit.map((blob) => blob.diffId) });
        stage.cacheKey = hashBuildState({ parent: stage.cacheKey ?? '', instruction: [instruction.name, instruction.value], content: stage.contentKey });
        await reportCachedStep(stage, options);
      } else {
        layer = await applyBuildInstructionWithCacheInternal(images, containers, engineConfig, context, stage, instruction, buildArgs,
          completedStages, options, intermediateContainers);
      }
      stage.nativeNodes = [native];
      if (options.nativeCache?.exportMode === 'max' && stage.retainLayer) {
        await saveNativeStage(images, native, stage.rootfs, stage.retainLayer, options.signal);
      }
    } else {
      layer = await applyBuildInstructionWithCacheInternal(images, containers, engineConfig, context, stage, instruction, buildArgs,
        completedStages, options, intermediateContainers);
      if (instructionChangesRootfs(instruction.name) && !(instruction.name === 'WORKDIR' && stage.config.WorkingDir === '/')) {delete stage.nativeNodes;}
    }
    if (stage.nativeEnvironment && instruction.name === 'ENV') {
      for (const [name, value] of stage.environment) {stage.nativeEnvironment.set(name, value);}
    } else if (stage.nativeEnvironment && instruction.name === 'ARG') {
      for (const { name } of parseArguments(instruction)) {
        const value = stage.buildArgs.get(name);
        if (value !== undefined) {stage.nativeEnvironment.set(name, value);}
      }
    }
    noteInstruction(stage, instruction, environment);
    if (!stage.layerSteps) {return;}
    const createdBy = describeInstruction(stage, instruction, environment, options.buildkit === true);
    if (createdBy === undefined) {return;}
    const step = { createdBy, ...(options.buildkit ? { comment: BUILDKIT_HISTORY_COMMENT } : {}), ...(stage.author ? { author: stage.author } : {}) };
    stage.layerSteps.push({ ...step, ...layer });
    if (native) {
      const base = stage.layerBase;
      const layers: NativeCacheBlob[] = (base?.manifest.layers ?? []).map((descriptor, index) => ({
        descriptor, diffId: base!.config.rootfs!.diff_ids[index]!,
      }));
      for (const step of stage.layerSteps) {
        if (step.descriptor && step.diffId) {layers.push({ descriptor: step.descriptor, diffId: step.diffId });}
      }
      native.inlineResult = layers;
    }
  } catch (error) {
    stage.step?.end({ error });
    throw error;
  } finally {
    stage.step?.end();
    delete stage.step;
    await discardRemoteFiles(stage);
    if (previousRoot) {
      await rm(previousRoot, { recursive: true, force: true });
      await removeOwnershipFile(previousRoot);
    }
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
    const path = workingDirectory(stage, instruction);
    if (path === '/' || stage.config.User) {return undefined;}
    operation = { inputs, file: { actions: [{ input: nodes.length ? 0 : -1, secondaryInput: -1, output: 0,
      mkdir: { path, mode: 0o755, makeParents: true, timestamp: -1 } }] } };
  } else if (instruction.name === 'RUN') {
    const parsed = parseRunOptions(instruction, stageEnvironment(stage));
    if (parsed.mounts.length || instruction.heredocs?.length || Object.keys(options.runHostConfig ?? {}).length) {return undefined;}
    const network = parsed.networkMode ?? options.networkMode ?? 'default';
    if (!['default', 'bridge', 'host', 'none'].includes(network)) {return undefined;}
    const env = [...(stage.nativeEnvironment ?? [])].map(([name, value]) => name + '=' + value);
    const cwd = typeof stage.config.WorkingDir === 'string' && stage.config.WorkingDir ? stage.config.WorkingDir : '/';
    const user = typeof stage.config.User === 'string' ? stage.config.User : '';
    operation = { inputs, platform: stage.platform, exec: {
      meta: { args: parseCommand(parsed.command, stage.shell, true), env, cwd, ...(user ? { user } : {}), removeMountStubsRecursive: true },
      mounts: [{ input: nodes.length ? 0 : -1, dest: '/' }],
      ...(network === 'host' ? { network: 1 } : network === 'none' ? { network: 2 } : {}),
    } };
  } else {return undefined;}
  const map = buildkitOperationCacheMap(operation);
  return map ? await buildkitOperationNode(map, 0, inputs) : undefined;
}

async function nativeDockerfileCopy(context: BuildContext, stage: BuildStage, instruction: DockerInstruction,
  completedStages: readonly BuildStage[]): Promise<NativeCacheNode | undefined> {
  const parsed = parseCopyArguments(instruction, stageEnvironment(stage));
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
    await resolveOwnership(stage.rootfs, parsed.owner, true);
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
      await applyImageLayerContents(layer, restored, { move: true });
    }
    const owners = await readOwnership(restored);
    await rm(root, { recursive: true, force: true });
    await rename(restored, root);
    await writeOwnership(root, owners);
  } finally {await rm(directory, { recursive: true, force: true});}
}

function captureRootDifference(images: ImageStore, lower: string, upper: string,
  retain: (digest: string) => void, signal?: AbortSignal): Promise<StepLayer> {
  return saveStepLayer(images, () => saveFilesystemDiff(images, lower, upper, [], signal), retain);
}

function saveStepLayer(images: ImageStore, save: () => Promise<Readonly<{ digest: string; size: number }>>,
  retain: (digest: string) => void): Promise<StepLayer> {
  return images.withBlobTransaction(async () => {
    const layer = await save();
    retain(layer.digest);
    return { descriptor: { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }, diffId: layer.digest };
  });
}

type RootfsState = Readonly<{ index: FilesystemIndex; owners: Ownership }>;

async function readRootfsState(rootfs: string, signal?: AbortSignal): Promise<RootfsState> {
  return { index: await indexFilesystem(rootfs, signal), owners: await readOwnership(rootfs) };
}

/** Stores what an instruction changed in the root filesystem as a layer. */
async function captureStepLayer(images: ImageStore, stage: BuildStage, before: RootfsState, managed: ManagedPaths | undefined,
  options: BuildImageOptions): Promise<StepLayer | undefined> {
  const { signal } = options;
  const after = await indexFilesystem(stage.rootfs, signal);
  const changes = filesystemChanges(before.index, after, managed?.paths);
  if (managed) {
    if (rootlessOwnership()) {await writeOwnership(stage.rootfs, carryOwnership(before.index, before.owners, after));}
    await managed.restoreTimes(changes);
  } else {addOwnershipChanges(changes, before.owners, await readOwnership(stage.rootfs), after);}
  // The classic builder adds no layer for a step that changed nothing. BuildKit adds an empty one.
  if (!options.buildkit && changes.changed.size === 0 && changes.removed.size === 0) {return undefined;}
  return saveStepLayer(images, () => saveFilesystemChanges(images, stage.rootfs, changes, signal), stage.retainLayer!);
}

async function copyBuildRoot(directory: string, rootfs: string, signal?: AbortSignal): Promise<string> {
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

async function reportCachedStep(stage: BuildStage, options: BuildImageOptions): Promise<void> {
  stage.step?.end({ cached: true });
  await reportText(options, ' ---> Using cache\n');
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
  intermediateContainers: BuildIntermediateContainer[],
): Promise<StepLayer | undefined> {
  const apply = (): Promise<ManagedPaths | undefined> => applyInstruction(images, containers, engineConfig, context, stage, instruction,
    buildArgs, completedStages, options, intermediateContainers);
  const line = instruction.name + ' ' + instruction.value;
  // For BuildKit, the instructions that only describe the image are not steps. It has nothing to keep for them.
  if (options.buildkit && !instructionChangesRootfs(instruction.name)) {
    await apply();
    stage.history.push(line);
    return undefined;
  }
  // An ARG gets its value also when the step is in the cache.
  const applied = instruction.name === 'ARG';
  if (applied) {await apply();}

  const key = await buildInstructionCacheKey(images, engineConfig, context, stage, instruction, completedStages, options);
  const parentRecordKey = stage.cacheRecordKey;
  if (options.noCache !== true) {
    if (options.remoteInstructionCache && !await readBuildInstructionCache(images.dataRoot, key)) {
      await options.remoteInstructionCache(key);
    }
    const cached = await withBuildCacheLock(images.dataRoot, () => loadCachedStep(images, key, stage));
    if (cached) {
      if (cached.apply) {await cached.apply();}
      const { metadata, layer } = cached;
      if (options.buildkit) {
        if (instruction.name === 'WORKDIR') {stage.config.WorkingDir = workingDirectory(stage, instruction);}
        stage.history.push(line);
      } else {
        stage.config = metadata.config;
        stage.shell = metadata.shell;
        stage.history = [...metadata.history];
        stage.environment = environmentFromConfig(stage.config);
      }
      stage.cacheKey = key;
      stage.cacheRecordKey = key;
      if (layer) {stage.contentKey = nextContentKey(stage, layer);}
      options.onInstructionCache?.(key);
      await reportCachedStep(stage, options);
      return layer;
    }
  }

  const before = instructionChangesRootfs(instruction.name) ? await readRootfsState(stage.rootfs, options.signal) : undefined;
  const managed = applied ? undefined : await apply();
  const layer = before ? await captureStepLayer(images, stage, before, managed, options) : undefined;
  const { contentKey } = stage;
  if (layer) {stage.contentKey = nextContentKey(stage, layer);}
  stage.history.push(line);
  stage.cacheKey = key;

  await withBuildCacheLock(images.dataRoot, async () => {
    const snapshot = await saveBuildCacheSnapshot(images, layer?.descriptor);
    await writeBuildInstructionCache(images.dataRoot, key, stage, snapshot, { parentKey: parentRecordKey, baseContentKey: contentKey,
      description: line });
    stage.cacheRecordKey = key;
    options.onInstructionCache?.(key);
  });
  return layer;
}

function nextContentKey(stage: BuildStage, layer: StepLayer): string {
  return hashBuildState({ content: stage.contentKey ?? '', layer: layer.diffId });
}

type CachedStep = Readonly<{ metadata: BuildInstructionCacheMetadata; layer?: StepLayer; apply?: () => Promise<void> }>;

/** Reads a cached step. A step that changed files returns its unpacked layer, which `apply` puts into the root filesystem. */
async function loadCachedStep(images: ImageStore, key: string, stage: BuildStage): Promise<CachedStep | undefined> {
  const metadata = await readBuildInstructionCache(images.dataRoot, key);
  if (!metadata || metadata.baseContentKey !== stage.contentKey) {return undefined;}
  if (metadata.snapshotDigest === EMPTY_LAYER_DIGEST) {
    await touchBuildInstructionCache(images.dataRoot, key, metadata);
    return { metadata };
  }
  const unpacked = await mkdtemp(join(stage.layerDirectory!, '.cached-'));
  const directory = join(unpacked, 'layer');
  try {
    const layer = await saveStepLayer(images, async () => {
      const stored = await images.putBlobStream(createReadStream(buildCacheSnapshotPath(images.dataRoot, metadata.snapshotDigest)));
      if (stored.digest !== 'sha256:' + metadata.snapshotDigest) {throw new Error('Damaged build cache snapshot');}
      return stored;
    }, stage.retainLayer!);
    await unpackImageLayer(images, layer.descriptor, directory);
    await touchBuildInstructionCache(images.dataRoot, key, metadata);
    return { metadata, layer, apply: async () => {
      await applyImageLayerContents(directory, stage.rootfs, { move: true });
      await rm(unpacked, { recursive: true, force: true });
    } };
  } catch {
    await rm(unpacked, { recursive: true, force: true });
    await rm(buildInstructionCacheRecordPath(images.dataRoot, key), { force: true });
    return undefined;
  }
}

/**
 * Names a step by everything that its result depends on. For BuildKit, that is the content of the files that it starts
 * from and what the step itself uses: another label or default command does not run the steps below it again. The
 * classic builder starts from the image before the step, so all of its configuration counts.
 */
async function buildInstructionCacheKey(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
): Promise<string> {
  const environment = stageEnvironment(stage);
  const { name, value, heredocs = [] } = instruction;
  const setArguments = [...stage.buildArgs].sort(([left], [right]) => compareText(left, right));
  const inputs = await stepInputs(images, engineConfig, context, stage, instruction, completedStages, options);
  // The name of a stage does not matter, only what is copied from it.
  const { from: _from, ...copy } = name === 'COPY' || name === 'ADD' ? parseCopyArguments(instruction, environment) : { from: undefined };
  if (!options.buildkit) {
    return hashBuildState({
      parent: stage.cacheKey ?? '',
      instruction: [name, 'sources' in copy ? copy : value, heredocs],
      buildArgs: name === 'RUN' || value.includes('$') ? setArguments : [],
      ...(name === 'RUN' ? { proxies: [...proxyEnvironment(options)] } : {}),
      config: stage.config,
      commandIsSet: stage.commandIsSet === true,
      inputs,
    });
  }
  let step: unknown;
  if (name === 'RUN') {
    step = { command: value, heredocs, shell: stage.shell, environment: [...environment],
      directory: resolveContainerPath(stage, ''), user: stage.config.User ?? '' };
  } else if (name === 'WORKDIR') {step = { directory: workingDirectory(stage, instruction), user: stage.config.User ?? '' };}
  else if ('sources' in copy) {
    step = { name, ...copy, destination: resolveContainerPath(stage, copy.destination) + (copy.destination.endsWith('/') ? '/' : ''),
      heredocs, ...(heredocs.some(({ expand }) => expand) ? { environment: [...environment] } : {}) };
  }
  return hashBuildState({ builder: builderName(options), content: stage.contentKey, platform: stage.platform, step, inputs });
}

/** Fingerprints what a step reads from outside of its own root filesystem. */
async function stepInputs(images: ImageStore, engineConfig: EngineConfig, context: BuildContext, stage: BuildStage, instruction: DockerInstruction,
  completedStages: readonly BuildStage[], options: BuildImageOptions): Promise<unknown> {
  const environment = stageEnvironment(stage);
  const findStage = (reference: string): BuildStage | undefined => completedStages.find((candidate) => matchesBuildStage(candidate, reference));
  const imageInput = async (reference: string): Promise<unknown> => {
    const image = await resolveCopySourceImage(images, reference, engineConfig, options);
    return { layers: image.config.rootfs?.diff_ids ?? image.id };
  };
  if (instruction.name === 'RUN') {
    const parsed = parseRunOptions(instruction, environment, stage.config.WorkingDir);
    const mounts: unknown[] = [];
    for (const { type, from, source = '.', id, target, sharing } of parsed.mounts) {
      let content: unknown;
      if (type === 'bind' || (type === 'cache' && from)) {
        const sourceStage = from ? findStage(from) : undefined;
        content = !from || from === 'context' ? { context: await fingerprintMountSource(context, source) }
          : from.toLowerCase() === 'scratch' ? 'scratch'
          : sourceStage ? { stage: await fingerprintStageSources(sourceStage, [source], { literal: true, signal: options.signal }) }
          : await imageInput(from);
      }
      mounts.push([type, target, content, type === 'cache' ? [id ?? target, sharing ?? 'shared'] : id]);
    }
    return { network: parsed.networkMode ?? options.networkMode ?? '', host: options.runHostConfig ?? {}, mounts };
  }
  if (instruction.name !== 'COPY' && instruction.name !== 'ADD') {return undefined;}
  const parsed = parseCopyArguments(instruction, environment);
  const excluded = parsed.excludes.length > 0 ? pathMatcher(parsed.excludes) : undefined;
  if (parsed.from) {
    const sourceStage = findStage(parsed.from);
    return sourceStage ? { stage: await fingerprintStageSources(sourceStage, parsed.sources,
      { excludes: parsed.excludes, parents: parsed.parents, signal: options.signal }) } : await imageInput(parsed.from);
  }
  await downloadRemoteSources(images, stage, instruction, parsed, options);
  const files: unknown[] = [];
  for (const [url, { path, name }] of stage.remoteFiles ?? []) {
    const info = await lstat(path);
    files.push([url, name, info.mode, info.mtimeMs, await digestFile(path, info.size)]);
  }
  const local = parsed.sources.filter((source) => !isHeredocSource(source) && !isRemoteSource(instruction, source));
  return { files, context: local.length ? await fingerprintContextSources(context, local, excluded, options.signal) : '' };
}

function instructionChangesRootfs(name: string): boolean {
  return name === 'RUN' || name === 'COPY' || name === 'ADD' || name === 'WORKDIR';
}

// The two builders give the same instruction different variables, users and history.
const builderName = (options: BuildImageOptions): string => options.buildkit ? 'buildkit' : 'classic';

function hashBuildState(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(['layered-build-v5', value])).digest('hex');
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

/** Mounts name one path. Unlike in COPY and ADD, it is never a pattern. */
async function fingerprintMountSource(context: BuildContext, source: string): Promise<string> {
  const hash = createHash('sha256');
  const path = await resolveRootfsPath(context.root, source);
  if (await lstatOrUndefined(path)) {await fingerprintContextCopyEntry(path, rootfsRelative(context.root, path), context.ignored, hash);}
  return hash.digest('hex');
}

async function fingerprintContextSources(context: BuildContext, sources: readonly string[],
  excluded: ((path: string) => boolean) | undefined, signal: AbortSignal | undefined): Promise<string> {
  const hash = createHash('sha256');
  for (const source of sources) {
    // The instruction itself reports a missing source.
    const found = await contextCopySources(context, source).catch((error: unknown) => {if (error instanceof MissingCopySource) {return [];} throw error;});
    for (const { path, contextPath, requestedPath } of found) {
      hash.update(JSON.stringify(['source', source, requestedPath]));
      await fingerprintTree(hash, path, { includes: contextFilter(context, contextPath, excluded), signal });
    }
  }
  return hash.digest('hex');
}

// Reading a large stage takes time, and builds often read the same one again.
const stageFingerprints = new Map<string, string>();
const MAX_STAGE_FINGERPRINTS = 1000;

/** Fingerprints what a step reads from another stage. A stage that was built again with the same files changes nothing. */
async function fingerprintStageSources(stage: BuildStage, sources: readonly string[],
  { excludes = [], literal = false, parents = false, signal }: Readonly<{ excludes?: readonly string[]; literal?: boolean; parents?: boolean;
    signal: AbortSignal | undefined }>): Promise<string> {
  const id = JSON.stringify([stage.contentKey, sources, excludes, literal, parents]);
  const known = stageFingerprints.get(id);
  if (known) {return known;}
  const hash = createHash('sha256');
  const recorded = rootlessOwnership() ? await readOwnership(stage.rootfs) : undefined;
  const excluded = excludes.length > 0 ? pathMatcher(excludes) : undefined;
  const found: string[] = [];
  for (const source of sources) {
    const path = literal ? await resolveRootfsPath(stage.rootfs, source) : '';
    const matches = !literal ? await expandImagePattern(stage.rootfs, source).catch((error: unknown) => {if (error instanceof MissingCopySource) {return [];} throw error;})
      : await lstatOrUndefined(path) ? [{ path, relativePath: '' }] : [];
    for (const match of matches) {
      const place = rootfsRelative(stage.rootfs, match.path);
      const ownerOf = (item: string, info: Stats): FileOwner => recorded ? recorded.get(posix.join(place, item)) ?? { uid: 0, gid: 0 } : info;
      hash.update(JSON.stringify(['source', source, match.relativePath]));
      for (let parent = posix.dirname(place); parents && parent !== '.'; parent = posix.dirname(parent)) {
        const info = await lstat(join(stage.rootfs, parent));
        const { uid, gid } = ownerOf(posix.relative(place, parent), info);
        hash.update(JSON.stringify([parent, info.mode, uid, gid]));
      }
      await fingerprintTree(hash, match.path, { includes: excluded && ((item) => !excluded(item)), owner: ownerOf, signal });
      found.push(place);
    }
  }
  hash.update(await describeExtendedAttributes(stage.rootfs, found, signal));
  const fingerprint = hash.digest('hex');
  if (stageFingerprints.size >= MAX_STAGE_FINGERPRINTS) {stageFingerprints.delete(stageFingerprints.keys().next().value!);}
  stageFingerprints.set(id, fingerprint);
  return fingerprint;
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
  if (options.buildkit) {return resolveBuildBaseImage(images, reference, options.platform, options, engineConfig);}
  try {
    const problem = imageNameProblem(reference);
    if (problem) {throw new DockerfileError(problem);}
    return await resolveBuildBaseImage(images, reference, options.platform, options, engineConfig);
  } catch (error) {
    if (!(error instanceof ImageEngineError)) {throw error;}
    throw new ImageEngineError(error.statusCode, 'invalid from flag value ' + reference + ': ' + error.message, { cause: error });
  }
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
  snapshot: Readonly<{ digest: string; size: number }>,
  origin: Readonly<{ parentKey: string | undefined; baseContentKey: string | undefined; description: string }>,
): Promise<void> {
  const previous = await readBuildInstructionCache(dataRoot, key);
  const now = new Date().toISOString();
  const metadata: BuildInstructionCacheMetadata = {
    version: 1,
    key,
    snapshotDigest: snapshot.digest,
    snapshotSize: snapshot.size,
    config: stage.config,
    platform: stage.platform,
    shell: stage.shell,
    history: stage.history,
    ...(origin.parentKey ? { parentKey: origin.parentKey } : {}),
    ...(origin.baseContentKey ? { baseContentKey: origin.baseContentKey } : {}),
    description: origin.description,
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

// An archive without entries. Steps that change only the configuration share it.
const EMPTY_LAYER = Buffer.alloc(1024);
const EMPTY_LAYER_DIGEST = createHash('sha256').update(EMPTY_LAYER).digest('hex');

function buildCacheSnapshotPath(dataRoot: string, digest: string): string {
  return join(dataRoot, 'build-cache-v2', 'snapshots', digest + '.tar');
}

/** Keeps the layer of a step for later builds, also after its image is removed. */
async function saveBuildCacheSnapshot(images: ImageStore, layer: OciDescriptor | undefined): Promise<Readonly<{ digest: string; size: number }>> {
  const digest = layer ? layer.digest.replace('sha256:', '') : EMPTY_LAYER_DIGEST;
  const target = buildCacheSnapshotPath(images.dataRoot, digest);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = target + '.tmp-' + randomUUID();
  try {
    if (!layer) {await writeFile(temporary, EMPTY_LAYER, { flag: 'wx', mode: 0o600 });}
    else {
      const blob = images.blobPath(layer.digest);
      // A link needs no space of its own. Some filesystems have none.
      await link(blob, temporary).catch(() => copyFile(blob, temporary));
    }
    await rename(temporary, target);
  } finally {await rm(temporary, { force: true });}
  return { digest, size: layer?.size ?? EMPTY_LAYER.length };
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
    && (value.baseContentKey === undefined || typeof value.baseContentKey === 'string')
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
  steps?: StageSteps,
): Promise<BuildStage> {
  await mkdir(rootfs, { recursive: true, mode: 0o755 });
  const baseStage = from.image.toLowerCase() === 'scratch' ? undefined : stages.find((stage) => matchesBuildStage(stage, from.image));
  let image: StoredImage | undefined;
  const platformValue = from.platform ?? options.platform;
  if (from.image.toLowerCase() !== 'scratch' && !baseStage) {
    const problem = imageNameProblem(from.image);
    if (problem) {throw new DockerfileError((options.buildkit ? 'failed to parse stage name ' + quoteGoString(from.image) + ': ' : '') + problem);}
    image = await loadBaseImage(images, from.image, platformValue, rootfs, options, engineConfig, steps);
  } else if (baseStage) {
    await copyTree(baseStage.rootfs, rootfs, true);
  } else {await reportText(options, ' ---> \n');}
  // An empty base has the default search path, so a program in it can start others by name.
  const emptyConfig = { Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'], ...(options.buildkit ? { WorkingDir: '/' } : {}) };
  const inherited = baseStage?.config ?? image?.config.config ?? emptyConfig;
  const config = JSON.parse(JSON.stringify(inherited)) as Record<string, unknown>;
  const platform = (from.platform ? parseRequestedPlatform(from.platform) : undefined)
    ?? image?.platform ?? baseStage?.platform ?? parseRequestedPlatform(options.platform);
  const inheritedArgs = options.buildkit ? baseStage : undefined;
  return {
    index,
    name: '',
    buildId,
    rootfs,
    ...((baseStage?.parentId ?? image?.id) ? { parentId: baseStage?.parentId ?? image!.id } : {}),
    config,
    platform,
    shell: stringArray(config, 'Shell').length ? stringArray(config, 'Shell') : ['/bin/sh', '-c'],
    environment: environmentFromConfig(config),
    buildArgs: new Map(inheritedArgs?.buildArgs ?? []),
    declaredArgs: new Set(inheritedArgs?.declaredArgs ?? []),
    argsAfterEnvironment: new Set(inheritedArgs?.argsAfterEnvironment ?? []),
    history: [],
    ...(baseStage?.cacheRecordKey ? { cacheRecordKey: baseStage.cacheRecordKey } : {}),
    ...(baseStage?.commandIsSet ? { commandIsSet: true } : {}),
    ...(baseStage?.author ? { author: baseStage.author } : {}),
    ...(steps ? { steps } : {}),
  };
}

/** Finds or downloads the image that a stage starts from, and unpacks it. */
async function loadBaseImage(images: ImageStore, reference: string, platform: string | undefined, rootfs: string,
  options: BuildImageOptions, engineConfig: EngineConfig, steps: StageSteps | undefined): Promise<StoredImage> {
  steps?.extend(1);
  const key = (platform ?? '') + ':' + displayReference(reference);
  const metadata = options.steps?.begin(metadataKey(reference, platform), '[internal] load metadata for ' + displayReference(reference));
  let step: BuildStep | undefined;
  let downloaded = false;
  const start = (digest: string): void => {
    if (step || !steps) {return;}
    metadata?.end();
    step = steps.begin('FROM ' + displayReference(reference, digest), 'image:' + key);
  };
  try {
    const image = await resolveBuildBaseImage(images, reference, platform, options, engineConfig, {
      onResolved: start,
      onProgress: (event) => {
        downloaded ||= event.status === 'Downloading';
        if (options.steps) {reportDownload(step, event);}
        else if (!options.quiet) {return options.onProgress(event);}
        return undefined;
      },
    }).catch(async (error: unknown) => {
      throw step || !options.buildkit ? error : metadataError(reference, error, await images.find(reference).then(() => true, () => false));
    });
    start(image.indexDigest ?? image.manifestDigest);
    await reportText(options, ' ---> ' + shortId(image.id) + '\n');
    await prepareContainerRootfs(images, image, rootfs);
    step?.end({ cached: !downloaded });
    return image;
  } catch (error) {
    (step ?? metadata)?.end({ error });
    throw error;
  }
}

/** With `otherPlatform`, the image is stored but not for the platform of the build. */
function metadataError(reference: string, error: unknown, otherPlatform: boolean): unknown {
  if (!(error instanceof ImageEngineError) || error instanceof DockerfileError) {return error;}
  const status = error.cause instanceof RegistryRequestError ? error.cause.registryStatus : undefined;
  const name = displayReference(reference);
  if (otherPlatform && (status === 401 || status === 403 || status === 404)) {
    return new ImageEngineError(404, reference + ': failed to resolve source metadata for ' + name + ': no match for platform in manifest: not found', { cause: error });
  }
  const reason = status === 401 || status === 403
    ? 'pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed'
    : status === 404 ? name + ': not found' : error.message;
  return new ImageEngineError(error.statusCode, reference + ': failed to resolve source metadata for ' + name + ': ' + reason, { cause: error });
}

/** Reads what the check of a Dockerfile wants to know about an image, without the layers of one that is not stored. */
export async function lintBaseImage(images: ImageStore, reference: string, platform: string, options: Readonly<{
  registryAuth: NonNullable<BuildImageOptions['registryAuth']>; insecureRegistries: readonly string[]; manifests: RegistryManifests;
  pull?: boolean; signal?: AbortSignal; steps?: BuildStepReporter }>): Promise<LintBaseImage> {
  return reportStep(options.steps, metadataKey(reference, platform), '[internal] load metadata for ' + displayReference(reference), async () => {
    let image: Pick<StoredImage, 'config' | 'platform'> | undefined;
    if (!options.pull) {
      try {image = await images.findForBuild(reference, platform);}
      catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
    }
    if (!image) {
      const auth = await options.registryAuth(reference);
      image = await fetchImageConfiguration(withDefaultImageTag(reference), { platform, ...(auth ? { auth } : {}),
        insecureRegistries: options.insecureRegistries, manifests: options.manifests, ...(options.signal ? { signal: options.signal } : {}) })
        .catch(async (failure: unknown) => {throw metadataError(reference, failure, await images.find(reference).then(() => true, () => false));});
    }
    const config = image.config.config ?? {};
    return { environment: environmentFromConfig(config), platform: image.platform, triggers: stringArray(config, 'OnBuild') };
  });
}

/** Names the step that looks up an image, which is shown only once. */
function metadataKey(reference: string, platform: string | undefined): string {
  const { os, architecture, variant } = parseRequestedPlatform(platform);
  return 'metadata:' + [os, architecture, variant].filter(Boolean).join('/') + ':' + displayReference(reference);
}

/** The full name of an image, as BuildKit writes it. */
export function displayReference(reference: string, digest?: string): string {
  const parsed = parseImageReference(reference);
  return parsed.registry + '/' + parsed.repository + (parsed.tag || !parsed.digest ? ':' + (parsed.tag ?? 'latest') : '')
    + (parsed.digest ?? digest ? '@' + (parsed.digest ?? digest) : '');
}

async function runBuildCommand(
  images: ImageStore,
  containers: ContainerEngine,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
  intermediateContainers: BuildIntermediateContainer[],
): Promise<ManagedPaths> {
  const environment = stageEnvironment(stage);
  const parsed = parseRunOptions(instruction, environment, stage.config.WorkingDir);
  const script = heredocScript(parsed.command, instruction.heredocs);
  const command = parseRunCommand(script?.path ?? runCommandWithHeredocs(parsed.command, instruction.heredocs), stage.shell);
  const buildNetworkMode = options.networkMode && options.networkMode !== 'default' ? options.networkMode : 'bridge';
  const networkMode = parsed.networkMode && parsed.networkMode !== 'default' ? parsed.networkMode : buildNetworkMode;
  const preparedMounts = await prepareRunMounts(images, engineConfig, context, stage, parsed.mounts, completedStages, options, instruction);
  let emulator: Awaited<ReturnType<typeof prepareBuildEmulator>>;
  let scriptDirectory: string | undefined;
  try {
    if (stage.platform.os !== 'linux') {throw new ImageEngineError(501, 'RUN requires a Linux platform');}
    emulator = await prepareBuildEmulator(stage.platform);
    const runtimeEnvironment = new Map(environment);
    for (const [key, item] of preparedMounts.environment) {runtimeEnvironment.set(key, item);}
    for (const [key, item] of proxyEnvironment(options)) {runtimeEnvironment.set(key, item);}
    if (script) {
      scriptDirectory = await mkdtemp(join(images.dataRoot, '.build-script-'));
      await writeFile(join(scriptDirectory, 'script'), script.content);
      await chmod(join(scriptDirectory, 'script'), 0o755);
    }
    const mounts = [...recordArray(options.runHostConfig?.Mounts), ...preparedMounts.mounts,
      ...(script ? [{ Type: 'bind', Source: join(scriptDirectory!, 'script'), Target: script.path, ReadOnly: true }] : []),
      ...(emulator ? [{ Type: 'bind', Source: emulator.source, Target: buildEmulatorTarget, ReadOnly: true }] : [])];
    const binds = Array.isArray(options.runHostConfig?.Binds) ? options.runHostConfig.Binds : [];
    const mountTargets = [...mounts.map((mount) => mount.Target), ...binds.map((bind) => typeof bind === 'string' ? bind.split(':')[1] : undefined)]
      .filter((target) => typeof target === 'string' && target.startsWith('/')) as string[];
    const managed = await setAsideManagedPaths(stage.rootfs, stage.rootfs + '.managed-' + randomUUID(), mountTargets);
    const image = buildCommandImage(stage, options.buildkit === true);
    const createBody = {
      Image: image.id,
      Entrypoint: emulator ? [buildEmulatorTarget, ...command.entrypoint] : command.entrypoint,
      Cmd: command.cmd,
      Env: [...runtimeEnvironment].map(([key, item]) => key + '=' + item),
      WorkingDir: resolveContainerPath(stage, ''),
      User: stage.config.User ?? '',
      Tty: false,
      OpenStdin: false,
      ...(options.buildkit ? { Hostname: 'buildkitsandbox' } : {}),
      HostConfig: { ...options.runHostConfig, NetworkMode: networkMode, LogConfig: COMMAND_LOG, ...(mounts.length > 0 ? { Mounts: mounts } : {}) },
    };
    const text = [...command.entrypoint, ...command.cmd].join(' ');
    const commandFailure = (code: number): BuildCommandError => new BuildCommandError(code, options.buildkit
      ? 'process ' + quoteGoString(text) + ' did not complete successfully: exit code: ' + code
      : "The command '" + text + "' returned a non-zero code: " + code);
    const explain = (error: unknown): never => {
      if (!options.buildkit || options.signal?.aborted || !(error instanceof ImageEngineError)) {throw error;}
      if (error instanceof RuntimeStartError) {
        stage.step?.log(error.runtimeMessage + '\n', 2);
        throw commandFailure(1);
      }
      throw new ImageEngineError(error.statusCode, 'process ' + quoteGoString(text) + ' did not complete successfully: ' + error.message, { cause: error });
    };
    const created = await containers.create(createBody, undefined, undefined,
      { rootfs: { path: stage.rootfs, image }, hidden: options.buildkit === true }).catch(explain);
    const intermediate: BuildIntermediateContainer = { containerId: created.Id, ...(preparedMounts.sensitive ? { sensitive: true } : {}) };
    intermediateContainers.push(intermediate);
    await reportText(options, ' ---> Running in ' + shortId(created.Id) + '\n');
    if (options.signal?.aborted) {throw abortError();}
    const cancel = (): void => {void containers.kill(created.Id).catch(() => undefined);};
    options.signal?.addEventListener('abort', cancel, { once: true });
    let started = false;
    try {
      if (options.signal?.aborted) {cancel(); throw abortError();}
      await containers.start(created.Id).catch(explain);
      started = true;
      const output = options.quiet ? undefined : reportCommandOutput(containers, created.Id, stage, options);
      // It can fail while the command still runs. The error is handled once the command has ended.
      output?.catch(cancel);
      const result = await containers.wait(created.Id);
      await output;
      if (result.StatusCode !== 0) {
        if (options.quiet) {await reportCommandOutput(containers, created.Id, stage, options);}
        throw commandFailure(result.StatusCode);
      }
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      await containers.kill(created.Id).catch(() => undefined);
      if (started) {await containers.wait(created.Id).catch(() => undefined);}
    }
    await containers.releaseRootfs(created.Id, stage.rootfs);
    if (options.buildkit !== true && options.removeIntermediateContainers === false && options.forceRemoveIntermediateContainers !== true) {
      await copyTree(stage.rootfs, (await containers.containers.get(created.Id)).rootfsPath, true);
    } else {
      await containers.remove(created.Id, true, true);
      intermediateContainers.splice(intermediateContainers.indexOf(intermediate), 1);
      await reportText(options, ' ---> Removed intermediate container ' + shortId(created.Id) + '\n');
    }
    await managed.restore();
    return managed;
  } finally {
    await emulator?.cleanup().catch(() => undefined);
    if (scriptDirectory) {await rm(scriptDirectory, { recursive: true, force: true });}
    await preparedMounts.cleanup();
  }
}

function recordArray(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Passes the output of a command on while it runs. */
async function reportCommandOutput(containers: ContainerEngine, id: string, stage: BuildStage, options: BuildImageOptions): Promise<void> {
  for await (const { stream, text } of commandOutput(containers, id, options.signal ?? new AbortController().signal)) {
    if (options.steps) {stage.step?.log(text, stream);}
    // The classic builder prints what a command writes to stderr in red.
    else {await options.onProgress({ stream: stream === 2 ? '\u001B[91m' + text + '\u001B[0m' : text });}
  }
}

/** Describes the state of a stage as an image, so that a container can run in it before an image exists. */
function buildCommandImage(stage: BuildStage, buildkit: boolean): StoredImage {
  const config = { ...stage.config };
  delete config.Healthcheck;
  delete config.OnBuild;
  // BuildKit keeps what a command writes to a path that VOLUME names. The classic builder mounts a volume there.
  if (buildkit) {delete config.Volumes;}
  const { layerBase, platform } = stage;
  return rootfsImage(platform, config, layerBase);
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
  const lockedCaches = new Set<string>();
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
        const id = mount.id!;
        const secret = await options.buildSession?.getSecret(id);
        if (!secret) {
          if (mount.required) {throw new DockerfileError('secret ' + id + ': not found');}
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
            if (canChangeOwners()) {await chown(source, mount.uid ?? 0, mount.gid ?? 0);}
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
        environment.push(['SSH_AUTH_SOCK', target]);
        const temporaryRoot = await mkdtemp(join(tmpdir(), 'dts-ssh-'));
        temporaryRoots.push(temporaryRoot);
        const socketPath = join(temporaryRoot, 'agent.sock');
        const closeAgent = await options.buildSession?.listenSshAgent(id, socketPath, {
          uid: mount.uid ?? 0,
          gid: mount.gid ?? 0,
          mode: mount.mode ?? 0o600,
        });
        if (!closeAgent) {
          if (mount.required) {throw new DockerfileError('unset ssh forward key ' + id);}
          continue;
        }
        sensitive = true;
        sshCleanups.push(closeAgent);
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
        // Two mounts of one instruction can share a cache that is locked for others.
        if (mount.sharing === 'locked' && !lockedCaches.has(cachePath)) {
          releaseLocks.push(await acquireRunCacheMountLock(cachePath, options.signal));
          lockedCaches.add(cachePath);
        }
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
                if (!mount.from && mount.source !== '/') {throw missingSource(mount.source!);}
                if (mount.from) {
                  const seed = await resolveRunMountRoot(images, engineConfig, context, completedStages, options, mount.from);
                  try {
                    const source = await resolveMountSource(seed.root, mount.source!);
                    if (!(await lstat(source)).isDirectory()) {throw new DockerfileError('cache mount source is not a directory: ' + mount.source);}
                    if (!seed.isContext) {await copyTree(source, staging);}
                    else if (!await copyFromContext(context, source, dirname(staging), staging, options.signal)) {throw missingSource(mount.source!);}
                  } finally {
                    if (seed.cleanup) {await rm(seed.cleanup, { recursive: true, force: true }).catch(() => undefined);}
                  }
                }
                await chmod(staging, mount.mode ?? 0o755);
                if (canChangeOwners()) {await chown(staging, mount.uid ?? 0, mount.gid ?? 0);}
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
      if (resolvedMountRoot.cleanup) {temporaryRoots.push(resolvedMountRoot.cleanup);}
      const source = await resolveMountSource(resolvedMountRoot.root, mount.source!);
      let bindSource = source;
      if (!mount.readOnly || (resolvedMountRoot.isContext && context.ignored.length > 0)) {
        const temporaryRoot = await mkdtemp(join(images.dataRoot, '.build-run-mount-'));
        temporaryRoots.push(temporaryRoot);
        bindSource = join(temporaryRoot, 'source');
        if (!resolvedMountRoot.isContext) {await copyTree(source, bindSource);}
        else if (!await copyFromContext(context, source, temporaryRoot, bindSource, options.signal)) {throw missingSource(mount.source!);}
      }
      hostMounts.push({ Type: 'bind', Source: bindSource, Target: mount.target, ReadOnly: mount.readOnly, BindOptions: { Propagation: 'rprivate' } });
    }
    return { mounts: hostMounts, environment, sensitive, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Finds what a RUN mount names in the context or in an image. Links do not lead out of it. */
async function resolveMountSource(root: string, source: string): Promise<string> {
  const path = await resolveRootfsPath(root, source);
  if (!await lstatOrUndefined(path)) {throw missingSource(source);}
  return path;
}

function missingSource(source: string): DockerfileError {
  return new DockerfileError('failed to compute cache key: "' + normalize('/' + source).replace(/(?<=.)\/$/, '') + '": not found');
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

const isRemoteSource = (instruction: Pick<DockerInstruction, 'name'>, source: string): boolean => instruction.name === 'ADD' && /^https?:\/\//i.test(source);

/** Downloads the files that an ADD names. They stay until the step ends. */
async function downloadRemoteSources(images: ImageStore, stage: BuildStage, instruction: DockerInstruction,
  { sources, checksum, destination }: Readonly<{ sources: readonly string[]; checksum?: string; destination: string }>, options: BuildImageOptions): Promise<void> {
  const files = new Map<string, RemoteFile>();
  stage.remoteFiles = files;
  for (const source of sources.filter((item) => isRemoteSource(instruction, item))) {
    const path = join(await mkdtemp(join(images.dataRoot, '.build-add-')), 'source');
    files.set(source, { path, name: '' });
    if (options.fetchRemoteSource) {
      const file = await options.fetchRemoteSource(source, checksum, path);
      files.set(source, { path: file, name: basename(file) });
      continue;
    }
    const url = new URL(source);
    const response = await fetch(url, options.signal ? { signal: options.signal } : {});
    if (!response.ok || !response.body) {throw new ImageEngineError(response.status || 502, 'ADD could not fetch ' + url.toString());}
    // The classic builder takes a URL that ends with a slash for a directory, and then asks the server for a name.
    const name = options.buildkit || !url.pathname.endsWith('/') ? urlFileName(url) : dispositionFileName(response.headers.get('content-disposition'));
    if (!name && !options.buildkit && destination.endsWith('/')) {throw new DockerfileError('ADD failed: cannot determine filename for source ' + source);}
    files.set(source, { path, name: name ?? UNNAMED_DOWNLOAD });
    await pipeline(Readable.from(response.body), createWriteStream(path, { flags: 'wx', mode: 0o600 }), options.signal ? { signal: options.signal } : {});
    if (checksum && !/^sha256:[a-f0-9]{64}$/.test(checksum)) {throw new DockerfileError('invalid checksum digest format');}
    if (checksum && 'sha256:' + await digestFile(path, (await stat(path)).size) !== checksum) {throw dockerfileError(instruction, 'ADD checksum mismatch');}
    const modified = Date.parse(response.headers.get('last-modified') ?? '');
    await utimes(path, new Date(), new Date(Number.isFinite(modified) ? modified : 0));
  }
}

async function discardRemoteFiles(stage: BuildStage): Promise<void> {
  const files = stage.remoteFiles;
  delete stage.remoteFiles;
  for (const { path } of files?.values() ?? []) {await rm(dirname(path), { recursive: true, force: true });}
}

async function copyInstruction(
  images: ImageStore,
  engineConfig: EngineConfig,
  context: BuildContext,
  stage: BuildStage,
  instruction: DockerInstruction,
  completedStages: readonly BuildStage[],
  options: BuildImageOptions,
): Promise<void> {
  const environment = stageEnvironment(stage);
  const parsed = parseCopyArguments(instruction, environment);
  const heredocs = instruction.heredocs ?? [];
  const owner = parsed.owner ? await resolveOwnership(stage.rootfs, parsed.owner, options.buildkit === true) : undefined;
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
    const heredocRoot = heredocs.length > 0 ? await mkdtemp(join(images.dataRoot, '.build-copy-heredoc-')) : undefined;
    if (heredocRoot) {temporaryRoots.push(heredocRoot);}
    const missing = (error: unknown): never => {
      if (!(error instanceof MissingCopySource)) {throw error;}
      if (options.buildkit) {throw missingSource(error.path);}
      throw new DockerfileError(instruction.name + ' failed: ' + (fromImageSource ? 'stat ' + error.path.replace(/^\/+/, '')
        : 'file not found in build context or excluded by .dockerignore: stat ' + error.path) + ': file does not exist');
    };
    // Files named by a pattern are optional, as in `COPY package.json yarn.lock* ./`.
    const acceptNoMatch = async (source: string): Promise<void> => {
      if (!hasWildcard(source)) {throw missing(new MissingCopySource(source));}
      if (!options.buildkit) {return;}
      const components = posix.join('/', source).split('/');
      const directory = components.slice(0, components.findIndex(hasWildcard)).join('/') || '/';
      if (!await lstatOrUndefined(await resolveRootfsPath(sourceRoot, directory))) {throw new DockerfileError('lstat ' + directory + ': no such file or directory');}
    };
    for (const source of parsed.sources) {
      if (heredocs.length > 0 && isHeredocSource(source)) {
        const { delimiter } = parseHeredocMarker(source)!;
        const heredoc = [...heredocs].reverse().find((item) => item.delimiter === delimiter);
        if (!heredoc || !heredocRoot) {throw dockerfileError(instruction, 'unterminated heredoc');}
        // The name of the document is the name of the file. It cannot lead anywhere else.
        const file = posix.join('/', delimiter);
        if (file === '/') {throw new DockerfileError('mkfile /: is a directory');}
        if (posix.dirname(file) !== '/') {throw new DockerfileError('open ' + file + ': no such file or directory');}
        const name = posix.basename(file);
        const sourcePathValue = join(heredocRoot, 'source-' + sourcePaths.length);
        const content = heredoc.expand ? expandWord(heredoc.content, environment, { keepQuotes: true }) : heredoc.content;
        await writeFile(sourcePathValue, content, { mode: 0o644 });
        await chmod(sourcePathValue, 0o644);
        sourcePaths.push({
          path: sourcePathValue,
          name,
          remote: false,
          sourceRelativePath: name,
          sourcePattern: name,
        });
        continue;
      }
      const remoteFile = stage.remoteFiles?.get(source);
      if (remoteFile) {
        const { path, name } = remoteFile;
        sourcePaths.push({ path, name, remote: true, sourceRelativePath: name, sourcePattern: name });
        continue;
      }
      if (fromImageSource) {
        const matches = await expandImagePattern(sourceRoot, source).catch(missing);
        if (matches.length === 0) {await acceptNoMatch(source);}
        sourcePaths.push(...matches.map(({ path, relativePath }) => ({
          path,
          name: basename(relativePath) || basename(path),
          remote: false,
          sourceRelativePath: relativePath,
          sourcePattern: source,
        })));
      } else {
        await options.authorizeBuildContext?.();
        if (!options.buildkit && normalize(source).split('/')[0] === '..') {
          throw new DockerfileError(instruction.name + ' failed: forbidden path outside the build context: ' + source + ' ()');
        }
        const matches = await contextCopySources(context, source).catch(missing);
        if (matches.length === 0) {await acceptNoMatch(source);}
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
    if (sourcePaths.length === 0 && !options.buildkit) {throw new DockerfileError(instruction.name + ' failed: no source files were specified');}
    const destinationValue = parsed.destination;
    const destination = resolveContainerPath(stage, destinationValue);
    // BuildKit merges a linked copy into the image, which it cannot do together with a new mode.
    const link = parsed.link && options.buildkit === true && parsed.mode === undefined;
    const resolveTarget = async (path: string): Promise<string> => link ? rootPath(stage.rootfs, path) : resolveRootfsPath(stage.rootfs, path);
    const destinationPath = await resolveTarget(destination);
    const destinationIsDirectory = parsed.parents || destinationValue.endsWith('/') || (await lstatOrUndefined(destinationPath))?.isDirectory() === true
      || (options.buildkit === true && sourcePaths.length > 1);
    if (sourcePaths.length > 1 && !destinationIsDirectory) {
      throw new DockerfileError('When using ' + instruction.name + ' with more than one source file, the destination must be a directory and end with a /');
    }
    const excluded = parsed.excludes.length > 0 ? pathMatcher(parsed.excludes) : undefined;
    for (const sourceEntry of sourcePaths) {
      const sourceInfo = await lstat(sourceEntry.path);
      if (instruction.name === 'ADD' && (parsed.unpack ?? !sourceEntry.remote) && sourceInfo.isFile() && await isArchive(sourceEntry.path)) {
        // The classic builder leaves the content of an archive to the owners that it names.
        const archiveOwner = options.buildkit ? owner : undefined;
        if (link) {await ensureLinkedDirectory(stage.rootfs, destination);}
        else {await createCopyDirectory({ root: stage.rootfs, path: destinationPath, owners }, { owner: archiveOwner });}
        const directory = rootfsRelative(stage.rootfs, destinationPath);
        await unpackArchive(sourceEntry.path, stage.rootfs, directory, archiveOwner);
        if (owners) {await applyArchiveOwnership(sourceEntry.path, owners, directory, archiveOwner);}
        continue;
      }
      let path = destinationPath;
      if (parsed.parents) {
        const preserved = preserveCopySourcePath(sourceEntry.sourcePattern ?? sourceEntry.name, sourceEntry.sourceRelativePath ?? sourceEntry.name);
        path = await resolveTarget(join(destination, preserved));
      } else if (!sourceInfo.isDirectory() && destinationIsDirectory) {path = join(destinationPath, sourceEntry.name);}
      await copyFiles({
        source: sourceEntry.path,
        sourceRoot,
        target: { root: stage.rootfs, path, owners },
        workDirectory: dirname(stage.rootfs),
        owner: owner ?? (fromImageSource ? undefined : { uid: 0, gid: 0 }),
        mode: parsed.mode,
        includes: sourceEntry.contextPath === undefined ? excluded && ((entry) => !excluded(entry))
          : contextFilter(context, sourceEntry.contextPath, excluded),
        received: !fromImageSource,
        classic: !options.buildkit,
        link,
        signal: options.signal,
      });
    }
    if (owners) {await writeOwnership(stage.rootfs, owners);}
  } finally {
    for (const temporaryRoot of temporaryRoots.reverse()) {await rm(temporaryRoot, { recursive: true, force: true });}
  }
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
      declareGlobalArguments(instruction, globalArgs, options.buildArgs);
      continue;
    }
    if (instruction.name === 'FROM') {
      if (!planned && stageIndex > 0 && options.target
        && (currentStageName === options.target.toLowerCase() || String(stageIndex - 1) === options.target)) {
        break;
      }
      hasFrom = true;
      const from = parseFrom(instruction, globalArgs);
      const priorStage = stages.has(from.image.toLowerCase()) || (/^\d+$/.test(from.image) && stageNumbers.has(Number(from.image)));
      if (!priorStage) {
        if (from.image.toLowerCase() === 'scratch') {baseImages.push('scratch');}
        else {
          const image = await findBuildCacheBaseImage(images, from, options, engineConfig);
          // The key says nothing about what the triggers of the base image add.
          if (!image || stringArray(objectValue(image.config.config), 'OnBuild').length > 0) {return undefined;}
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
    if (instruction.name === 'ONBUILD' && /^(?:ADD|COPY|RUN)\s/i.test(instruction.value)) {return undefined;}
    if (instruction.name === 'ADD' && (/https?:\/\//i.test(instruction.value) || instruction.value.includes('$'))) {
      return undefined;
    }
    if (instruction.name === 'RUN' && /(?:^|\s)--mount(?:=|\s)/.test(instruction.value)) {
      return undefined;
    }
    if (instruction.name === 'COPY' && /(?:^|\s)--from(?:=|\s)/.test(instruction.value)) {
      const parsed = parseCopyArguments(instruction);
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
    format: 'layered-build-v4',
    instructions: instructions.map(({ name, value, heredocs }) => [name, value, heredocs ?? []]),
    contextFingerprint,
    baseImages,
    copySourceImages,
    buildArgs: [...globalArgs].sort(([left], [right]) => left.localeCompare(right)),
    options: {
      buildArgs: options.buildkit ? Object.fromEntries(Object.entries(options.buildArgs).filter(([name]) => !PROXY_ARGUMENT.test(name))) : options.buildArgs,
      labels: options.labels,
      platform: options.platform ?? '',
      target: options.target ?? '',
      networkMode: options.networkMode ?? '',
      runHostConfig: options.runHostConfig ?? {},
      buildkit: options.buildkit === true,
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
  if (options.remoteCache || options.exportBuildCache || options.cacheFrom?.length || options.resolveSourceImage) {
    return resolveBuildBaseImage(images, from.image, platformValue, options, engineConfig);
  }
  // The step that needs the image downloads it, so that the client sees the progress.
  if (options.pull) {return undefined;}
  try {return await images.findForBuild(from.image, platformValue);}
  catch (error) {
    if (error instanceof ImageEngineError && error.statusCode === 404) {return undefined;}
    throw error;
  }
}

async function resolveBuildBaseImage(images: ImageStore, reference: string, platform: string | undefined,
  options: BuildImageOptions, engineConfig: EngineConfig,
  progress: Pick<PullImageOptions, 'onProgress' | 'onResolved'> = {}): Promise<StoredImage> {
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
    ...(options.manifests ? { manifests: options.manifests } : {}),
    ...(options.signal ? { signal: options.signal } : {}), ...progress,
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
      }).catch((failure: unknown) => {
        // The build only takes longer without the image.
        if (options.signal?.aborted) {throw failure;}
        console.error('Skipping the build cache of ' + reference + ':', failure instanceof Error ? failure.message : failure);
        return [];
      });
      if (!pulled[0]) {continue;}
      image = pulled[0];
    }
    if (image.manifest.annotations?.[BUILD_CACHE_ANNOTATION] === cacheKey) {return image;}
  }
  return undefined;
}

async function readBuildCache(dataRoot: string, key: string, images: ImageStore):
  Promise<Readonly<{ image: StoredImage; steps?: BuildCacheMetadata['steps'] }> | undefined> {
  const recordPath = join(dataRoot, 'build-cache-v1', key + '.json');
  try {
    const value = JSON.parse(await readFile(recordPath, 'utf8')) as unknown;
    if (!isBuildCacheMetadata(value, key)) {
      await rm(recordPath, { force: true });
      return undefined;
    }
    try {return { image: await images.find(value.imageId), ...(value.steps ? { steps: value.steps } : {}) };}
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

async function writeBuildCache(dataRoot: string, key: string, imageId: string, steps?: BuildCacheMetadata['steps']): Promise<void> {
  const cacheRoot = join(dataRoot, 'build-cache-v1');
  const recordPath = join(cacheRoot, key + '.json');
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const temporaryPath = recordPath + '.tmp-' + randomUUID();
  try {
    const metadata: BuildCacheMetadata = {
      version: 1,
      key,
      imageId,
      ...(steps?.length ? { steps } : {}),
    };
    await writeFile(temporaryPath, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, recordPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function isBuildCacheMetadata(value: unknown, key: string): value is BuildCacheMetadata {
  return isRecord(value) && value.version === 1 && value.key === key && typeof value.imageId === 'string'
    && (value.steps === undefined || (Array.isArray(value.steps)
      && value.steps.every((step) => isRecord(step) && typeof step.key === 'string' && typeof step.name === 'string')));
}

async function readBuildContext(images: ImageStore, source: BuildContextSource, dockerfile: string, signal?: AbortSignal,
  externalDockerfile = false, dockerignoreContent?: string): Promise<BuildContext> {
  const transfer = 'directory' in source ? undefined : await mkdtemp(join(images.dataRoot, '.build-context-'));
  const root = 'directory' in source ? source.directory : join(transfer!, 'context');
  const cleanup = async (): Promise<void> => {if (transfer) {await rm(transfer, { recursive: true, force: true });}};
  try {
    if (!('directory' in source)) {
      const archive = join(transfer!, 'context.tar');
      await pipeline(Readable.from(source), createWriteStream(archive, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
      await completeTarArchive(archive);
      await extractBuildContext(archive, root, signal);
      await rm(archive);
    }
    const dockerfileName = safeContextName(dockerfile);
    if (!externalDockerfile && !await lstatOrUndefined(await resolveRootfsPath(root, dockerfileName))) {
      throw new ImageEngineError(400, 'Build context is missing Dockerfile: ' + dockerfileName);
    }
    const ignored = parseIgnorePatterns(dockerignoreContent ?? await readContextFile(root, '.dockerignore').catch((error: unknown) => {
      if (isMissing(error)) {return '';}
      throw error;
    }));
    const fingerprint = await fingerprintBuildContext(root);
    return { root, ignored, fingerprint: dockerignoreContent === undefined ? fingerprint
      : createHash('sha256').update(fingerprint).update(dockerignoreContent).digest('hex'),
      cleanup, ...('directory' in source && source.complete ? { complete: source.complete } : {}) };
  } catch (error) {
    await cleanup();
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

export async function extractBuildContext(archive: string, root: string, signal?: AbortSignal): Promise<void> {
  await checkArchiveEntries(archive);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const tar = spawn('tar', ['--extract', '--file=' + archive, '--directory=' + root, '--no-same-owner', '--same-permissions', '--warning=no-unknown-keyword'],
    { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}) });
  const errors: Buffer[] = [];
  tar.stderr?.on('data', (chunk: Buffer) => errors.push(Buffer.from(chunk)));
  const code = await waitForChild(tar);
  if (code !== 0) {throw new ImageEngineError(400, Buffer.concat(errors).toString('utf8').trim() || 'Build context is not a valid tar archive');}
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

async function checkArchiveEntries(archive: string): Promise<void> {
  const child = spawn('tar', ['--list', '--quoting-style=escape', '--file=' + archive], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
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
  for (const line of Buffer.concat(output, size).toString('latin1').split('\n')) {
    const name = unescapeTarName(line);
    if (name.split('/').includes('..')) {throw new ImageEngineError(400, 'Build context contains an unsafe path: ' + name);}
  }
}

export type DockerfileLintOptions = Pick<BuildImageOptions, 'buildArgs' | 'platform' | 'target'> & Readonly<{
  /** The rules that the client wants to skip or to add. */
  check?: string;
  /** The names of stages and images that the client replaces with a build context. */
  replaced?: (name: string) => boolean;
  dockerignore: () => Promise<string>;
  baseImage: (reference: string, platform: string) => Promise<LintBaseImage | undefined>;
}>;
type DockerfileCheck = Readonly<{ warnings: readonly DockerfileWarning[]; error?: unknown }>;

/** Checks the stages that a build uses before it starts, as Docker does. */
export function checkDockerfile(source: string, options: DockerfileLintOptions): Promise<DockerfileCheck> {
  return checkInstructions(source, options, (instructions) => new Set(
    planBuildStages(instructions, options, new Map()) ?? instructions));
}

/** Checks a Dockerfile for a client that does not want to build it. Without a target, that is every stage. */
export async function dockerfileLint(source: string, filename: string, options: DockerfileLintOptions): Promise<Readonly<Record<string, Buffer>>> {
  const { warnings, error } = options.target ? await checkDockerfile(source, options) : await checkInstructions(source, options, () => undefined);
  return lintResult(source, filename, warnings, error);
}

async function checkInstructions(source: string, options: DockerfileLintOptions,
  usedInstructions: (instructions: readonly DockerInstruction[]) => ReadonlySet<DockerInstruction> | undefined): Promise<DockerfileCheck> {
  const warnings: DockerfileWarning[] = [];
  try {
    const instructions = readInstructions(source, { dockerfile: '', buildkit: true });
    checkFirstStage(instructions);
    await dockerfileWarnings(lintSource(source, instructions, options), {
      check: options.check, used: usedInstructions(instructions), baseImage: options.baseImage,
      platform: parseRequestedPlatform(options.platform), arguments: new Map(Object.entries(options.buildArgs)),
      defaults: predefinedArguments({ ...options, buildArgs: {} }, targetName(instructions, options.target)), ...(options.replaced ? { replaced: options.replaced } : {}),
      ignored: async () => {
        const patterns = parseIgnorePatterns(await options.dockerignore());
        // With exceptions it is not certain that nothing of a directory is left.
        return patterns.length && patterns.every(({ excluded }) => excluded) ? (path) => isIgnored(path, patterns) : undefined;
      },
    }, warnings);
    if (warnings.length && failsOnWarnings(source, options.check)) {throw warningsError(warnings);}
    return { warnings };
  } catch (error) {return { warnings, error };}
}

function lintSource(text: string, instructions: readonly DockerInstruction[], options: StageOptions): LintSource<DockerInstruction> {
  const expand = (word: string, environment: DockerfileEnvironment, isFile = false): string => expandWord(word, environment,
    { ...(instructions[0]?.escape ? { escape: instructions[0].escape } : {}), ...(isFile ? { keepQuotes: true } : {}) });
  return { text, instructions, expand, trace: traceVariables,
    stage: (instruction) => parseFrom(instruction),
    checkStages: () => {
      checkStages(instructions, options);
      checkTarget(instructions, options.target);
    },
    trigger: (value, { line, endLine }) => ({ ...parseInstruction(value, line), ...(endLine ? { endLine } : {}) }),
    imageSources: (instruction) => (instruction.name === 'COPY' ? [parseCopyArguments(instruction).from]
      : instruction.name === 'RUN' ? parseRunOptions(instruction).mounts.map(({ from }) => from) : [])
      .filter((from): from is string => !!from && !from.includes('$') && !/^\d+$/.test(from)),
    contextSources: (instruction, environment) => {
      const { from, sources } = parseCopyArguments(instruction, environment);
      return from ? [] : sources.filter((source) => !(instruction.heredocs?.length && isHeredocSource(source))
        && !/^(?:https?|git|ssh):\/\/|^git@/i.test(source));
    } };
}

/**
 * Expands everything in an instruction that can hold variables. Yields the variables that it sets, an ARG with its raw default,
 * so that a later argument of the same instruction can use an earlier one.
 */
function* traceVariables(instruction: DockerInstruction, expand: (word: string, isFile?: boolean) => string): Generator<readonly [string, string | undefined]> {
  switch (instruction.name) {
    case 'ENV': yield* parseAssignments(instruction).map(([name, value]) => [expand(name), expand(value)] as const); return;
    case 'ARG': for (const { name, fallback } of parseArguments(instruction)) {yield [name, fallback];} return;
    case 'LABEL': for (const pair of parseAssignments(instruction)) {pair.forEach((word) => expand(word));} return;
    case 'USER':
    case 'WORKDIR': expand(instruction.value); return;
    case 'STOPSIGNAL': stopSignal(expand(instruction.value)); return;
    case 'EXPOSE': exposedPortKeys(splitArguments(instruction.value).flatMap((word) => splitArguments(expand(word)))); return;
    case 'VOLUME': volumePaths(instruction, expand); return;
    case 'RUN': parseRunOptions(instruction, expand); return;
    case 'COPY':
    case 'ADD':
      parseCopyArguments(instruction, expand);
      for (const heredoc of instruction.heredocs ?? []) {if (heredoc.expand) {expand(heredoc.content, true);}}
      return;
    default:
  }
}

export function dockerfileTargets(source: string): Readonly<Record<string, Buffer>> {
  const instructions = parseDockerfile(source);
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const stages = instructions.filter((instruction) => instruction.name === 'FROM');
  if (!stages.length) {throw new DockerfileError(NO_STAGE);}
  const targets = stages.map((instruction, index) => {
    const stage = parseFrom(instruction);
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
      const environment = stage?.environment ?? globalValues;
      for (const { name, fallback } of parseArguments(instruction)) {
        const value = overrides[name] ?? (fallback === undefined ? environment.get(name) ?? globalValues.get(name) ?? ''
          : expandWord(fallback, environment));
        const comment = description(name, instruction.line);
        const arg: Argument = { name, value, line: instruction.line, dependencies: references(fallback ?? ''),
          ...(comment ? { description: comment } : {}) };
        environment.set(name, value);
        if (stage) {stage.args.push(arg);}
        else {globals.set(name, arg);}
      }
      continue;
    }
    if (instruction.name === 'FROM') {
      const parsed = parseFrom(instruction, globalValues);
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
      const environment = new Map(stage.environment);
      for (const [name, value] of parseAssignments(instruction)) {
        stage.environment.set(expandWord(name, environment), expandWord(value, environment));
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
      const run = parseRunOptions(instruction, stage.environment);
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

const DOCKERFILE_INSTRUCTIONS: ReadonlySet<string> = new Set(['ADD', 'ARG', 'CMD', 'COPY', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'FROM', 'HEALTHCHECK',
  'LABEL', 'MAINTAINER', 'ONBUILD', 'RUN', 'SHELL', 'STOPSIGNAL', 'USER', 'VOLUME', 'WORKDIR']);
const CHANGE_INSTRUCTIONS = new Set(['CMD', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'HEALTHCHECK', 'LABEL', 'ONBUILD', 'STOPSIGNAL', 'USER', 'VOLUME', 'WORKDIR']);
const JSON_INSTRUCTIONS: ReadonlySet<string> = new Set(['RUN', 'CMD', 'ENTRYPOINT', 'SHELL', 'VOLUME', 'COPY', 'ADD']);
const COPY_FLAGS: ReadonlySet<string> = new Set(['--from', '--chown', '--chmod', '--exclude', '--parents', '--link', '--unpack', '--checksum']);
/** The options of RUN --mount in which BuildKit replaces variables. */
const BUILDKIT_HISTORY_COMMENT = 'buildkit.dockerfile.v0';

function parseDockerfile(source: string): DockerInstruction[] {
  const logical: Array<{ text: string; line: number; endLine: number; heredocs?: readonly DockerfileHeredoc[];
    comments: readonly string[]; emptyContinuation?: number }> = [];
  let pending = '';
  let comments: string[] = [];
  let hasEmptyLine = false;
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
        throw new DockerfileSyntaxError("invalid escape token '" + value + "' does not match ` or \\");
      }
      escape = value;
    } else if (key !== 'syntax' && key !== 'check') {
      break;
    }
  }
  for (let index = firstInstructionLine; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) {
      const comment = line.trim().slice(1).trim();
      if (!pending && comment) {comments.push(comment);} else if (!pending) {comments = [];}
      continue;
    }
    // Docker skips empty lines inside an instruction and warns about them. The comments above stay with the next instruction.
    if (!line.trim()) {
      if (pending) {hasEmptyLine = true;}
      continue;
    }
    if (!pending) {startLine = index + 1;}
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed.endsWith(escape) && trimmed.at(-2) !== escape) {
      pending += trimmed.slice(0, -1);
    } else {
      const text = pending + line;
      const details = { comments, ...(hasEmptyLine ? { emptyContinuation: index + 1 } : {}) };
      comments = [];
      hasEmptyLine = false;
      const header = text.trim();
      const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(header);
      const name = match?.[1]?.toUpperCase() ?? '';
      const markers = match?.[2] ? heredocMarkers(name, match[2]) : [];
      if (markers.length > 0) {
        const heredocs: DockerfileHeredoc[] = [];
        let trigger = '';
        for (const marker of markers) {
          let content = '';
          let source = '\n';
          let terminated = false;
          while (index + 1 < lines.length) {
            const bodyLine = lines[++index]!;
            const normalizedLine = marker.stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine;
            if (normalizedLine === marker.delimiter) {
              terminated = true;
              break;
            }
            content += normalizedLine + '\n';
            source += bodyLine + '\n';
          }
          if (!terminated) {
            throw locateError(new DockerfileSyntaxError('unterminated heredoc'), { start: startLine, end: lines.length });
          }
          heredocs.push({ ...marker, content });
          trigger += source + marker.delimiter;
        }
        // The image keeps the text of an ONBUILD instruction, with its documents.
        logical.push(name === 'ONBUILD' ? { text: header + trigger, line: startLine, endLine: index + 1, ...details }
          : { text, line: startLine, endLine: index + 1, heredocs, ...details });
      } else {
        logical.push({ text, line: startLine, endLine: index + 1, ...details });
      }
      pending = '';
    }
  }
  if (pending) {logical.push({ text: pending, line: startLine, endLine: lines.length, comments });}
  const instructions: DockerInstruction[] = [];
  for (const line of logical) {
    const trimmed = line.text.trim();
    if (!trimmed) {continue;}
    const [, name = '', value = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed) ?? [];
    instructions.push({
      name: name.toUpperCase(),
      keyword: name,
      value,
      line: line.line,
      endLine: line.endLine,
      ...(line.comments.length ? { comments: line.comments } : {}),
      ...(line.emptyContinuation ? { emptyContinuation: line.emptyContinuation } : {}),
      ...(escape !== '\\' ? { escape } : {}),
      ...(line.heredocs ? { heredocs: line.heredocs } : {}),
    });
  }
  return instructions;
}

/** The here-documents that an instruction begins. ONBUILD can begin those of the instruction that it keeps. */
function heredocMarkers(instruction: string, value: string): readonly HeredocMarker[] {
  if (!value.includes('<<')) {return [];}
  if (instruction === 'ONBUILD') {
    const [, trigger = '', rest = ''] = /^(\S+)\s+([\s\S]*)$/.exec(value) ?? [];
    return trigger.toUpperCase() === 'ONBUILD' ? [] : heredocMarkers(trigger.toUpperCase(), rest);
  }
  if (!['RUN', 'COPY', 'ADD'].includes(instruction) || isJsonForm(splitFlags(value).rest)) {return [];}
  return findHeredocMarkers(value);
}

function isJsonForm(value: string): boolean {
  try {return parseJsonForm(value) !== undefined;}
  catch {return true;}
}

function isHeredocSource(value: string): boolean {
  return parseHeredocMarker(value) !== undefined;
}

/** Reads the instruction that ONBUILD keeps for later images. */
function parseInstruction(value: string, line: number): DockerInstruction {
  const [instruction, ...others] = parseDockerfile(value);
  if (!instruction || others.length > 0 || !/^[A-Z]+$/.test(instruction.name)) {throw new ImageEngineError(400, 'Invalid ONBUILD instruction at line ' + line);}
  const { name, keyword, heredocs, escape } = instruction;
  if (name === 'FROM' || name === 'MAINTAINER' || name === 'ONBUILD') {throw new ImageEngineError(400, 'ONBUILD does not support ' + name + ' at line ' + line);}
  return { name, keyword, value: instruction.value, line, ...(heredocs ? { heredocs } : {}), ...(escape ? { escape } : {}) };
}

function buildStageSources(instruction: DockerInstruction, environment?: DockerfileEnvironment): string[] {
  if (instruction.name === 'COPY' || instruction.name === 'ADD') {
    const source = parseCopyArguments(instruction, environment).from;
    return source ? [source] : [];
  }
  if (instruction.name === 'RUN') {
    return parseRunOptions(instruction, environment).mounts.flatMap((mount) => mount.from ? [mount.from] : []);
  }
  return [];
}

type StageOptions = Pick<BuildImageOptions, 'buildArgs' | 'platform' | 'target'>;

function planBuildStages(instructions: readonly DockerInstruction[], options: StageOptions,
  extraDependencies: ReadonlyMap<number, readonly string[]>): readonly DockerInstruction[] | undefined {
  const { target } = options;
  const globalArgs = predefinedArguments(options, targetName(instructions, target));
  const stages: Array<{ from: ParsedFrom; instruction: DockerInstruction; instructions: DockerInstruction[] }> = [];
  const names = new Map<string, number>();
  const circular = new ImageEngineError(400, 'Circular dependency detected in build stages');
  try {
    for (const instruction of instructions) {
      if (instruction.name === 'FROM') {
        const from = parseFrom(instruction, globalArgs);
        if (from.name && names.has(from.name)) {return undefined;}
        if (from.name) {names.set(from.name, stages.length);}
        stages.push({ from, instruction, instructions: [] });
      } else if (!stages.length && instruction.name === 'ARG') {
        declareGlobalArguments(instruction, globalArgs, options.buildArgs);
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
          dependencies.push(...buildStageSources(trigger).map((source) => ({ source })));
        }
      }
      for (const instruction of stage.instructions) {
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

function parseFrom(instruction: DockerInstruction, environment?: DockerfileEnvironment): ParsedFrom {
  const { flags, rest } = splitFlags(instruction.value);
  const expandOne = (word: string): string => environment ? expandWord(word, environment) : word;
  let platform: string | undefined;
  for (const flag of flags) {
    if (!flag.startsWith('--platform=')) {throw unknownFlag(instruction, flag, ['platform']);}
    platform = flag.slice('--platform='.length);
    if (environment) {platform = stagePlatform(platform, expandOne(platform), environment);}
  }
  const words = splitArguments(rest);
  if (words.length !== 1 && (words.length !== 3 || words[1]!.toLowerCase() !== 'as')) {
    throw dockerfileError(instruction, 'FROM requires either one or three arguments');
  }
  const image = expandOne(words[0]!);
  if (!image) {throw new DockerfileError('base name (' + words[0]! + ') should not be blank');}
  const name = words[2]?.toLowerCase();
  if (name !== undefined && !/^[a-z][a-z0-9-_.]*$/.test(name)) {
    throw dockerfileError(instruction, 'invalid name for build stage: ' + JSON.stringify(words[2]) + ', name can\'t start with a number or contain symbols');
  }
  return { image, ...(name ? { name } : {}), ...(platform ? { platform } : {}) };
}

function stagePlatform(text: string, value: string, environment: DockerfileEnvironment): string {
  const [, variable = ''] = /\$\{?(\w+)/.exec(text) ?? [];
  if (!value) {throw new DockerfileError(withSuggestion('empty platform value from expression ' + text, variable, environment.keys()));}
  try {parseOciPlatform(value);}
  catch (error) {throw new DockerfileError('failed to parse platform ' + text + ': ' + (error instanceof Error ? error.message : String(error)));}
  return value;
}

/** Only ARG can stand before the first FROM. */
function checkFirstStage(instructions: readonly DockerInstruction[]): void {
  const misplaced = instructions.find((instruction) => instruction.name !== 'ARG');
  if (misplaced?.name !== 'FROM') {throw locateError(new DockerfileError(NO_STAGE), linesOf(misplaced ?? instructions[0]!));}
}

/** Checks the names and platforms of all stages, as Docker does before it runs anything. */
function checkStages(instructions: readonly DockerInstruction[], options: StageOptions): void {
  const environment = predefinedArguments(options, targetName(instructions, options.target));
  let inStage = false;
  for (const instruction of instructions) {
    try {
      if (instruction.name === 'FROM') {
        inStage = true;
        parseFrom(instruction, environment);
      } else if (!inStage) {declareGlobalArguments(instruction, environment, options.buildArgs);}
    } catch (error) {throw locateError(error, linesOf(instruction));}
  }
  for (const instruction of instructions) {
    const { from } = instruction.name === 'COPY' ? parseCopyArguments(instruction) : {};
    if (from !== undefined && expandWord(from, new Map()) !== from) {
      throw new DockerfileError('variable expansion is not supported for --from, define a new stage with FROM using ARG from global scope as a workaround');
    }
  }
}

function checkTarget(instructions: readonly DockerInstruction[], target: string | undefined): void {
  const names = instructions.filter(({ name }) => name === 'FROM').map((instruction) => parseFrom(instruction).name ?? '');
  if (!target || names.includes(target.toLowerCase()) || (/^\d+$/.test(target) && Number(target) < names.length)) {return;}
  throw new DockerfileError(withSuggestion('target stage ' + JSON.stringify(target) + ' could not be found', target, names.filter(Boolean)));
}

function withDefaultImageTag(reference: string): string {
  if (reference.toLowerCase() === 'scratch') {return reference;}
  const parsed = parseImageReference(reference);
  return parsed.digest !== undefined || parsed.tag !== undefined ? reference : parsed.familiarName + ':latest';
}

function parseRunCommand(value: string, shell: readonly string[]): Readonly<{ entrypoint: readonly string[]; cmd: readonly string[] }> {
  const args = parseJsonForm(value);
  if (args) {return { entrypoint: [], cmd: args };}
  return { entrypoint: shell.slice(0, -1), cmd: [...shell.slice(-1), value] };
}

/** A here-document that is the whole command and names its interpreter runs as a program. */
function heredocScript(command: string, heredocs: readonly DockerfileHeredoc[] | undefined): Readonly<{ path: string; content: string }> | undefined {
  const heredoc = onlyHeredoc(command, heredocs);
  return heredoc?.content.startsWith('#!') ? { path: '/dev/pipes/' + heredoc.delimiter, content: heredoc.content } : undefined;
}

function onlyHeredoc(command: string, heredocs: readonly DockerfileHeredoc[] | undefined): DockerfileHeredoc | undefined {
  const heredoc = heredocs?.length === 1 ? heredocs[0] : undefined;
  return heredoc && command.trim() === heredoc.marker.trim() ? heredoc : undefined;
}

function runCommandWithHeredocs(command: string, heredocs: readonly DockerfileHeredoc[] | undefined): string {
  if (!heredocs || heredocs.length === 0) {return command.trim();}
  const only = onlyHeredoc(command, heredocs);
  if (only) {return only.content;}
  return [command.trim(), ...heredocs.map((heredoc) => {
    const content = heredoc.content && !heredoc.content.endsWith('\n') ? heredoc.content + '\n' : heredoc.content;
    return content + heredoc.delimiter;
  })].join('\n');
}

/** A relative mount target starts at the working directory of the stage. */
function replaceVariables(word: string, values: WordValues, escape?: string): string {
  return typeof values === 'function' ? values(word) : expandWord(word, values, { ...(escape ? { escape } : {}) });
}

function parseRunOptions(instruction: DockerInstruction, environment?: WordValues, directory?: unknown): ParsedRunOptions {
  const { flags, rest } = splitFlags(instruction.value);
  let networkMode: string | undefined;
  const mounts: RunMount[] = [];
  for (const flag of flags) {
    if (flag.startsWith('--network=')) {
      networkMode = flag.slice('--network='.length);
      if (!['default', 'none', 'host'].includes(networkMode)) {
        throw dockerfileError(instruction, 'invalid network mode: ' + JSON.stringify(networkMode));
      }
    } else if (flag.startsWith('--mount=')) {
      checkMountSyntax(flag.slice('--mount='.length), instruction);
      const mount = parseRunMount(flag.slice('--mount='.length), typeof directory === 'string' && directory ? directory : '/',
        environment ? (word) => replaceVariables(word, environment) : undefined);
      // A later mount hides an earlier one at the same place.
      const hidden = mount.target ? mounts.findIndex(({ target }) => target === mount.target) : -1;
      if (hidden >= 0) {mounts.splice(hidden, 1);}
      mounts.push(mount);
    } else {throw unknownFlag(instruction, flag, ['mount', 'network', 'security', 'device']);}
  }
  return { command: rest, ...(networkMode ? { networkMode } : {}), mounts };
}

/** Reports a mount that is not a line of comma-separated values as a mistake in the syntax of the Dockerfile. */
function checkMountSyntax(value: string, instruction: DockerInstruction): void {
  try {mountFields(value);}
  catch (error) {throw error instanceof DockerfileError ? dockerfileError(instruction, error.message) : error;}
}

function parseCommand(value: string, shell: readonly string[], buildkit: boolean): readonly string[] {
  const command = value.trim();
  return parseJsonForm(value) ?? [...shell, ...(command || buildkit ? [command] : [])];
}

function parseCopyArguments(instruction: DockerInstruction, environment?: WordValues): Readonly<{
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
  const { flags, rest } = splitFlags(instruction.value);
  const expandOne = (word: string): string => environment ? replaceVariables(word, environment, instruction.escape) : word;
  let from: string | undefined;
  let mode: CopyMode | undefined;
  let owner: string | undefined;
  let unpack: boolean | undefined;
  let checksum: string | undefined;
  let parents = false;
  let link = false;
  const excludes: string[] = [];
  for (const flag of flags) {
    const separator = flag.indexOf('=');
    const name = separator < 0 ? flag : flag.slice(0, separator);
    const value = separator < 0 ? undefined : flag.slice(separator + 1);
    if (value === undefined && !['--link', '--parents', '--unpack', '--keep-git-dir'].includes(name)) {
      if (COPY_FLAGS.has(name)) {throw dockerfileError(instruction, 'missing a value on flag: ' + name);}
      throw unknownFlag(instruction, flag, [...COPY_FLAGS].map((item) => item.slice(2)));
    }
    if (name !== '--exclude' && flags.some((other) => other !== flag && other.split('=', 1)[0] === name)) {
      throw dockerfileError(instruction, 'duplicate flag specified: ' + name);
    }
    const enabled = (): boolean => value === undefined || parseDockerfileBoolean(value, instruction, name);
    switch (name) {
      case '--from': from = value!; break;
      case '--chown': owner = expandOne(value!); break;
      case '--chmod': {
        const text = expandOne(value!);
        // Without an environment only the dependencies of the instruction matter.
        if (!environment && text.includes('$')) {break;}
        try {mode = parseCopyMode(text);}
        catch {throw new DockerfileError('invalid chmod parameter: ' + JSON.stringify(text) + '. it should be octal string and between 0 and 07777, or a symbolic mode');}
        break;
      }
      case '--exclude': excludes.push(expandOne(value!)); break;
      case '--parents': parents = enabled(); break;
      case '--link': link = enabled(); break;
      case '--unpack':
        if (instruction.name !== 'ADD') {throw unknownFlag(instruction, flag, []);}
        unpack = enabled();
        break;
      case '--checksum': {
        if (instruction.name !== 'ADD') {throw unknownFlag(instruction, flag, []);}
        const text = expandOne(value!);
        if (!environment && text.includes('$')) {break;}
        checksum = text;
        break;
      }
      default: throw unknownFlag(instruction, flag, [...COPY_FLAGS].map((item) => item.slice(2)));
    }
  }
  const operands: string[] = [];
  const words = parseJsonForm(rest) ?? splitArguments(rest);
  for (let index = 0; index < words.length; index += 1) {
    let word = words[index]!;
    if ((word === '<<' || word === '<<-') && words[index + 1]) {word += words[++index]!;}
    operands.push(instruction.heredocs?.length && isHeredocSource(word) ? word : expandOne(word));
  }
  if (instruction.heredocs?.length && isHeredocSource(operands.at(-1) ?? '')) {
    throw dockerfileError(instruction, instruction.name + ' cannot accept a heredoc as a destination');
  }
  if (operands.length < 2) {
    throw dockerfileError(instruction, instruction.name + ' requires at least two arguments, but only one was provided. Destination could not be determined');
  }
  if (environment && checksum && (operands.length !== 2 || !isRemoteSource(instruction, operands[0]!))) {
    throw new DockerfileError('checksum requires HTTP(S) or Git sources');
  }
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
  if (!value) {throw dockerfileError(instruction, 'missing a value on flag: ' + option);}
  if (value.toLowerCase() === 'true') {return true;}
  if (value.toLowerCase() === 'false') {return false;}
  throw dockerfileError(instruction, 'expecting boolean value for flag ' + option + ', not: ' + value);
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

function parseAssignments(instruction: DockerInstruction): Array<readonly [string, string]> {
  const pairs = parseNameValues(instruction.name, instruction.value, instruction.escape);
  if (!pairs.length) {throw dockerfileError(instruction, instruction.name + ' requires at least one argument');}
  if (pairs.some(([name]) => !name)) {throw dockerfileError(instruction, instruction.name + ' names can not be blank');}
  return pairs;
}

/** Reads the names and the raw default values of an ARG instruction. One instruction can declare several arguments. */
function parseArguments(instruction: DockerInstruction): ReadonlyArray<Readonly<{ name: string; fallback?: string }>> {
  const words = splitQuotedWords(instruction.value, instruction.escape);
  if (!words.length) {throw dockerfileError(instruction, 'ARG requires at least one argument');}
  return words.map((word) => {
    const separator = word.indexOf('=');
    const name = separator < 0 ? word : word.slice(0, separator);
    if (!name) {throw dockerfileError(instruction, 'ARG names can not be blank');}
    return { name, ...(separator < 0 ? {} : { fallback: word.slice(separator + 1) }) };
  });
}

/** Applies an ARG that stands before the first FROM. A value from the client wins over the default. */
function declareGlobalArguments(instruction: DockerInstruction, globalArgs: Map<string, string>, supplied: Readonly<Record<string, string>>): void {
  for (const { name, fallback } of parseArguments(instruction)) {
    const value = buildArgument(supplied, name)
      ?? (fallback === undefined ? undefined : expandWord(fallback, globalArgs, { ...(instruction.escape ? { escape: instruction.escape } : {}) }));
    if (value !== undefined) {globalArgs.set(name, value);}
  }
}

function stopSignal(value: string): string {
  try {normalizeSignal(value);}
  catch {throw new DockerfileError('invalid signal: ' + value);}
  return value;
}

function parseShell(instruction: DockerInstruction): readonly string[] {
  const shell = parseJsonForm(instruction.value);
  if (!shell) {throw dockerfileError(instruction, 'SHELL requires the arguments to be in JSON form');}
  if (!shell.length) {throw dockerfileError(instruction, 'SHELL requires at least one argument');}
  return shell;
}

function parseHealthcheck(instruction: DockerInstruction): Record<string, unknown> {
  try {return parseHealthcheckInstruction(instruction.value);}
  catch (error) {throw dockerfileError(instruction, error instanceof Error ? error.message : String(error));}
}

/** The ports of an EXPOSE instruction. Docker sorts the words before it expands them, which shows in the image history. */
function exposedPorts(instruction: DockerInstruction, environment: DockerfileEnvironment): readonly string[] {
  const specifications = splitArguments(instruction.value).sort(compareText).flatMap((word) => expandWords(word, environment));
  try {return exposedPortKeys(specifications);}
  catch (error) {throw new DockerfileError(error instanceof Error ? error.message : String(error));}
}

function volumePaths(instruction: DockerInstruction, environment: WordValues): readonly string[] {
  return (parseJsonForm(instruction.value) ?? splitArguments(instruction.value)).map((word) => {
    const path = replaceVariables(word, environment).trim();
    if (!path) {throw new DockerfileError('VOLUME specified can not be an empty string');}
    return path;
  });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Reads a Dockerfile and checks what can be checked without running a step. Docker does this for the whole file first,
 * so a mistake in the last line does not wait for the steps before it.
 */
function readInstructions(source: string, options: Pick<BuildImageOptions, 'buildkit' | 'dockerfile'>): readonly DockerInstruction[] {
  let instructions: readonly DockerInstruction[];
  let current: DockerInstruction | undefined;
  try {
    instructions = parseDockerfile(source);
    for (const instruction of instructions) {
      current = instruction;
      if (['ENV', 'LABEL'].includes(instruction.name)) {parseNameValues(instruction.name, instruction.value, instruction.escape);}
      else if (JSON_INSTRUCTIONS.has(instruction.name)) {parseJsonForm(splitFlags(instruction.value).rest);}
    }
  } catch (error) {
    if (current) {locateError(error, linesOf(current));}
    if (!(error instanceof DockerfileSyntaxError) || options.buildkit) {throw error;}
    throw new DockerfileError('failed to parse ' + options.dockerfile + ': ' + error.message);
  }
  if (!source) {throw new DockerfileError('the Dockerfile ' + (options.buildkit ? '' : '(' + options.dockerfile + ') ') + 'cannot be empty');}
  if (!instructions.length) {
    throw locateError(new DockerfileError((options.buildkit ? '' : 'failed to parse ' + options.dockerfile + ': ') + 'file with no instructions'), { start: 1, end: 1 });
  }
  for (const instruction of instructions) {checkInstruction(instruction);}
  return instructions;
}

function checkInstruction(instruction: DockerInstruction): void {
  const { name, value } = instruction;
  if (!DOCKERFILE_INSTRUCTIONS.has(name)) {throw unknownInstruction(instruction);}
  const { flags, rest } = splitFlags(value);
  if (flags.length && !['FROM', 'RUN', 'COPY', 'ADD', 'HEALTHCHECK', 'ONBUILD'].includes(name)) {throw unknownFlag(instruction, flags[0]!, []);}
  switch (name) {
    case 'ARG': parseArguments(instruction); return;
    case 'ENV':
    case 'LABEL': parseAssignments(instruction); return;
    case 'FROM': parseFrom(instruction); return;
    case 'COPY':
    case 'ADD': parseCopyArguments(instruction); return;
    case 'SHELL': parseShell(instruction); return;
    case 'HEALTHCHECK': parseHealthcheck(instruction); return;
    case 'EXPOSE':
    case 'VOLUME':
      if (!rest) {throw dockerfileError(instruction, name + ' requires at least one argument');}
      if (name === 'VOLUME' && parseJsonForm(rest)?.some((path) => !path.trim())) {
        throw dockerfileError(instruction, 'VOLUME specified can not be an empty string');
      }
      return;
    case 'WORKDIR':
    case 'USER':
    case 'STOPSIGNAL':
    case 'MAINTAINER':
      if (!rest) {throw dockerfileError(instruction, name + ' requires exactly one argument');}
      return;
    case 'ONBUILD': {
      const trigger = /^\S*/.exec(value)![0].toUpperCase();
      if (!trigger) {throw dockerfileError(instruction, 'ONBUILD requires at least one argument');}
      if (trigger === 'ONBUILD') {throw dockerfileError(instruction, "Chaining ONBUILD via `ONBUILD ONBUILD` isn't allowed");}
      if (trigger === 'MAINTAINER' || trigger === 'FROM') {throw dockerfileError(instruction, trigger + " isn't allowed as an ONBUILD trigger");}
      return;
    }
    default:
  }
}

/**
 * Applies the instructions of `docker commit --change` and `docker import --change`. They follow the rules of the classic
 * builder, and only those that set the configuration are allowed.
 */
export function applyImageChanges(config: Record<string, unknown>, changes: string): void {
  if (!changes) {return;}
  const instructions = parseDockerfile(changes);
  if (!instructions.length) {throw new DockerfileError('file with no instructions');}
  for (const { name } of instructions) {
    if (!CHANGE_INSTRUCTIONS.has(name)) {throw new DockerfileError(name + ' is not a valid change command');}
  }
  for (const instruction of instructions) {
    try {checkInstruction(instruction);}
    catch (error) {
      // The lines of a list of changes mean nothing to the user.
      throw new DockerfileError((error instanceof Error ? error.message : String(error)).replace(/^dockerfile parse error on line \d+: /, ''));
    }
  }
  const shell = stringArray(config, 'Shell');
  const stage: ConfiguredStage = { config, shell: shell.length ? shell : ['/bin/sh', '-c'], environment: environmentFromConfig(config),
    buildArgs: new Map(), argsAfterEnvironment: new Set() };
  for (const instruction of instructions) {applyConfiguration(stage, instruction, { labels: {} });}
}

/** The variables that an instruction of the stage sees. */
function stageEnvironment(stage: ConfiguredStage): Map<string, string> {
  const environment = new Map([...stage.buildArgs, ...stage.environment]);
  for (const name of stage.argsAfterEnvironment) {
    const value = stage.buildArgs.get(name);
    if (value !== undefined) {environment.set(name, value);}
  }
  return environment;
}

function workingDirectory(stage: BuildStage, instruction: DockerInstruction): string {
  return resolveContainerPath(stage, expandWord(instruction.value, stageEnvironment(stage),
    { ...(instruction.escape ? { escape: instruction.escape } : {}) }));
}

/** Records what a later instruction needs to know, also when the result of this one came from the build cache. */
function noteInstruction(stage: BuildStage, instruction: DockerInstruction, environment: DockerfileEnvironment): void {
  if (instruction.name === 'CMD') {stage.commandIsSet = true;}
  else if (instruction.name === 'MAINTAINER') {stage.author = instruction.value;}
  else if (instruction.name === 'ENV') {
    for (const [name] of parseAssignments(instruction)) {stage.argsAfterEnvironment.delete(expandWord(name, environment));}
  }
}

/**
 * The text that `docker history` shows for a step, in the words of the builder that the client asked for.
 * Returns undefined for a step that BuildKit leaves out of the history.
 */
function describeInstruction(stage: BuildStage, instruction: DockerInstruction, environment: DockerfileEnvironment,
  buildkit: boolean): string | undefined {
  const { name, value } = instruction;
  const expandOne = (word: string): string => expandWord(word, environment, { ...(instruction.escape ? { escape: instruction.escape } : {}) });
  const pairs = (items: ReadonlyArray<readonly [string, string]>): string => items.map(([key, item]) => key + '=' + item).join(' ');
  if (name === 'RUN') {
    const { rest } = splitFlags(value);
    const command = parseRunCommand(heredocScript(rest, instruction.heredocs)?.path ?? runCommandWithHeredocs(rest, instruction.heredocs), stage.shell);
    const text = [...command.entrypoint, ...command.cmd].join(' ');
    // BuildKit lists all arguments. The classic builder lists those that have a value and are not hidden by an ENV.
    const names = buildkit ? [...stage.declaredArgs]
      : [...stage.declaredArgs].filter((item) => stage.buildArgs.has(item) && !stage.environment.has(item)).sort(compareText);
    const args = names.length ? '|' + names.length + ' ' + names.map((item) => item + '=' + (environment.get(item) ?? '')).join(' ') + ' ' : '';
    return buildkit ? 'RUN ' + args + text + ' # buildkit' : args + text;
  }
  const text = ((): string | undefined => {
    switch (name) {
      case 'ARG':
        return 'ARG ' + [...stage.writtenArgs ?? []].map(([item, current]) => item + (current === undefined ? '' : '=' + current)).join(' ');
      case 'ENV':
      case 'LABEL': return name + ' ' + pairs(parseAssignments(instruction).map(([key, item]) => [expandOne(key), expandOne(item)] as const));
      case 'WORKDIR': return 'WORKDIR ' + String(stage.config.WorkingDir);
      case 'USER':
      case 'STOPSIGNAL': return name + ' ' + expandOne(value);
      case 'EXPOSE':
        return 'EXPOSE ' + (buildkit ? exposedPorts(instruction, environment)
          : splitArguments(value).sort(compareText).flatMap((word) => expandWords(word, environment))).join(' ');
      case 'VOLUME': return 'VOLUME [' + volumePaths(instruction, environment).join(' ') + ']';
      case 'SHELL': return 'SHELL [' + stage.shell.join(' ') + ']';
      case 'CMD':
      case 'ENTRYPOINT': {
        const command = stringArray(stage.config, name === 'CMD' ? 'Cmd' : 'Entrypoint');
        return name + ' [' + command.map((item) => JSON.stringify(item)).join(' ') + ']';
      }
      case 'HEALTHCHECK': return 'HEALTHCHECK ' + (buildkit ? '' : '&') + describeHealthcheck(stage.config.Healthcheck);
      case 'COPY':
      case 'ADD': return describeCopy(instruction, environment, buildkit);
      case 'ONBUILD': return buildkit ? undefined : 'ONBUILD ' + value;
      default: return name + ' ' + value;
    }
  })();
  if (text === undefined || buildkit) {return text;}
  const separator = ['WORKDIR', 'COPY', 'ADD'].includes(name) ? ' ' : '  ';
  return stage.shell.join(' ') + ' #(nop)' + separator + text + (name === 'COPY' || name === 'ADD' ? ' ' : '');
}

function describeCopy(instruction: DockerInstruction, environment: DockerfileEnvironment, buildkit: boolean): string {
  const parsed = parseCopyArguments(instruction, environment);
  const flag = (name: string): string | undefined => splitFlags(instruction.value).flags.find((item) => item.startsWith('--' + name + '='))
    ?.slice(name.length + 3);
  const mode = flag('chmod');
  const heredocs = instruction.heredocs ?? [];
  const files = parsed.sources.filter((source) => !heredocs.length || !isHeredocSource(source));
  return [instruction.name, ...(parsed.parents ? ['--parents'] : []), ...(parsed.owner ? ['--chown=' + parsed.owner] : []),
    ...(mode ? ['--chmod=' + expandWord(mode, environment)] : []), ...files, ...heredocs.map((heredoc) => '<<' + heredoc.delimiter),
    ...(buildkit ? [] : ['in']), parsed.destination].join(' ') + (buildkit ? ' # buildkit' : '');
}

function describeHealthcheck(value: unknown): string {
  const check = objectValue(value);
  const duration = (name: string): string => formatDuration(Number(check[name] ?? 0));
  return '{Test:[' + stringArray(check, 'Test').join(' ') + '] Interval:' + duration('Interval') + ' Timeout:' + duration('Timeout')
    + ' StartPeriod:' + duration('StartPeriod') + ' StartInterval:' + duration('StartInterval') + ' Retries:' + Number(check.Retries ?? 0) + '}';
}

/** Writes nanoseconds as Go does, for example 1m30s. */
function formatDuration(nanoseconds: number): string {
  if (nanoseconds === 0) {return '0s';}
  if (nanoseconds < 1e9) {
    const [size, unit] = nanoseconds < 1e3 ? [1, 'ns'] : nanoseconds < 1e6 ? [1e3, '\u00b5s'] : [1e6, 'ms'];
    return String(nanoseconds / Number(size)) + unit;
  }
  const seconds = nanoseconds / 1e9;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const rest = Number((seconds % 60).toFixed(9));
  return (hours ? hours + 'h' : '') + (hours || minutes ? minutes + 'm' : '') + rest + 's';
}

function setCommand(config: Record<string, unknown>, name: 'Cmd' | 'Entrypoint', command: readonly string[]): void {
  if (command.length) {config[name] = command;} else {delete config[name];}
}

function writeEnvironment(stage: ConfiguredStage): void {
  stage.config.Env = [...stage.environment].map(([key, value]) => key + '=' + value);
}

function resolveContainerPath(stage: Pick<BuildStage, 'config'>, value: string): string {
  const workdir = typeof stage.config.WorkingDir === 'string' ? stage.config.WorkingDir : '/';
  const fullPath = value.startsWith('/') ? value : workdir.replace(/\/$/, '') + '/' + value;
  const parts: string[] = [];
  for (const part of fullPath.split('/')) {
    if (!part || part === '.') {continue;}
    if (part === '..') {parts.pop();} else {parts.push(part);}
  }
  return '/' + parts.join('/');
}

function rootPath(root: string, containerPath: string): string {
  const destination = resolve(root, '.' + containerPath);
  if (destination !== root && !destination.startsWith(root + sep)) {throw new ImageEngineError(400, 'Dockerfile path escapes the image root: ' + containerPath);}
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

/** BuildKit gives the directories that WORKDIR creates to the user of the stage. The classic builder leaves them to root. */
async function createWorkingDirectory(rootfs: string, containerPath: string, owner?: Readonly<{ uid: number; gid: number }>): Promise<void> {
  if (!owner || (owner.uid === 0 && owner.gid === 0)) {return ensureDirectory(rootfs, containerPath);}
  const target = await resolveRootfsPath(rootfs, containerPath);
  const created: string[] = [];
  for (let current = target; current !== rootfs && !await lstatOrUndefined(current); current = dirname(current)) {created.push(current);}
  await ensureDirectory(rootfs, containerPath);
  if (created.length === 0) {return;}
  if (rootlessOwnership()) {
    const owners = await readOwnership(rootfs);
    for (const path of created) {setOwnership(owners, rootfsRelative(rootfs, path), owner, true);}
    await writeOwnership(rootfs, owners);
  } else {
    for (const path of created) {await chown(path, owner.uid, owner.gid);}
  }
}

async function workingDirectoryOwner(rootfs: string, value: string): Promise<Readonly<{ uid: number; gid: number }>> {
  const [user = '', group = ''] = value.split(':', 2);
  const find = async (file: string, name: string): Promise<readonly string[] | undefined> =>
    (await readRootfsFile(rootfs, '/etc/' + file) ?? '').split('\n').map((line) => line.split(':')).find(([entry]) => entry === name);
  const numeric = /^\d+$/;
  const account = numeric.test(user) ? undefined : await find('passwd', user);
  const uid = numeric.test(user) ? Number(user) : Number(account?.[2] ?? 0);
  const gid = numeric.test(group) ? Number(group) : group ? Number((await find('group', group))?.[2] ?? 0)
    : numeric.test(user) ? uid : Number(account?.[3] ?? 0);
  return { uid: Number.isSafeInteger(uid) ? uid : 0, gid: Number.isSafeInteger(gid) ? gid : 0 };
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
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {throw new ImageEngineError(400, 'lstat /' + normalized + ': not a directory');}
    if (!existing) {await mkdir(current, { mode: 0o755 });}
  }
}

/** A link matches a pattern of COPY, but its target does not exist. */
class MissingCopySource extends Error {
  constructor(readonly path: string) {super('COPY source does not exist: ' + path);}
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
    if (!info && !throughLink) {throw new MissingCopySource(requestedPath);}
    if (!info || (throughLink && requestedPath === contextPath)) {continue;}
    if (!info.isDirectory() && isIgnored(contextPath, context.ignored)) {continue;}
    sources.push({ path, contextPath, requestedPath });
  }
  return sources;
}

async function expandContextPattern(root: string, source: string, ignored: readonly BuildIgnorePattern[]): Promise<string[]> {
  // The context is the root directory of its files, so `..` cannot lead out of it.
  const pattern = normalize('/' + source).replace(/^\/+/, '').replace(/\/+$/, '');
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

/** Copies an entry of the context for a mount. Returns false when `.dockerignore` leaves nothing of it. */
async function copyFromContext(context: BuildContext, source: string, root: string, path: string, signal: AbortSignal | undefined): Promise<boolean> {
  const name = rootfsRelative(context.root, source);
  const info = await lstat(source);
  const ignored = name !== '' && isIgnored(name, context.ignored);
  if (ignored && !info.isDirectory()) {return false;}
  await copyFiles({ source, sourceRoot: context.root, target: { root, path }, workDirectory: root, owner: { uid: 0, gid: 0 }, received: true,
    includes: contextFilter(context, name), signal });
  if (!info.isDirectory()) {return true;}
  await chmod(path, name ? info.mode & 0o7777 : 0o755);
  return !ignored || (await readdir(path)).length > 0;
}

/** Says which entries below a directory of the context can be copied, or nothing if that is true of all of them. */
function contextFilter(context: BuildContext, directory: string, excluded?: (path: string) => boolean): ((path: string) => boolean) | undefined {
  if (context.ignored.length === 0 && !excluded) {return undefined;}
  return (path) => !excluded?.(path) && !isIgnored(directory ? directory + '/' + path : path, context.ignored);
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
  const sources: Array<Readonly<{ path: string; relativePath: string }>> = [];
  for (const match of matches.sort((left, right) => left.localeCompare(right))) {
    const relativePath = literal ? literal + '/' + match : match;
    const path = await resolveRootfsPath(root, relativePath);
    if (!await lstatOrUndefined(path)) {throw new MissingCopySource(relativePath);}
    sources.push({ path, relativePath });
  }
  return sources;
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

const invalidUser = (): DockerfileError => new DockerfileError('failed to load cache key: invalid user index -1');

async function resolveOwnership(rootfs: string, value: string, buildkit: boolean): Promise<Readonly<{ uid: number; gid: number }>> {
  const [userValue, groupValue] = value.split(':', 2);
  const accounts = async (name: string): Promise<string | undefined> => readFile(await resolveRootfsPath(rootfs, '/etc/' + name), 'utf8').catch(() => undefined);
  const [userFile, groupFile] = await Promise.all(['passwd', 'group'].map(accounts));
  const passwd = userFile ?? '';
  const groups = groupFile ?? '';
  const user = userValue && userValue !== 'root' && !/^\d+$/.test(userValue)
    ? passwd.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === userValue) : undefined;
  const group = groupValue && groupValue !== 'root' && !/^\d+$/.test(groupValue)
    ? groups.split('\n').map((line) => line.split(':')).find((parts) => parts[0] === groupValue) : undefined;
  const id = (name: string, account: readonly string[] | undefined, kind: 'user' | 'group'): number => {
    if (account) {return Number(account[2]);}
    if (name === 'root') {return 0;}
    if (/^\d+$/.test(name)) {return Number(name);}
    // BuildKit takes a name that the image does not have for root, but needs a file with the names.
    if (buildkit && (kind === 'user' ? userFile : groupFile) !== undefined) {return 0;}
    if (buildkit) {throw invalidUser();}
    const short = kind === 'user' ? 'uid' : 'gid';
    throw new DockerfileError("unable to convert uid/gid chown string to host mapping: can't find " + short + ' for ' + kind + ' ' + name
      + ': no such ' + kind + ': ' + name);
  };
  const uid = userValue || !buildkit ? id(userValue ?? '', user, 'user') : 0;
  const gid = groupValue ? id(groupValue, group, 'group') : user ? Number(user[3]) : uid;
  if (!Number.isSafeInteger(uid) || uid < 0 || uid > 0xfffffffe
    || !Number.isSafeInteger(gid) || gid < 0 || gid > 0xfffffffe) {
    throw buildkit ? invalidUser() : new DockerfileError('failed to copy files: lchown: invalid argument');
  }
  return { uid, gid };
}

/** Tells whether a file is a tar archive, compressed or not. Its name says nothing about that. */
async function isArchive(path: string): Promise<boolean> {
  const child = spawn('tar', ['--list', '--file=' + path], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = waitForChild(child);
  let hasEntries = false;
  child.stdout.once('data', () => {hasEntries = true; child.kill();});
  await closed;
  return hasEntries;
}

/** The patterns of a `.dockerignore` file in the form that BuildKit clients use to leave files out. */
export function dockerignorePatterns(value: string): readonly string[] {
  return parseIgnorePatterns(value).map(({ pattern, excluded }) => (excluded ? '' : '!') + pattern);
}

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
    pattern = posix.normalize(pattern).replace(/(?<=.)\/+$/, '').replace(/^\/(?=.)/, '');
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

/** Reads a file of a build context. Links lead to other files of the context, never to files of the host. */
async function readContextFile(root: string, name: string): Promise<string> {
  const path = await resolveRootfsPath(root, name);
  const info = await lstat(path);
  // Reading a directory says so itself. Reading a pipe would never end.
  if (!info.isFile() && !info.isDirectory()) {throw new ImageEngineError(400, 'failed to read ' + name + ': not a regular file');}
  return readFile(path, 'utf8');
}

function safeContextName(value: string): string {
  const name = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!name || name === '.') {return '';}
  if (name.startsWith('/') || name.split('/').some((part) => part === '..' || part === '')) {throw new ImageEngineError(400, 'Build context contains an unsafe path: ' + value);}
  return name;
}

function parseRequestedPlatform(value?: string): OciPlatform {
  return value ? normalizeOciPlatform(parseOciPlatform(value)) : { os: 'linux', architecture: nativeBuildArchitecture() };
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

function dockerfileError(instruction: DockerInstruction, message: string): ImageEngineError {
  return locateError(new DockerfileError('dockerfile parse error on line ' + instruction.line + ': ' + message), linesOf(instruction));
}

function linesOf(instruction: DockerInstruction): DockerfileLines {
  return { start: instruction.line, end: instruction.endLine ?? instruction.line };
}

function unknownFlag(instruction: DockerInstruction, flag: string, known: readonly string[]): ImageEngineError {
  const name = flag.split('=', 1)[0]!;
  return dockerfileError(instruction, withSuggestion('unknown flag: ' + name, name.slice(2), known));
}

function unknownInstruction(instruction: DockerInstruction): ImageEngineError {
  const { keyword } = instruction;
  const match = closestName(keyword.toUpperCase(), DOCKERFILE_INSTRUCTIONS);
  return dockerfileError(instruction, 'unknown instruction: ' + keyword
    + (match ? ' (did you mean ' + (keyword === keyword.toLowerCase() ? match.toLowerCase() : match) + '?)' : ''));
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

function abortError(): Error {return new DOMException('The operation was aborted', 'AbortError');}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {return typeof value === 'object' && value !== null && !Array.isArray(value);}
