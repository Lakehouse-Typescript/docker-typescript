import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type ServerHttp2Stream, type ServerHttp2Session } from 'node:http2';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { join, posix, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ContainerEngine } from '../containers/engine.js';
import { buildCacheUsage, buildImage, checkDockerfile, displayReference, dockerfileLint, dockerfileOutline, dockerfileTargets, dockerignorePatterns,
  extractBuildContext, lintBaseImage, matchingBuildCacheRecords, pruneBuildCache, usedContextPaths,
  type DockerfileLintOptions } from '../images/build.js';
import { UNNAMED_DOWNLOAD, urlFileName } from '../images/download-name.js';
import { validateCheckOption } from '../images/dockerfile-lint.js';
import { ImageEngineError } from '../images/errors.js';
import { createImageIndex, saveFilesystemImage, withImageConfiguration } from '../images/create.js';
import type { ImageStore } from '../images/store.js';
import type { EngineConfig } from './config.js';
import type { BuildSessionManager } from './build-session.js';
import { controlMethod, gatewayMethod, grpcFrame, grpcMessages, statusCodec } from './buildkit-codec.js';
import { errorDetails, sourceDetail, withErrorDetails, type RpcDetail } from './buildkit-errors.js';
import { BuildkitProgress } from './buildkit-progress.js';
import { dockerfileLinesOf, reportDownload, reportStep, type BuildStep } from '../images/build-steps.js';
import { httpSource, LlbError, solveLlbDefinition } from './buildkit-llb.js';
import { gitContextSource, gitSource } from './buildkit-git.js';
import { loadOciLayout } from './buildkit-oci-layout.js';
import { evaluateSource, imageBuildSource, sourceImageReference, verifyPolicyImageChecksum, SourcePolicyError, type SourceEvaluator, type SourcePolicies, type SourcePolicy } from './buildkit-source-policy.js';
import { resolveSourceMetadata, sourcePolicySession, type MetadataRequest } from './buildkit-policy-session.js';
import { attachBuildAttestations, newProvenance, provenanceOptions, provenanceStatement, ProvenanceError, recordImageMaterial, sbomStatement, type BuildAttestationRecord } from './buildkit-provenance.js';
import { sbomOptions, scanSbom } from './buildkit-sbom.js';
import { cacheEntries, exportNativeCache, exportRegistryCache, imageWithInlineCache, ignoreCacheExportError, importRegistryCache, nativeCacheImporter,
  registryInstructionImporter, type CacheEntry, type CacheOptions } from './buildkit-cache.js';
import type { NativeCacheNode } from './buildkit-native-cache.js';
import type { StoredImage } from '../images/types.js';
import { imageNameProblem, InvalidImageReferenceError, parseImageReference } from '../images/reference.js';
import { pullImage, type RegistryManifests } from '../images/pull.js';
import { pushImage, pushImageByDigest } from '../images/push.js';
import { prepareContainerRootfs, resolveImageRootfsSubpath } from '../containers/rootfs.js';
import { importPreparedBuildImage, prepareBuildImageExport } from './buildkit-image-export.js';
import { ownedTar, readOwnership, rootlessOwnership, setOwnership, type Ownership } from '../images/root-ownership.js';
import { withTarRootOwnership } from '../images/tar-ownership.js';
import { nativeBuildArchitecture, supportedBuildPlatforms } from '../containers/build-platform.js';
import { dockerfileFrontend, missingFrontendCapability, runFrontendContainer } from './buildkit-frontend.js';
import { buildkitFileStat, buildkitReadDir } from './buildkit-file-stat.js';
import { describeDockerfileSubrequests, unsupportedDockerfileCapability } from './buildkit-subrequests.js';

type SolveRequest = {
  ref?: string; session?: string; frontend?: string; definition?: Buffer;
  frontendAttrs?: Record<string, string>; exporters?: Array<{ type?: string; attrs?: Record<string, string> }>;
  exporterDeprecated?: string; exporterAttrsDeprecated?: Record<string, string>;
  sourcePolicy?: SourcePolicy; sourcePolicySession?: string;
  sourcePolicies?: SourcePolicy[];
  cache?: CacheOptions;
};
type BuildState = { listeners: Set<(value: object) => void>; history: object[]; done: boolean; progress: BuildkitProgress; timer?: NodeJS.Timeout };
type GatewayBuild = {
  request: SolveRequest;
  refs: Map<string, StoredImage>;
  controller: AbortController;
  forwarded?: boolean;
  finish: (response: object) => void;
  fail: (error: Error) => void;
  /** Settles when the client of the solve has its reply. */
  replied?: Promise<unknown>;
};
type GatewayWaiter = { resolve: (build: GatewayBuild) => void; reject: (error: Error) => void };
type GatewaySolve = { definition?: Buffer; frontend?: string; frontendOpt?: Record<string, string>; sourcePolicies?: SourcePolicy[]; cacheImports?: CacheEntry[] };
type FrontendResult = { image?: StoredImage; images?: Record<string, StoredImage>; metadata?: Record<string, Buffer> };
type GatewayReturn = { result?: { ref?: { id?: string }; refDeprecated?: string; refs?: { refs?: Record<string, { id?: string }> };
  refsDeprecated?: { refs?: Record<string, string> }; metadata?: Record<string, Buffer> };
  error?: { code?: number; message?: string; details?: Array<{ typeUrl?: string; value?: Buffer }> } };
type GatewayImageRequest = { ref?: string; resolveMode?: string; resolverType?: number;
  sessionID?: string; storeID?: string;
  platform?: { os?: string; architecture?: string; variant?: string }; sourcePolicies?: SourcePolicy[] };
type GatewayFileRequest = { ref?: string; filePath?: string; path?: string; dirPath?: string; includePattern?: string; mountIndex?: number;
  range?: { offset?: number; length?: number } };
type RegistryCredentials = (image: string) => ReturnType<BuildSessionManager['registryAuth']>;
type NamedContextLoader = () => Promise<{ root: string; image?: StoredImage }>;

async function checkOutputPaths(source: string, paths: Map<string, { platform: string; directory: boolean }>,
  platform: string, prefix = ''): Promise<void> {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    const previous = paths.get(relative);
    if (previous && (!previous.directory || !entry.isDirectory())) {
      throw new BuildkitRpcError(3, 'Cannot overwrite ' + relative + ' from ' + previous.platform + ' with ' + platform);
    }
    paths.set(relative, { platform, directory: entry.isDirectory() });
    if (entry.isDirectory()) {await checkOutputPaths(join(source, entry.name), paths, platform, relative);}
  }
}

async function copyOutputDirectory(source: string, destination: string, signal: AbortSignal): Promise<void> {
  const child = spawn('cp', ['-a', '--', source + '/.', destination], { stdio: ['ignore', 'ignore', 'pipe'], signal });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {stderr += chunk.toString();});
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Build output copy failed: ' + stderr)));
  });
}

async function outputSubjects(root: string, signal: AbortSignal, prefix = ''): Promise<Array<{ name: string; digest: Record<string, string> }>> {
  const subjects: Array<{ name: string; digest: Record<string, string> }> = [];
  for (const entry of (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    signal.throwIfAborted();
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {subjects.push(...await outputSubjects(root, signal, name));}
    else if (entry.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(root, name), { signal })) {hash.update(chunk as Buffer);}
      subjects.push({ name, digest: { sha256: hash.digest('hex') } });
    }
  }
  return subjects;
}

function hasImageExportOptions(attrs: Readonly<Record<string, string>> | undefined): boolean {
  return Object.keys(attrs ?? {}).some((key) => ['compression', 'compression-level', 'force-compression', 'oci-mediatypes',
    'rewrite-timestamp', 'source-date-epoch'].includes(key) || key.startsWith('annotation'));
}

const DEFINITION_STEP = 'definition';
const MAX_DETAILS_HEADER = 48 * 1024;
/** What a frontend may use in the definitions that it sends. */
const LLB_CAPABILITIES = ['constraints', 'platform', 'meta.description', 'meta.ignorecache', 'meta.exportcache', 'mergeop', 'diffop',
  'source.policy', 'source.policy.session', 'source.image', 'source.image.resolvemode', 'source.image.layerlimit', 'source.image.checksum',
  'source.ocilayout', 'source.imageblob', 'source.local', 'source.local.unique', 'source.local.sessionid', 'source.local.followpaths',
  'source.local.includepatterns', 'source.local.excludepatterns', 'source.local.sharedkeyhint', 'source.local.differ',
  'source.git', 'source.git.fullurl', 'source.git.keepgitdir', 'source.git.httpauth', 'source.git.knownsshhosts',
  'source.git.mountsshsock', 'source.git.checksum', 'source.git.skipsubmodules', 'source.git.mtime', 'source.git.fetchbycommit',
  'source.git.bundle', 'source.git.checkoutbundle', 'source.git.signatureverify',
  'source.http', 'source.http.perm', 'source.http.checksum', 'source.http.auth', 'source.http.header',
  'exec.meta.base', 'exec.meta.cgroup.parent', 'exec.meta.network', 'exec.meta.proxyenv', 'exec.meta.setsdefaultpath', 'exec.meta.ulimit',
  'exec.meta.removemountstubs.recursive', 'exec.mount.bind', 'exec.mount.bind.readwrite-nooutput', 'exec.mount.cache', 'exec.mount.cache.sharing',
  'exec.mount.selector', 'exec.mount.tmpfs', 'exec.mount.tmpfs.size', 'exec.mount.secret', 'exec.mount.ssh', 'exec.secretenv', 'exec.validexitcode',
  'file.base', 'file.rm.wildcard', 'file.rm.nofollowsymlink', 'file.copy.includeexcludepatterns', 'file.copy.requiredpaths',
  'file.copy.alwaysreplaceexistingdestpaths', 'file.copy.modestring', 'file.symlink.create',
  'exporter.multiple', 'exporter.image.attestations', 'exporter.image.annotations', 'exporter.sourcedateepoch'];

class BuildkitRpcError extends Error {
  constructor(readonly status: number, message: string) {super(message);}
}

export class BuildkitControl {
  private readonly server = createServer();
  private readonly builds = new Map<string, BuildState>();
  private readonly gateways = new Map<string, GatewayBuild>();
  private readonly gatewayWaiters = new Map<string, Set<GatewayWaiter>>();
  private readonly connections = new Set<ServerHttp2Session>();
  private readonly attestations = new WeakMap<StoredImage, BuildAttestationRecord[]>();
  private readonly instructionCaches = new WeakMap<StoredImage, readonly string[]>();
  private readonly nativeCaches = new WeakMap<StoredImage, readonly NativeCacheNode[]>();
  private readonly sourceEpochs = new WeakMap<StoredImage, string>();

  constructor(
    private readonly images: ImageStore,
    private readonly containers: ContainerEngine,
    private readonly config: EngineConfig,
    private readonly sessions: BuildSessionManager,
  ) {
    this.server.on('stream', (stream, headers) => {
      this.dispatch(stream as ServerHttp2Stream, String(headers[':path'] ?? ''), String(headers['buildkit-controlapi-buildid'] ?? ''));
    });
    this.server.on('session', (session) => {
      this.connections.add(session);
      session.once('close', () => this.connections.delete(session));
    });
    this.server.on('sessionError', () => undefined);
  }

  private dispatch(stream: ServerHttp2Stream, path: string, buildId: string): void {
    stream.on('error', () => undefined);
    void this.handle(stream, path, buildId).catch((error: unknown) => {
      finishGrpc(stream, grpcStatus(error), error instanceof Error ? error.message : String(error), errorDetails(error));
    });
  }

  acceptUpgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    if (request.method !== 'POST' || request.headers.upgrade?.toLowerCase() !== 'h2c') {
      throw new ImageEngineError(400, 'BuildKit requires POST with Upgrade: h2c');
    }
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n');
    if (head.length) {socket.unshift(head);}
    this.server.emit('connection', socket);
    socket.resume();
  }

  close(): void {
    for (const gateway of this.gateways.values()) {gateway.fail(new Error('BuildKit is closing'));}
    this.gateways.clear();
    for (const waiters of this.gatewayWaiters.values()) {
      for (const waiter of waiters) {waiter.reject(new Error('BuildKit is closing'));}
    }
    this.gatewayWaiters.clear();
    for (const connection of this.connections) {connection.destroy();}
    this.connections.clear();
    for (const state of this.builds.values()) {
      if (state.timer) {clearTimeout(state.timer);}
      state.done = true;
    }
    this.builds.clear();
    this.server.close();
  }

  private async handle(stream: ServerHttp2Stream, path: string, buildId: string): Promise<void> {
    const isGateway = path.startsWith('/moby.buildkit.v1.frontend.LLBBridge/');
    const name = path.slice(path.lastIndexOf('/') + 1);
    const method = isGateway ? gatewayMethod(name) : path.startsWith('/moby.buildkit.v1.Control/') ? controlMethod(name) : undefined;
    if (!method) {finishGrpc(stream, 12, 'BuildKit method is not supported'); return;}
    let request: unknown;
    let count = 0;
    for await (const message of grpcMessages(stream)) {
      if (++count > 1) {throw new Error('Expected one BuildKit request');}
      request = method.requestDeserialize(message);
    }
    if (count !== 1) {throw new Error('Missing BuildKit request');}
    stream.respond({ ':status': 200, 'content-type': 'application/grpc',
      ...(name === 'Status' ? { 'buildkit-current-timestamp': new Date().toISOString() } : {}) }, { waitForTrailers: true });
    if (isGateway) {
      writeGrpc(stream, method.responseSerialize(await this.gateway(name, request, buildId, stream)));
    } else if (name === 'Info') {
      writeGrpc(stream, method.responseSerialize({ buildkitVersion: this.version() }));
    } else if (name === 'ListWorkers') {
      writeGrpc(stream, method.responseSerialize({ record: [{ id: 'docker-typescript',
        labels: { 'org.mobyproject.buildkit.worker.snapshotter': 'vfs' },
        platforms: await supportedBuildPlatforms(), buildkitVersion: this.version() }] }));
    } else if (name === 'Status') {
      const ref = (request as { ref?: string }).ref ?? '';
      const state = this.state(ref);
      for (const value of state.history) {writeGrpc(stream, method.responseSerialize(value));}
      if (!state.done) {
        await new Promise<void>((resolve) => {
          const listener = (value: object): void => {
            if (Object.keys(value).length === 0) {state.listeners.delete(listener); resolve();}
            else if (!stream.destroyed) {writeGrpc(stream, method.responseSerialize(value));}
          };
          state.listeners.add(listener);
          stream.once('close', () => {state.listeners.delete(listener); resolve();});
        });
      }
    } else if (name === 'DiskUsage') {
      const matching = await matchingBuildCacheRecords(this.images.dataRoot, { filters: cacheFilters((request as CacheRequest).filter) });
      const usage = await buildCacheUsage(this.images.dataRoot);
      writeGrpc(stream, method.responseSerialize({ record: usage.Items.filter((item) => matching.has(String(item.ID))).map((item) => ({
        ID: item.ID, InUse: item.InUse, Size: item.Size, UsageCount: item.UsageCount, Description: item.Description,
        RecordType: item.Type, Shared: item.Shared, Parents: item.Parents,
        CreatedAt: protoTimestamp(Date.parse(String(item.CreatedAt))), LastUsedAt: protoTimestamp(Date.parse(String(item.LastUsedAt))),
      })) }));
    } else if (name === 'Prune') {
      const { filter, all, keepDuration, reservedSpace, maxUsedSpace, minFreeSpace } = request as CacheRequest;
      await pruneBuildCache(this.images.dataRoot, {
        all: all === true,
        filters: cacheFilters(filter),
        ...(keepDuration ? { until: [Date.now() / 1000 - keepDuration / 1e9] } : {}),
        ...(reservedSpace ? { reservedSpace } : {}),
        ...(maxUsedSpace ? { maxUsedSpace } : {}),
        ...(minFreeSpace ? { minFreeSpace } : {}),
        onDeleted: (record) => writeGrpc(stream, method.responseSerialize({
          ID: record.id, Size: record.size, Description: record.description, RecordType: record.type, Shared: record.shared,
          Parents: record.parents, CreatedAt: protoTimestamp(record.createdAt * 1000), LastUsedAt: protoTimestamp(record.lastUsedAt * 1000),
        })),
      });
    } else if (name === 'Solve') {
      const solveRequest = request as SolveRequest;
      cacheEntries(solveRequest.cache);
      if (solveRequest.sourcePolicy?.rules?.some((rule) => !rule.selector)) {
        throw new BuildkitRpcError(3, 'Invalid source policy: missing selector');
      }
      const response = !solveRequest.frontend && !solveRequest.definition
        ? await this.gatewayBuild(solveRequest, stream) : await this.solve(solveRequest, stream);
      writeGrpc(stream, method.responseSerialize(response));
    }
    finishGrpc(stream, 0);
  }

  private async gatewayBuild(request: SolveRequest, stream: ServerHttp2Stream): Promise<object> {
    const ref = request.ref ?? '';
    if (!ref || !request.session) {throw new BuildkitRpcError(3, 'BuildKit gateway requires a reference and session');}
    if (this.gateways.has(ref)) {throw new BuildkitRpcError(6, 'BuildKit gateway already exists');}
    const state = this.state(ref);
    if (state.timer) {clearTimeout(state.timer);}
    const controller = new AbortController();
    return await new Promise<object>((resolve, reject) => {
      const complete = (): void => {
        this.gateways.delete(ref);
        controller.abort();
        this.completeState(ref, state);
      };
      const finish = (response: object): void => {complete(); resolve(response);};
      const fail = (error: Error): void => {complete(); reject(error);};
      const replied = new Promise<void>((settle) => {stream.once('close', settle);});
      const build = { request, refs: new Map(), controller, finish, fail, replied };
      this.gateways.set(ref, build);
      for (const waiter of this.gatewayWaiters.get(ref) ?? []) {waiter.resolve(build);}
      this.gatewayWaiters.delete(ref);
      stream.once('close', () => {if (this.gateways.get(ref) === build) {fail(new Error('BuildKit gateway connection closed'));}});
    });
  }

  private async waitForGateway(id: string, stream: ServerHttp2Stream): Promise<GatewayBuild> {
    const current = this.gateways.get(id);
    if (current) {return current;}
    if (!id) {throw new BuildkitRpcError(3, 'BuildKit gateway requires a build reference');}
    return await new Promise<GatewayBuild>((resolve, reject) => {
      const waiters = this.gatewayWaiters.get(id) ?? new Set<GatewayWaiter>();
      this.gatewayWaiters.set(id, waiters);
      const cleanup = (): void => {
        clearTimeout(timer);
        stream.off('close', closed);
        waiters.delete(waiter);
        if (!waiters.size) {this.gatewayWaiters.delete(id);}
      };
      const closed = (): void => waiter.reject(new Error('BuildKit gateway connection closed'));
      const waiter: GatewayWaiter = {
        resolve: (build) => {cleanup(); resolve(build);},
        reject: (error) => {cleanup(); reject(error);},
      };
      const timer = setTimeout(() => waiter.reject(new BuildkitRpcError(9, 'BuildKit gateway is unavailable')), 15_000);
      timer.unref();
      waiters.add(waiter);
      stream.once('close', closed);
      if (stream.destroyed) {closed();}
    });
  }

  private async frontendImage(request: SolveRequest, signal: AbortSignal, step?: BuildStep): Promise<{ image: StoredImage; cleanup: () => Promise<void> }> {
    const options = request.frontendAttrs ?? {};
    const source = options.source;
    if (!source || !request.session) {throw new BuildkitRpcError(3, 'BuildKit gateway requires a source and session');}
    const policies = [...(request.sourcePolicy ? [request.sourcePolicy] : []), ...(request.sourcePolicies ?? [])];
    const evaluator = this.policyEvaluator(request, policies, signal);
    const platform = 'linux/' + nativeBuildArchitecture();
    const named = parseImageReference(source);
    const name = named.familiarName + (named.digest ? '@' + named.digest : named.tag && named.tag !== 'latest' ? ':' + named.tag : '');
    const loaders = Object.keys(options).some((key) => key.startsWith('context:'))
      ? await mkdtemp(join(this.images.dataRoot, '.frontend-context-')) : undefined;
    let temporaryImage: StoredImage | undefined;
    const cleanup = async (): Promise<void> => {
      if (temporaryImage) {await this.images.remove(temporaryImage.id, true).catch(() => undefined);}
      if (loaders) {await rm(loaders, { recursive: true, force: true });}
    };
    try {
      if (loaders) {
        const contexts = this.namedContexts(request.session, { ...options, platform }, loaders, signal, policies, evaluator);
        const load = contexts[name] ?? contexts[source];
        if (load) {
          const context = await load();
          if (context.image) {return { image: context.image, cleanup };}
          temporaryImage = await saveFilesystemImage(this.images, { rootfsPath: context.root,
            platform: { os: 'linux', architecture: nativeBuildArchitecture() }, config: {}, tags: [], history: [],
            createdBy: 'BuildKit frontend context ' + randomUUID(), signal });
          return { image: temporaryImage, cleanup };
        }
      }
      const resolved = sourceImageReference(await evaluateSource(policies, evaluator, imageBuildSource(source)));
      const reference = parseImageReference(resolved.reference);
      let image: StoredImage | undefined;
      if (!(resolved.pull ?? (options['image-resolve-mode'] === 'pull'))) {
        try {image = await this.images.findForBuild(resolved.reference, platform, resolved.checksum);}
        catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
      }
      if (!image) {
        const auth = await this.sessions.registryAuth(request.session, reference.registryHost);
        image = (await pullImage(this.images, resolved.reference, { platform, ...(auth ? { auth } : {}),
          insecureRegistries: this.config.insecureRegistries, signal, onProgress: (event) => {reportDownload(step, event);} }))[0];
      }
      if (!image) {throw new BuildkitRpcError(5, 'BuildKit frontend image could not be resolved');}
      verifyPolicyImageChecksum(resolved.checksum, image);
      return { image, cleanup };
    } catch (error) {await cleanup(); throw error;}
  }

  private async externalFrontend(request: SolveRequest, signal: AbortSignal): Promise<FrontendResult> {
    const options = request.frontendAttrs ?? {};
    if (!request.session) {throw new BuildkitRpcError(3, 'BuildKit gateway requires a session');}
    const steps = this.state(request.ref ?? '').progress;
    const { image, cleanup } = await reportStep(steps, 'frontend:' + options.source, 'resolve image config for docker-image://' + options.source,
      (step) => this.frontendImage(request, signal, step));
    const labels = image.config.config?.Labels as Record<string, string> | undefined;
    const missing = missingFrontendCapability(options['frontend.caps'], labels, image.manifestDigest);
    if (missing) {await cleanup(); throw new BuildkitRpcError(12, 'Unsupported BuildKit frontend capability: ' + missing);}
    const id = randomUUID();
    const controller = new AbortController();
    const abort = (): void => controller.abort(signal.reason);
    if (signal.aborted) {abort();} else {signal.addEventListener('abort', abort, { once: true });}
    let result: FrontendResult | undefined;
    let failure: Error | undefined;
    const build: GatewayBuild = { request, refs: new Map(), controller, forwarded: true,
      finish: (value) => {result = value as FrontendResult;}, fail: (error) => {failure = error;} };
    this.gateways.set(id, build);
    try {
      try {
        await runFrontendContainer(this.containers, image, options, request.session, controller.signal,
          (stream, headers) => this.dispatch(stream, String(headers[':path'] ?? ''), id));
      } catch (error) {if (failure) {throw failure;} throw error;}
      if (failure) {throw failure;}
      if (!result) {throw new BuildkitRpcError(13, 'BuildKit frontend exited without returning a result');}
      return result;
    } finally {
      this.gateways.delete(id);
      controller.abort();
      signal.removeEventListener('abort', abort);
      await cleanup();
    }
  }

  private async gatewayResult(build: GatewayBuild, result: NonNullable<GatewayReturn['result']>): Promise<FrontendResult> {
    const metadata = result.metadata ?? {};
    const references = result.refs?.refs
      ? Object.fromEntries(Object.entries(result.refs.refs).map(([key, ref]) => [key, ref.id ?? ''])) : result.refsDeprecated?.refs;
    const resolve = async (id: string, config?: Buffer): Promise<StoredImage> => {
      const image = build.refs.get(id);
      if (!image) {throw new BuildkitRpcError(5, 'BuildKit frontend returned an unknown reference');}
      return config ? await withImageConfiguration(this.images, image, config) : image;
    };
    if (references) {
      const images: Record<string, StoredImage> = Object.create(null) as Record<string, StoredImage>;
      for (const [key, id] of Object.entries(references)) {images[key] = await resolve(id, metadata['containerimage.config/' + key]);}
      const variants = Object.values(images);
      const image = variants.length > 1 ? await createImageIndex(this.images, variants) : variants[0];
      return { ...(image ? { image } : {}), images, metadata };
    }
    const ref = result.ref?.id ?? result.refDeprecated;
    const image = ref ? await resolve(ref, metadata['containerimage.config']) : undefined;
    return { ...(image ? { image } : {}), metadata };
  }

  private frontendResponse(build: GatewayBuild, result: FrontendResult): object {
    if (result.images) {
      const refs: Record<string, { id: string }> = Object.create(null) as Record<string, { id: string }>;
      for (const [key, image] of Object.entries(result.images)) {
        const id = randomUUID();
        build.refs.set(id, image);
        refs[key] = { id };
      }
      return { result: { refs: { refs }, metadata: result.metadata ?? {} } };
    }
    const id = result.image ? randomUUID() : undefined;
    if (id && result.image) {build.refs.set(id, result.image);}
    return { result: { ...(id ? { ref: { id } } : {}), metadata: result.metadata ?? {} } };
  }

  private async gateway(name: string, request: unknown, buildId: string, stream: ServerHttp2Stream): Promise<object> {
    const build = await this.waitForGateway(buildId, stream);
    // A frontend names the lookups that the client should show.
    const logName = name.startsWith('Resolve') ? (request as { logName?: string }).logName : undefined;
    const steps = logName ? this.state(build.request.ref ?? '').progress : undefined;
    return await reportStep(steps, name + ':' + logName, logName ?? '', () => this.answerGateway(name, request, buildId, build, stream));
  }

  private async answerGateway(name: string, request: unknown, buildId: string, build: GatewayBuild, stream: ServerHttp2Stream): Promise<object> {
    if (name === 'Ping') {
      return { frontendAPICaps: ['solve.base', 'resolveimage', 'resolveimage.resolvemode', 'readfile', 'readdir', 'statfile', 'return', 'returnmap', 'proto.refarray',
        'gateway.solve.metadata', 'gateway.warnings', 'source.metaresolver', 'source.metaresolver.image.attestations', 'source.metaresolver.http.checksumrequest']
        .map((id) => ({ id, enabled: true })),
      llbCaps: LLB_CAPABILITIES.map((id) => ({ id, enabled: true })) };
    }
    if (name === 'ResolveSourceMeta') {
      const input = request as MetadataRequest & { sourcePolicies?: SourcePolicy[] };
      if (!input.source?.identifier) {throw new BuildkitRpcError(3, 'A source is required');}
      const policies = [...(build.request.sourcePolicy ? [build.request.sourcePolicy] : []),
        ...(build.request.sourcePolicies ?? []), ...(input.sourcePolicies ?? [])];
      const evaluator = this.policyEvaluator(build.request, policies, build.controller.signal);
      const source = await evaluateSource(policies, evaluator, { ...input.source, attrs: input.source.attrs ?? {} }, input.platform);
      return await resolveSourceMetadata({ images: this.images, config: this.config, sessions: this.sessions,
        session: build.request.session!, signal: build.controller.signal }, { ...input, source });
    }
    if (name === 'ResolveImageConfig') {
      const input = request as GatewayImageRequest;
      if (!input.ref || (input.resolverType ?? 0) > 1) {throw new BuildkitRpcError(12, 'An image reference is required');}
      const policies = [...(build.request.sourcePolicy ? [build.request.sourcePolicy] : []),
        ...(build.request.sourcePolicies ?? []), ...(input.sourcePolicies ?? [])];
      const evaluator = this.policyEvaluator(build.request, policies, build.controller.signal);
      const platform = input.platform?.os && input.platform.architecture
        ? [input.platform.os, input.platform.architecture, input.platform.variant].filter(Boolean).join('/') : undefined;
      const source = await evaluateSource(policies, evaluator, input.resolverType === 1
        ? { identifier: 'oci-layout://' + input.ref, attrs: {
          ...(input.sessionID ? { 'oci.session': input.sessionID } : {}), ...(input.storeID ? { 'oci.store': input.storeID } : {}),
        } } : imageBuildSource(input.ref), input.platform);
      if (source.identifier.startsWith('oci-layout://')) {
        const { image, digest } = await loadOciLayout(this.images, this.sessions, build.request.session!, source.identifier,
          source.attrs, platform, build.controller.signal);
        return { digest, config: await this.images.readBlob(image.configDigest, 16 * 1024 * 1024),
          ref: source.identifier.slice('oci-layout://'.length) };
      }
      const resolved = sourceImageReference(source);
      const reference = parseImageReference(resolved.reference);
      let image: StoredImage | undefined;
      if (!(resolved.pull ?? (input.resolveMode === 'pull'))) {
        try {image = await this.images.findForBuild(resolved.reference, platform, resolved.checksum);}
        catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
      }
      if (!image) {
        const auth = await this.sessions.registryAuth(build.request.session!, reference.registryHost);
        const pulled = await pullImage(this.images, reference.tag || reference.digest ? resolved.reference : resolved.reference + ':latest', {
          ...(platform ? { platform } : {}), ...(auth ? { auth } : {}), insecureRegistries: this.config.insecureRegistries,
          signal: build.controller.signal,
        });
        image = pulled[0];
      }
      if (!image) {throw new BuildkitRpcError(5, 'Image could not be resolved');}
      verifyPolicyImageChecksum(resolved.checksum, image);
      return { digest: image.manifestDigest, config: await this.images.readBlob(image.configDigest, 16 * 1024 * 1024),
        ref: reference.registry + '/' + reference.repository + '@' + image.manifestDigest };
    }
    if (name === 'ReadFile' || name === 'ReadDir' || name === 'StatFile' || name === 'Evaluate') {
      const input = request as GatewayFileRequest;
      const image = input.ref ? build.refs.get(input.ref) : undefined;
      if (!image) {throw new BuildkitRpcError(5, 'BuildKit reference was not found');}
      if (name === 'Evaluate') {return {};}
      if (input.mountIndex) {throw new BuildkitRpcError(12, 'Only the root mount is available');}
      const path = (input.filePath ?? input.path ?? input.dirPath ?? '.').replace(/^\/+/, '') || '.';
      let resolved: string;
      try {resolved = await resolveImageRootfsSubpath(this.images, image, path);}
      catch (error) {
        if (error instanceof ImageEngineError && error.message.startsWith('Image mount Subpath does not exist:')) {
          throw new BuildkitRpcError(5, 'BuildKit file was not found: ' + path);
        }
        throw error;
      }
      const info = await lstat(resolved);
      if (name === 'ReadDir' || name === 'StatFile') {
        const root = await resolveImageRootfsSubpath(this.images, image, '.');
        if (name === 'StatFile') {return { stat: await buildkitFileStat(root, resolved) };}
        if (!info.isDirectory()) {throw new BuildkitRpcError(3, 'BuildKit path is not a directory');}
        return { entries: await buildkitReadDir(root, resolved, input.includePattern) };
      }
      if (!info.isFile()) {throw new BuildkitRpcError(3, 'BuildKit path is not a file');}
      const offset = input.range?.offset ?? 0;
      const length = Math.min(input.range?.length ?? info.size, Math.max(0, info.size - offset));
      if (offset < 0 || length < 0 || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length > 4 * 1024 * 1024) {
        throw new BuildkitRpcError(3, 'BuildKit file range is invalid or exceeds 4 MiB');
      }
      const handle = await open(resolved, 'r');
      try {
        const data = Buffer.alloc(length);
        const { bytesRead } = await handle.read(data, 0, length, offset);
        return { data: data.subarray(0, bytesRead) };
      } finally {await handle.close();}
    }
    if (name === 'Solve') {
      const solve = request as GatewaySolve;
      const policies = [...(build.request.sourcePolicy ? [build.request.sourcePolicy] : []),
        ...(build.request.sourcePolicies ?? []), ...(solve.sourcePolicies ?? [])];
      const imports = [...cacheEntries(build.request.cache).imports, ...(solve.cacheImports ?? [])];
      cacheEntries({ imports });
      if (solve.frontend === 'gateway.v0') {
        const result = await this.externalFrontend({ ref: build.request.ref ?? buildId, session: build.request.session!, frontend: solve.frontend,
          frontendAttrs: solve.frontendOpt ?? {}, sourcePolicies: policies,
          ...(build.request.sourcePolicySession ? { sourcePolicySession: build.request.sourcePolicySession } : {}),
          cache: { imports, exports: cacheEntries(build.request.cache).exports } }, build.controller.signal);
        return this.frontendResponse(build, result);
      }
      if (solve.definition && !solve.frontend) {
        const ref = randomUUID();
        let image: StoredImage | undefined;
        await this.solve({ ref: build.request.ref ?? buildId, session: build.request.session!, definition: solve.definition,
          sourcePolicies: policies, ...(build.request.sourcePolicySession ? { sourcePolicySession: build.request.sourcePolicySession } : {}), cache: { imports } }, stream,
          (value) => {image = value;}, build.controller.signal, true);
        if (!image) {throw new Error('BuildKit definition did not produce an image');}
        build.refs.set(ref, image);
        return { result: { ref: { id: ref } } };
      }
      if (solve.frontend !== 'dockerfile.v0') {throw new BuildkitRpcError(12, 'Unsupported BuildKit gateway frontend or definition');}
      const requestId = solve.frontendOpt?.requestid;
      if (requestId) {
        if (!['frontend.targets', 'frontend.outline', 'frontend.lint', 'frontend.subrequests.describe'].includes(requestId)) {
          throw new BuildkitRpcError(12, 'unsupported request ' + requestId);
        }
        const directory = await mkdtemp(join(this.images.dataRoot, '.buildkit-'));
        try {
          const opts = solve.frontendOpt ?? {};
          validateCheckOption(opts['build-arg:BUILDKIT_DOCKERFILE_CHECK'] ?? '');
          const evaluator = this.policyEvaluator(build.request, policies, build.controller.signal);
          const uploaded = opts.dockerfilekey ? undefined : await this.frontendContext(build.request.session!, opts, directory, build.controller.signal, policies, evaluator);
          const definition = await this.readDefinition(build.request.session!, uploaded?.filename ?? solve.frontendOpt?.filename ?? 'Dockerfile',
            directory, build.controller.signal, uploaded?.root, opts.dockerfilekey);
          const syntax = dockerfileFrontend(definition.content, opts);
          if (syntax) {
            const result = await this.externalFrontend({ ref: build.request.ref ?? buildId, session: build.request.session!, frontend: 'gateway.v0',
              frontendAttrs: { ...opts, source: syntax.source, cmdline: syntax.cmdline }, sourcePolicies: policies,
              ...(build.request.sourcePolicySession ? { sourcePolicySession: build.request.sourcePolicySession } : {}) }, build.controller.signal);
            return { result: { metadata: result.metadata ?? {} } };
          }
          const unsupported = unsupportedDockerfileCapability(opts['frontend.caps']);
          if (unsupported) {throw new BuildkitRpcError(12, 'Unsupported Dockerfile frontend capability: ' + unsupported);}
          const args = Object.fromEntries(Object.entries(opts).filter(([key]) => key.startsWith('build-arg:'))
            .map(([key, value]) => [key.slice('build-arg:'.length), value]));
          const metadata = requestId === 'frontend.subrequests.describe' ? describeDockerfileSubrequests()
            : requestId === 'frontend.targets' ? dockerfileTargets(definition.content)
            : requestId === 'frontend.lint' ? await dockerfileLint(definition.content, opts.filename || 'Dockerfile',
              this.checkOptions(build.request.session!, opts, args, build.controller.signal, {
                dockerignore: async () => definition.ignore ?? (uploaded ? await readFile(join(uploaded.root, '.dockerignore'), 'utf8').catch(() => '')
                  : await this.readIgnoreFile(build.request.session!, join(directory, 'ignore'), build.controller.signal)),
                ...(policies.length || evaluator ? { baseImage: async () => undefined } : {}),
              }))
              : dockerfileOutline(definition.content, opts.target, args);
          return { result: { metadata } };
        } finally {await rm(directory, { recursive: true, force: true });}
      }
      const ref = randomUUID();
      let image: StoredImage | undefined;
      let frontend: FrontendResult = {};
      await this.solve({ ref: build.request.ref ?? buildId, session: build.request.session!, frontend: solve.frontend,
        frontendAttrs: solve.frontendOpt ?? {}, sourcePolicies: policies,
        ...(build.request.sourcePolicySession ? { sourcePolicySession: build.request.sourcePolicySession } : {}),
        cache: { imports, exports: cacheEntries(build.request.cache).exports } },
        stream, (value) => {image = value;}, build.controller.signal, true, (value) => {frontend = value;});
      if (!image) {throw new Error('BuildKit frontend did not produce an image');}
      if (frontend.images) {return this.frontendResponse(build, frontend);}
      build.refs.set(ref, image);
      return { result: { ref: { id: ref }, metadata: {
        'containerimage.config': await this.images.readBlob(image.configDigest, 16 * 1024 * 1024),
        'containerimage.digest': Buffer.from(image.manifestDigest),
        ...frontend.metadata,
      } } };
    }
    if (name === 'Return') {
      const result = request as GatewayReturn;
      if (result.error?.code) {
        build.fail(withErrorDetails(new BuildkitRpcError(result.error.code, result.error.message ?? 'BuildKit gateway failed'),
          (result.error.details ?? []).map(({ typeUrl = '', value = Buffer.alloc(0) }) => ({ typeUrl, value }))));
        // Clients show the reply that comes first, and only the one to the solve has the usual wording.
        await Promise.race([build.replied, delay(1_000, undefined, { ref: false })]);
      } else {
        try {
          const resolved = await this.gatewayResult(build, result.result ?? {});
          if (build.forwarded) {build.finish(resolved);}
          else if (!resolved.image && !build.request.exporters?.length && !build.request.exporterDeprecated) {build.finish({});}
          else {
            const image = resolved.image;
            if (!image) {throw new BuildkitRpcError(5, 'BuildKit gateway returned no reference');}
            const ref = result.result?.ref?.id ?? result.result?.refDeprecated ?? '';
            const solved = build.refs.get(ref) ?? image;
            const epoch = this.sourceEpochs.get(solved);
            if (epoch !== undefined) {this.sourceEpochs.set(image, epoch);}
            build.finish(await this.exportImage(image, build.request, build.controller.signal, this.attestations.get(solved),
              this.instructionCaches.get(solved), this.nativeCaches.get(solved)));
          }
        } catch (error) {build.fail(error instanceof Error ? error : new Error(String(error))); throw error;}
      }
      return {};
    }
    if (name === 'Warn') {
      const warning = request as { digest?: string; level?: number; short?: Buffer; detail?: Buffer[]; url?: string;
        info?: object; ranges?: object[] };
      const state = this.state(build.request.ref ?? buildId);
      const value = { warnings: [{ vertex: warning.digest ?? '', level: warning.level || 1, short: warning.short ?? Buffer.alloc(0),
        detail: warning.detail ?? [], url: warning.url ?? '', ...(warning.info ? { info: warning.info } : {}), ranges: warning.ranges ?? [] }] };
      if (!state.done) {
        state.history.push(value);
        for (const listener of state.listeners) {listener(value);}
      }
      return {};
    }
    throw new BuildkitRpcError(12, 'BuildKit gateway method is not supported');
  }

  private version(): object {return { package: 'docker-typescript', version: 'v' + this.config.serverVersion };}

  private async frontendContext(session: string, attrs: Record<string, string>, directory: string, signal: AbortSignal, policy?: SourcePolicies, evaluator?: SourceEvaluator):
    Promise<{ root: string; filename?: string } | undefined> {
    const root = join(directory, 'context');
    const archive = join(directory, 'context.tar');
    const git = gitContextSource(attrs.context ?? '', !!attrs['build-arg:SOURCE_DATE_EPOCH']);
    if (git) {
      if (['1', 'true', 'TRUE', 'True', 't'].includes(attrs['build-arg:BUILDKIT_CONTEXT_KEEP_GIT_DIR'] ?? '')) {
        git.attrs['git.keepgitdir'] = 'true';
      }
      const source = await evaluateSource(policy, evaluator, git);
      if (!source.identifier.startsWith('git://')) {throw new BuildkitRpcError(12, 'Unsupported Git context conversion');}
      await gitSource(source.identifier, source.attrs, root, this.sessions, session, signal,
        { insecureRegistries: this.config.insecureRegistries });
      return { root };
    }
    let url: URL;
    try {url = new URL(attrs.context ?? '');} catch {return undefined;}
    if (!['http:', 'https:'].includes(url.protocol)) {return undefined;}
    if (url.host === 'buildkit-session') {
      await pipeline(Readable.from(this.sessions.receiveUpload(session, url, signal)),
        createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
    } else {
      const source = await evaluateSource(policy, evaluator, { identifier: url.toString(), attrs: {} });
      if (!/^https?:\/\//.test(source.identifier)) {throw new BuildkitRpcError(12, 'Unsupported HTTP context conversion');}
      const download = join(directory, 'download');
      await httpSource({ images: this.images, containers: this.containers, config: this.config, sessions: this.sessions,
        session, signal }, source.identifier, { ...source.attrs, 'http.filename': 'context' }, download);
      const file = join(download, 'context');
      const handle = await open(file, 'r');
      const header = Buffer.alloc(1024);
      let bytesRead: number;
      try {({ bytesRead } = await handle.read(header, 0, header.length, 0));} finally {await handle.close();}
      const compressed = header.subarray(0, 3).equals(Buffer.from([0x1f, 0x8b, 0x08]))
        || header.subarray(0, 3).toString() === 'BZh' || header.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]));
      let sum = 0;
      for (let index = 0; index < 512; index++) {sum += index >= 148 && index < 156 ? 32 : header[index]!;}
      const checksum = parseInt(header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim(), 8);
      if (!compressed && !(bytesRead >= 512 && sum === checksum)) {
        return { root: download, filename: 'context' };
      }
      await pipeline(createReadStream(file), createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
    }
    await extractBuildContext(archive, root, signal);
    await rm(archive);
    return { root };
  }

  private namedContexts(session: string, attrs: Record<string, string>, directory: string, signal: AbortSignal, policy?: SourcePolicies, evaluator?: SourceEvaluator): Record<string, NamedContextLoader> {
    const result: Record<string, NamedContextLoader> = Object.create(null) as Record<string, NamedContextLoader>;
    const platform = attrs.platform || 'linux/' + nativeBuildArchitecture();
    const entries = Object.entries(attrs).filter(([key]) => key.startsWith('context:'))
      .sort(([a], [b]) => Number(a.includes('::')) - Number(b.includes('::')));
    let index = 0;
    for (const [key, value] of entries) {
      const [name = '', selected] = key.slice('context:'.length).split('::', 2);
      if (selected && selected !== platform) {continue;}
      if (!name || /[\r\n\0]/.test(name)) {throw new BuildkitRpcError(3, 'Invalid named build context');}
      const folder = join(directory, 'named-' + index++);
      result[name] = async () => {
        await mkdir(folder, { mode: 0o700 });
        const root = join(folder, 'root');
        if (value.startsWith('local:')) {
          const original = value.slice('local:'.length);
          const source = await evaluateSource(policy, evaluator, { identifier: 'local://' + original, attrs: {} });
          if (!source.identifier.startsWith('local://') || Object.keys(source.attrs).length) {
            throw new BuildkitRpcError(12, 'Unsupported local context conversion');
          }
          const local = source.identifier.slice('local://'.length);
          if (!local || /[\r\n\0/]/.test(local)) {throw new BuildkitRpcError(3, 'Invalid named local context');}
          const ignoreRoot = join(folder, 'ignore');
          await this.sessions.receiveFiles(session, local, ignoreRoot, ['.dockerignore'], signal);
          const ignorePath = join(ignoreRoot, '.dockerignore');
          let excludes: string[] = [];
          if ((await lstat(ignorePath).catch(() => undefined))?.isFile()) {
            excludes = (await readFile(ignorePath, 'utf8')).replace(/^\uFEFF/, '').split('\n')
              .filter((line) => !line.startsWith('#')).map((line) => line.trim()).filter(Boolean);
          }
          await this.sessions.receiveFiles(session, local, root, [], signal, { exclude: excludes });
          return { root };
        } else if (value.startsWith('oci-layout://')) {
          const layout = value.slice('oci-layout://'.length);
          const at = layout.lastIndexOf('@');
          const store = layout.slice(0, at);
          if (at <= 0 || !/^[a-zA-Z0-9_-]+$/.test(store)) {throw new BuildkitRpcError(3, 'Invalid named OCI context');}
          const named = parseImageReference(name);
          const source = await evaluateSource(policy, evaluator, {
            identifier: 'oci-layout://' + named.registry + '/' + named.repository + layout.slice(at),
            attrs: { 'oci.session': session, 'oci.store': store },
          });
          if (!source.identifier.startsWith('oci-layout://')) {throw new BuildkitRpcError(12, 'Unsupported OCI context conversion');}
          const { image } = await loadOciLayout(this.images, this.sessions, session, source.identifier, source.attrs, platform, signal);
          await prepareContainerRootfs(this.images, image, root);
          return { root, image };
        } else if (value.startsWith('docker-image://')) {
          const original = value.slice('docker-image://'.length);
          const resolved: { reference: string; pull?: boolean; checksum?: string } = original === 'scratch'
            ? { reference: original } : sourceImageReference(await evaluateSource(policy, evaluator, imageBuildSource(original)));
          const ref = resolved.reference;
          if (ref === 'scratch') {await mkdir(root); return { root };}
          let image: StoredImage;
          try {
            if (resolved.pull) {throw new ImageEngineError(404, 'Pull requested');}
            image = await this.images.findForBuild(ref, platform, resolved.checksum);
          }
          catch (error) {
            if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}
            const reference = parseImageReference(ref);
            const auth = await this.sessions.registryAuth(session, reference.registryHost);
            const pulled = await pullImage(this.images, reference.tag || reference.digest ? ref : ref + ':latest', {
              platform, ...(auth ? {auth} : {}), insecureRegistries: this.config.insecureRegistries, signal,
            });
            if (!pulled[0]) {throw new BuildkitRpcError(5, 'Named context image was not found');}
            image = pulled[0];
          }
          verifyPolicyImageChecksum(resolved.checksum, image);
          await prepareContainerRootfs(this.images, image, root);
          return { root, image };
        } else if (gitContextSource(value, false)) {
          const context = await this.frontendContext(session, { context: value }, folder, signal, policy, evaluator);
          if (!context) {throw new BuildkitRpcError(3, 'Invalid named Git context');}
          return { root: context.root };
        } else if (/^https?:\/\//.test(value)) {
          const source = await evaluateSource(policy, evaluator, { identifier: value, attrs: {} });
          if (!/^https?:\/\//.test(source.identifier)) {throw new BuildkitRpcError(12, 'Unsupported HTTP context conversion');}
          await httpSource({ images: this.images, containers: this.containers, config: this.config, sessions: this.sessions,
            session, signal }, source.identifier, { ...source.attrs, 'http.filename': 'context' }, root);
          return { root };
        } else {throw new BuildkitRpcError(12, 'Unsupported named build context: ' + name);}
      };
    }
    return result;
  }

  /** Asks the client for the credentials of a registry only once. */
  private registryCredentials(session: string): RegistryCredentials {
    const known = new Map<string, ReturnType<RegistryCredentials>>();
    return (image) => {
      const host = parseImageReference(image).registryHost;
      const credentials = known.get(host) ?? this.sessions.registryAuth(session, host);
      known.set(host, credentials);
      return credentials;
    };
  }

  private checkOptions(session: string, attrs: Readonly<Record<string, string>>, buildArgs: Readonly<Record<string, string>>, signal: AbortSignal,
    sources: Pick<DockerfileLintOptions, 'dockerignore'> & Partial<Pick<DockerfileLintOptions, 'baseImage'>>
      & Readonly<{ steps?: BuildkitProgress; manifests?: RegistryManifests; registryAuth?: RegistryCredentials }>): DockerfileLintOptions {
    const { dockerignore, baseImage, steps, manifests = new Map() as RegistryManifests, registryAuth = this.registryCredentials(session) } = sources;
    const platform = attrs.platform?.split(',')[0]?.trim();
    const check = buildArgs['BUILDKIT_DOCKERFILE_CHECK'];
    const canonicalName = (name: string): string => imageNameProblem(name) === undefined ? displayReference(name) : name;
    const contexts = new Set(Object.keys(attrs).filter((key) => key.startsWith('context:'))
      .map((key) => canonicalName(key.slice('context:'.length).split('::', 1)[0]!)));
    return {
      buildArgs, dockerignore, ...(platform ? { platform } : {}), ...(attrs.target ? { target: attrs.target } : {}), ...(check === undefined ? {} : { check }),
      replaced: (name) => contexts.has(name) || contexts.has(canonicalName(name)),
      baseImage: baseImage ?? ((reference, wanted) => lintBaseImage(this.images, reference, wanted, {
        registryAuth, insecureRegistries: this.config.insecureRegistries, manifests, pull: attrs['image-resolve-mode'] === 'pull', signal, ...(steps ? { steps } : {}) })),
    };
  }

  private async readIgnoreFile(session: string, directory: string, signal: AbortSignal): Promise<string> {
    await this.sessions.receiveFiles(session, 'context', directory, ['.dockerignore'], signal);
    const path = join(directory, '.dockerignore');
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {if (error.code === 'ENOENT') {return undefined;} throw error;});
    if (!info?.isFile()) {return '';}
    if (info.size > 16 * 1024 * 1024) {throw new BuildkitRpcError(3, '.dockerignore exceeds the 16 MiB limit');}
    return await readFile(path, 'utf8');
  }

  private async readDefinition(session: string, filename: string, directory: string, signal: AbortSignal, uploadedRoot?: string, localName = 'dockerfile'):
    Promise<{ content: string; ignore?: string }> {
    if (posix.isAbsolute(filename) || filename.includes('\\') || filename.includes('\0')
      || filename.split('/').some((part) => !part || part === '.' || part === '..')) {throw new Error('Invalid Dockerfile name');}
    const definition = uploadedRoot ?? join(directory, 'definition');
    const lowercase = posix.basename(filename) === 'Dockerfile' ? posix.join(posix.dirname(filename), 'dockerfile') : undefined;
    if (!uploadedRoot) {
      await this.sessions.receiveFiles(session, localName, definition,
        [filename, filename + '.dockerignore', ...(lowercase ? [lowercase] : [])], signal);
    }
    const root = await realpath(definition);
    const read = async (path: string): Promise<string> => {
      const resolved = await realpath(path);
      if (!resolved.startsWith(root + sep)) {throw new Error('Dockerfile is outside the build session');}
      if ((await stat(resolved)).size > 16 * 1024 * 1024) {throw new Error('Dockerfile exceeds the 16 MiB limit');}
      return await readFile(resolved, 'utf8');
    };
    let content: string;
    try {content = await read(join(definition, filename));}
    catch (error) {
      if (!lowercase || (error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
      content = await read(join(definition, lowercase));
    }
    const ignorePath = join(definition, filename + '.dockerignore');
    return await stat(ignorePath).catch(() => undefined) ? { content, ignore: await read(ignorePath) } : { content };
  }

  private state(ref: string): BuildState {
    let state = this.builds.get(ref);
    if (!state) {
      const current: BuildState = { listeners: new Set(), history: [], done: false, progress: new BuildkitProgress(ref, (value) => {
        current.history.push(value);
        for (const listener of current.listeners) {listener(value);}
      }) };
      state = current;
      this.builds.set(ref, state);
      state.timer = setTimeout(() => {
        current.done = true;
        for (const listener of current.listeners) {listener({});}
        this.builds.delete(ref);
      }, 300_000);
      state.timer.unref();
    }
    return state;
  }

  private completeState(ref: string, state: BuildState): void {
    state.done = true;
    for (const listener of state.listeners) {listener({});}
    if (state.timer) {clearTimeout(state.timer);}
    state.timer = setTimeout(() => this.builds.delete(ref), 60_000);
    state.timer.unref();
  }

  private cacheContext(session: string | undefined, signal: AbortSignal) {
    return { images: this.images, insecureRegistries: this.config.insecureRegistries, signal,
      local: (storeId: string) => {
        if (!session) {throw new BuildkitRpcError(3, 'Local cache requires a build session');}
        return this.sessions.contentStore(session, storeId, signal);
      },
      auth: async (reference: string) => session
        ? await this.sessions.registryAuth(session, parseImageReference(reference).registryHost) : undefined };
  }

  private policyEvaluator(request: SolveRequest, policies: SourcePolicies, signal: AbortSignal): SourceEvaluator | undefined {
    if (!request.sourcePolicySession) {return undefined;}
    return sourcePolicySession({ images: this.images, config: this.config, sessions: this.sessions,
      session: request.session ?? request.sourcePolicySession, policySession: request.sourcePolicySession, signal, policies });
  }

  private async exportImage(image: StoredImage, request: SolveRequest, signal: AbortSignal,
    records = this.attestations.get(image), instructionKeys = this.instructionCaches.get(image), native = this.nativeCaches.get(image)): Promise<object> {
    const epoch = this.sourceEpochs.get(image);
    const outputRequest = epoch === undefined ? request : { ...request,
      frontendAttrs: { ...request.frontendAttrs, 'build-arg:SOURCE_DATE_EPOCH': epoch } };
    try {return await this.exportImageOutputs(image, outputRequest, signal, records, instructionKeys, native);}
    finally {
      if (records?.length && image.indexDigest) {await this.images.discardUnreferencedIndex(image.indexDigest);}
    }
  }

  private async exportImageOutputs(image: StoredImage, request: SolveRequest, signal: AbortSignal,
    records: BuildAttestationRecord[] | undefined, instructionKeys: readonly string[] | undefined,
    native: readonly NativeCacheNode[] | undefined): Promise<object> {
    const cache = cacheEntries(request.cache);
    const responses: Record<string, string> = {};
    for (const entry of cache.exports) {
      if (entry.type === 'inline') {continue;}
      try {
        const context = this.cacheContext(request.session, signal);
        const descriptor = native ? await exportNativeCache(context, entry, native, image) : await exportRegistryCache(context, entry, image, instructionKeys);
        if (entry.type === 'local') {responses['cache.manifest'] = JSON.stringify(descriptor);}
      }
      catch (error) {
        if (!ignoreCacheExportError(entry) || signal.aborted) {throw error;}
      }
    }
    if (cache.exports.some((entry) => entry.type === 'inline') && native?.length) {
      const variants = image.indexDigest ? await this.images.indexVariants(image.indexDigest) : [image];
      const updated: StoredImage[] = [];
      for (const variant of variants) {updated.push(await imageWithInlineCache(this.images, variant, native));}
      image = updated.length > 1 ? await createImageIndex(this.images, updated) : updated[0]!;
    }
    const exporters = request.exporters?.length ? request.exporters : (request.exporterDeprecated ? [{ type: request.exporterDeprecated,
      ...(request.exporterAttrsDeprecated ? { attrs: request.exporterAttrsDeprecated } : {}) }] : []);
    const supported = new Set(['local', 'tar', 'oci', 'docker', 'moby', 'image', 'registry']);
    if (exporters.some((exporter) => !supported.has(exporter.type ?? ''))) {
      throw new BuildkitRpcError(12, 'Unsupported BuildKit exporter');
    }
    if (exporters.some((exporter) => ['local', 'tar', 'oci', 'docker'].includes(exporter.type ?? '')) && !request.session) {
      throw new BuildkitRpcError(3, 'File exports require a build session');
    }
    const withAttestations = async (type: string | undefined, attrs?: Record<string, string>): Promise<StoredImage> => {
      if (!records?.length) {return image;}
      if (type === 'oci' || (type && ['moby', 'image', 'registry'].includes(type)
        && (hasImageExportOptions(attrs) || request.frontendAttrs?.['build-arg:SOURCE_DATE_EPOCH'] !== undefined))) {return image;}
      if (type && ['local', 'tar', 'docker'].includes(type)) {
        if (type === 'docker' && records.some((record) => record.sbom?.length || (record.provenance && !record.provenance.options.inlineOnly))) {
          throw new BuildkitRpcError(12, 'Docker archive attestations are not supported');
        }
        return image;
      }
      return await attachBuildAttestations(this.images, image, records, (attrs?.name ?? '').split(',').filter(Boolean));
    };
    if (!exporters.length) {
      const result = await this.exportSingleImage(await withAttestations(undefined), { ...request, exporters: [] }, signal, 0);
      return { exporterResponse: { ...responses, ...result.exporterResponse } };
    }
    for (const [index, exporter] of exporters.entries()) {
      signal.throwIfAborted();
      const output = await withAttestations(exporter.type, exporter.attrs);
      const response = await this.exportSingleImage(output, { ...request, exporters: [exporter] }, signal, index, records);
      Object.assign(responses, response.exporterResponse);
    }
    return { exporterResponse: responses };
  }

  private async exportSingleImage(image: StoredImage, request: SolveRequest, signal: AbortSignal, exporterId: number,
    records?: BuildAttestationRecord[]): Promise<{ exporterResponse?: Record<string, string> }> {
    const exporter = request.exporters?.[0];
    if (!exporter) {return await this.runExporter(image, request, signal, exporterId, records);}
    const type = exporter.type ?? '';
    const name = { local: 'client directory', tar: 'client tarball', oci: 'oci image format', docker: 'docker image format' }[type] ?? 'image';
    const names = name === 'image' ? (exporter.attrs?.name ?? '').split(',').filter(Boolean) : [];
    return await reportStep(this.builds.get(request.ref ?? '')?.progress, 'export:' + exporterId, 'exporting to ' + name, async (step) => {
      const response = await this.runExporter(image, request, signal, exporterId, records);
      if (name.includes('image')) {
        step?.report({ id: 'exporting layers', done: true });
        for (const variant of image.indexDigest ? await this.images.indexVariants(image.indexDigest) : [image]) {
          step?.report({ id: 'exporting manifest ' + variant.manifestDigest, done: true });
          step?.report({ id: 'exporting config ' + variant.configDigest, done: true });
        }
        if (image.indexDigest) {step?.report({ id: 'exporting manifest list ' + image.indexDigest, done: true });}
        for (const target of names) {step?.report({ id: 'naming to ' + displayReference(target), done: true });}
      }
      return response;
    });
  }

  private async runExporter(image: StoredImage, request: SolveRequest, signal: AbortSignal, exporterId: number,
    records?: BuildAttestationRecord[]): Promise<{ exporterResponse?: Record<string, string> }> {
    const exporters = request.exporters ?? [];
    const type = exporters[0]?.type;
    const variants = image.indexDigest ? await this.images.indexVariants(image.indexDigest) : [image];
    if (exporters.length === 1 && (type === 'local' || type === 'tar')) {
      const split = exporters[0]?.attrs?.['platform-split'];
      if (split !== undefined && !['true', 'false', '1', '0', 't', 'f', 'T', 'F', 'TRUE', 'FALSE', 'True', 'False'].includes(split)) {
        throw new BuildkitRpcError(3, 'Invalid platform-split value');
      }
      const splitEnabled = split === undefined ? variants.length > 1 : ['true', '1', 't'].includes(split.toLowerCase());
      const fileAttestations = records?.some((record) => record.sbom?.length || (record.provenance && !record.provenance.options.inlineOnly))
        ? records : undefined;
      const prefix = exporters[0]?.attrs?.['attestation-prefix'] ?? '';
      if (fileAttestations && /[/\\\0]/.test(prefix)) {throw new BuildkitRpcError(3, 'Invalid attestation prefix');}
      let directory: string | undefined;
      const owners: Ownership | undefined = rootlessOwnership() ? new Map() : undefined;
      try {
        let root: string;
        if (variants.length === 1 && !splitEnabled && !fileAttestations) {
          root = await resolveImageRootfsSubpath(this.images, image, '.');
          if (owners) {for (const [path, owner] of await readOwnership(root)) {setOwnership(owners, path, owner, true);}}
        }
        else {
          directory = await mkdtemp(join(this.images.dataRoot, '.build-output-'));
          root = directory;
          const paths = new Map<string, { platform: string; directory: boolean }>();
          for (const [index, variant] of variants.entries()) {
            signal.throwIfAborted();
            const platform = [variant.platform.os, variant.platform.architecture, variant.platform.variant].filter(Boolean).join('/');
            const source = await resolveImageRootfsSubpath(this.images, variant, '.');
            const destination = splitEnabled ? join(root, platform.replaceAll('/', '_')) : root;
            await mkdir(destination, { recursive: true });
            if (!splitEnabled) {await checkOutputPaths(source, paths, platform);}
            await copyOutputDirectory(source, destination, signal);
            if (owners) {
              const prefix = splitEnabled ? platform.replaceAll('/', '_') : '';
              for (const [path, owner] of await readOwnership(source)) {setOwnership(owners, posix.join(prefix, path), owner, true);}
            }
            if (fileAttestations) {
              const record = fileAttestations[index];
              if (!record) {throw new BuildkitRpcError(12, 'Provenance platform records are incomplete');}
              const subjects = await outputSubjects(source, signal);
              const files: Array<{ filename: string; statement: object }> = [];
              if (record.provenance && !record.provenance.options.inlineOnly) {
                files.push({ filename: record.provenance.options.filename, statement: provenanceStatement(record.provenance, platform, subjects) });
              }
              for (const sbom of record.sbom ?? []) {files.push({ filename: sbom.filename, statement: sbomStatement(sbom, subjects)});}
              for (const file of files) {
                let filename = prefix + file.filename;
                if (!splitEnabled && variants.length > 1) {
                  const extension = posix.extname(filename);
                  filename = filename.slice(0, filename.length - extension.length) + '.' + platform.replaceAll('/', '_') + extension;
                }
                await writeFile(join(destination, filename), JSON.stringify(file.statement, null, 2), { flag: 'wx', mode: 0o600 });
              }
            }
          }
        }
        if (type === 'local') {await this.sessions.sendFiles(request.session!, root, exporterId, signal, owners);}
        else {await this.sendArchive(root, ['.'], request.session!, signal, exporterId, owners);}
        return {};
      } finally {if (directory) {await rm(directory, { recursive: true, force: true });}}
    }
    if (exporters.length === 1 && (type === 'oci' || type === 'docker')) {
      if (type === 'docker' && variants.length > 1) {throw new BuildkitRpcError(3, 'Use the OCI exporter for multiple platforms');}
      const attrs = exporters[0]?.attrs ?? {};
      const tarValue = attrs.tar || 'true';
      if (!['true', '1', 't', 'T', 'TRUE', 'True', 'false', '0', 'f', 'F', 'FALSE', 'False'].includes(tarValue)) {
        throw new BuildkitRpcError(3, 'Invalid tar value');
      }
      const directoryExport = ['false', '0', 'f'].includes(tarValue.toLowerCase());
      const epoch = request.frontendAttrs?.['build-arg:SOURCE_DATE_EPOCH'];
      const exportAttrs = epoch !== undefined && attrs['source-date-epoch'] === undefined ? { ...attrs, 'source-date-epoch': epoch } : attrs;
      const archive = await prepareBuildImageExport(this.images, variants, type, exportAttrs, signal,
        type === 'oci' ? records : undefined, directoryExport);
      try {
        if (directoryExport) {
          const destination = this.sessions.contentStore(request.session!, 'export', signal);
          const blobs = join(archive.directory, 'blobs');
          const paths: Array<{ digest: string; path: string; size: number }> = [];
          for (const algorithm of await readdir(blobs)) {
            for (const encoded of await readdir(join(blobs, algorithm))) {
              const path = join(blobs, algorithm, encoded);
              paths.push({ digest: algorithm + ':' + encoded, path, size: (await stat(path)).size });
            }
          }
          // Publish the root after its dependencies are available to the caller.
          paths.sort((a, b) => Number(a.digest === archive.digest) - Number(b.digest === archive.digest));
          for (const blob of paths) {await destination.write(blob.digest, blob.size, createReadStream(blob.path));}
        } else {
          await this.sendArchive(archive.directory, archive.paths, request.session!, signal, exporterId);
        }
        return { exporterResponse: { 'containerimage.digest': archive.digest, 'containerimage.config.digest': archive.configDigest,
          'containerimage.descriptor': Buffer.from(JSON.stringify(archive.descriptor)).toString('base64') } };
      } finally {await archive.cleanup();}
    }
    if (exporters.length > 1 || exporters.some((entry) => !['moby', 'image', 'registry'].includes(entry.type ?? ''))) {
      throw new BuildkitRpcError(12, 'This BuildKit connection supports one image or registry exporter');
    }
    const output = exporters[0]?.attrs ?? {};
    const epoch = request.frontendAttrs?.['build-arg:SOURCE_DATE_EPOCH'];
    if (hasImageExportOptions(output) || epoch !== undefined) {
      const attrs = epoch !== undefined && output['source-date-epoch'] === undefined ? { ...output, 'source-date-epoch': epoch } : output;
      const archive = await prepareBuildImageExport(this.images, variants, 'oci', attrs, signal, records);
      try {image = await importPreparedBuildImage(this.images, archive, signal);}
      finally {await archive.cleanup();}
    }
    const tags = (output.name ?? '').split(',').filter(Boolean);
    const push = exporters[0]?.type === 'registry' || output.push === 'true';
    if (push && !tags.length) {throw new BuildkitRpcError(3, 'Pushing a BuildKit image requires a name');}
    for (const tag of tags) {
      await this.images.tag(image.id, tag, undefined, !!image.indexDigest);
      if (!push) {continue;}
      const reference = parseImageReference(tag);
      const auth = await this.sessions.registryAuth(request.session!, reference.registryHost);
      const insecureRegistries = output['registry.insecure'] === 'true'
        ? [...this.config.insecureRegistries, reference.registry] : this.config.insecureRegistries;
      const options = { insecureRegistries, ...(auth ? { auth } : {}), signal };
      if (output['push-by-digest'] === 'true' && image.indexDigest) {
        await pushImage(this.images, reference.familiarName, { ...options, tag: reference.tag ?? 'latest', pushByDigest: true });
      } else if (output['push-by-digest'] === 'true') {await pushImageByDigest(this.images, tag, image, options);}
      else {await pushImage(this.images, reference.familiarName, { ...options, tag: reference.tag ?? 'latest' });}
    }
    return { exporterResponse: { 'containerimage.digest': image.indexDigest ?? image.manifestDigest,
      'containerimage.config.digest': image.configDigest, ...(tags.length ? { 'image.name': tags.join(',') } : {}) } };
  }

  private async sendArchive(root: string, paths: readonly string[], session: string, signal: AbortSignal, exporterId: number,
    owners: Ownership = new Map()): Promise<void> {
    await withTarRootOwnership(this.images.dataRoot, async (ownership) => {
      const tar = spawn('tar', ['-cf', '-', '--format=pax', '--numeric-owner', ...ownership, '-C', root, '--', ...paths], { stdio: ['ignore', 'pipe', 'pipe'], signal });
      let stderr = '';
      tar.stderr.on('data', (chunk: Buffer) => {stderr += chunk.toString();});
      const exited = new Promise<void>((resolve, reject) => {
        tar.once('error', reject);
        tar.once('close', (code) => code === 0 ? resolve() : reject(new Error('Build output archive failed: ' + stderr)));
      });
      try {await Promise.all([this.sessions.sendBytes(session, ownedTar(tar.stdout, owners), exporterId, signal), exited]);}
      finally {if (tar.exitCode === null) {tar.kill();}}
    });
  }

  private async solve(request: SolveRequest, stream: ServerHttp2Stream, onImage?: (image: StoredImage) => void,
    parentSignal?: AbortSignal, deferCompletion = false, onFrontend?: (result: FrontendResult) => void): Promise<object> {
    const ref = request.ref ?? '';
    if (!ref) {throw new Error('BuildKit solve requires a reference');}
    const policies = [...(request.sourcePolicy ? [request.sourcePolicy] : []), ...(request.sourcePolicies ?? [])];
    const cache = cacheEntries(request.cache);
    if (policies.some((policy) => policy.rules?.some((rule) => !rule.selector))) {
      throw new BuildkitRpcError(3, 'Invalid source policy: missing selector');
    }
    const state = this.state(ref);
    if (state.timer) {clearTimeout(state.timer);}
    const controller = new AbortController();
    if (parentSignal?.aborted) {controller.abort();}
    const abort = (): void => controller.abort();
    const evaluator = this.policyEvaluator(request, policies, controller.signal);
    parentSignal?.addEventListener('abort', abort, { once: true });
    stream.once('close', () => controller.abort());
    const steps = state.progress;
    let directory: string | undefined;
    let dockerfile: Readonly<{ filename: string; data: Buffer; language: string }> | undefined;
    try {
      if (request.frontend === 'gateway.v0') {
        const result = await this.externalFrontend(request, controller.signal);
        if (!result.image) {throw new BuildkitRpcError(13, 'BuildKit frontend did not return an image');}
        onImage?.(result.image);
        onFrontend?.(result);
        return deferCompletion ? {} : await this.exportImage(result.image, request, controller.signal);
      }
      if (request.definition && !request.frontend) {
        const context = this.cacheContext(request.session, controller.signal);
        let native: readonly NativeCacheNode[] | undefined;
        const image = await solveLlbDefinition({ images: this.images, containers: this.containers, config: this.config, sessions: this.sessions,
          session: request.session ?? '', signal: controller.signal, steps, sourcePolicy: policies, ...(evaluator ? { evaluateSource: evaluator } : {}),
          ...((cache.imports.length || cache.exports.length) ? { nativeCache: {
            ...(cache.imports.length ? { import: nativeCacheImporter(context, cache.imports) } : {}),
            ...(cache.exports.length ? { exportMode: cache.exports.some((entry) => entry.attrs?.mode === 'max') ? 'max' as const : 'min' as const,
              onExport: (nodes: readonly NativeCacheNode[]) => {native = nodes;} } : {}),
          } } : {}) }, request.definition);
        if (native) {this.nativeCaches.set(image, native);}
        onImage?.(image);
        return deferCompletion ? {} : await this.exportImage(image, request, controller.signal);
      }
      if (request.frontend !== 'dockerfile.v0') {
        throw new BuildkitRpcError(12, 'Unsupported BuildKit frontend: ' + (request.frontend ?? ''));
      }
      if (!request.session) {throw new Error('BuildKit solve requires a local build session');}
      const attrs = request.frontendAttrs ?? {};
      validateCheckOption(attrs['build-arg:BUILDKIT_DOCKERFILE_CHECK'] ?? '');
      const provenance = provenanceOptions(attrs);
      const sbom = sbomOptions(attrs);
      const records: BuildAttestationRecord[] = [];
      directory = await mkdtemp(join(this.images.dataRoot, '.buildkit-'));
      const context = join(directory, 'context');
      const uploaded = await this.frontendContext(request.session, attrs, directory, controller.signal, policies, evaluator);
      const filename = (attrs.dockerfilekey ? undefined : uploaded?.filename) || attrs.filename || 'Dockerfile';
      const definition = await reportStep(steps, DEFINITION_STEP, '[internal] load build definition from ' + filename, async (step) => {
        const loaded = await this.readDefinition(request.session!, filename, directory!, controller.signal,
          attrs.dockerfilekey ? undefined : uploaded?.root, attrs.dockerfilekey);
        const size = Buffer.byteLength(loaded.content);
        step?.report({ id: 'transferring dockerfile:', current: size, done: true });
        return loaded;
      });
      dockerfile = { filename, data: Buffer.from(definition.content), language: 'Dockerfile' };
      const syntax = dockerfileFrontend(definition.content, attrs);
      if (syntax) {
        const result = await this.externalFrontend({ ...request, frontend: 'gateway.v0',
          frontendAttrs: { ...attrs, source: syntax.source, cmdline: syntax.cmdline } }, controller.signal);
        if (!result.image) {throw new BuildkitRpcError(13, 'BuildKit frontend did not return an image');}
        onImage?.(result.image);
        onFrontend?.(result);
        return deferCompletion ? {} : await this.exportImage(result.image, request, controller.signal);
      }
      const unsupported = unsupportedDockerfileCapability(attrs['frontend.caps']);
      if (unsupported) {throw new BuildkitRpcError(12, 'Unsupported Dockerfile frontend capability: ' + unsupported);}
      const values = (prefix: string): Record<string, string> => Object.fromEntries(Object.entries(attrs)
        .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]));
      const platforms = attrs.platform ? attrs.platform.split(',').map((value) => value.trim().toLowerCase()) : [undefined];
      if (platforms.some((platform) => platform !== undefined && !/^[a-z0-9_.-]+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?$/.test(platform))
        || new Set(platforms).size !== platforms.length) {throw new BuildkitRpcError(3, 'Invalid build platforms');}
      let ignore = definition.ignore;
      let completeContext: (() => Promise<void>) | undefined;
      const loadIgnore = async (): Promise<string> => {
        if (uploaded) {return ignore ?? await readFile(join(uploaded.root, '.dockerignore'), 'utf8').catch(() => '');}
        return ignore ??= await reportStep(steps, 'ignore', '[internal] load .dockerignore', async (step) => {
          const content = await this.readIgnoreFile(request.session!, join(directory!, 'ignore'), controller.signal);
          step?.report({ id: 'transferring context:', current: Buffer.byteLength(content), done: true });
          return content;
        });
      };
      const manifests: RegistryManifests = new Map();
      const registryAuth = this.registryCredentials(request.session);
      // A build for several platforms warns only once.
      const { warnings, error: mistake } = await checkDockerfile(definition.content, this.checkOptions(request.session,
        { ...attrs, ...(platforms[0] ? { platform: platforms[0] } : {}) }, values('build-arg:'), controller.signal,
        { dockerignore: loadIgnore, steps, manifests, registryAuth, ...(policies.length || evaluator ? { baseImage: async () => undefined } : {}) }));
      for (const { ruleName, description, detail, url, location } of warnings) {
        const line = location.ranges[0]?.start.line;
        steps.publish({ warnings: [{ vertex: steps.digest(DEFINITION_STEP), level: 1,
          short: Buffer.from(ruleName + ': ' + detail + (line ? ' (line ' + line + ')' : '')),
          detail: [Buffer.from(description)], url, info: dockerfile, ranges: location.ranges }] });
      }
      if (mistake !== undefined) {throw mistake;}
      if (!uploaded) {
        ignore = await loadIgnore();
        const exclude = dockerignorePatterns(ignore);
        const args = values('build-arg:');
        const used = platforms.map((platform) => usedContextPaths(definition.content, { buildArgs: args,
          ...(platform ? { platform } : {}), ...(attrs.target ? { target: attrs.target } : {}) }));
        const paths = used.every((list) => list !== undefined) ? [...new Set(used.flat())] : undefined;
        const receive = (follow: readonly string[]): Promise<void> => reportStep(steps, 'context', '[internal] load build context', async (step) => {
          const size = await this.sessions.receiveFiles(request.session!, 'context', context, follow, controller.signal, { exclude });
          step?.report({ id: 'transferring context:', current: size, done: true });
        });
        if (paths?.length === 0) {await mkdir(context);}
        else {await receive(paths ?? []);}
        if (paths) {
          let whole: Promise<void> | undefined;
          completeContext = () => whole ??= rm(context, { recursive: true, force: true }).then(() => receive([]));
        }
        // The client already left out the files that the patterns name.
        ignore = '';
      }
      const variants: StoredImage[] = [];
      const nativeVariants: Array<readonly NativeCacheNode[] | undefined> = [];
      const instructionKeys = new Set<string>();
      const exportInstructions = cache.exports.some((entry) => entry.attrs?.mode === 'max');
      const importInstructions = cache.imports.length
        ? registryInstructionImporter(this.cacheContext(request.session, controller.signal), cache.imports) : undefined;
      const importNative = cache.imports.length ? nativeCacheImporter(this.cacheContext(request.session, controller.signal), cache.imports) : undefined;
      for (const [index, platform] of platforms.entries()) {
        nativeVariants[index] = undefined;
        const record = provenance ? newProvenance(provenance, attrs, definition.content) : undefined;
        const platformDirectory = join(directory, 'platform-' + index);
        await mkdir(platformDirectory);
      const namedContexts = this.namedContexts(request.session, { ...attrs, ...(platform ? { platform } : {}) }, platformDirectory, controller.signal, policies, evaluator);
        const image = await buildImage(this.images, this.containers, this.config, { directory: uploaded?.root ?? context,
          ...(completeContext ? { complete: completeContext } : {}) }, {
        dockerfile: filename, dockerfileContent: definition.content, manifests,
        ...(ignore === undefined ? {} : { dockerignoreContent: ignore }),
        tags: [], quiet: false, buildkit: true, buildArgs: values('build-arg:'), labels: values('label:'),
        ...(cache.imports.length ? { remoteCache: (key: string) => importRegistryCache(
          this.cacheContext(request.session, controller.signal), cache.imports, key) } : {}),
        ...(importInstructions ? { remoteInstructionCache: importInstructions } : {}),
        ...((importNative || cache.exports.length) ? { nativeCache: {
          ...(importNative ? { import: importNative } : {}),
          ...(cache.exports.length ? { exportMode: cache.exports.some((entry) => entry.attrs?.mode === 'max') ? 'max' as const : 'min' as const,
            onExport: (nodes: readonly NativeCacheNode[]) => {nativeVariants[index] = nodes;} } : {}),
        } } : {}),
        ...(exportInstructions ? { onInstructionCache: (key: string) => {instructionKeys.add(key);} } : {}),
        ...(cache.exports.length ? { exportBuildCache: true } : {}),
        ...(Object.keys(namedContexts).length ? { namedContexts } : {}),
        ...(attrs.target ? { target: attrs.target } : {}), ...(platform ? { platform } : {}),
        ...(attrs['force-network-mode'] ? { networkMode: attrs['force-network-mode'] } : {}),
        buildSession: this.sessions.secretProvider(request.session), pull: attrs['image-resolve-mode'] === 'pull',
        registryAuth,
        ...(policies.length || evaluator ? { resolveSourceImage: async (reference: string, platform?: string) => {
          const [os, architecture, variant] = platform?.split('/') ?? [];
          return sourceImageReference(await evaluateSource(policies, evaluator, imageBuildSource(reference),
            os && architecture ? { os, architecture, ...(variant ? { variant } : {}) } : undefined));
        } } : {}),
        ...(record ? { onSourceImage: (reference: string, image: StoredImage) => recordImageMaterial(record, reference, image) } : {}),
        ...(!uploaded && (policies.length || evaluator) ? { authorizeBuildContext: async () => {
          const source = await evaluateSource(policies, evaluator, { identifier: 'local://context', attrs: {} });
          if (source.identifier !== 'local://context' || Object.keys(source.attrs).length) {
            throw new BuildkitRpcError(12, 'Unsupported local context conversion');
          }
        } } : {}),
        fetchRemoteSource: async (identifier, checksum, destination) => {
          const source = await evaluateSource(policies, evaluator, { identifier,
            attrs: { 'http.filename': urlFileName(new URL(identifier)) ?? UNNAMED_DOWNLOAD, ...(checksum ? { 'http.checksum': checksum } : {}) } });
          if (!/^https?:\/\//.test(source.identifier)) {throw new BuildkitRpcError(12, 'Unsupported HTTP source conversion');}
          return await httpSource({ images: this.images, containers: this.containers, config: this.config, sessions: this.sessions,
            session: request.session!, signal: controller.signal }, source.identifier, source.attrs, destination);
        },
        noCache: Object.hasOwn(attrs, 'no-cache') || !!evaluator || policies.some((policy) => !!policy.rules?.length), pruneStages: true, signal: controller.signal,
        onProgress: () => undefined, steps, ...(platforms.length > 1 ? { multiPlatform: true } : {}),
        });
        if (record) {record.finished = new Date().toISOString();}
        if (record || sbom) {
          const statements = sbom ? await scanSbom({ images: this.images, containers: this.containers, config: this.config,
            sessions: this.sessions, session: request.session, signal: controller.signal, policies, ...(evaluator ? { evaluateSource: evaluator } : {}) }, image, sbom) : undefined;
          records.push({ ...(record ? { provenance: record } : {}), ...(statements ? { sbom: statements } : {}) });
        }
        variants.push(image);
      }
      const image = variants.length > 1 ? await createImageIndex(this.images, variants) : variants[0]!;
      if (attrs['build-arg:SOURCE_DATE_EPOCH'] !== undefined) {this.sourceEpochs.set(image, attrs['build-arg:SOURCE_DATE_EPOCH']);}
      if (nativeVariants.length && nativeVariants.every((nodes) => nodes?.length)) {
        this.nativeCaches.set(image, nativeVariants.flatMap((nodes) => nodes ?? []));
      }
      if (records.length) {this.attestations.set(image, records);}
      if (exportInstructions) {this.instructionCaches.set(image, [...instructionKeys]);}
      onImage?.(image);
      return deferCompletion ? {} : await this.exportImage(image, request, controller.signal);
    } catch (error) {
      const lines = dockerfileLinesOf(error);
      if (lines && dockerfile) {withErrorDetails(error, [sourceDetail(dockerfile, [{ start: { line: lines.start }, end: { line: lines.end } }])]);}
      throw error;
    } finally {
      parentSignal?.removeEventListener('abort', abort);
      if (!deferCompletion) {this.completeState(ref, state);}
      if (directory) {await rm(directory, { recursive: true, force: true }).catch(() => undefined);}
    }
  }
}

type CacheRequest = Readonly<{
  filter?: readonly string[]; all?: boolean; keepDuration?: number;
  reservedSpace?: number; maxUsedSpace?: number; minFreeSpace?: number;
}>;

/** Reads containerd filters such as `id~=abc,type==regular` into the filters of the Engine API. */
function cacheFilters(filters: readonly string[] = []): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const selector of filters.flatMap((filter) => filter.split(','))) {
    if (!selector) {continue;}
    const match = /^([a-z]+)(?:(==|~=)(.*))?$/.exec(selector);
    const name = match?.[1] === 'parents' ? 'parent' : match?.[1] ?? '';
    const flag = ['inuse', 'shared', 'private'].includes(name);
    const pattern = match?.[2] === '~=';
    if (!match || !(flag || ['id', 'parent', 'type', 'description'].includes(name)) || (!flag && !match[2])
      || (pattern && !['id', 'parent', 'description'].includes(name))) {
      throw new BuildkitRpcError(3, 'Unsupported build cache filter: ' + selector);
    }
    const value = (match[3] ?? 'true').replace(/^"(.*)"$/, '$1');
    (result[name] ??= []).push(pattern ? value.replace(/^\^/, '') : value);
  }
  return result;
}

// Buildx reports status 13 (Internal) as a fault of the builder and exits with 100, so errors in the build itself need another one.
function grpcStatus(error: unknown): number {
  if (error instanceof BuildkitRpcError || error instanceof LlbError || error instanceof SourcePolicyError
    || error instanceof ProvenanceError) {return error.status;}
  // Clients put the name of every other status in front of the message. BuildKit has none for a build that failed.
  if (error instanceof InvalidImageReferenceError) {return 2;}
  if (error instanceof ImageEngineError) {return error.statusCode === 501 ? 12 : 2;}
  return 13;
}

function protoTimestamp(milliseconds: number): Readonly<{ seconds: number; nanos: number }> {
  const seconds = Math.floor(milliseconds / 1000);
  return { seconds, nanos: Math.floor((milliseconds - seconds * 1000) * 1e6) };
}

function writeGrpc(stream: ServerHttp2Stream, message: Buffer): void {
  if (!stream.destroyed && !stream.writableEnded) {stream.write(grpcFrame(message));}
}

function finishGrpc(stream: ServerHttp2Stream, status: number, message = '', details: readonly RpcDetail[] = []): void {
  if (stream.destroyed || stream.writableEnded) {return;}
  const encoded = details.length ? statusCodec.requestSerialize({ code: status, message, details }).toString('base64') : '';
  const trailers = { 'grpc-status': String(status), ...(message ? { 'grpc-message': encodeURIComponent(message) } : {}),
    // Clients limit the size of a header block. The message alone still says what went wrong.
    ...(encoded && encoded.length <= MAX_DETAILS_HEADER ? { 'grpc-status-details-bin': encoded } : {}) };
  // Without a message the status belongs in the only header block, which then has to end the stream.
  if (!stream.headersSent) {stream.respond({ ':status': 200, 'content-type': 'application/grpc', ...trailers }, { endStream: true }); return;}
  stream.once('wantTrailers', () => {if (!stream.destroyed) {stream.sendTrailers(trailers);}});
  stream.end();
}
