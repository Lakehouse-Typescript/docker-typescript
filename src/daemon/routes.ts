import { hostname, arch, platform, release, totalmem, availableParallelism } from 'node:os';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ApiVersionError, assertSupportedApiVersion, compareApiVersions, ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from '../engine/api-version.js';
import { type EngineConfig } from './config.js';
import { assertSupportedFilters, filterValues, matchesLabel, matchesLabelFilters, parseUntilFilter } from '../engine/filters.js';
import { type EngineState } from './state.js';
import { BuildCommandError, ImageEngineError } from '../images/errors.js';
import { imageReferenceDigest, imageReferenceTag, InvalidImageReferenceError, normalizeDigest, parseImageReference } from '../images/reference.js';
import { decodeRegistryAuthHeader } from '../images/registry-auth.js';
import { pullImage } from '../images/pull.js';
import { pushImage, pushImageByDigest } from '../images/push.js';
import { loadImageArchive, prepareImageArchive } from '../images/archive.js';
import { buildCacheUsage, buildImage, openRemoteBuildContext, openTextBuildContext, pruneBuildCache, type BuildCachePruneOptions, type BuildProgress, type RemoteBuildContext } from '../images/build.js';
import { ImageStore, type ImageRemovalResult } from '../images/store.js';
import { getImageAttestations } from '../images/attestations.js';
import { type ImagePullProgress, type ImageSummary, type OciDescriptor, type OciPlatform, type StoredImage } from '../images/types.js';
import { searchImages } from '../images/search.js';
import { inspectDistribution } from '../images/distribution.js';
import { authenticateRegistry } from '../images/login.js';
import { importImage } from '../images/import.js';
import { ContainerEngine, swarmFileDirectoryPrefix } from '../containers/engine.js';
import { buildRlimits } from '../containers/runtime.js';
import { discoverCdiDevices } from '../containers/cdi.js';
import { containerFilesystemChanges, containerPathStat, exportContainer, getContainerPathArchive, putContainerArchive } from '../containers/archive.js';
import { containerStats, previousCpuStats, type ContainerCpuSample } from '../containers/stats.js';
import { setTimeout as delay } from 'node:timers/promises';
import { eventMatches, type EngineEvent } from '../engine/events.js';
import { isJsonObject } from '../containers/store.js';
import { acceptWebSocket } from './websocket.js';
import { SwarmEngine } from '../swarm/engine.js';
import { SwarmControlServer } from '../swarm/control-server.js';
import type { SwarmWorkerAgent, WorkerTaskEnvelope, WorkerTaskStatus } from '../swarm/worker-agent.js';
import { expandSwarmContainerSpec, expandSwarmTemplate, swarmTemplateContext, type SwarmPayloadTemplateFunctions, type SwarmTemplateContext } from '../swarm/template.js';
import { PluginEngine } from '../plugins/engine.js';
import { BuildSessionManager } from './build-session.js';
import type { BuildkitControl } from './buildkit-control.js';
import { collectEngineSystemInfo } from './system-info.js';

const versionedPathPattern = /^\/v(\d+\.\d+)(\/.*|$)/;
const MAX_IMAGE_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_MANIFEST_BYTES = 64 * 1024 * 1024;

async function ensureSwarmIngressNetwork(containers: ContainerEngine, swarm: SwarmEngine): Promise<void> {
  if ((process.getuid?.() ?? 0) !== 0) {return;}
  const swarmInfo = await swarm.info();
  const dataPathPort = typeof asRecord(swarmInfo.cluster).DataPathPort === 'number'
    ? asRecord(swarmInfo.cluster).DataPathPort as number
    : 4789;
  let existing: Record<string, unknown> | undefined;
  try {existing = await containers.inspectNetwork('ingress');}
  catch (error) {
    if (statusCodeForError(error) !== 404) {throw error;}
  }
  if (existing) {
    if (existing.Driver === 'overlay' && existing.Scope === 'swarm' && existing.Ingress === true) {return;}
    throw new ImageEngineError(409, 'A network named ingress already exists with a different configuration');
  }
  await containers.createNetwork({
    Name: 'ingress',
    Driver: 'overlay',
    Scope: 'swarm',
    Ingress: true,
    Attachable: false,
    IPAM: { Driver: 'default' },
  }, 'active', dataPathPort);
}

export async function resumeSwarmTasks(
  config: EngineConfig,
  images: ImageStore,
  containers: ContainerEngine,
  swarm: SwarmEngine,
  plugins: PluginEngine,
): Promise<void> {
  const swarmInfo = await swarm.info();
  if (!swarmInfo.cluster) {return;}
  const localNodeId = String(asRecord(swarmInfo.swarm).NodeID ?? '');
  if (asRecord(swarmInfo.swarm).ControlAvailable === true) {await ensureSwarmIngressNetwork(containers, swarm);}
  const tasks = await swarm.listTasks({});
  for (const task of tasks) {
    if (String(task.NodeID ?? '') !== localNodeId) {continue;}
    const status = asRecord(task.Status);
    const containerId = taskContainerIdFromApi(task);
    const taskId = typeof task.ID === 'string' ? task.ID : '';
    if (status.State === 'preparing' && !containerId && taskId) {
      await swarm.updateTaskRuntime(taskId, { state: 'assigned', message: 'task resumed after daemon restart' });
      continue;
    }
    if (status.State !== 'starting' || !taskId) {continue;}
    if (asRecord(task.Spec).Runtime === 'plugin') {
      await swarm.updateTaskRuntime(taskId, { state: 'assigned', message: 'plugin task resumed after daemon restart' });
      continue;
    }
    if (!containerId) {
      await swarm.updateTaskRuntime(taskId, { state: 'assigned', message: 'task resumed after daemon restart' });
      continue;
    }
    try {
      const inspect = await containers.inspect(containerId);
      const containerState = asRecord(inspect.State);
      await swarm.updateTaskRuntime(taskId, {
        state: containerState.Running === true ? 'running' : 'failed',
        message: containerState.Running === true ? 'started' : 'container stopped during daemon restart',
        containerId,
        ...(typeof containerState.Pid === 'number' ? { pid: containerState.Pid } : {}),
        ...(typeof containerState.ExitCode === 'number' ? { exitCode: containerState.ExitCode } : {}),
      });
    } catch (error) {
      if (statusCodeForError(error) !== 404) {throw error;}
      await swarm.updateTaskRuntime(taskId, { state: 'failed', message: 'task container is no longer available', containerId });
    }
  }
  const currentTasks = await swarm.listTasks({});
  const pending = currentTasks.filter((task) => task.DesiredState === 'running'
    && task.Status !== undefined
    && asRecord(task.Status).State === 'assigned'
    && task.NodeID === localNodeId);
  if (pending.length > 0) {await startSwarmTasks(pending, swarm, images, containers, config, undefined, plugins);}
}

export function startSwarmTaskReconciler(
  config: EngineConfig,
  images: ImageStore,
  containers: ContainerEngine,
  swarm: SwarmEngine,
  plugins: PluginEngine,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) {return;}
    running = true;
    void (async () => {
      try {
        const swarmInfo = await swarm.info();
        if (!swarmInfo.cluster) {return;}
        const localNodeId = String(asRecord(swarmInfo.swarm).NodeID ?? '');
        await refreshSwarmTaskStatuses(await swarm.listTasks({}), swarm, containers, plugins);
        await swarm.reconcileTasks();
        const assigned = (await swarm.listTasks({})).filter((task) => task.DesiredState === 'running'
          && asRecord(task.Status).State === 'assigned'
          && task.NodeID === localNodeId);
        await startSwarmTasks(assigned, swarm, images, containers, config, undefined, plugins);
        if (asRecord(swarmInfo.swarm).ControlAvailable === true) {
          const activePluginTaskIds = (await swarm.listTasks({})).filter((task) => task.NodeID === localNodeId
            && task.DesiredState === 'running'
            && !['complete', 'failed', 'rejected', 'shutdown'].includes(String(asRecord(task.Status).State))
            && asRecord(task.Spec).Runtime === 'plugin')
            .flatMap((task) => typeof task.ID === 'string' ? [task.ID] : []);
          await plugins.releaseStaleSwarmTasks(activePluginTaskIds);
        }
      } catch (error) {
        console.error('Swarm task reconciliation failed:', errorMessage(error));
      } finally {
        running = false;
      }
    })();
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

export function createEngineRequestHandler(
  config: EngineConfig,
  state: EngineState,
  images: ImageStore,
  containers: ContainerEngine,
  swarm: SwarmEngine,
  swarmControl: SwarmControlServer,
  swarmWorker: SwarmWorkerAgent,
  plugins: PluginEngine,
  buildSessions: BuildSessionManager,
) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    void handleRequest(request, response, config, state, images, containers, swarm, swarmControl, swarmWorker, plugins, buildSessions).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
      }
      const statusCode = statusCodeForError(error);
      sendJson(response, statusCode, { message: errorMessage(error) });
    });
  };
}

export function createEngineUpgradeHandler(containers: ContainerEngine, buildSessions: BuildSessionManager, buildkit: BuildkitControl) {
  return (request: IncomingMessage, socket: Socket, head: Buffer): void => {
    socket.on('error', () => {if (!socket.destroyed) {socket.destroy();}});
    void handleUpgrade(request, socket, head, containers, buildSessions, buildkit).catch((error: unknown) => {
      if (socket.destroyed) {return;}
      const status = statusCodeForError(error);
      const reason = status === 400 ? 'Bad Request'
        : status === 404 ? 'Not Found'
          : status === 409 ? 'Conflict'
            : status === 413 ? 'Payload Too Large'
              : status === 426 ? 'Upgrade Required'
                : status === 503 ? 'Service Unavailable'
                : status === 501 ? 'Not Implemented' : 'Internal Server Error';
      const body = JSON.stringify({ message: errorMessage(error) });
      socket.end('HTTP/1.1 ' + status + ' ' + reason + '\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: '
        + Buffer.byteLength(body) + '\r\n\r\n' + body);
    });
  };
}

async function handleUpgrade(
  request: IncomingMessage,
  socket: Socket,
  head: Buffer,
  containers: ContainerEngine,
  buildSessions: BuildSessionManager,
  buildkit: BuildkitControl,
): Promise<void> {
  const requestUrl = new URL(request.url ?? '/', 'http://engine.local');
  const { path } = resolveApiPath(requestUrl.pathname);
  if (path === '/grpc') {
    buildkit.acceptUpgrade(request, socket, head);
    return;
  }
  if (path === '/session') {
    await buildSessions.acceptUpgrade(request, socket, head);
    return;
  }
  const attachMatch = /^\/containers\/(.+)\/attach$/.exec(path);
  if (request.method === 'POST' && attachMatch?.[1]) {
    if ((request.headers.upgrade ?? '').toLowerCase() !== 'tcp') {
      throw new RequestApiError(400, 'Container attach requires Upgrade: tcp');
    }
    const session = await containers.prepareAttach(decodePathParameter(attachMatch[1]), requestUrl.searchParams);
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: '
      + session.contentType + '\r\n\r\n');
    socket.pause();
    if (head.length > 0) {socket.unshift(head);}
    const controller = new AbortController();
    socket.once('close', () => controller.abort(new Error('Attach connection closed')));
    try {
      await session.run(socket, (bytes) => writeSocket(socket, bytes), controller.signal, () => controller.abort(new Error('Client detached')));
      if (!socket.destroyed) {socket.end();}
    } catch (error) {
      if (!socket.destroyed) {socket.destroy(error instanceof Error ? error : undefined);}
    }
    return;
  }

  const websocketAttachMatch = /^\/containers\/(.+)\/attach\/ws$/.exec(path);
  if (request.method === 'GET' && websocketAttachMatch?.[1]) {
    const session = await containers.prepareAttach(decodePathParameter(websocketAttachMatch[1]), requestUrl.searchParams);
    const transport = acceptWebSocket(request, socket, head);
    const controller = new AbortController();
    socket.once('close', () => controller.abort(new Error('Attach WebSocket closed')));
    try {
      await session.run(transport.input, transport.write, controller.signal, () => controller.abort(new Error('Client detached')));
      transport.close();
    } catch {
      if (!socket.destroyed) {socket.destroy();}
    }
    return;
  }

  const match = /^\/exec\/(.+)\/start$/.exec(path);
  if (request.method !== 'POST' || !match?.[1]) {throw new RequestApiError(404, 'page not found');}
  if (request.headers['transfer-encoding']) {
    throw new RequestApiError(400, 'Upgraded exec requests must use a Content-Length body');
  }
  const bodyLength = Number(request.headers['content-length'] ?? 0);
  if (!Number.isSafeInteger(bodyLength) || bodyLength < 0 || bodyLength > 8 * 1024 * 1024) {
    throw new RequestApiError(413, 'Exec start body exceeds the 8 MiB limit');
  }
  const { bodyBytes, remaining } = await readUpgradeBody(socket, head, bodyLength);
  let config: unknown = {};
  if (bodyBytes.length > 0) {
    try {config = JSON.parse(bodyBytes.toString('utf8')) as unknown;}
    catch {throw new RequestApiError(400, 'Request body is not valid JSON');}
  }
  if (!isJsonObject(config)) {throw new RequestApiError(400, 'Exec start configuration must be a JSON object');}
  await containers.startExecHijacked(decodePathParameter(match[1]), config, socket, remaining);
}

async function writeSocket(socket: Socket, bytes: Buffer): Promise<void> {
  if (socket.destroyed) {return;}
  if (!socket.write(bytes)) {await waitForStreamDrain(socket);}
}

async function waitForStreamDrain(stream: ServerResponse | Socket, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || stream.destroyed) {return;}
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain);
      stream.off('close', onClose);
      stream.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (): void => {cleanup(); resolve();};
    const onDrain = (): void => finish();
    const onClose = (): void => finish();
    const onAbort = (): void => finish();
    const onError = (error: Error): void => {cleanup(); reject(error);};
    stream.once('drain', onDrain);
    stream.once('close', onClose);
    stream.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readUpgradeBody(socket: Socket, initial: Buffer, length: number): Promise<Readonly<{ bodyBytes: Buffer; remaining: Buffer }>> {
  if (initial.length >= length) {
    socket.pause();
    return { bodyBytes: initial.subarray(0, length), remaining: initial.subarray(length) };
  }
  socket.pause();
  const chunks: Buffer[] = [initial];
  let received = initial.length;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose);};
    const onError = (error: Error): void => {cleanup(); reject(error);};
    const onClose = (): void => {cleanup(); reject(new RequestApiError(400, 'Connection closed before the exec start body was received'));};
    const onData = (chunk: Buffer): void => {
      chunks.push(Buffer.from(chunk));
      received += chunk.length;
      if (received >= length) {
        cleanup();
        socket.pause();
        const bytes = Buffer.concat(chunks, received);
        resolve({ bodyBytes: bytes.subarray(0, length), remaining: bytes.subarray(length) });
      }
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.resume();
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  config: EngineConfig,
  state: EngineState,
  images: ImageStore,
  containers: ContainerEngine,
  swarm: SwarmEngine,
  swarmControl: SwarmControlServer,
  swarmWorker: SwarmWorkerAgent,
  plugins: PluginEngine,
  buildSessions: BuildSessionManager,
): Promise<void> {
  const requestUrl = new URL(request.url ?? '/', 'http://engine.local');
  const { path, apiVersion } = resolveApiPath(requestUrl.pathname);
  setEngineHeaders(response, apiVersion);

  if (request.method === 'HEAD' && path === '/_ping') {
    response.statusCode = 200;
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end();
    return;
  }

  if (request.method === 'GET' && path === '/_ping') {
    response.statusCode = 200;
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end('OK');
    return;
  }

  if (request.method === 'GET' && path === '/version') {
    sendJson(response, 200, versionInfo(config));
    return;
  }

  if (request.method === 'GET' && path === '/info') {
    const [imageCount, containerList, swarmInfo, discoveredDevices, systemInfo] = await Promise.all([
      images.list(),
      containers.list(new URLSearchParams('all=1')),
      swarm.info(),
      compareApiVersions(apiVersion ?? ENGINE_API_VERSION, '1.50') >= 0
        ? discoverCdiDevices(config.cdiSpecDirs)
        : Promise.resolve(undefined),
      collectEngineSystemInfo(apiVersion ?? ENGINE_API_VERSION, containers.events.listenerCount),
    ]);
    sendJson(response, 200, engineInfo(
      config,
      state,
      imageCount.length,
      containerList,
      swarmInfo.swarm,
      swarmInfo.cluster,
      plugins.info(),
      systemInfo,
      compareApiVersions(apiVersion ?? ENGINE_API_VERSION, '1.46') >= 0 ? config.cdiSpecDirs : undefined,
      discoveredDevices,
    ));
    return;
  }

  if (request.method === 'GET' && path === '/plugins') {
    sendJson(response, 200, await plugins.list(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  if (request.method === 'GET' && path === '/plugins/privileges') {
    const remote = requestUrl.searchParams.get('remote');
    if (!remote) {throw new RequestApiError(400, 'remote is required');}
    sendJson(response, 200, await plugins.privileges(remote, headerValue(request.headers['x-registry-auth'])));
    return;
  }

  if (request.method === 'POST' && path === '/plugins/pull') {
    const remote = requestUrl.searchParams.get('remote');
    if (!remote) {throw new RequestApiError(400, 'remote is required');}
    const name = requestUrl.searchParams.get('name') ?? undefined;
    await plugins.pull(remote, name, await readPluginPrivilegesBody(request), headerValue(request.headers['x-registry-auth']));
    response.statusCode = 204;
    response.end();
    return;
  }

  if (request.method === 'POST' && path === '/plugins/create') {
    const name = requestUrl.searchParams.get('name');
    if (!name) {throw new RequestApiError(400, 'name is required');}
    await plugins.createFromArchive(name, request);
    response.statusCode = 204;
    response.end();
    return;
  }

  const pluginOperationMatch = /^\/plugins\/(.+)\/(json|enable|disable|upgrade|push|set)$/.exec(path);
  if (pluginOperationMatch?.[1] && pluginOperationMatch[2]) {
    const name = decodePathParameter(pluginOperationMatch[1]);
    const operation = pluginOperationMatch[2];
    if (operation === 'json' && request.method === 'GET') {
      sendJson(response, 200, await plugins.inspect(name));
      return;
    }
    if (operation === 'enable' && request.method === 'POST') {
      const timeout = parsePluginTimeout(requestUrl.searchParams.get('timeout'));
      await plugins.enable(name, timeout);
      sendJson(response, 200, {});
      return;
    }
    if (operation === 'disable' && request.method === 'POST') {
      await plugins.disable(name, parseBooleanParameter(requestUrl.searchParams.get('force')));
      sendJson(response, 200, {});
      return;
    }
    if (operation === 'upgrade' && request.method === 'POST') {
      const remote = requestUrl.searchParams.get('remote');
      if (!remote) {throw new RequestApiError(400, 'remote is required');}
      await plugins.upgrade(name, remote, await readPluginPrivilegesBody(request), headerValue(request.headers['x-registry-auth']));
      response.statusCode = 204;
      response.end();
      return;
    }
    if (operation === 'push' && request.method === 'POST') {
      await plugins.push(name, headerValue(request.headers['x-registry-auth']));
      sendJson(response, 200, {});
      return;
    }
    if (operation === 'set' && request.method === 'POST') {
      await plugins.set(name, await readJsonBody(request));
      response.statusCode = 204;
      response.end();
      return;
    }
  }

  const pluginDeleteMatch = /^\/plugins\/(.+)$/.exec(path);
  if (pluginDeleteMatch?.[1] && request.method === 'DELETE') {
    const removed = await plugins.remove(decodePathParameter(pluginDeleteMatch[1]), parseBooleanParameter(requestUrl.searchParams.get('force')));
    sendJson(response, 200, removed);
    return;
  }

  if (request.method === 'GET' && path === '/swarm') {
    sendJson(response, 200, await swarm.inspect());
    return;
  }

  if (request.method === 'POST' && path === '/swarm/join') {
    await swarm.join(await readJsonBody(request));
    swarmWorker.refresh();
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'POST' && path === '/swarm/init') {
    const nodeId = await swarm.init(await readJsonBody(request));
    try {
      await swarmControl.startIfActive();
      await ensureSwarmIngressNetwork(containers, swarm);
    }
    catch (error) {
      await swarmControl.stop().catch(() => undefined);
      await swarm.leave(true).catch(() => undefined);
      throw error;
    }
    sendJson(response, 200, nodeId);
    return;
  }

  if (request.method === 'POST' && path === '/swarm/leave') {
    await swarm.leave(parseBooleanParameter(requestUrl.searchParams.get('force')));
    swarmWorker.refresh();
    await swarmControl.stop();
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'POST' && path === '/swarm/update') {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    await swarm.update(version, await readJsonBody(request), {
      rotateWorkerToken: parseBooleanParameter(requestUrl.searchParams.get('rotateWorkerToken')),
      rotateManagerToken: parseBooleanParameter(requestUrl.searchParams.get('rotateManagerToken')),
      rotateManagerUnlockKey: parseBooleanParameter(requestUrl.searchParams.get('rotateManagerUnlockKey')),
    });
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'GET' && path === '/swarm/unlockkey') {
    sendJson(response, 200, await swarm.unlockKey());
    return;
  }

  if (request.method === 'POST' && path === '/swarm/unlock') {
    await swarm.unlock(await readJsonBody(request));
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'GET' && path === '/nodes') {
    sendJson(response, 200, await swarm.listNodes(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  const nodeMatch = /^\/nodes\/(.+)$/.exec(path);
  if (nodeMatch?.[1]) {
    const nodeId = decodePathParameter(nodeMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await swarm.inspectNode(nodeId));
      return;
    }
    if (request.method === 'DELETE') {
      await swarm.removeNode(nodeId, parseBooleanParameter(requestUrl.searchParams.get('force')));
      const swarmInfo = await swarm.info();
      if (swarmInfo.cluster && asRecord(swarmInfo.swarm).ControlAvailable === true) {await swarmControl.refreshNetworkPeers();}
      sendJson(response, 200, {});
      return;
    }
  }

  const nodeUpdateMatch = /^\/nodes\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && nodeUpdateMatch?.[1]) {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    await swarm.updateNode(decodePathParameter(nodeUpdateMatch[1]), version, await readJsonBody(request));
    await swarmControl.refreshNetworkPeers();
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'GET' && path === '/services') {
    const filters = decodeEventFilters(requestUrl.searchParams.get('filters'));
    const includeStatus = parseBooleanParameter(requestUrl.searchParams.get('status'));
    if (includeStatus) {await refreshSwarmTaskStatuses(await swarm.listTasks({}), swarm, containers, plugins);}
    sendJson(response, 200, await swarm.listServices(
      filters,
      includeStatus,
    ));
    return;
  }

  if (request.method === 'POST' && path === '/services/create') {
    const created = await swarm.createService(await readJsonBody(request));
    const service = await swarm.inspectService(created.ID);
    const serviceSpec = asRecord(service.Spec);
    try {
      if (asRecord(serviceSpec.TaskTemplate).Runtime !== 'plugin') {
        const serviceNetworking = await resolveSwarmTaskNetworking(
          asRecord(serviceSpec.TaskTemplate), serviceSpec, String(serviceSpec.Name ?? ''), containers, swarm,
        );
        await reserveSwarmServiceNetworkVirtualIPs(created.ID, serviceNetworking.networks, swarm, containers);
        await syncSwarmTaskNetworkReservations(serviceNetworking.networks, swarm, containers);
      }
    } catch (error) {
      await swarm.removeService(created.ID).catch((cleanupError: unknown) => {
        console.error('Failed to remove incomplete service:', created.ID, errorMessage(cleanupError));
      });
      throw error;
    }
    containers.events.emit('service', 'create', created.ID, { name: String(asRecord(service.Spec).Name ?? '') });
    const tasks = await swarm.scheduleService(created.ID);
    for (const task of tasks) {
      containers.events.emit('task', 'create', String(task.ID ?? ''), { name: String(task.Name ?? ''), service: created.ID });
    }
    const warnings = [...created.Warnings, ...await startSwarmTasks(
      tasks, swarm, images, containers, config, headerValue(request.headers['x-registry-auth']), plugins,
    )];
    sendJson(response, 201, { ID: created.ID, Warnings: warnings });
    return;
  }

  const serviceLogsMatch = /^\/services\/(.+)\/logs$/.exec(path);
  if (request.method === 'GET' && serviceLogsMatch?.[1]) {
    const reference = decodePathParameter(serviceLogsMatch[1]);
    await swarm.inspectService(reference);
    const tasks = await swarm.listTasks({ service: [reference] });
    const containerIds = tasks.map(taskContainerIdFromApi).filter((id): id is string => id !== undefined);
    await sendSwarmLogs(response, request, containers, containerIds, requestUrl.searchParams, apiVersion);
    return;
  }

  const serviceUpdateMatch = /^\/services\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && serviceUpdateMatch?.[1]) {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    const rollback = requestUrl.searchParams.get('rollback') === 'previous';
    const serviceReference = decodePathParameter(serviceUpdateMatch[1]);
    const previousTasks = await swarm.listTasks({ service: [serviceReference] });
    const networking: { value?: Awaited<ReturnType<typeof resolveSwarmTaskNetworking>> } = {};
    const oldContainerIds = await swarm.updateService(
      serviceReference, version, await readJsonBody(request), rollback,
      async (spec) => {
        if (asRecord(spec.TaskTemplate).Runtime !== 'plugin') {
          networking.value = await resolveSwarmTaskNetworking(
            asRecord(spec.TaskTemplate), spec, String(spec.Name ?? ''), containers, swarm,
          );
        }
      },
    );
    await removeSwarmContainers(containers, oldContainerIds);
    await releaseSwarmPluginTasks(previousTasks, plugins);
    const service = await swarm.inspectService(serviceReference);
    const serviceId = typeof service.ID === 'string' ? service.ID : decodePathParameter(serviceUpdateMatch[1]);
    if (networking.value) {
      await reserveSwarmServiceNetworkVirtualIPs(serviceId, networking.value.networks, swarm, containers);
      await syncSwarmTaskNetworkReservations(networking.value.networks, swarm, containers);
    }
    const tasks = await swarm.scheduleService(serviceId);
    const warnings = await startSwarmTasks(
      tasks, swarm, images, containers, config, headerValue(request.headers['x-registry-auth']), plugins,
    );
    containers.events.emit('service', 'update', serviceId, { name: String(asRecord(service.Spec).Name ?? '') });
    sendJson(response, 200, { Warnings: warnings });
    return;
  }

  const serviceMatch = /^\/services\/(.+)$/.exec(path);
  if (serviceMatch?.[1]) {
    const reference = decodePathParameter(serviceMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await swarm.inspectService(reference, parseBooleanParameter(requestUrl.searchParams.get('insertDefaults'))));
      return;
    }
    if (request.method === 'DELETE') {
      const service = await swarm.inspectService(reference);
      const serviceId = String(service.ID ?? reference);
      const serviceName = String(asRecord(service.Spec).Name ?? reference);
      const previousTasks = await swarm.listTasks({ service: [serviceId] });
      await removeSwarmContainers(containers, await swarm.removeService(reference));
      await releaseSwarmPluginTasks(previousTasks, plugins);
      await syncSwarmTaskNetworkReservations(await containers.listNetworks(new URLSearchParams()), swarm, containers);
      containers.events.emit('service', 'destroy', serviceId, { name: serviceName });
      sendJson(response, 200, {});
      return;
    }
  }

  if (request.method === 'GET' && path === '/tasks') {
    const tasks = await swarm.listTasks(decodeEventFilters(requestUrl.searchParams.get('filters')));
    await refreshSwarmTaskStatuses(tasks, swarm, containers, plugins);
    sendJson(response, 200, await swarm.listTasks(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  const taskLogsMatch = /^\/tasks\/(.+)\/logs$/.exec(path);
  if (request.method === 'GET' && taskLogsMatch?.[1]) {
    const reference = decodePathParameter(taskLogsMatch[1]);
    const task = await swarm.inspectTask(reference);
    const containerId = taskContainerIdFromApi(task);
    await sendSwarmLogs(response, request, containers, containerId ? [containerId] : [], requestUrl.searchParams, apiVersion);
    return;
  }

  const taskMatch = /^\/tasks\/(.+)$/.exec(path);
  if (request.method === 'GET' && taskMatch?.[1]) {
    const reference = decodePathParameter(taskMatch[1]);
    await refreshSwarmTaskStatuses([await swarm.inspectTask(reference)], swarm, containers, plugins);
    sendJson(response, 200, await swarm.inspectTask(reference));
    return;
  }

  if (request.method === 'GET' && path === '/secrets') {
    sendJson(response, 200, await swarm.listSecrets(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  if (request.method === 'POST' && path === '/secrets/create') {
    sendJson(response, 201, await swarm.createSecret(await readJsonBody(request)));
    return;
  }

  const secretUpdateMatch = /^\/secrets\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && secretUpdateMatch?.[1]) {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    await swarm.updateSecret(decodePathParameter(secretUpdateMatch[1]), version, await readJsonBody(request));
    sendJson(response, 200, {});
    return;
  }

  const secretMatch = /^\/secrets\/(.+)$/.exec(path);
  if (secretMatch?.[1]) {
    const reference = decodePathParameter(secretMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await swarm.inspectSecret(reference));
      return;
    }
    if (request.method === 'DELETE') {
      await swarm.removeSecret(reference);
      response.statusCode = 204;
      response.end();
      return;
    }
  }

  if (request.method === 'GET' && path === '/configs') {
    sendJson(response, 200, await swarm.listConfigs(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  if (request.method === 'POST' && path === '/configs/create') {
    sendJson(response, 201, await swarm.createConfig(await readJsonBody(request)));
    return;
  }

  const configUpdateMatch = /^\/configs\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && configUpdateMatch?.[1]) {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    await swarm.updateConfig(decodePathParameter(configUpdateMatch[1]), version, await readJsonBody(request));
    sendJson(response, 200, {});
    return;
  }

  const configMatch = /^\/configs\/(.+)$/.exec(path);
  if (configMatch?.[1]) {
    const reference = decodePathParameter(configMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await swarm.inspectConfig(reference));
      return;
    }
    if (request.method === 'DELETE') {
      await swarm.removeConfig(reference);
      response.statusCode = 204;
      response.end();
      return;
    }
  }

  if (request.method === 'POST' && path === '/auth') {
    const body = await readOptionalJsonBody(request);
    if (!isJsonObject(body)) {throw new RequestApiError(400, 'Authentication configuration must be a JSON object');}
    for (const key of ['username', 'password', 'auth', 'identitytoken', 'registrytoken', 'serveraddress']) {
      if (Object.hasOwn(body, key) && typeof body[key] !== 'string') {
        throw new RequestApiError(400, key + ' must be a string');
      }
    }
    const serverAddress = typeof body.serveraddress === 'string' ? body.serveraddress : undefined;
    const authHeader = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
    const auth = decodeRegistryAuthHeader(authHeader, serverAddress ?? 'docker.io');
    const controller = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!response.writableEnded) {controller.abort(new Error('Client closed the registry authentication connection'));}
    };
    response.once('close', abortOnDisconnect);
    try {
      const identityToken = await authenticateRegistry(auth, serverAddress, config.insecureRegistries, controller.signal);
      sendJson(response, 200, { Status: 'Login Succeeded', IdentityToken: identityToken });
    } finally {
      response.off('close', abortOnDisconnect);
    }
    return;
  }

  if (request.method === 'GET' && path === '/system/df') {
    sendJson(response, 200, await systemDataUsage(images, containers, requestUrl.searchParams));
    return;
  }

  if (request.method === 'GET' && path === '/events') {
    await streamEvents(request, response, containers.events, requestUrl.searchParams, apiVersion ?? ENGINE_API_VERSION);
    return;
  }

  if (request.method === 'GET' && path === '/containers/json') {
    sendJson(response, 200, await containers.list(requestUrl.searchParams));
    return;
  }

  const containerExecMatch = /^\/containers\/(.+)\/exec$/.exec(path);
  if (request.method === 'POST' && containerExecMatch?.[1]) {
    sendJson(response, 201, await containers.createExec(
      decodePathParameter(containerExecMatch[1]),
      await readJsonBody(request),
    ));
    return;
  }

  const execStartMatch = /^\/exec\/(.+)\/start$/.exec(path);
  if (request.method === 'POST' && execStartMatch?.[1]) {
    await containers.startExec(decodePathParameter(execStartMatch[1]), await readOptionalJsonBody(request), request, response);
    return;
  }

  const execResizeMatch = /^\/exec\/(.+)\/resize$/.exec(path);
  if (request.method === 'POST' && execResizeMatch?.[1]) {
    const height = parseConsoleDimension(requestUrl.searchParams.get('h'), 'h');
    const width = parseConsoleDimension(requestUrl.searchParams.get('w'), 'w');
    await containers.resizeExec(decodePathParameter(execResizeMatch[1]), height, width);
    response.statusCode = 200;
    response.end();
    return;
  }

  const execInspectMatch = /^\/exec\/(.+)\/json$/.exec(path);
  if (request.method === 'GET' && execInspectMatch?.[1]) {
    sendJson(response, 200, await containers.inspectExec(decodePathParameter(execInspectMatch[1])));
    return;
  }

  if (request.method === 'POST' && path === '/containers/create') {
    const body = await readJsonBody(request);
    sendJson(response, 201, await containers.create(
      body,
      requestUrl.searchParams.get('name') ?? undefined,
      requestUrl.searchParams.get('platform') ?? undefined,
    ));
    return;
  }

  if (request.method === 'POST' && path === '/containers/prune') {
    sendJson(response, 200, await pruneContainers(containers, requestUrl.searchParams));
    return;
  }

  if (request.method === 'GET' && path === '/volumes') {
    sendJson(response, 200, await containers.listVolumes(requestUrl.searchParams));
    return;
  }

  if (request.method === 'POST' && path === '/volumes/create') {
    sendJson(response, 201, await containers.createVolume(await readJsonBody(request)));
    return;
  }

  if (request.method === 'POST' && path === '/volumes/prune') {
    sendJson(response, 200, await containers.pruneVolumes(requestUrl.searchParams));
    return;
  }

  if (request.method === 'GET' && path === '/networks') {
    sendJson(response, 200, await containers.listNetworks(requestUrl.searchParams));
    return;
  }

  if (request.method === 'POST' && path === '/networks/create') {
    const body = await readJsonBody(request);
    const swarmInfo = await swarm.info();
    const swarmState = asRecord(swarmInfo.swarm).LocalNodeState;
    const dataPathPort = typeof asRecord(swarmInfo.cluster).DataPathPort === 'number'
      ? asRecord(swarmInfo.cluster).DataPathPort as number
      : 4789;
    sendJson(response, 201, await containers.createNetwork(body,
      swarmState === 'active' ? 'active' : swarmState === 'locked' ? 'locked' : 'inactive', dataPathPort));
    return;
  }

  if (request.method === 'POST' && path === '/networks/prune') {
    sendJson(response, 200, await containers.pruneNetworks(requestUrl.searchParams));
    return;
  }

  const networkAttachmentMatch = /^\/networks\/(.+)\/(connect|disconnect)$/.exec(path);
  if (request.method === 'POST' && networkAttachmentMatch?.[1]) {
    const reference = decodePathParameter(networkAttachmentMatch[1]);
    const body = await readJsonBody(request);
    if (networkAttachmentMatch[2] === 'connect') {await containers.connectNetwork(reference, body);}
    else {await containers.disconnectNetwork(reference, body);}
    response.statusCode = 200;
    response.end();
    return;
  }

  const networkMatch = /^\/networks\/(.+)$/.exec(path);
  if (networkMatch?.[1]) {
    const reference = decodePathParameter(networkMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await containers.inspectNetwork(reference));
      return;
    }
    if (request.method === 'DELETE') {
      await containers.removeNetwork(reference);
      response.statusCode = 204;
      response.end();
      return;
    }
  }

  const volumeMatch = /^\/volumes\/(.+)$/.exec(path);
  if (volumeMatch?.[1]) {
    const name = decodePathParameter(volumeMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await containers.inspectVolume(name));
      return;
    }
    if (request.method === 'DELETE') {
      await containers.removeVolume(name, parseBooleanParameter(requestUrl.searchParams.get('force')));
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'PUT') {
      const version = Number(requestUrl.searchParams.get('version'));
      if (!requestUrl.searchParams.has('version') || !Number.isSafeInteger(version) || version < 0) {
        throw new RequestApiError(400, 'version must be a non-negative integer');
      }
      const body = await readJsonBody(request);
      if (!isJsonObject(body) || (body.Spec !== undefined && !isJsonObject(body.Spec))) {
        throw new RequestApiError(400, 'Volume update must contain an optional Spec object');
      }
      await containers.updateVolume(name);
      return;
    }
  }

  const containerInspectMatch = /^\/containers\/(.+)\/json$/.exec(path);
  if (request.method === 'GET' && containerInspectMatch?.[1]) {
    sendJson(response, 200, await containers.inspect(
      decodePathParameter(containerInspectMatch[1]),
      parseBooleanParameter(requestUrl.searchParams.get('size')),
    ));
    return;
  }

  const containerAttachMatch = /^\/containers\/(.+)\/attach$/.exec(path);
  if (request.method === 'POST' && containerAttachMatch?.[1]) {
    const session = await containers.prepareAttach(decodePathParameter(containerAttachMatch[1]), requestUrl.searchParams);
    const controller = new AbortController();
    const abort = (): void => {if (!response.writableEnded) {controller.abort(new Error('Attach connection closed'));}};
    request.once('aborted', abort);
    response.once('close', abort);
    response.statusCode = 200;
    response.setHeader('Content-Type', session.contentType);
    response.setHeader('Connection', 'close');
    response.flushHeaders();
    try {
      await session.run(request, async (bytes) => {
        if (response.destroyed || response.writableEnded) {return;}
        if (!response.write(bytes)) {await waitForStreamDrain(response, controller.signal);}
      }, controller.signal, () => controller.abort(new Error('Client detached')));
    } finally {
      request.off('aborted', abort);
      response.off('close', abort);
      if (!response.writableEnded && !response.destroyed) {response.end();}
    }
    return;
  }

  const containerAttachWebSocketMatch = /^\/containers\/(.+)\/attach\/ws$/.exec(path);
  if (request.method === 'GET' && containerAttachWebSocketMatch?.[1]) {
    throw new RequestApiError(400, 'WebSocket upgrade is required');
  }

  const containerLogsMatch = /^\/containers\/(.+)\/logs$/.exec(path);
  if (request.method === 'GET' && containerLogsMatch?.[1]) {
    const contentType = logStreamContentType(await containers.hasTerminal(decodePathParameter(containerLogsMatch[1])), apiVersion);
    const follow = parseBooleanParameter(requestUrl.searchParams.get('follow'));
    if (follow) {
      await containers.validateLogs(decodePathParameter(containerLogsMatch[1]), requestUrl.searchParams);
      const controller = new AbortController();
      const abort = (): void => {if (!response.writableEnded) {controller.abort(new Error('Log stream connection closed'));}};
      request.once('aborted', abort);
      response.once('close', abort);
      response.statusCode = 200;
      response.setHeader('Content-Type', contentType);
      response.setHeader('Connection', 'close');
      response.flushHeaders();
      try {
        for await (const chunk of containers.streamLogs(decodePathParameter(containerLogsMatch[1]), requestUrl.searchParams, controller.signal)) {
          if (controller.signal.aborted || response.destroyed) {break;}
          if (!response.write(chunk)) {await waitForStreamDrain(response, controller.signal);}
        }
      } finally {
        request.off('aborted', abort);
        response.off('close', abort);
        if (!response.writableEnded && !response.destroyed) {response.end();}
      }
      return;
    }
    const content = await containers.logs(decodePathParameter(containerLogsMatch[1]), requestUrl.searchParams);
    response.statusCode = 200;
    response.setHeader('Content-Type', contentType);
    response.end(content);
    return;
  }

  const containerTopMatch = /^\/containers\/(.+)\/top$/.exec(path);
  if (request.method === 'GET' && containerTopMatch?.[1]) {
    sendJson(response, 200, await containers.top(decodePathParameter(containerTopMatch[1]), requestUrl.searchParams.get('ps_args') ?? '-ef'));
    return;
  }

  const containerResizeMatch = /^\/containers\/(.+)\/resize$/.exec(path);
  if (request.method === 'POST' && containerResizeMatch?.[1]) {
    const height = parseConsoleDimension(requestUrl.searchParams.get('h'), 'h');
    const width = parseConsoleDimension(requestUrl.searchParams.get('w'), 'w');
    await containers.resize(decodePathParameter(containerResizeMatch[1]), height, width);
    response.statusCode = 200;
    response.end();
    return;
  }

  const containerStatsMatch = /^\/containers\/(.+)\/stats$/.exec(path);
  if (request.method === 'GET' && containerStatsMatch?.[1]) {
    const container = await containers.containers.get(decodePathParameter(containerStatsMatch[1]));
    const stream = parseBooleanParameter(requestUrl.searchParams.get('stream') ?? 'true');
    const oneShot = parseBooleanParameter(requestUrl.searchParams.get('one-shot'));
    if (!container.state.running || container.state.restarting) {
      sendJson(response, 200, { id: container.id, name: '/' + container.name, os_type: 'linux' });
      return;
    }
    let prior: ContainerCpuSample | undefined = !stream && !oneShot ? await previousCpuStats(container) : undefined;
    if (!stream && !oneShot) {await delay(1_000);}
    response.statusCode = 200;
    response.setHeader('Content-Type', 'application/json');
    if (!stream) {
      const current = await containers.containers.get(container.id).catch(() => undefined);
      if (!current?.state.running || current.state.restarting) {
        response.end(JSON.stringify({ id: container.id, name: '/' + container.name, os_type: 'linux' }));
      } else {
        response.end(JSON.stringify(await containerStats(current, current.state.pid === container.state.pid ? prior : undefined)));
      }
      return;
    }
    let current = container;
    while (!response.destroyed && !request.destroyed) {
      const sample = await containerStats(current, prior);
      response.write(JSON.stringify(sample) + '\n');
      prior = { read: sample.read as string, cpu_stats: sample.cpu_stats as Record<string, unknown> };
      await delay(1_000);
      const updated = await containers.containers.get(container.id).catch(() => undefined);
      if (!updated?.state.running || updated.state.restarting) {break;}
      if (updated.state.pid !== current.state.pid) {prior = undefined;}
      current = updated;
    }
    response.end();
    return;
  }

  const containerArchiveMatch = /^\/containers\/(.+)\/archive$/.exec(path);
  if (containerArchiveMatch?.[1]) {
    const reference = decodePathParameter(containerArchiveMatch[1]);
    const container = await containers.containers.get(reference);
    const containerPath = requestUrl.searchParams.get('path');
    if (!containerPath) {throw new RequestApiError(400, 'path is required');}
    if (request.method === 'HEAD') {
      response.statusCode = 200;
      response.setHeader('X-Docker-Container-Path-Stat', await containerPathStat(container, containerPath));
      response.end();
      return;
    }
    if (request.method === 'GET') {
      const archive = await getContainerPathArchive(container, containerPath);
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/x-tar');
      response.setHeader('X-Docker-Container-Path-Stat', archive.stat);
      await Promise.all([pipeline(archive.source, response), archive.finished]);
      return;
    }
    if (request.method === 'PUT') {
      await putContainerArchive(
        container,
        containerPath,
        request,
        containers.containers.dataRoot,
        parseBooleanParameter(requestUrl.searchParams.get('copyUIDGID')),
        parseBooleanParameter(requestUrl.searchParams.get('noOverwriteDirNonDir')),
      );
      response.statusCode = 200;
      response.end();
      return;
    }
  }

  const containerExportMatch = /^\/containers\/(.+)\/export$/.exec(path);
  if (request.method === 'GET' && containerExportMatch?.[1]) {
    const container = await containers.containers.get(decodePathParameter(containerExportMatch[1]));
    const archive = await exportContainer(container);
    response.statusCode = 200;
    response.setHeader('Content-Type', 'application/octet-stream');
    await Promise.all([pipeline(archive.source, response), archive.finished]);
    return;
  }

  const containerChangesMatch = /^\/containers\/(.+)\/changes$/.exec(path);
  if (request.method === 'GET' && containerChangesMatch?.[1]) {
    const container = await containers.containers.get(decodePathParameter(containerChangesMatch[1]));
    sendJson(response, 200, await containerFilesystemChanges(containers.images, container));
    return;
  }

  const containerWaitMatch = /^\/containers\/(.+)\/wait$/.exec(path);
  if (request.method === 'POST' && containerWaitMatch?.[1]) {
    const condition = requestUrl.searchParams.get('condition')?.trim() || 'not-running';
    if (condition !== 'not-running' && condition !== 'next-exit' && condition !== 'removed') {
      throw new RequestApiError(400, 'condition must be not-running, next-exit, or removed');
    }
    const controller = new AbortController();
    const abort = (): void => {if (!response.writableEnded) {controller.abort(new Error('Container wait connection closed'));}};
    request.once('aborted', abort);
    response.once('close', abort);
    try {
      const result = await containers.wait(decodePathParameter(containerWaitMatch[1]), condition, controller.signal, () => {
        response.statusCode = 200;
        response.setHeader('Content-Type', 'application/json');
        response.flushHeaders();
      });
      if (!response.destroyed) {response.end(JSON.stringify(result));}
    } catch (error) {
      if (!controller.signal.aborted) {throw error;}
    } finally {
      request.off('aborted', abort);
      response.off('close', abort);
    }
    return;
  }

  const containerUpdateMatch = /^\/containers\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && containerUpdateMatch?.[1]) {
    sendJson(response, 200, await containers.update(decodePathParameter(containerUpdateMatch[1]), await readJsonBody(request)));
    return;
  }

  const containerActionMatch = /^\/containers\/(.+)\/(start|stop|restart|kill|pause|unpause|rename)$/.exec(path);
  if (containerActionMatch?.[1] && containerActionMatch[2]) {
    const reference = decodePathParameter(containerActionMatch[1]);
    const action = containerActionMatch[2];
    if (request.method === 'POST') {
      const timeout = requestUrl.searchParams.has('t')
        ? parseStopTimeoutParameter(requestUrl.searchParams.get('t'))
        : undefined;
      const signal = requestUrl.searchParams.get('signal') ?? undefined;
      if (action === 'start') {await containers.start(reference);}
      else if (action === 'stop') {await containers.stop(reference, signal, timeout);}
      else if (action === 'restart') {await containers.restart(reference, signal, timeout);}
      else if (action === 'kill') {await containers.kill(reference, requestUrl.searchParams.get('signal') ?? 'SIGKILL');}
      else if (action === 'pause') {await containers.pause(reference);}
      else if (action === 'unpause') {await containers.unpause(reference);}
      else if (action === 'rename') {
        const name = requestUrl.searchParams.get('name');
        if (!name) {throw new RequestApiError(400, 'name is required');}
        await containers.rename(reference, name);
      }
      response.statusCode = action === 'start' ? 204 : 204;
      response.end();
      return;
    }
  }

  const containerDeleteMatch = /^\/containers\/(.+)$/.exec(path);
  if (request.method === 'DELETE' && containerDeleteMatch?.[1]) {
    const force = parseBooleanParameter(requestUrl.searchParams.get('force'));
    const removeVolumes = parseBooleanParameter(requestUrl.searchParams.get('v'));
    await containers.remove(decodePathParameter(containerDeleteMatch[1]), force, removeVolumes);
    response.statusCode = 204;
    response.end();
    return;
  }

  if (request.method === 'POST' && path === '/commit') {
    const reference = requestUrl.searchParams.get('container');
    if (!reference) {throw new RequestApiError(400, 'container is required');}
    const config = await readOptionalJsonBody(request);
    if (!isJsonObject(config)) {throw new RequestApiError(400, 'Container configuration must be a JSON object');}
    const pause = requestUrl.searchParams.has('pause') ? parseBooleanParameter(requestUrl.searchParams.get('pause')) : true;
    sendJson(response, 201, await containers.commitImage(reference, {
      ...(requestUrl.searchParams.has('repo') ? { repository: requestUrl.searchParams.get('repo')! } : {}),
      ...(requestUrl.searchParams.has('tag') ? { tag: requestUrl.searchParams.get('tag')! } : {}),
      ...(requestUrl.searchParams.has('author') ? { author: requestUrl.searchParams.get('author')! } : {}),
      ...(requestUrl.searchParams.has('comment') ? { comment: requestUrl.searchParams.get('comment')! } : {}),
      ...(requestUrl.searchParams.has('changes') ? { changes: requestUrl.searchParams.getAll('changes').join('\n') } : {}),
      config,
    }, pause));
    return;
  }

  if (request.method === 'GET' && path === '/images/json') {
    const sharedSize = parseBooleanParameter(requestUrl.searchParams.get('shared-size'));
    const showDigests = parseBooleanParameter(requestUrl.searchParams.get('digests'));
    const showManifests = parseBooleanParameter(requestUrl.searchParams.get('manifests'));
    const includeIdentity = parseBooleanParameter(requestUrl.searchParams.get('identity'));
    if (includeIdentity && !showManifests) {throw new RequestApiError(400, 'identity requires manifests=true');}
    const [metadata, containerCounts] = await Promise.all([
      images.listMetadata({ sharedSize, includeManifests: showManifests }),
      containers.containers.imageUsageCounts(),
    ]);
    const recordsById = new Map(metadata.records.map((record) => [record.id, record]));
    const descriptors = new Map<string, Promise<Record<string, unknown>>>();
    const output: Array<Record<string, unknown>> = [];
    for (const summary of filterImageSummaries(metadata.summaries, requestUrl.searchParams)) {
      const record = recordsById.get(summary.Id);
      const entry: Record<string, unknown> = {
        ...summary,
        RepoDigests: showDigests ? summary.RepoDigests : [],
        Containers: containerCounts.get(summary.Id) ?? 0,
      };
      const indexDigest = metadata.indexDigests.get(summary.Id);
      if (indexDigest) {
        let descriptor = descriptors.get(indexDigest);
        if (!descriptor) {
          descriptor = imageIndexDescriptor(images, indexDigest);
          descriptors.set(indexDigest, descriptor);
        }
        entry.Descriptor = await descriptor;
      }
      if (showManifests && record) {entry.Manifests = await imageManifestSummaries(images, record);}
      output.push(entry);
    }
    sendJson(response, 200, output);
    return;
  }

  if (request.method === 'GET' && path === '/images/search') {
    const term = requestUrl.searchParams.get('term');
    if (term === null) {throw new RequestApiError(400, 'term is required');}
    const limit = parseIntegerParameter(requestUrl.searchParams.get('limit'), 25, 'limit');
    sendJson(response, 200, await searchImages(term, {
      limit,
      ...(requestUrl.searchParams.has('filters') ? { filters: requestUrl.searchParams.get('filters') ?? '' } : {}),
    }));
    return;
  }

  const distributionInspectMatch = /^\/distribution\/(.+)\/json$/.exec(path);
  if (request.method === 'GET' && distributionInspectMatch?.[1]) {
    const name = decodePathParameter(distributionInspectMatch[1]);
    const reference = parseImageReference(name);
    const auth = decodeRegistryAuthHeader(headerValue(request.headers['x-registry-auth']), reference.registry);
    const controller = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!response.writableEnded) {controller.abort(new Error('Client closed the distribution inspection connection'));}
    };
    response.once('close', abortOnDisconnect);
    try {
      sendJson(response, 200, await inspectDistribution(name, {
        insecureRegistries: config.insecureRegistries,
        ...(auth ? { auth } : {}),
        signal: controller.signal,
      }));
    } finally {
      response.off('close', abortOnDisconnect);
    }
    return;
  }

  if (request.method === 'POST' && path === '/images/prune') {
    const result = await pruneImages(images, containers, requestUrl.searchParams, plugins);
    for (const item of result.ImagesDeleted) {
      if (item.Deleted) {containers.events.emit('image', 'delete', item.Deleted, {});}
      if (item.Untagged) {containers.events.emit('image', 'untag', item.Untagged, { name: item.Untagged });}
    }
    if (result.ImagesDeleted.length > 0) {containers.events.emit('image', 'prune', '', { count: String(result.ImagesDeleted.length) });}
    sendJson(response, 200, result);
    return;
  }

  if (request.method === 'POST' && path === '/images/create') {
    await handleImageCreate(request, response, config, images, requestUrl, containers.events);
    return;
  }

  if (request.method === 'POST' && path === '/build/prune') {
    sendJson(response, 200, await pruneBuildCache(images.dataRoot, parseBuildCachePruneOptions(requestUrl.searchParams)));
    return;
  }

  if (request.method === 'POST' && path === '/build') {
    await handleImageBuild(request, response, config, images, containers, plugins, buildSessions, requestUrl);
    return;
  }

  if (request.method === 'POST' && path === '/images/load') {
    parseBooleanParameter(requestUrl.searchParams.get('quiet'));
    const loaded = await loadImageArchive(images, request, requestUrl.searchParams.getAll('platform'));
    const seenTargets = new Set<string>();
    for (const image of loaded) {
      const target = image.indexDigest ?? image.id;
      for (const name of image.tags.length ? image.tags : [target]) {
        const key = target + '\0' + name;
        if (seenTargets.has(key)) {continue;}
        seenTargets.add(key);
        containers.events.emit('image', 'load', target, { name });
      }
    }
    response.statusCode = 200;
    response.setHeader('Content-Type', 'application/json');
    const seenNames = new Set<string>();
    for (const image of loaded) {
      const names = image.tags.length > 0 ? image.tags : [image.indexDigest ?? image.id];
      for (const name of names) {
        if (seenNames.has(name)) {continue;}
        seenNames.add(name);
        response.write(JSON.stringify({ stream: (image.tags.length ? 'Loaded image: ' : 'Loaded image ID: ') + name + '\n' }) + '\n');
      }
    }
    response.end();
    return;
  }

  if (request.method === 'GET' && path === '/images/get') {
    await handleImageGet(response, images, requestUrl.searchParams.getAll('names'), requestUrl.searchParams.get('platform') ?? undefined);
    return;
  }

  const imagePushMatch = /^\/images\/(.+)\/push$/.exec(path);
  if (request.method === 'POST' && imagePushMatch?.[1]) {
    await handleImagePush(request, response, config, images, requestUrl, imagePushMatch[1], containers.events);
    return;
  }

  const imageGetMatch = /^\/images\/(.+)\/get$/.exec(path);
  if (request.method === 'GET' && imageGetMatch?.[1]) {
    await handleImageGet(response, images, [decodePathParameter(imageGetMatch[1])], requestUrl.searchParams.get('platform') ?? undefined);
    return;
  }

  const imageInspectMatch = /^\/images\/(.+)\/json$/.exec(path);
  if (request.method === 'GET' && imageInspectMatch?.[1]) {
    const manifests = parseBooleanParameter(requestUrl.searchParams.get('manifests'));
    const platformValue = requestUrl.searchParams.get('platform');
    if (manifests && platformValue !== null) {throw new RequestApiError(400, 'manifests and platform cannot be used together');}
    const requested = await images.find(decodePathParameter(imageInspectMatch[1]));
    const variants = requested.indexDigest ? await images.indexVariants(requested.indexDigest) : [requested];
    const image = selectImageInspectVariant(variants, platformValue);
    const result = await images.inspect(image.id);
    if (requested.indexDigest) {
      const index = await images.readIndex(requested.indexDigest!);
      result.RepoTags = index?.tags ?? [];
      result.RepoDigests = index?.repoDigests ?? [];
    }
    if (image.indexDigest) {result.Descriptor = await imageIndexDescriptor(images, image.indexDigest);}
    if (manifests) {result.Manifests = await imageManifestSummaries(images, image);}
    sendJson(response, 200, result);
    return;
  }

  const imageAttestationsMatch = /^\/images\/(.+)\/attestations$/.exec(path);
  if (request.method === 'GET' && imageAttestationsMatch?.[1]) {
    const platforms = requestUrl.searchParams.getAll('platform');
    if (platforms.length > 1) {throw new RequestApiError(400, 'Only one platform may be selected');}
    sendJson(response, 200, await getImageAttestations(images, decodePathParameter(imageAttestationsMatch[1]), {
      ...(platforms[0] !== undefined ? { platform: platforms[0] } : {}),
      types: requestUrl.searchParams.getAll('type'),
      includeStatement: parseBooleanParameter(requestUrl.searchParams.get('statement')),
    }));
    return;
  }

  const imageHistoryMatch = /^\/images\/(.+)\/history$/.exec(path);
  if (request.method === 'GET' && imageHistoryMatch?.[1]) {
    sendJson(response, 200, await images.history(decodePathParameter(imageHistoryMatch[1])));
    return;
  }

  const imageTagMatch = /^\/images\/(.+)\/tag$/.exec(path);
  if (request.method === 'POST' && imageTagMatch?.[1]) {
    const repository = requestUrl.searchParams.get('repo');
    if (!repository) {
      throw new RequestApiError(400, 'repo is required');
    }
    const tag = requestUrl.searchParams.get('tag') ?? undefined;
    const source = await images.find(decodePathParameter(imageTagMatch[1]));
    await images.tag(decodePathParameter(imageTagMatch[1]), repository, tag);
    const tagged = parseImageReference(repository, tag);
    containers.events.emit('image', 'tag', source.id, { name: imageReferenceTag(tagged) });
    response.statusCode = 201;
    response.end();
    return;
  }

  const imageDeleteMatch = /^\/images\/(.+)$/.exec(path);
  if (request.method === 'DELETE' && imageDeleteMatch?.[1]) {
    const reference = decodePathParameter(imageDeleteMatch[1]);
    const image = await images.find(reference);
    const force = parseBooleanParameter(requestUrl.searchParams.get('force'));
    const noPrune = parseBooleanParameter(requestUrl.searchParams.get('noprune'));
    const candidates = await images.removalCandidates(reference, image);
    const parents = new Map<string, string>();
    if (!noPrune) {
      for (const id of candidates) {
        const candidate = id === image.id ? image : await images.find(id);
        if (candidate.parentId) {parents.set(id, candidate.parentId);}
      }
    }
    const retainUnreferenced = candidates.length > 0 && force && !/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(reference)
      && (await Promise.all(candidates.map((id) => containers.isImageInUse(id)))).some(Boolean);
    if (candidates.length > 0 && !retainUnreferenced) {
      await containers.prepareImageRemoval(candidates, force);
    }
    const removed = [...await images.remove(reference, force, retainUnreferenced)];
    if (!noPrune) {removed.push(...await pruneImageParents(images, containers, removed, parents));}
    for (const item of removed) {
      if (item.Untagged) {containers.events.emit('image', 'untag', image.id, { name: item.Untagged });}
      if (item.Deleted) {containers.events.emit('image', 'delete', item.Deleted, {});}
    }
    sendJson(response, 200, removed);
    return;
  }

  if (request.method === 'GET' && path === '/') {
    sendJson(response, 200, { message: 'Docker TypeScript Engine API' });
    return;
  }

  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(request.method ?? '')) {
    response.setHeader('Allow', 'GET, HEAD, POST, PUT, DELETE');
    sendJson(response, 405, { message: 'Method not allowed' });
    return;
  }

  sendJson(response, 404, { message: 'page not found' });
}

async function streamEvents(
  request: IncomingMessage,
  response: ServerResponse,
  events: ContainerEngine['events'],
  query: URLSearchParams,
  apiVersion: string,
): Promise<void> {
  const since = query.has('since') ? parseEventTimestamp(query.get('since')!, 'since') : undefined;
  const until = query.has('until') ? parseEventTimestamp(query.get('until')!, 'until') : undefined;
  const filters = decodeEventFilters(query.get('filters'));
  const queue: EngineEvent[] = [];
  let wake: (() => void) | undefined;
  const history = since === undefined ? [] : events.since(since)
    .filter((event) => until === undefined || event.timeNano <= until)
    .map((event) => eventForApiVersion(event, apiVersion))
    .filter((event) => eventMatches(event, filters));
  const unsubscribe = events.subscribe((rawEvent) => {
    const event = eventForApiVersion(rawEvent, apiVersion);
    if ((since === undefined || event.timeNano >= since) && (until === undefined || event.timeNano <= until) && eventMatches(event, filters)) {
      queue.push(event);
      wake?.();
      wake = undefined;
    }
  });
  response.statusCode = 200;
  response.setHeader('Content-Type', 'application/jsonl');
  response.setHeader('Cache-Control', 'no-cache');
  response.flushHeaders();
  const onClose = (): void => {wake?.();};
  response.once('close', onClose);
  try {
    for (const event of history) {await writeEvent(response, event);}
    while (!response.destroyed) {
      while (queue.length > 0 && !response.destroyed) {
        const event = queue.shift()!;
        await writeEvent(response, event);
      }
      if (until !== undefined && Date.now() * 1_000_000 >= until) {break;}
      let timer: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (until !== undefined) {
            const waitMs = Math.min(2_147_483_647, Math.max(0, (until - Date.now() * 1_000_000) / 1_000_000));
            timer = setTimeout(resolve, waitMs);
          }
        });
      } finally {
        wake = undefined;
        if (timer) {clearTimeout(timer);}
      }
    }
  } finally {
    response.off('close', onClose);
    unsubscribe();
    if (!response.destroyed && !response.writableEnded) {response.end();}
  }
}

function eventForApiVersion(event: EngineEvent, apiVersion: string): EngineEvent {
  if (compareApiVersions(apiVersion, '1.57') >= 0 || !Object.hasOwn(event.Actor.Attributes, 'restarting')) {return event;}
  const { restarting: _restarting, ...attributes } = event.Actor.Attributes;
  return { ...event, Actor: { ...event.Actor, Attributes: attributes } };
}

async function startSwarmTasks(
  tasks: readonly Record<string, unknown>[],
  swarm: SwarmEngine,
  images: ImageStore,
  containers: ContainerEngine,
  config: EngineConfig,
  registryAuthHeader: string | undefined,
  plugins: PluginEngine,
): Promise<string[]> {
  const warnings: string[] = [];
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  for (const task of tasks) {
    const taskId = typeof task.ID === 'string' ? task.ID : '';
    const nodeId = typeof task.NodeID === 'string' ? task.NodeID : '';
    if (!taskId || !nodeId || nodeId !== localNodeId) {continue;}
    try {
      const taskService = await swarm.inspectService(String(task.ServiceID ?? ''));
      const serviceSpec = asRecord(taskService.Spec);
      const result = await executeSwarmTask(task, serviceSpec, {
        swarm,
        images,
        containers,
        plugins,
        config,
        ...(registryAuthHeader !== undefined ? { registryAuthHeader } : {}),
        claimTask: () => swarm.claimTask(taskId),
        updateTaskRuntime: async (id, value) => {
          await swarm.updateTaskRuntime(id, value);
          await syncSwarmTaskNetworkReservations(await containers.listNetworks(new URLSearchParams()), swarm, containers);
        },
      });
      warnings.push(...result.warnings);
    } catch (error) {
      const message = errorMessage(error);
      warnings.push('task ' + (typeof task.Name === 'string' ? task.Name : taskId) + ': ' + message);
    }
  }
  return warnings;
}

type SwarmTaskRuntimeUpdate = Parameters<SwarmEngine['updateTaskRuntime']>[1];
type SwarmTaskResource = Readonly<{
  data: Buffer;
  name?: string;
  templating?: unknown;
  driver?: unknown;
}>;
type SwarmTaskResourceData = ReadonlyMap<string, SwarmTaskResource>;
type SwarmTaskExecutionContext = Readonly<{
  swarm: SwarmEngine;
  images: ImageStore;
  containers: ContainerEngine;
  plugins: PluginEngine;
  config: EngineConfig;
  registryAuthHeader?: string;
  claimTask: () => Promise<boolean>;
  updateTaskRuntime: (taskId: string, value: SwarmTaskRuntimeUpdate) => Promise<void>;
  resourceData?: SwarmTaskResourceData;
  recoverExisting?: boolean;
  assignmentNetworks?: readonly Record<string, unknown>[];
}>;

async function executeSwarmTask(
  task: Record<string, unknown>,
  serviceSpec: Record<string, unknown>,
  context: SwarmTaskExecutionContext,
): Promise<Readonly<{ warnings: readonly string[]; containerId?: string }>> {
  const warnings: string[] = [];
  const taskId = typeof task.ID === 'string' ? task.ID : '';
  const nodeId = typeof task.NodeID === 'string' ? task.NodeID : '';
  if (!taskId || !nodeId) {return { warnings };}
  let containerId: string | undefined;
  let taskFileDirectory: string | undefined;
  try {
    const taskSpec = asRecord(task.Spec);
    if (taskSpec.Runtime === 'plugin') {
      if (!await context.claimTask()) {return { warnings };}
      if (context.recoverExisting) {
        await context.updateTaskRuntime(taskId, { state: 'preparing', message: 'plugin task is preparing' });
      }
      await context.updateTaskRuntime(taskId, { state: 'starting', message: 'preparing plugin' });
      const plugin = await context.plugins.prepareSwarmTask(taskId, String(task.ServiceID ?? ''), asRecord(taskSpec.PluginSpec));
      const pluginState = plugin.Enabled ? 'enabled' : 'disabled';
      await context.updateTaskRuntime(taskId, { state: 'running', message: 'plugin is ' + pluginState });
      context.containers.events.emit('task', 'start', taskId, {
        name: typeof task.Name === 'string' ? task.Name : taskId,
        service: String(task.ServiceID ?? ''),
        plugin: plugin.Id,
      });
      return { warnings };
    }
    if (context.recoverExisting) {
      const existing = await findSwarmTaskContainer(taskId, context.containers);
      if (existing) {
        containerId = existing;
        const inspect = await context.containers.inspect(existing);
        const state = asRecord(inspect.State);
        if (state.Running === true) {
          const assignedReservations = isJsonObject(task.NetworkReservations)
            ? parseSwarmTaskNetworkReservations(task.NetworkReservations)
            : {};
          const networkAttachments = context.assignmentNetworks
            ? swarmTaskNetworkAttachments(context.assignmentNetworks, asRecord(inspect.NetworkSettings), assignedReservations)
            : [];
          await context.updateTaskRuntime(taskId, {
            state: 'running', message: 'started', containerId: existing,
            ...(typeof state.Pid === 'number' ? { pid: state.Pid } : {}),
            ...(networkAttachments.length > 0 ? { networksAttachments: networkAttachments } : {}),
          });
          return { warnings, containerId: existing };
        }
        const exitCode = typeof state.ExitCode === 'number' ? state.ExitCode : 1;
        const mode = asRecord(serviceSpec.Mode);
        const isJob = Object.hasOwn(mode, 'ReplicatedJob') || Object.hasOwn(mode, 'GlobalJob');
        const taskState = isJob && exitCode === 0 ? 'complete' : 'failed';
        await context.updateTaskRuntime(taskId, {
          state: taskState,
          message: taskState === 'complete' ? 'task completed' : 'container exited',
          ...(taskState === 'complete' ? { desiredState: 'complete' } : {}),
          containerId: existing,
          exitCode,
          ...(typeof state.Pid === 'number' ? { pid: state.Pid } : {}),
        });
        return { warnings, containerId: existing };
      }
    }
    if (!await context.claimTask()) {return { warnings };}
    if (context.recoverExisting) {
      await context.updateTaskRuntime(taskId, { state: 'preparing', message: 'task is preparing' });
    }
    const rawContainerSpec = asRecord(taskSpec.ContainerSpec);
    const templateContext = swarmTemplateContext(task, serviceSpec, await context.swarm.localNodeDescription());
    const containerSpec = expandSwarmContainerSpec(rawContainerSpec, templateContext);
    const imageReference = typeof containerSpec.Image === 'string' ? containerSpec.Image : '';
    if (!imageReference) {throw new RequestApiError(400, 'Task ContainerSpec requires an image');}
    const endpointSpec = asRecord(serviceSpec.EndpointSpec);
    const serviceName = typeof serviceSpec.Name === 'string' ? serviceSpec.Name : '';
    const taskNetworking = await resolveSwarmTaskNetworking(taskSpec, serviceSpec, serviceName, context.containers, context.swarm);
    const networkReservations = isJsonObject(task.NetworkReservations)
      ? parseSwarmTaskNetworkReservations(task.NetworkReservations)
      : await reserveSwarmTaskNetworkAddresses(taskId, taskNetworking.networks, context.swarm, context.containers);
    await syncSwarmTaskNetworkReservations(taskNetworking.networks, context.swarm, context.containers);
    const networkingConfig = swarmTaskNetworkingConfig(taskNetworking, networkReservations);
    const networkMode = taskNetworking.networkMode;
    const unsupported = serviceTaskUnsupportedReason(taskSpec, containerSpec, serviceSpec, endpointSpec, networkMode);
    if (unsupported) {throw new ImageEngineError(501, unsupported);}

    try {await context.images.find(imageReference);}
    catch (error) {
      if (statusCodeForError(error) !== 404) {throw error;}
      const parsed = parseImageReference(imageReference);
      const pullReference = parsed.digest || parsed.tag ? imageReference : imageReference + ':latest';
      const auth = decodeRegistryAuthHeader(context.registryAuthHeader, parsed.registry);
      await pullImage(context.images, pullReference, {
        insecureRegistries: context.config.insecureRegistries,
        ...(auth ? { auth } : {}),
      });
    }

    const labels = asRecord(containerSpec.Labels);
    const containerLabels: Record<string, string> = Object.fromEntries(
      Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    const taskName = typeof task.Name === 'string' ? task.Name : taskId;
    Object.assign(containerLabels, {
      'com.docker.swarm.service.id': String(task.ServiceID ?? ''),
      'com.docker.swarm.service.name': serviceName,
      'com.docker.swarm.task.id': taskId,
      'com.docker.swarm.task.name': taskName,
      'com.docker.swarm.node.id': nodeId,
    });
    const hostConfig = swarmTaskHostConfig(taskSpec, containerSpec, endpointSpec, networkMode ?? 'bridge');
    const taskFiles = await prepareSwarmTaskFiles(
      containerSpec,
      rawContainerSpec,
      context.swarm,
      context.containers.containers.dataRoot,
      templateContext,
      context.resourceData,
    );
    if (taskFiles) {
      taskFileDirectory = taskFiles.directory;
      hostConfig.value.Mounts = [
        ...(Array.isArray(hostConfig.value.Mounts) ? hostConfig.value.Mounts : []),
        ...taskFiles.mounts,
      ];
    }
    const created = await context.containers.create({
      Image: imageReference,
      ...(Array.isArray(containerSpec.Command) ? { Entrypoint: stringArrayField(containerSpec.Command) } : {}),
      ...(Array.isArray(containerSpec.Args) ? { Cmd: stringArrayField(containerSpec.Args) } : {}),
      Env: stringArrayField(containerSpec.Env),
      ...(typeof containerSpec.Dir === 'string' && containerSpec.Dir ? { WorkingDir: containerSpec.Dir } : {}),
      ...(typeof containerSpec.User === 'string' && containerSpec.User ? { User: containerSpec.User } : {}),
      ...(typeof containerSpec.Hostname === 'string' && containerSpec.Hostname ? { Hostname: containerSpec.Hostname } : {}),
      Tty: containerSpec.TTY === true,
      OpenStdin: containerSpec.OpenStdin === true,
      ...(typeof containerSpec.StopSignal === 'string' ? { StopSignal: containerSpec.StopSignal } : {}),
      ...(typeof containerSpec.StopGracePeriod === 'number'
        ? { StopTimeout: Math.ceil(containerSpec.StopGracePeriod / 1_000_000_000) } : {}),
      ...(containerSpec.Healthcheck !== undefined ? { Healthcheck: containerSpec.Healthcheck } : {}),
      Labels: containerLabels,
      ...(Object.keys(hostConfig.exposedPorts).length > 0 ? { ExposedPorts: hostConfig.exposedPorts } : {}),
      HostConfig: hostConfig.value,
      ...(networkingConfig ? { NetworkingConfig: networkingConfig } : {}),
    }, taskName.replace(/[^A-Za-z0-9_.-]/g, '-'), undefined, {
      allowNonAttachableSwarmNetworks: true,
      swarmTaskNetworkReservations: networkReservations,
      ...(taskFiles ? {
        swarmFileDirectory: taskFiles.directory,
        swarmFileMounts: taskFiles.ownership,
      } : {}),
    });
    taskFileDirectory = undefined;
    containerId = created.Id;
    if (networkMode === 'host' && Array.isArray(endpointSpec.Ports) && endpointSpec.Ports.length > 0) {
      const warning = 'Published ports are discarded when using host network mode';
      if (!warnings.includes(warning)) {warnings.push(warning);}
    }
    await context.updateTaskRuntime(taskId, { state: 'starting', message: 'container created', containerId });
    await context.containers.start(containerId);
    const inspect = await context.containers.inspect(containerId);
    const containerState = asRecord(inspect.State);
    const networkSettings = asRecord(inspect.NetworkSettings);
    const portStatus = swarmTaskPortStatus(endpointSpec, networkSettings, networkMode);
    const networkAttachments = swarmTaskNetworkAttachments(taskNetworking.networks, networkSettings, networkReservations);
    await context.updateTaskRuntime(taskId, {
      state: 'running', message: 'started', containerId,
      ...(typeof containerState.Pid === 'number' ? { pid: containerState.Pid } : {}),
      ...(portStatus ? { portStatus } : {}),
      ...(networkAttachments.length > 0 ? { networksAttachments: networkAttachments } : {}),
    });
    context.containers.events.emit('task', 'start', taskId, { name: taskName, service: String(task.ServiceID ?? ''), container: containerId });
    warnings.push(...created.Warnings);
    return { warnings, containerId };
  } catch (error) {
    const message = errorMessage(error);
    await context.updateTaskRuntime(taskId, {
      state: containerId ? 'failed' : 'rejected',
      message: containerId ? 'container failed to start' : 'task was rejected',
      ...(containerId ? { containerId } : {}),
      error: message,
    });
    context.containers.events.emit('task', 'die', taskId, { name: String(task.Name ?? taskId), error: message });
    warnings.push('task ' + (typeof task.Name === 'string' ? task.Name : taskId) + ': ' + message);
    return { warnings, ...(containerId ? { containerId } : {}) };
  } finally {
    if (taskFileDirectory) {await rm(taskFileDirectory, { recursive: true, force: true }).catch(() => undefined);}
  }
}

export async function startAssignedSwarmTask(
  envelope: WorkerTaskEnvelope,
  swarm: SwarmEngine,
  images: ImageStore,
  containers: ContainerEngine,
  plugins: PluginEngine,
  config: EngineConfig,
  report: (taskId: string, status: WorkerTaskStatus) => Promise<void>,
): Promise<string | undefined> {
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  for (const network of envelope.networks ?? []) {
    await containers.importSwarmNetwork(network, envelope.dataPathPort ?? 4789, localNodeId);
  }
  const resourceData = new Map<string, SwarmTaskResource>();
  for (const resource of envelope.resources) {
    if (typeof resource.kind === 'string' && typeof resource.reference === 'string' && typeof resource.data === 'string') {
      resourceData.set(resource.kind + ':' + resource.reference, {
        data: Buffer.from(resource.data, 'base64'),
        ...(typeof resource.name === 'string' ? { name: resource.name } : {}),
        ...(resource.templating !== undefined ? { templating: resource.templating } : {}),
        ...(resource.driver !== undefined ? { driver: resource.driver } : {}),
      });
    }
  }
  const taskId = typeof envelope.task.ID === 'string' ? envelope.task.ID : '';
  const result = await executeSwarmTask(envelope.task, asRecord(envelope.service.Spec), {
    swarm, images, containers, plugins, config, claimTask: async () => true, resourceData, recoverExisting: true,
    ...(envelope.networks ? { assignmentNetworks: envelope.networks } : {}),
    updateTaskRuntime: async (id, value) => {
      try {
        await report(id, {
          state: value.state,
          message: value.message,
          ...(value.containerId ? { containerId: value.containerId } : {}),
          ...(value.pid !== undefined ? { pid: value.pid } : {}),
          ...(value.exitCode !== undefined ? { exitCode: value.exitCode } : {}),
          ...(value.error ? { error: value.error } : {}),
          ...(value.portStatus ? { portStatus: value.portStatus } : {}),
          ...(value.networksAttachments !== undefined ? { networksAttachments: value.networksAttachments } : {}),
        });
      } catch (error) {
        console.error('Swarm worker task status update failed:', id, error instanceof Error ? error.message : String(error));
      }
    },
  });
  return result.containerId ?? (taskId ? await findSwarmTaskContainer(taskId, containers) : undefined);
}

export async function stopAssignedSwarmTask(
  taskId: string,
  containerId: string | undefined,
  containers: ContainerEngine,
  plugins: PluginEngine,
): Promise<void> {
  await plugins.releaseSwarmTask(taskId);
  const target = containerId ?? await findSwarmTaskContainer(taskId, containers);
  if (!target) {return;}
  await containers.stop(target).catch((error: unknown) => {if (statusCodeForError(error) !== 404) {throw error;}});
  await containers.remove(target, true, true).catch((error: unknown) => {if (statusCodeForError(error) !== 404) {throw error;}});
}

export async function removeStaleAssignedSwarmTasks(
  assignedTaskIds: readonly string[],
  swarm: SwarmEngine,
  containers: ContainerEngine,
  plugins: PluginEngine,
): Promise<void> {
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  const assigned = new Set(assignedTaskIds);
  const summaries = await containers.list(new URLSearchParams('all=1'));
  for (const summary of summaries) {
    const labels = asRecord(summary.Labels);
    const taskId = labels['com.docker.swarm.task.id'];
    if (labels['com.docker.swarm.node.id'] !== localNodeId || typeof taskId !== 'string' || assigned.has(taskId)) {continue;}
    await stopAssignedSwarmTask(taskId, typeof summary.Id === 'string' ? summary.Id : undefined, containers, plugins);
  }
  await plugins.releaseStaleSwarmTasks(assignedTaskIds);
}

export async function refreshAssignedSwarmTask(
  envelope: WorkerTaskEnvelope,
  containerId: string | undefined,
  swarm: SwarmEngine,
  containers: ContainerEngine,
  plugins: PluginEngine,
  report: (taskId: string, status: WorkerTaskStatus) => Promise<void>,
): Promise<void> {
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  for (const network of envelope.networks ?? []) {
    await containers.importSwarmNetwork(network, envelope.dataPathPort ?? 4789, localNodeId);
  }
  const taskId = typeof envelope.task.ID === 'string' ? envelope.task.ID : '';
  const taskSpec = asRecord(envelope.task.Spec);
  if (taskId && taskSpec.Runtime === 'plugin') {
    const pluginSpec = asRecord(taskSpec.PluginSpec);
    const serviceId = String(envelope.task.ServiceID ?? '');
    if (await plugins.swarmTaskMatches(taskId, serviceId, pluginSpec.Disabled === true)) {return;}
    await plugins.releaseSwarmTask(taskId);
    await report(taskId, { state: 'failed', message: 'plugin no longer matches its service specification' });
    return;
  }
  const id = containerId ?? (taskId ? await findSwarmTaskContainer(taskId, containers) : undefined);
  if (!taskId || !id) {return;}
  try {
    const inspect = await containers.inspect(id);
    const state = asRecord(inspect.State);
    if (state.Running === true) {return;}
    const exitCode = typeof state.ExitCode === 'number' ? state.ExitCode : 1;
    const mode = asRecord(asRecord(envelope.service.Spec).Mode);
    const isJob = Object.hasOwn(mode, 'ReplicatedJob') || Object.hasOwn(mode, 'GlobalJob');
    const taskState = isJob && exitCode === 0 ? 'complete' : 'failed';
    await report(taskId, {
      state: taskState,
      message: taskState === 'complete' ? 'task completed' : 'container exited',
      containerId: id,
      exitCode,
      ...(typeof state.Pid === 'number' ? { pid: state.Pid } : {}),
      ...(typeof state.Error === 'string' && state.Error ? { error: state.Error } : {}),
    });
  } catch (error) {
    if (statusCodeForError(error) !== 404) {throw error;}
    await report(taskId, { state: 'failed', message: 'task container is no longer available', containerId: id });
  }
}

async function findSwarmTaskContainer(taskId: string, containers: ContainerEngine): Promise<string | undefined> {
  const summaries = await containers.list(new URLSearchParams('all=1'));
  const match = summaries.find((summary) => asRecord(summary.Labels)['com.docker.swarm.task.id'] === taskId);
  return typeof match?.Id === 'string' ? match.Id : undefined;
}

type SwarmTaskFileMount = Readonly<{
  source: string;
  kind: 'secret' | 'config';
  mode: number;
  uid?: string;
  gid?: string;
}>;
type PreparedSwarmTaskFiles = Readonly<{
  directory: string;
  mounts: readonly Record<string, unknown>[];
  ownership: readonly SwarmTaskFileMount[];
}>;

async function prepareSwarmTaskFiles(
  containerSpec: Record<string, unknown>,
  rawContainerSpec: Record<string, unknown>,
  swarm: SwarmEngine,
  dataRoot: string,
  templateContext: SwarmTemplateContext,
  resourceData?: SwarmTaskResourceData,
): Promise<PreparedSwarmTaskFiles | undefined> {
  const files: Readonly<{
    kind: 'secret' | 'config';
    reference: string;
    destination: string;
    data: Buffer;
    templateTarget?: string;
    templating?: unknown;
    mode: number;
    uid?: string;
    gid?: string;
  }>[] = [];
  const templateResources: {
    kind: 'secret' | 'config';
    reference: string;
    data: Buffer;
    templateTarget?: string;
    templating?: unknown;
  }[] = [];
  const destinations = new Set<string>();

  for (const [kind, references, idField, nameField] of [
    ['secret', containerSpec.Secrets, 'SecretID', 'SecretName'],
    ['config', containerSpec.Configs, 'ConfigID', 'ConfigName'],
  ] as const) {
    if (references === undefined) {continue;}
    if (!Array.isArray(references)) {throw new ImageEngineError(400, 'ContainerSpec.' + (kind === 'secret' ? 'Secrets' : 'Configs') + ' must be an array');}
    for (const value of references) {
      if (!isJsonObject(value)) {throw new ImageEngineError(400, 'Swarm ' + kind + ' reference must be an object');}
      if (kind === 'config' && value.Runtime !== undefined && value.Runtime !== null) {
        throw new ImageEngineError(501, 'Swarm runtime config delivery is not available in the local task runtime');
      }
      const resourceReference = typeof value[idField] === 'string' && value[idField]
        ? value[idField] as string
        : typeof value[nameField] === 'string' && value[nameField] ? value[nameField] as string : '';
      if (!resourceReference) {throw new ImageEngineError(400, 'Swarm ' + kind + ' reference requires ' + idField + ' or ' + nameField);}
      const file = value.File === undefined || value.File === null ? {} : value.File;
      if (!isJsonObject(file)) {throw new ImageEngineError(400, 'Swarm ' + kind + ' File must be an object');}
      const assignedResource = resourceData?.get(kind + ':' + resourceReference);
      const resource = assignedResource ? undefined
        : kind === 'secret' ? await swarm.inspectSecret(resourceReference) : await swarm.inspectConfig(resourceReference);
      const resourceSpec = assignedResource
        ? { Name: assignedResource.name, Templating: assignedResource.templating, Driver: assignedResource.driver }
        : asRecord(resource?.Spec);
      const resourceName = typeof value[nameField] === 'string' && value[nameField]
        ? value[nameField] as string
        : typeof resourceSpec.Name === 'string' ? resourceSpec.Name : resourceReference;
      const fileName = file.Name === undefined || file.Name === null ? '' : file.Name;
      if (typeof fileName !== 'string') {throw new ImageEngineError(400, 'Swarm ' + kind + ' File.Name must be a string');}
      const destination = swarmFileDestination(kind, fileName || resourceName);
      if ([...destinations].some((previous) => destination === previous
        || destination.startsWith(previous + '/') || previous.startsWith(destination + '/'))) {
        throw new ImageEngineError(400, 'Swarm secret and config targets must be distinct files: ' + destination);
      }
      destinations.add(destination);
      const rawMode = file.Mode;
      const mode = rawMode === undefined || rawMode === null ? 0o444 : rawMode;
      if (typeof mode !== 'number' || !Number.isSafeInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new ImageEngineError(400, 'Swarm ' + kind + ' File.Mode must be a file permission mode from 0 to 07777');
      }
      const uid = optionalSwarmFileIdentity(file.UID, kind, 'UID');
      const gid = optionalSwarmFileIdentity(file.GID, kind, 'GID');
      const data = assignedResource?.data ?? (kind === 'secret'
        ? await swarm.secretData(resourceReference)
        : await swarm.configData(resourceReference));
      const templateTarget = typeof file.Name === 'string' ? file.Name : undefined;
      const templating = resourceSpec.Templating;
      templateResources.push({ kind, reference: resourceReference, data, ...(templateTarget !== undefined ? { templateTarget } : {}), ...(templating !== undefined ? { templating } : {}) });
      files.push({
        kind,
        reference: resourceReference,
        destination,
        data,
        ...(templateTarget !== undefined ? { templateTarget } : {}),
        ...(templating !== undefined ? { templating } : {}),
        mode,
        ...(uid !== undefined ? { uid } : {}),
        ...(gid !== undefined ? { gid } : {}),
      });
    }
  }
  if (files.length === 0) {return undefined;}

  const resourcesByTarget = new Map<string, (typeof templateResources)[number]>();
  for (const resource of templateResources) {
    if (resource.templateTarget !== undefined) {
      const key = resource.kind + ':' + resource.templateTarget;
      if (!resourcesByTarget.has(key)) {resourcesByTarget.set(key, resource);}
    }
  }
  const renderedResources = new Map<string, Buffer>();
  const resourcesBeingRendered = new Set<string>();
  const renderResource = (resource: (typeof templateResources)[number]): Buffer => {
    const key = resource.kind + ':' + resource.reference;
    const cached = renderedResources.get(key);
    if (cached) {return cached;}
    if (resourcesBeingRendered.has(key)) {throw new Error('cyclic Swarm resource template reference: ' + key);}
    resourcesBeingRendered.add(key);
    try {
      const driverName = typeof asRecord(resource.templating).Name === 'string'
        ? asRecord(resource.templating).Name as string : '';
      let result = resource.data;
      if (driverName) {
        if (driverName !== 'golang') {throw new Error('unsupported Swarm template driver: ' + driverName);}
        const functions: SwarmPayloadTemplateFunctions = {
          env: (name) => swarmTemplateEnvironment(rawContainerSpec.Env, name),
          secret: (target) => {
            const dependency = resourcesByTarget.get('secret:' + target);
            if (!dependency) {throw new Error('secret target ' + target + ' not found');}
            return renderResource(dependency).toString('utf8');
          },
          config: (target) => {
            const dependency = resourcesByTarget.get('config:' + target);
            if (!dependency) {throw new Error('config target ' + target + ' not found');}
            return renderResource(dependency).toString('utf8');
          },
        };
        result = Buffer.from(expandSwarmTemplate(resource.data.toString('utf8'), templateContext, functions), 'utf8');
      }
      renderedResources.set(key, result);
      return result;
    } finally {
      resourcesBeingRendered.delete(key);
    }
  };
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!;
    const resource = templateResources[index]!;
    files[index] = { ...file, data: renderResource(resource) };
  }

  if (process.platform !== 'linux') {throw new ImageEngineError(501, 'Swarm secret and config files require Linux tmpfs support');}
  let filesystem;
  try {filesystem = await statfs('/dev/shm');}
  catch (error) {throw new ImageEngineError(501, 'Swarm secret and config files require a mounted host tmpfs at /dev/shm', { cause: error });}
  if (filesystem.type !== 0x01021994) {
    throw new ImageEngineError(501, 'Swarm secret and config files require a mounted host tmpfs at /dev/shm');
  }
  const requiredBytes = files.reduce((total, file) => total + file.data.length, 0);
  if (requiredBytes > filesystem.bavail * filesystem.bsize) {
    throw new ImageEngineError(500, 'The host tmpfs does not have enough free space for Swarm secret and config files');
  }
  const directory = await mkdtemp(swarmFileDirectoryPrefix(dataRoot));
  const mounts: Record<string, unknown>[] = [];
  const ownership: SwarmTaskFileMount[] = [];
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]!;
      const source = join(directory, 'file-' + index);
      await writeFile(source, file.data, { flag: 'wx', mode: 0o600 });
      mounts.push({ Type: 'bind', Source: source, Target: file.destination, ReadOnly: true });
      ownership.push({ source, kind: file.kind, mode: file.mode, ...(file.uid !== undefined ? { uid: file.uid } : {}), ...(file.gid !== undefined ? { gid: file.gid } : {}) });
    }
    return { directory, mounts, ownership };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function swarmTemplateEnvironment(value: unknown, name: string): string {
  if (!Array.isArray(value)) {return '';}
  for (const entry of value) {
    if (typeof entry !== 'string') {continue;}
    const separator = entry.indexOf('=');
    if (separator >= 0 && entry.slice(0, separator) === name) {return entry.slice(separator + 1);}
  }
  return '';
}

function swarmFileDestination(kind: 'secret' | 'config', name: string): string {
  if (!name || name.includes('\0') || name.endsWith('/')) {
    throw new ImageEngineError(400, 'Swarm ' + kind + ' target must name an absolute file path');
  }
  const parts = name.split('/');
  if (parts.includes('..') || parts.includes('.')) {throw new ImageEngineError(400, 'Swarm ' + kind + ' target cannot contain dot path components');}
  const destination = name.startsWith('/') ? posix.normalize(name)
    : kind === 'secret' ? posix.normalize(posix.join('/run/secrets', name)) : posix.normalize(posix.join('/', name));
  if (destination === '/' || !destination.startsWith('/')) {
    throw new ImageEngineError(400, 'Swarm ' + kind + ' target must name an absolute file path');
  }
  return destination;
}

function optionalSwarmFileIdentity(value: unknown, kind: 'secret' | 'config', field: 'UID' | 'GID'): string | undefined {
  if (value === undefined || value === null || value === '') {return undefined;}
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new ImageEngineError(400, 'Swarm ' + kind + ' File.' + field + ' must be a numeric ID or name');
  }
  return value;
}

function serviceTaskUnsupportedReason(
  taskSpec: Record<string, unknown>,
  containerSpec: Record<string, unknown>,
  serviceSpec: Record<string, unknown>,
  endpointSpec: Record<string, unknown>,
  networkMode: 'bridge' | 'host',
): string | undefined {
  const networks = swarmTaskNetworks(taskSpec, serviceSpec);
  const hostNetwork = networks[0];
  if (networkMode === 'host' && hostNetwork) {
    if (Array.isArray(hostNetwork.Aliases) && hostNetwork.Aliases.length > 0) {
      return 'Swarm host network aliases are not available on this node';
    }
    if (hostNetwork.DriverOpts !== undefined
      && (!isJsonObject(hostNetwork.DriverOpts) || Object.keys(hostNetwork.DriverOpts).length > 0)) {
      return 'Swarm host network driver options are not available on this node';
    }
  }
  return undefined;
}

function swarmTaskNetworks(
  taskSpec: Record<string, unknown>,
  serviceSpec: Record<string, unknown>,
): readonly Record<string, unknown>[] {
  const taskNetworks = swarmTaskNetworkArray(taskSpec.Networks, 'TaskTemplate.Networks');
  const serviceNetworks = swarmTaskNetworkArray(serviceSpec.Networks, 'Networks');
  const selected = taskNetworks.length > 0 ? taskNetworks : serviceNetworks;
  return selected.map((network, index) => {
    if (!isJsonObject(network)) {throw new ImageEngineError(400, 'Swarm network attachment ' + index + ' must be an object');}
    if (typeof network.Target !== 'string' || network.Target.trim() === '') {
      throw new ImageEngineError(400, 'Swarm network attachment ' + index + ' requires a Target');
    }
    return network;
  });
}

function swarmTaskNetworkArray(value: unknown, field: string): readonly unknown[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new ImageEngineError(400, 'Swarm ' + field + ' must be an array');}
  return value;
}

async function resolveSwarmTaskNetworking(
  taskSpec: Record<string, unknown>,
  serviceSpec: Record<string, unknown>,
  serviceName: string,
  containers: ContainerEngine,
  swarm: SwarmEngine,
): Promise<Readonly<{
  networkMode: 'bridge' | 'host';
  networkingConfig?: Record<string, unknown>;
  networks: readonly Record<string, unknown>[];
}>> {
  const networks = swarmTaskNetworks(taskSpec, serviceSpec);
  if (networks.length === 0) {
    if ((process.getuid?.() ?? 0) === 0) {await ensureSwarmIngressNetwork(containers, swarm);}
    try {
      const ingress = await containers.inspectNetwork('ingress');
      if (ingress.Driver === 'overlay' && ingress.Scope === 'swarm' && ingress.Ingress === true) {
        return {
          networkMode: 'bridge',
          networkingConfig: { EndpointsConfig: { ingress: { Aliases: serviceName ? [serviceName] : [] } } },
          networks: [ingress],
        };
      }
    } catch (error) {
      if (statusCodeForError(error) !== 404) {throw error;}
    }
    return { networkMode: 'bridge', networks: [await containers.inspectNetwork('bridge')] };
  }
  if (networks.length === 1 && networks[0]?.Target === 'host') {return { networkMode: 'host', networks: [] };}

  const endpointsConfig: Record<string, unknown> = {};
  const networkIds = new Set<string>();
  const resolvedNetworks: Record<string, unknown>[] = [];
  for (const attachment of networks) {
    const target = String(attachment.Target);
    if (target === 'host') {throw new ImageEngineError(501, 'Host networking cannot be combined with other Swarm networks');}
    const network = await containers.inspectNetwork(target);
    const networkName = typeof network.Name === 'string' ? network.Name : '';
    const networkId = typeof network.Id === 'string' ? network.Id : '';
    if (network.Scope !== 'swarm') {
      throw new ImageEngineError(501, 'Swarm service network ' + (networkName || target) + ' must have swarm scope');
    }
    if (network.Driver !== 'bridge' && network.Driver !== 'overlay') {
      throw new ImageEngineError(501, 'Swarm network ' + (networkName || target) + ' uses an unavailable network driver');
    }
    if (attachment.DriverOpts !== undefined
      && (!isJsonObject(attachment.DriverOpts) || Object.keys(attachment.DriverOpts).length > 0)) {
      throw new ImageEngineError(501, 'Swarm network endpoint driver options are not available on this node');
    }
    if (!networkName || !networkId) {throw new ImageEngineError(500, 'Swarm network inspection returned an incomplete network');}
    if (networkIds.has(networkId)) {throw new ImageEngineError(400, 'A Swarm service cannot attach to the same network more than once');}
    networkIds.add(networkId);
    resolvedNetworks.push(network);
    const attachmentAliases = attachment.Aliases === undefined ? [] : attachment.Aliases;
    if (!Array.isArray(attachmentAliases) || !attachmentAliases.every((alias) => typeof alias === 'string')) {
      throw new ImageEngineError(400, 'Swarm network attachment Aliases must be an array of strings');
    }
    const aliases = [...new Set([serviceName, ...attachmentAliases].filter(Boolean))];
    endpointsConfig[networkName] = { Aliases: aliases };
  }
  return {
    networkMode: 'bridge',
    networkingConfig: { EndpointsConfig: endpointsConfig },
    networks: resolvedNetworks,
  };
}

type SwarmTaskNetworkAddressReservation = Readonly<{
  IPv4Address?: string;
  IPv6Address?: string;
  IPv4Addresses?: readonly string[];
  IPv6Addresses?: readonly string[];
}>;

function parseSwarmTaskNetworkReservations(value: Readonly<Record<string, unknown>>): Record<string, SwarmTaskNetworkAddressReservation> {
  const result: Record<string, SwarmTaskNetworkAddressReservation> = {};
  for (const [networkId, rawReservation] of Object.entries(value)) {
    const reservation = asRecord(rawReservation);
    const addresses: { IPv4Address?: string; IPv6Address?: string; IPv4Addresses?: readonly string[]; IPv6Addresses?: readonly string[] } = {};
    if (typeof reservation.IPv4Address === 'string') {addresses.IPv4Address = reservation.IPv4Address;}
    if (typeof reservation.IPv6Address === 'string') {addresses.IPv6Address = reservation.IPv6Address;}
    if (Array.isArray(reservation.IPv4Addresses) && reservation.IPv4Addresses.every((address) => typeof address === 'string' && isIP(address) === 4)) {
      addresses.IPv4Addresses = reservation.IPv4Addresses as string[];
    }
    if (Array.isArray(reservation.IPv6Addresses) && reservation.IPv6Addresses.every((address) => typeof address === 'string' && isIP(address) === 6)) {
      addresses.IPv6Addresses = reservation.IPv6Addresses as string[];
    }
    if (Object.keys(addresses).length > 0) {result[networkId] = addresses;}
  }
  return result;
}

async function reserveSwarmTaskNetworkAddresses(
  taskId: string,
  networks: readonly Record<string, unknown>[],
  swarm: SwarmEngine,
  containers: ContainerEngine,
): Promise<Record<string, SwarmTaskNetworkAddressReservation>> {
  const occupied: Record<string, readonly string[]> = {};
  for (const network of networks) {
    if (network.Scope !== 'swarm' || (network.Driver !== 'bridge' && network.Driver !== 'overlay')) {continue;}
    const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
    if (networkId) {occupied[networkId] = await containers.networkOccupiedAddresses(networkId);}
  }
  return await swarm.reserveTaskNetworkAddresses(taskId, networks, occupied);
}

async function reserveSwarmServiceNetworkVirtualIPs(
  serviceId: string,
  networks: readonly Record<string, unknown>[],
  swarm: SwarmEngine,
  containers: ContainerEngine,
): Promise<void> {
  const occupied: Record<string, readonly string[]> = {};
  for (const network of networks) {
    if (network.Scope !== 'swarm' || (network.Driver !== 'bridge' && network.Driver !== 'overlay')) {continue;}
    const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
    if (networkId) {occupied[networkId] = await containers.networkOccupiedAddresses(networkId);}
  }
  await swarm.reserveServiceNetworkVirtualIPs(serviceId, networks, occupied);
}

async function syncSwarmTaskNetworkReservations(
  networks: readonly Record<string, unknown>[],
  swarm: SwarmEngine,
  containers: ContainerEngine,
): Promise<void> {
  if (asRecord((await swarm.info()).swarm).ControlAvailable !== true) {return;}
  const reservations = await swarm.dispatcherNetworkReservations();
  await containers.updateSwarmNetworkDnsRecords(await swarm.dispatcherNetworkDnsRecords());
  const routingTargets = await swarm.dispatcherNetworkRoutingTargets();
  const allNetworks = await containers.listNetworks(new URLSearchParams());
  const networksById = new Map<string, Record<string, unknown>>();
  for (const network of [...allNetworks, ...networks]) {
    const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
    if (networkId) {networksById.set(networkId, network);}
  }
  for (const [networkId, network] of networksById) {
    if (networkId && network.Scope === 'swarm') {
      await containers.updateSwarmNetworkReservations(networkId, reservations[networkId] ?? []);
      await containers.updateSwarmNetworkRoutingTargets(networkId, routingTargets[networkId] ?? []);
    }
  }
  await containers.refreshSwarmNetworkRoutes();
}

function swarmTaskNetworkingConfig(
  taskNetworking: Readonly<{
    networkingConfig?: Record<string, unknown>;
    networks: readonly Record<string, unknown>[];
  }>,
  reservations: Readonly<Record<string, SwarmTaskNetworkAddressReservation>>,
): Record<string, unknown> | undefined {
  if (!taskNetworking.networkingConfig) {return undefined;}
  const endpointsConfig = { ...asRecord(taskNetworking.networkingConfig.EndpointsConfig) };
  for (const network of taskNetworking.networks) {
    const networkId = typeof network.Id === 'string' ? network.Id : typeof network.ID === 'string' ? network.ID : '';
    const networkName = typeof network.Name === 'string' ? network.Name : '';
    const reservation = reservations[networkId];
    if (!networkName || !reservation) {continue;}
    const endpoint = asRecord(endpointsConfig[networkName]);
    const ipamConfig = { ...asRecord(endpoint.IPAMConfig) };
    if (reservation.IPv4Address) {ipamConfig.IPv4Address = reservation.IPv4Address;}
    if (reservation.IPv6Address) {ipamConfig.IPv6Address = reservation.IPv6Address;}
    endpointsConfig[networkName] = { ...endpoint, IPAMConfig: ipamConfig };
  }
  return { ...taskNetworking.networkingConfig, EndpointsConfig: endpointsConfig };
}

function swarmTaskHostConfig(
  taskSpec: Record<string, unknown>,
  containerSpec: Record<string, unknown>,
  endpointSpec: Record<string, unknown>,
  networkMode: 'bridge' | 'host',
): Readonly<{ value: Record<string, unknown>; exposedPorts: Record<string, Record<string, never>> }> {
  const hostConfig: Record<string, unknown> = { RestartPolicy: { Name: 'no' } };
  const logDriver = asRecord(taskSpec.LogDriver);
  if (typeof logDriver.Name === 'string' && logDriver.Name) {
    hostConfig.LogConfig = { Type: logDriver.Name, Config: logDriver.Options ?? {} };
  }
  if (networkMode === 'host') {hostConfig.NetworkMode = 'host';}
  const limits = asRecord(asRecord(taskSpec.Resources).Limits);
  if (typeof limits.MemoryBytes === 'number') {hostConfig.Memory = limits.MemoryBytes;}
  if (typeof limits.NanoCPUs === 'number') {hostConfig.NanoCpus = limits.NanoCPUs;}
  if (typeof limits.Pids === 'number') {hostConfig.PidsLimit = limits.Pids;}
  const swapBytes = asRecord(taskSpec.Resources).SwapBytes;
  if (typeof swapBytes === 'number') {hostConfig.MemorySwap = swapBytes;}
  if (typeof asRecord(taskSpec.Resources).MemorySwappiness === 'number') {
    hostConfig.MemorySwappiness = asRecord(taskSpec.Resources).MemorySwappiness;
  }
  if (Array.isArray(containerSpec.Mounts)) {hostConfig.Mounts = containerSpec.Mounts;}
  for (const [source, target] of [
    ['Groups', 'GroupAdd'], ['Hosts', 'ExtraHosts'], ['CapabilityAdd', 'CapAdd'], ['CapabilityDrop', 'CapDrop'],
  ] as const) {
    if (containerSpec[source] !== undefined) {hostConfig[target] = containerSpec[source];}
  }
  if (isJsonObject(containerSpec.DNSConfig)) {
    hostConfig.DNS = containerSpec.DNSConfig.Nameservers ?? [];
    hostConfig.DNSSearch = containerSpec.DNSConfig.Search ?? [];
    hostConfig.DNSOptions = containerSpec.DNSConfig.Options ?? [];
  }
  if (containerSpec.Sysctls !== undefined) {hostConfig.Sysctls = containerSpec.Sysctls;}
  if (containerSpec.Ulimits !== undefined) {hostConfig.Ulimits = containerSpec.Ulimits;}
  if (containerSpec.Init !== undefined) {hostConfig.Init = containerSpec.Init;}
  if (containerSpec.ReadOnly === true) {hostConfig.ReadonlyRootfs = true;}
  if (typeof containerSpec.OomScoreAdj === 'number') {hostConfig.OomScoreAdj = containerSpec.OomScoreAdj;}
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, readonly Record<string, string>[]> = {};
  if (networkMode !== 'host' && Array.isArray(endpointSpec.Ports)) {
    for (const port of endpointSpec.Ports) {
      if (!isJsonObject(port) || typeof port.TargetPort !== 'number') {continue;}
      const protocol = typeof port.Protocol === 'string' ? port.Protocol : 'tcp';
      const key = port.TargetPort + '/' + protocol;
      exposedPorts[key] = {};
      if ((port.PublishMode ?? 'ingress') === 'host') {
        const bindings = portBindings[key] ?? [];
        portBindings[key] = [...bindings, {
          HostIp: '0.0.0.0',
          HostPort: typeof port.PublishedPort === 'number' ? String(port.PublishedPort) : '0',
        }];
      }
    }
  }
  if (Object.keys(portBindings).length > 0) {hostConfig.PortBindings = portBindings;}
  return { value: hostConfig, exposedPorts };
}

function swarmTaskPortStatus(
  endpointSpec: Record<string, unknown>,
  networkSettings: Record<string, unknown>,
  networkMode: 'bridge' | 'host',
): Record<string, unknown> | undefined {
  if (networkMode === 'host' || !Array.isArray(endpointSpec.Ports)) {return undefined;}
  const publishedPorts = asRecord(networkSettings.Ports);
  const ports: Record<string, unknown>[] = [];
  for (const value of endpointSpec.Ports) {
    if (!isJsonObject(value) || typeof value.TargetPort !== 'number' || (value.PublishMode ?? 'ingress') !== 'host') {continue;}
    const protocol = typeof value.Protocol === 'string' ? value.Protocol : 'tcp';
    const bindings = publishedPorts[value.TargetPort + '/' + protocol];
    if (!Array.isArray(bindings)) {continue;}
    for (const binding of bindings) {
      if (!isJsonObject(binding) || typeof binding.HostPort !== 'string') {continue;}
      const publishedPort = Number(binding.HostPort);
      if (!Number.isSafeInteger(publishedPort) || publishedPort < 1 || publishedPort > 65535) {continue;}
      ports.push({
        ...(typeof value.Name === 'string' ? { Name: value.Name } : {}),
        Protocol: protocol,
        TargetPort: value.TargetPort,
        PublishedPort: publishedPort,
        PublishMode: 'host',
      });
    }
  }
  return ports.length > 0 ? { Ports: ports } : undefined;
}

function swarmTaskNetworkAttachments(
  networks: readonly Record<string, unknown>[],
  networkSettings: Record<string, unknown>,
  reservations: Readonly<Record<string, SwarmTaskNetworkAddressReservation>> = {},
): Record<string, unknown>[] {
  const networksById = new Map(networks.flatMap((network) => typeof network.Id === 'string'
    ? [[network.Id, network] as const]
    : []));
  const endpoints = asRecord(networkSettings.Networks);
  const result: Record<string, unknown>[] = [];
  for (const [name, value] of Object.entries(endpoints)) {
    if (!isJsonObject(value) || typeof value.NetworkID !== 'string') {continue;}
    const network = networksById.get(value.NetworkID);
    if (!network) {continue;}
    const addresses: string[] = [];
    if (typeof value.IPAddress === 'string' && value.IPAddress && typeof value.IPPrefixLen === 'number') {
      addresses.push(value.IPAddress + '/' + value.IPPrefixLen);
    }
    if (typeof value.GlobalIPv6Address === 'string' && value.GlobalIPv6Address
      && typeof value.GlobalIPv6PrefixLen === 'number') {
      addresses.push(value.GlobalIPv6Address + '/' + value.GlobalIPv6PrefixLen);
    }
    const reservation = reservations[value.NetworkID];
    const ipamConfigs = asRecord(network.IPAM).Config;
    const ipv4Prefixes = Array.isArray(ipamConfigs)
      ? ipamConfigs.filter(isJsonObject).filter((config) => typeof config.Subnet === 'string' && isIP(config.Subnet.split('/')[0] ?? '') === 4)
        .map((config) => Number(String(config.Subnet).split('/')[1]))
      : [];
    const ipv6Prefixes = Array.isArray(ipamConfigs)
      ? ipamConfigs.filter(isJsonObject).filter((config) => typeof config.Subnet === 'string' && isIP(config.Subnet.split('/')[0] ?? '') === 6)
        .map((config) => Number(String(config.Subnet).split('/')[1]))
      : [];
    for (const [index, address] of (reservation?.IPv4Addresses ?? (reservation?.IPv4Address ? [reservation.IPv4Address] : [])).entries()) {
      const prefix = ipv4Prefixes[index];
      if (typeof prefix === 'number' && Number.isInteger(prefix)) {addresses.push(address + '/' + prefix);}
    }
    for (const [index, address] of (reservation?.IPv6Addresses ?? (reservation?.IPv6Address ? [reservation.IPv6Address] : [])).entries()) {
      const prefix = ipv6Prefixes[index];
      if (typeof prefix === 'number' && Number.isInteger(prefix)) {addresses.push(address + '/' + prefix);}
    }
    result.push({ Network: swarmNetworkObject(network, name), Addresses: [...new Set(addresses)] });
  }
  return result;
}

function swarmNetworkObject(network: Record<string, unknown>, fallbackName: string): Record<string, unknown> {
  const ipam = asRecord(network.IPAM);
  const driverName = typeof network.Driver === 'string' ? network.Driver : '';
  const options = asRecord(network.Options);
  const labels = asRecord(network.Labels);
  const ipamOptions = {
    Driver: { Name: typeof ipam.Driver === 'string' ? ipam.Driver : 'default', Options: asRecord(ipam.Options) },
    Configs: Array.isArray(ipam.Config) ? ipam.Config.filter(isJsonObject) : [],
  };
  const name = typeof network.Name === 'string' ? network.Name : fallbackName;
  return {
    ID: network.Id,
    ...(typeof network.Created === 'string' ? { CreatedAt: network.Created, UpdatedAt: network.Created } : {}),
    Spec: {
      Annotations: { Name: name, Labels: labels },
      DriverConfiguration: { Name: driverName, Options: options },
      IPAMOptions: ipamOptions,
      Internal: network.Internal === true,
      Attachable: network.Attachable === true,
      Ingress: network.Ingress === true,
    },
    DriverState: { Name: driverName, Options: options },
    IPAMOptions: ipamOptions,
  };
}

async function removeSwarmContainers(containers: ContainerEngine, containerIds: readonly string[]): Promise<void> {
  for (const id of new Set(containerIds)) {
    await containers.stop(id).catch((error: unknown) => {
      if (statusCodeForError(error) !== 404) {throw error;}
    });
    await containers.remove(id, true, true).catch((error: unknown) => {
      if (statusCodeForError(error) !== 404) {throw error;}
    });
  }
}

async function releaseSwarmPluginTasks(tasks: readonly Record<string, unknown>[], plugins: PluginEngine): Promise<void> {
  for (const task of tasks) {
    if (asRecord(task.Spec).Runtime !== 'plugin' || typeof task.ID !== 'string') {continue;}
    await plugins.releaseSwarmTask(task.ID);
  }
}

async function refreshSwarmTaskStatuses(
  tasks: readonly Record<string, unknown>[],
  swarm: SwarmEngine,
  containers: ContainerEngine,
  plugins: PluginEngine,
): Promise<void> {
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  for (const task of tasks) {
    if (String(task.NodeID ?? '') !== localNodeId) {continue;}
    const status = asRecord(task.Status);
    if (status.State !== 'running' || task.DesiredState !== 'running') {continue;}
    const taskSpec = asRecord(task.Spec);
    const taskId = typeof task.ID === 'string' ? task.ID : '';
    if (taskSpec.Runtime === 'plugin' && taskId) {
      const pluginSpec = asRecord(taskSpec.PluginSpec);
      if (await plugins.swarmTaskMatches(taskId, String(task.ServiceID ?? ''), pluginSpec.Disabled === true)) {continue;}
      await plugins.releaseSwarmTask(taskId);
      await swarm.updateTaskRuntime(taskId, { state: 'failed', message: 'plugin no longer matches its service specification' });
      continue;
    }
    const containerId = taskContainerIdFromApi(task);
    if (!containerId || !taskId) {continue;}
    try {
      const inspect = await containers.inspect(containerId);
      const containerState = asRecord(inspect.State);
      if (containerState.Running === true) {continue;}
      const exitCode = typeof containerState.ExitCode === 'number' ? containerState.ExitCode : 1;
      const service = await swarm.inspectService(String(task.ServiceID ?? '')).catch(() => undefined);
      const mode = asRecord(asRecord(asRecord(service?.Spec).Mode));
      const isJob = Object.hasOwn(mode, 'ReplicatedJob') || Object.hasOwn(mode, 'GlobalJob');
      const taskState = isJob && exitCode === 0 ? 'complete' : 'failed';
      await swarm.updateTaskRuntime(taskId, {
        state: taskState,
        message: taskState === 'complete' ? 'task completed' : 'container exited',
        ...(taskState === 'complete' ? { desiredState: 'complete' } : {}),
        containerId,
        exitCode,
        ...(typeof containerState.Pid === 'number' ? { pid: containerState.Pid } : {}),
        ...(typeof containerState.Error === 'string' && containerState.Error ? { error: containerState.Error } : {}),
      });
    } catch (error) {
      if (statusCodeForError(error) === 404) {
        await swarm.updateTaskRuntime(taskId, { state: 'failed', message: 'task container is no longer available', containerId });
      } else {throw error;}
    }
  }
  await syncSwarmTaskNetworkReservations(await containers.listNetworks(new URLSearchParams()), swarm, containers);
}

function taskContainerIdFromApi(task: Record<string, unknown>): string | undefined {
  const containerStatus = asRecord(asRecord(task.Status).ContainerStatus);
  return typeof containerStatus.ContainerID === 'string' ? containerStatus.ContainerID : undefined;
}

async function sendSwarmLogs(
  response: ServerResponse,
  request: IncomingMessage,
  containers: ContainerEngine,
  containerIds: readonly string[],
  query: URLSearchParams,
  apiVersion: string | undefined,
): Promise<void> {
  const ids = [...new Set(containerIds)];
  // Every task of a service shares one configuration, so the first available container decides the format.
  let terminal = false;
  for (const id of ids) {
    try {terminal = await containers.hasTerminal(id); break;}
    catch (error) {if (statusCodeForError(error) !== 404) {throw error;}}
  }
  const contentType = logStreamContentType(terminal, apiVersion);
  const follow = parseBooleanParameter(query.get('follow'));
  if (!follow) {
    const chunks: Buffer[] = [];
    for (const id of ids) {
      try {chunks.push(await containers.logs(id, query));}
      catch (error) {if (statusCodeForError(error) !== 404) {throw error;}}
    }
    response.statusCode = 200;
    response.setHeader('Content-Type', contentType);
    response.end(Buffer.concat(chunks));
    return;
  }
  const controller = new AbortController();
  const abort = (): void => {if (!response.writableEnded) {controller.abort(new Error('Swarm log stream closed'));}};
  request.once('aborted', abort);
  response.once('close', abort);
  response.statusCode = 200;
  response.setHeader('Content-Type', contentType);
  response.setHeader('Connection', 'close');
  response.flushHeaders();
  try {
    for await (const chunk of mergeSwarmLogStreams(ids, containers, query, controller.signal)) {
      if (controller.signal.aborted || response.destroyed) {break;}
      if (!response.write(chunk)) {await waitForStreamDrain(response, controller.signal);}
    }
  } finally {
    request.off('aborted', abort);
    response.off('close', abort);
    if (!response.writableEnded && !response.destroyed) {response.end();}
  }
}

async function* mergeSwarmLogStreams(
  ids: readonly string[],
  containers: ContainerEngine,
  query: URLSearchParams,
  signal: AbortSignal,
): AsyncGenerator<Buffer, void, void> {
  const iterators = ids.map((id) => containers.streamLogs(id, query, signal)[Symbol.asyncIterator]());
  const pending = new Map<number, Promise<Readonly<{ index: number; result: IteratorResult<Buffer> }>>>();
  iterators.forEach((iterator, index) => {
    pending.set(index, iterator.next().then((result) => ({ index, result })));
  });
  try {
    while (pending.size > 0 && !signal.aborted) {
      const { index, result } = await Promise.race(pending.values());
      pending.delete(index);
      if (result.done) {continue;}
      yield result.value;
      pending.set(index, iterators[index]!.next().then((next) => ({ index, result: next })));
    }
  } finally {
    await Promise.all(iterators.map(async (iterator) => iterator.return?.()));
  }
}

async function writeEvent(response: ServerResponse, event: EngineEvent): Promise<void> {
  if (response.destroyed) {return;}
  const legacy = event.Type === 'container' || event.Type === 'image'
    ? { status: event.Action, id: event.Actor.ID, ...(event.Type === 'container' && event.Actor.Attributes.image
      ? { from: event.Actor.Attributes.image } : {}) }
    : {};
  if (!response.write(JSON.stringify({ ...event, ...legacy }) + '\n')) {
    await waitForStreamDrain(response);
  }
}

function decodeEventFilters(value: string | null): Readonly<Record<string, readonly string[]>> {
  if (!value) {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new RequestApiError(400, 'filters must be a JSON object');}
  if (!isJsonObject(parsed)) {throw new RequestApiError(400, 'filters must be a JSON object');}
  const result: Record<string, readonly string[]> = {};
  for (const [key, filter] of Object.entries(parsed)) {
    const values = filterValues(filter);
    if (!values) {
      throw new RequestApiError(400, 'filter ' + key + ' must contain string values');
    }
    result[key] = values;
  }
  return result;
}

function parseBuildCachePruneOptions(query: URLSearchParams): BuildCachePruneOptions {
  const rawFilters = decodeEventFilters(query.get('filters'));
  const supportedFilters = new Set(['until', 'id', 'parent', 'type', 'description', 'inuse', 'shared', 'private']);
  const filters: Record<string, readonly string[]> = {};
  const until: number[] = [];
  for (const [name, values] of Object.entries(rawFilters)) {
    if (!supportedFilters.has(name)) {throw new RequestApiError(400, 'Unsupported build cache filter: ' + name);}
    if (name === 'until') {
      until.push(...values.map((value) => parseUntilFilter(value)));
      continue;
    }
    if (name === 'inuse' || name === 'shared' || name === 'private') {
      for (const value of values) {
        if (!['true', 'false', '1', '0'].includes(value.toLowerCase())) {
          throw new RequestApiError(400, name + ' filter values must be true or false');
        }
      }
    }
    filters[name] = name === 'inuse' || name === 'shared' || name === 'private'
      ? values.map((value) => value.toLowerCase())
      : values;
  }
  const all = query.has('all') ? parseBooleanParameter(query.get('all')) : undefined;
  const reservedSpace = parseByteSizeParameter(query.get('reserved-space'), 'reserved-space');
  const maxUsedSpace = parseByteSizeParameter(query.get('max-used-space'), 'max-used-space');
  const minFreeSpace = parseByteSizeParameter(query.get('min-free-space'), 'min-free-space');
  return {
    ...(all !== undefined ? { all } : {}),
    ...(reservedSpace !== undefined ? { reservedSpace } : {}),
    ...(maxUsedSpace !== undefined ? { maxUsedSpace } : {}),
    ...(minFreeSpace !== undefined ? { minFreeSpace } : {}),
    ...(until.length > 0 ? { until } : {}),
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
  };
}

function parseByteSizeParameter(value: string | null, name: string): number | undefined {
  if (value === null) {return undefined;}
  if (!/^\d+$/.test(value)) {throw new RequestApiError(400, name + ' must be a non-negative integer number of bytes');}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {throw new RequestApiError(400, name + ' exceeds the supported byte range');}
  return parsed;
}

function parseRequiredVersionParameter(value: string | null, name: string): number {
  if (value === null || !/^\d+$/.test(value)) {throw new RequestApiError(400, name + ' must be a non-negative integer');}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {throw new RequestApiError(400, name + ' exceeds the supported integer range');}
  return parsed;
}

function parsePluginTimeout(value: string | null): number {
  if (value === null || value === '') {return 0;}
  if (!/^\d+$/.test(value)) {throw new RequestApiError(400, 'timeout must be a non-negative integer');}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {throw new RequestApiError(400, 'timeout exceeds the supported integer range');}
  return parsed;
}

function parseEventTimestamp(value: string, name: string): number {
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    if (numeric < 100_000_000_000) {return numeric * 1_000_000_000;}
    if (numeric < 100_000_000_000_000) {return numeric * 1_000_000;}
    return numeric;
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) {return date * 1_000_000;}
  try {return parseUntilFilter(value) * 1_000_000_000;}
  catch {throw new RequestApiError(400, name + ' must be a timestamp or duration');}
}

async function systemDataUsage(images: ImageStore, containers: ContainerEngine, query: URLSearchParams): Promise<Record<string, unknown>> {
  const requestedTypes = query.getAll('type');
  const supportedTypes = new Set(['container', 'image', 'volume', 'build-cache']);
  if (requestedTypes.some((type) => !supportedTypes.has(type))) {throw new RequestApiError(400, 'type must be container, image, volume, or build-cache');}
  const selected = (type: string): boolean => requestedTypes.length === 0 || requestedTypes.includes(type);
  const verbose = parseBooleanParameter(query.get('verbose'));
  const [imageSummaries, storedContainers, containerSummaries, volumeResult] = await Promise.all([
    selected('image') ? images.summary() : Promise.resolve([]),
    selected('image') || selected('container') || selected('volume') ? containers.containers.list() : Promise.resolve([]),
    selected('container') ? containers.list(new URLSearchParams('all=1')) : Promise.resolve([]),
    selected('volume') ? containers.listVolumes() : Promise.resolve({ Volumes: [] }),
  ]);
  const imageContainerCounts = new Map<string, number>();
  const volumeContainerCounts = new Map<string, number>();
  for (const container of storedContainers) {
    imageContainerCounts.set(container.imageId, (imageContainerCounts.get(container.imageId) ?? 0) + 1);
    for (const mount of container.mounts) {
      if (mount.type === 'volume') {volumeContainerCounts.set(mount.name, (volumeContainerCounts.get(mount.name) ?? 0) + 1);}
    }
  }
  const imageItems = imageSummaries.map((image) => ({ ...image, Containers: imageContainerCounts.get(image.Id) ?? 0 }));
  const imageUsage: Record<string, unknown> = {
    ActiveCount: imageItems.filter((image) => image.Containers > 0).length,
    TotalCount: imageItems.length,
    Reclaimable: imageItems.filter((image) => image.Containers === 0).reduce((total, image) => total + image.Size, 0),
    TotalSize: imageItems.reduce((total, image) => total + image.Size, 0),
    ...(verbose ? { Items: imageItems } : {}),
  };
  const containerItems = containerSummaries.map((item) => item as Record<string, unknown>);
  const activeContainerCount = storedContainers.filter((container) => container.state.running).length;
  const containerSize = containerItems.reduce((total, item) => total + numberField(item, 'SizeRw'), 0);
  const reclaimableContainerSize = containerItems.filter((item) => item.State !== 'running' && item.State !== 'paused')
    .reduce((total, item) => total + numberField(item, 'SizeRw'), 0);
  const containerUsage: Record<string, unknown> = {
    ActiveCount: activeContainerCount,
    TotalCount: storedContainers.length,
    Reclaimable: reclaimableContainerSize,
    TotalSize: containerSize,
    ...(verbose ? { Items: containerItems } : {}),
  };
  const volumeItems = await Promise.all((volumeResult.Volumes ?? []).map(async (raw) => {
    const volume = raw as Record<string, unknown>;
    const name = typeof volume.Name === 'string' ? volume.Name : '';
    const size = typeof volume.Mountpoint === 'string' ? await directorySize(volume.Mountpoint) : -1;
    const refCount = volumeContainerCounts.get(name) ?? 0;
    return { ...volume, UsageData: { Size: size, RefCount: refCount } };
  }));
  const knownVolumeSizes = volumeItems.filter((volume) => numberField(asRecord(volume.UsageData), 'Size') >= 0);
  const volumeUsage: Record<string, unknown> = {
    ActiveCount: volumeItems.filter((volume) => numberField(asRecord(volume.UsageData), 'RefCount') > 0).length,
    TotalCount: volumeItems.length,
    Reclaimable: knownVolumeSizes.filter((volume) => numberField(asRecord(volume.UsageData), 'RefCount') === 0)
      .reduce((total, volume) => total + numberField(asRecord(volume.UsageData), 'Size'), 0),
    TotalSize: knownVolumeSizes.reduce((total, volume) => total + numberField(asRecord(volume.UsageData), 'Size'), 0),
    ...(verbose ? { Items: volumeItems } : {}),
  };
  const result: Record<string, unknown> = {};
  if (selected('image')) {result.ImageUsage = imageUsage;}
  if (selected('container')) {result.ContainerUsage = containerUsage;}
  if (selected('volume')) {result.VolumeUsage = volumeUsage;}
  if (selected('build-cache')) {
    const usage = await buildCacheUsage(images.dataRoot);
    const summary = Object.fromEntries(Object.entries(usage).filter(([key]) => key !== 'Items'));
    result.BuildCacheUsage = verbose ? usage : summary;
  }
  return result;
}

async function directorySize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {return 0;}
    if (info.isFile()) {return info.size;}
    if (!info.isDirectory()) {return 0;}
    const entries = await readdir(path, { withFileTypes: true });
    const sizes = await Promise.all(entries.map((entry) => directorySize(join(path, entry.name))));
    return sizes.reduce((total, size) => total + size, 0);
  } catch {
    return -1;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringArrayField(value: unknown): string[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new RequestApiError(400, 'Expected an array of strings');
  }
  return [...value];
}

function numberField(value: Record<string, unknown>, key: string): number {
  return typeof value[key] === 'number' && Number.isFinite(value[key]) ? value[key] as number : 0;
}

function resolveApiPath(pathname: string): Readonly<{ path: string; apiVersion?: string }> {
  const match = versionedPathPattern.exec(pathname);
  if (!match) {
    return { path: pathname };
  }

  const requestedVersion = match[1] ?? '';
  try {
    assertSupportedApiVersion(requestedVersion);
  } catch (error) {
    if (error instanceof ApiVersionError) {
      throw new RequestApiError(400, unsupportedApiVersionMessage(requestedVersion));
    }
    throw error;
  }

  return {
    path: match[2] || '/',
    apiVersion: requestedVersion,
  };
}

function unsupportedApiVersionMessage(version: string): string {
  return compareApiVersions(version, MIN_ENGINE_API_VERSION) < 0
    ? 'client version ' + version + ' is too old. Minimum supported API version is ' + MIN_ENGINE_API_VERSION
      + ', please upgrade your client to a newer version'
    : 'client version ' + version + ' is too new. Maximum supported API version is ' + ENGINE_API_VERSION;
}

/** API 1.42 introduced a separate content type for output that carries stream frame headers. */
function logStreamContentType(terminal: boolean, apiVersion: string | undefined): string {
  return terminal || compareApiVersions(apiVersion ?? ENGINE_API_VERSION, '1.42') < 0
    ? 'application/vnd.docker.raw-stream' : 'application/vnd.docker.multiplexed-stream';
}

function versionInfo(config: EngineConfig): Record<string, unknown> {
  const runtimeVersion = 'TypeScript / Node.js ' + process.versions.node;
  return {
    Platform: { Name: 'Docker TypeScript Engine' },
    Components: [
      {
        Name: 'Engine',
        Version: config.serverVersion,
        Details: {
          ApiVersion: ENGINE_API_VERSION,
          Arch: dockerArchitecture(),
          BuildTime: config.buildTime,
          Experimental: 'false',
          GitCommit: config.gitCommit,
          GoVersion: runtimeVersion,
          KernelVersion: release(),
          MinAPIVersion: MIN_ENGINE_API_VERSION,
          Os: platform(),
        },
      },
    ],
    Version: config.serverVersion,
    ApiVersion: ENGINE_API_VERSION,
    MinAPIVersion: MIN_ENGINE_API_VERSION,
    GitCommit: config.gitCommit,
    GoVersion: runtimeVersion,
    Os: platform(),
    Arch: dockerArchitecture(),
    KernelVersion: release(),
    Experimental: false,
    BuildTime: config.buildTime,
  };
}

function engineInfo(
  config: EngineConfig,
  state: EngineState,
  images: number,
  containers: readonly Record<string, unknown>[],
  swarm: Record<string, unknown>,
  cluster: Record<string, unknown> | null,
  plugins: Record<string, readonly string[]>,
  systemInfo: Readonly<Record<string, unknown>>,
  cdiSpecDirs?: readonly string[],
  discoveredDevices?: readonly Readonly<{ Source: 'cdi'; ID: string }>[],
): Record<string, unknown> {
  const now = new Date().toISOString();
  const runningContainers = containers.filter((container) => container.State === 'running').length;
  const pausedContainers = containers.filter((container) => container.State === 'paused').length;
  return {
    ID: state.id,
    Containers: containers.length,
    ContainersRunning: runningContainers,
    ContainersPaused: pausedContainers,
    ContainersStopped: containers.length - runningContainers - pausedContainers,
    Images: images,
    Driver: config.containerd ? 'native' : 'vfs',
    DriverStatus: config.containerd ? [['driver-type', 'io.containerd.snapshotter.v1'], ['snapshotter', 'native']] : [],
    DockerRootDir: state.dataRoot,
    Plugins: plugins,
    ...systemInfo,
    SystemTime: now,
    LoggingDriver: config.logConfig?.Type || 'json-file',
    KernelVersion: release(),
    OperatingSystem: platform(),
    OSType: platform() === 'linux' ? 'linux' : platform(),
    Architecture: dockerArchitecture(),
    IndexServerAddress: 'https://index.docker.io/v1/',
    NCPU: availableParallelism(),
    MemTotal: totalmem(),
    Name: hostname(),
    Labels: [],
    ExperimentalBuild: false,
    ServerVersion: config.serverVersion,
    Runtimes: { runc: { path: 'runc' } },
    DefaultRuntime: 'runc',
    Swarm: { ...swarm, ...(cluster ? { Cluster: cluster } : {}) },
    LiveRestoreEnabled: false,
    Isolation: '',
    InitBinary: 'docker-init',
    ...(cdiSpecDirs !== undefined ? { CDISpecDirs: cdiSpecDirs } : {}),
    ...(discoveredDevices !== undefined ? { DiscoveredDevices: discoveredDevices } : {}),
  };
}

function setEngineHeaders(response: ServerResponse, apiVersion?: string): void {
  response.setHeader('Api-Version', apiVersion ?? ENGINE_API_VERSION);
  response.setHeader('Docker-Experimental', 'false');
  response.setHeader('Ostype', platform() === 'linux' ? 'linux' : platform());
  response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
}

function dockerArchitecture(): string {
  const architecture = arch();
  const aliases: Record<string, string> = {
    x64: 'amd64',
    ia32: '386',
    arm: 'arm',
    arm64: 'arm64',
    ppc64: 'ppc64le',
  };
  return aliases[architecture] ?? architecture;
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(value));
}

function errorMessage(error: unknown): string {
  if (error instanceof RequestApiError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function statusCodeForError(error: unknown): number {
  if (error instanceof RequestApiError || error instanceof ImageEngineError) {
    return error.statusCode;
  }
  if (error instanceof InvalidImageReferenceError) {
    return 400;
  }
  return 500;
}

function decodePathParameter(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RequestApiError(400, 'Path parameter is not valid URL encoding');
  }
}

function filterImageSummaries(
  summaries: readonly ImageSummary[],
  query: URLSearchParams,
): readonly ImageSummary[] {
  const filters = decodeImageFilters(query.get('filters'), ['before', 'dangling', 'label', 'label!', 'reference', 'since', 'until']);
  let result = [...summaries];
  if (!parseBooleanParameter(query.get('all'))) {
    const parentIds = new Set(summaries.map((image) => image.ParentId).filter(Boolean));
    // Only untagged parents are intermediate build results. A tagged image stays visible when it has children.
    result = result.filter((image) => !parentIds.has(image.Id) || image.RepoTags.length > 0 || image.RepoDigests.length > 0);
  }
  const dangling = filters.dangling;
  if (dangling && dangling.length > 0) {
    if (dangling.some((value) => !['true', 'false', '1', '0'].includes(value))) {
      throw new RequestApiError(400, 'dangling filter must be true or false');
    }
    const includeDangling = dangling.some((value) => value === 'true' || value === '1');
    const excludeDangling = dangling.some((value) => value === 'false' || value === '0');
    if (includeDangling && !excludeDangling) {
      result = result.filter((image) => image.RepoTags.length === 0);
    } else if (excludeDangling && !includeDangling) {
      result = result.filter((image) => image.RepoTags.length > 0);
    }
  }

  if (filters.reference?.length) {
    const matches = (reference: string): boolean => filters.reference!.some((pattern) => matchesImagePattern(reference, pattern));
    result = result.flatMap((image) => {
      const RepoTags = image.RepoTags.filter(matches);
      const RepoDigests = image.RepoDigests.filter(matches);
      return RepoTags.length > 0 || RepoDigests.length > 0 ? [{ ...image, RepoTags, RepoDigests }] : [];
    });
  }
  if (filters['label!']?.length) {
    result = result.filter((image) => matchesLabelFilters(image.Labels, { 'label!': filters['label!']! }));
  }
  if (filters.label?.length) {
    result = result.filter((image) => filters.label!.every((label) => matchesLabel(image.Labels, label)));
  }

  if (filters.until?.length) {
    const limits = filters.until.map(parseUntilFilter);
    result = result.filter((image) => limits.some((limit) => image.Created <= limit));
  }

  for (const [key, direction] of [['before', 1], ['since', -1]] as const) {
    const values = filters[key];
    if (!values?.length) {continue;}
    const anchor = summaries.find((image) => values.some((value) => imageMatchesReference(image, value)));
    if (!anchor) {
      throw new RequestApiError(400, key + ' filter references an image that does not exist');
    }
    result = result.filter((image) => (image.Created - anchor.Created) * direction < 0);
  }
  return result;
}

async function imageIndexDescriptor(images: ImageStore, digest: string): Promise<Record<string, unknown>> {
  const bytes = await images.readBlob(digest, MAX_IMAGE_INDEX_BYTES);
  let value: unknown;
  try {value = JSON.parse(bytes.toString('utf8')) as unknown;}
  catch {throw new ImageEngineError(500, 'Stored image index is not valid JSON');}
  const mediaType = isJsonObject(value) && typeof value.mediaType === 'string'
    ? value.mediaType
    : 'application/vnd.oci.image.index.v1+json';
  return { mediaType, digest, size: bytes.byteLength };
}

function selectImageInspectVariant(variants: readonly StoredImage[], platformValue: string | null): StoredImage {
  let target: OciPlatform;
  if (platformValue === null) {
    target = { os: platform(), architecture: normalizeImageArchitecture(dockerArchitecture()) };
  } else {
    let value: unknown;
    try {value = JSON.parse(platformValue) as unknown;}
    catch {throw new RequestApiError(400, 'platform must be a JSON-encoded OCI platform');}
    if (!isJsonObject(value) || typeof value.os !== 'string' || !value.os.trim()
      || typeof value.architecture !== 'string' || !value.architecture.trim()
      || (value.variant !== undefined && typeof value.variant !== 'string')) {
      throw new RequestApiError(400, 'platform requires os and architecture');
    }
    target = {
      os: value.os.toLowerCase(),
      architecture: normalizeImageArchitecture(value.architecture.toLowerCase()),
      ...(typeof value.variant === 'string' && value.variant ? { variant: value.variant } : {}),
    };
  }
  const matches = variants.filter((image) => image.platform.os === target.os
    && image.platform.architecture === target.architecture
    && (target.variant === undefined || image.platform.variant === target.variant));
  const selected = matches.find((image) => !image.platform.variant) ?? matches[0];
  if (selected) {return selected;}
  if (platformValue === null && variants.length > 0) {return variants[0]!;}
  throw new ImageEngineError(404, 'No image manifest found for platform ' + target.os + '/' + target.architecture + (target.variant ? '/' + target.variant : ''));
}

function normalizeImageArchitecture(value: string): string {
  return ({ x64: 'amd64', x86_64: 'amd64', aarch64: 'arm64', i386: '386', i686: '386' } as Record<string, string>)[value] ?? value;
}

async function imageManifestSummaries(images: ImageStore, image: StoredImage): Promise<readonly Record<string, unknown>[]> {
  let descriptors: OciDescriptor[];
  if (image.indexDigest) {
    const bytes = await images.readBlob(image.indexDigest, MAX_IMAGE_INDEX_BYTES);
    let index: unknown;
    try {index = JSON.parse(bytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(500, 'Stored image index is not valid JSON');}
    if (!isJsonObject(index) || !Array.isArray(index.manifests)) {throw new ImageEngineError(500, 'Stored image index has no manifest list');}
    descriptors = index.manifests.map(parseImageSummaryDescriptor);
    if (!descriptors.some((descriptor) => descriptor.digest === image.manifestDigest)) {
      const manifestBytes = await images.readBlob(image.manifestDigest, MAX_IMAGE_MANIFEST_BYTES);
      descriptors.unshift({
        mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
        digest: image.manifestDigest,
        size: manifestBytes.byteLength,
        platform: image.platform,
      });
    }
  } else {
    const manifestBytes = await images.readBlob(image.manifestDigest, MAX_IMAGE_MANIFEST_BYTES);
    descriptors = [{
      mediaType: image.manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
      digest: image.manifestDigest,
      size: manifestBytes.byteLength,
      platform: image.platform,
    }];
  }
  return Promise.all(descriptors.map(async (descriptor) => imageManifestSummary(images, descriptor, image.platform)));
}

async function imageManifestSummary(
  images: ImageStore,
  descriptor: OciDescriptor,
  fallbackPlatform: StoredImage['platform'],
): Promise<Record<string, unknown>> {
  const kind = descriptor.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
    || descriptor.artifactType === 'application/vnd.in-toto+json'
    ? 'attestation'
    : ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(descriptor.mediaType)
      ? 'image' : 'unknown';
  let available = await images.hasBlob(descriptor.digest, descriptor.size);
  let content = available ? descriptor.size : 0;
  if (available && kind !== 'unknown') {
    const bytes = await images.readBlob(descriptor.digest, MAX_IMAGE_MANIFEST_BYTES);
    let manifest: unknown;
    try {manifest = JSON.parse(bytes.toString('utf8')) as unknown;}
    catch {throw new ImageEngineError(500, 'Stored image manifest is not valid JSON');}
    if (!isJsonObject(manifest) || !isJsonObject(manifest.config) || !Array.isArray(manifest.layers)) {
      throw new ImageEngineError(500, 'Stored image manifest has an invalid shape');
    }
    const children = [parseImageSummaryDescriptor(manifest.config), ...manifest.layers.map(parseImageSummaryDescriptor)];
    for (const child of children) {
      if (child.data !== undefined) {continue;}
      if (await images.hasBlob(child.digest, child.size)) {content += child.size;}
      else {available = false;}
    }
  }
  return {
    ID: descriptor.digest,
    Descriptor: apiImageDescriptor(descriptor),
    Available: available,
    Size: { Content: content, Total: content },
    Kind: kind,
    ...(kind === 'attestation' ? { AttestationData: { For: descriptor.annotations?.['vnd.docker.reference.digest'] ?? '' } } : {}),
    ...(kind === 'image' ? {
      ImageData: {
        Platform: apiImagePlatform(descriptor.platform ?? fallbackPlatform),
        Containers: [],
        Size: { Unpacked: 0 },
      },
    } : {}),
  };
}

function apiImagePlatform(platform: StoredImage['platform']): Record<string, unknown> {
  return {
    os: platform.os,
    architecture: platform.architecture,
    ...(platform.variant ? { variant: platform.variant } : {}),
    ...(platform.osVersion ? { 'os.version': platform.osVersion } : {}),
    ...(platform.osFeatures ? { 'os.features': platform.osFeatures } : {}),
  };
}

function parseImageSummaryDescriptor(value: unknown): OciDescriptor {
  if (!isJsonObject(value) || typeof value.mediaType !== 'string' || typeof value.digest !== 'string'
    || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new ImageEngineError(500, 'Stored image index contains an invalid OCI descriptor');
  }
  const annotations = isJsonObject(value.annotations)
    ? Object.fromEntries(Object.entries(value.annotations).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  const platform = isJsonObject(value.platform) && typeof value.platform.os === 'string' && typeof value.platform.architecture === 'string'
    ? {
      os: value.platform.os,
      architecture: value.platform.architecture,
      ...(typeof value.platform.variant === 'string' ? { variant: value.platform.variant } : {}),
      ...(typeof value.platform['os.version'] === 'string' ? { osVersion: value.platform['os.version'] } : {}),
      ...(Array.isArray(value.platform['os.features']) && value.platform['os.features'].every((feature) => typeof feature === 'string')
        ? { osFeatures: value.platform['os.features'] as string[] } : {}),
    }
    : undefined;
  return {
    mediaType: value.mediaType,
    digest: normalizeDigest(value.digest),
    size: value.size,
    ...(Array.isArray(value.urls) && value.urls.every((url) => typeof url === 'string') ? { urls: value.urls as string[] } : {}),
    ...(typeof value.data === 'string' ? { data: value.data } : {}),
    ...(platform ? { platform } : {}),
    ...(typeof value.artifactType === 'string' ? { artifactType: value.artifactType } : {}),
    ...(annotations && Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

function apiImageDescriptor(descriptor: OciDescriptor): Record<string, unknown> {
  return {
    mediaType: descriptor.mediaType,
    digest: descriptor.digest,
    size: descriptor.size,
    ...(descriptor.urls ? { urls: descriptor.urls } : {}),
    ...(descriptor.data !== undefined ? { data: descriptor.data } : {}),
    ...(descriptor.platform ? { platform: {
      os: descriptor.platform.os,
      architecture: descriptor.platform.architecture,
      ...(descriptor.platform.variant ? { variant: descriptor.platform.variant } : {}),
      ...(descriptor.platform.osVersion ? { 'os.version': descriptor.platform.osVersion } : {}),
      ...(descriptor.platform.osFeatures ? { 'os.features': descriptor.platform.osFeatures } : {}),
    } } : {}),
    ...(descriptor.artifactType ? { artifactType: descriptor.artifactType } : {}),
    ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
  };
}

type ImageListFilters = Readonly<Record<string, readonly string[]>>;

function decodeImageFilters(value: string | null, supported: readonly string[]): ImageListFilters {
  if (!value) {return {};}
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new RequestApiError(400, 'filters must be a JSON object');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestApiError(400, 'filters must be a JSON object');
  }
  assertSupportedFilters(parsed as Record<string, unknown>, supported);
  const result: Record<string, readonly string[]> = {};
  for (const [key, raw] of Object.entries(parsed)) {
    const values = filterValues(raw);
    if (!values) {
      throw new RequestApiError(400, 'filter ' + key + ' must contain string values');
    }
    result[key] = values;
  }
  return result;
}

function imageMatchesReference(image: ImageSummary, reference: string): boolean {
  if (image.Id === reference || image.Id.startsWith(reference) || image.Id.replace(/^sha256:/, '').startsWith(reference.replace(/^sha256:/, ''))) {
    return true;
  }
  if (image.RepoTags.includes(reference) || image.RepoDigests.includes(reference)) {return true;}
  try {
    const parsed = parseImageReference(reference);
    return !parsed.digest && image.RepoTags.includes(parsed.familiarName + ':' + (parsed.tag ?? 'latest'));
  } catch {return false;}
}

/** Matches a full reference or its repository name. Like Docker, `*` and `?` stop at a slash. */
function matchesImagePattern(reference: string, pattern: string): boolean {
  let expression = '^';
  for (const character of pattern) {
    if (character === '*') {expression += '[^/]*';}
    else if (character === '?') {expression += '[^/]';}
    else {expression += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');}
  }
  const matcher = new RegExp(expression + '$');
  const repository = reference.replace(/@.*$/, '').replace(/:[^/:]*$/, '');
  return matcher.test(reference) || matcher.test(repository);
}

async function handleImageCreate(
  request: IncomingMessage,
  response: ServerResponse,
  config: EngineConfig,
  images: ImageStore,
  requestUrl: URL,
  events: ContainerEngine['events'],
): Promise<void> {
  const fromImage = requestUrl.searchParams.get('fromImage');
  const fromSource = requestUrl.searchParams.get('fromSrc');
  if (fromSource !== null) {
    if (requestUrl.searchParams.has('fromImage')) {throw new RequestApiError(400, 'fromImage and fromSrc cannot be used together');}
    if (!fromSource) {throw new RequestApiError(400, 'fromSrc must be a URL or -');}
    const repository = requestUrl.searchParams.get('repo') ?? undefined;
    const changes = requestUrl.searchParams.getAll('changes');
    const controller = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!response.writableEnded) {controller.abort(new Error('Client closed the image import connection'));}
    };
    response.once('close', abortOnDisconnect);
    try {
      const image = await importImage(images, {
        source: fromSource === '-' ? request : fromSource,
        ...(repository !== undefined ? { repository } : {}),
        ...(requestUrl.searchParams.has('tag') ? { tag: requestUrl.searchParams.get('tag') ?? '' } : {}),
        ...(requestUrl.searchParams.has('message') ? { message: requestUrl.searchParams.get('message') ?? '' } : {}),
        ...(changes.length > 0 ? { changes } : {}),
        ...(requestUrl.searchParams.has('platform') ? { platform: requestUrl.searchParams.get('platform') ?? '' } : {}),
        signal: controller.signal,
      });
      events.emit('image', 'import', image.id, { name: image.repoTags[0] ?? fromSource });
      for (const tag of image.repoTags) {events.emit('image', 'tag', image.id, { name: tag });}
      sendJson(response, 200, { status: 'Import complete', id: image.id });
    } finally {
      response.off('close', abortOnDisconnect);
    }
    return;
  }
  if (!fromImage) {throw new RequestApiError(400, 'fromImage or fromSrc is required');}
  if (requestUrl.searchParams.has('repo') || requestUrl.searchParams.has('message') || requestUrl.searchParams.has('changes')) {
    throw new RequestApiError(400, 'repo, message, and changes can only be used when importing an image');
  }

  const reference = parseImageReference(fromImage, requestUrl.searchParams.get('tag') ?? undefined);
  const auth = decodeRegistryAuthHeader(headerValue(request.headers['x-registry-auth']), reference.registry);
  const controller = new AbortController();
  const abortOnDisconnect = (): void => {
    if (!response.writableEnded) {controller.abort(new Error('Client closed the image pull connection'));}
  };
  response.once('close', abortOnDisconnect);

  let started = false;
  const writeProgress = async (event: ImagePullProgress): Promise<void> => {
    if (response.destroyed || response.writableEnded) {
      throw new Error('Image pull response is no longer writable');
    }
    if (!started) {
      started = true;
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Transfer-Encoding', 'chunked');
    }
    const chunk: Record<string, unknown> = { status: event.status };
    if (event.id) {chunk.id = event.id;}
    if (event.progressDetail) {chunk.progressDetail = event.progressDetail;}
    if (event.error) {chunk.error = event.error;}
    if (!response.write(JSON.stringify(chunk) + '\n')) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {cleanup(); resolve();};
        const onClose = (): void => {cleanup(); reject(new Error('Image pull response closed before progress was delivered'));};
        const cleanup = (): void => {response.off('drain', onDrain); response.off('close', onClose);};
        response.once('drain', onDrain);
        response.once('close', onClose);
      });
    }
  };

  try {
    const requestedTag = requestUrl.searchParams.get('tag');
    const requestedPlatform = requestUrl.searchParams.get('platform');
    const pulled = await pullImage(images, fromImage, {
      ...(requestedTag !== null ? { tag: requestedTag } : {}),
      ...(requestedPlatform !== null ? { platform: requestedPlatform } : {}),
      insecureRegistries: config.insecureRegistries,
      ...(auth ? { auth } : {}),
      signal: controller.signal,
      onProgress: writeProgress,
    });
    for (const image of pulled) {events.emit('image', 'pull', image.id, { name: image.repoTags[0] ?? reference.familiarName });}
    if (started && !response.writableEnded) {response.end();}
    else if (!started) {sendJson(response, 200, {});}
  } catch (error) {
    if (response.headersSent) {
      const message = errorMessage(error);
      if (!response.destroyed && !response.writableEnded) {
        response.write(JSON.stringify({ error: message, errorDetail: { message, code: statusCodeForError(error) } }) + '\n');
        response.end();
      }
      return;
    }
    throw error;
  } finally {
    response.off('close', abortOnDisconnect);
  }
}

async function handleImageBuild(
  request: IncomingMessage,
  response: ServerResponse,
  config: EngineConfig,
  images: ImageStore,
  containers: ContainerEngine,
  plugins: PluginEngine,
  buildSessions: BuildSessionManager,
  requestUrl: URL,
): Promise<void> {
  const version = requestUrl.searchParams.get('version') ?? '1';
  if (version !== '1' && version !== '2') {throw new RequestApiError(400, 'version must be 1 or 2');}
  const buildOutput = version === '2'
    ? parseBuildKitOutput(requestUrl.searchParams.get('outputs'))
    : { tags: [], push: false, pushByDigest: false, nameCanonical: false, registryInsecure: false };
  const buildTags = [...new Set([...requestUrl.searchParams.getAll('t'), ...buildOutput.tags])];
  if (buildOutput.push && buildTags.length === 0) {throw new RequestApiError(400, 'Build output push requires at least one image name');}
  if (requestUrl.searchParams.has('session') && !requestUrl.searchParams.get('session')) {
    throw new RequestApiError(400, 'session must not be empty');
  }
  const buildArgs = parseStringMap(requestUrl.searchParams.get('buildargs'), 'buildargs', true);
  const labels = parseStringMap(requestUrl.searchParams.get('labels'), 'labels', false);
  const cacheFrom = parseStringArrayParameter(requestUrl.searchParams.get('cachefrom'), 'cachefrom');
  const quiet = parseBooleanParameter(requestUrl.searchParams.get('q'));
  const registryConfig = parseRegistryConfig(headerValue(request.headers['x-registry-config']));
  const controller = new AbortController();
  const abortOnDisconnect = (): void => {
    if (!response.writableEnded) {controller.abort(new Error('Client closed the image build connection'));}
  };
  response.once('close', abortOnDisconnect);
  let started = false;
  let remoteContext: RemoteBuildContext | undefined;
  const writeProgress = async (event: Parameters<BuildProgress>[0]): Promise<void> => {
    if (response.destroyed || response.writableEnded) {throw new Error('Image build response is no longer writable');}
    if (!started) {
      started = true;
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Transfer-Encoding', 'chunked');
    }
    if (!response.write(JSON.stringify(event) + '\n')) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {cleanup(); resolve();};
        const onClose = (): void => {cleanup(); reject(new Error('Image build response closed before progress was delivered'));};
        const cleanup = (): void => {response.off('drain', onDrain); response.off('close', onClose);};
        response.once('drain', onDrain);
        response.once('close', onClose);
      });
    }
  };
  try {
    const remote = requestUrl.searchParams.get('remote');
    let source: NodeJS.ReadableStream = request;
    if (remote) {
      remoteContext = await openRemoteBuildContext(images.dataRoot, remote, controller.signal);
      source = remoteContext.source;
    } else if ((headerValue(request.headers['content-type']) ?? '').toLowerCase().startsWith('text/plain')) {
      remoteContext = await openTextBuildContext(images.dataRoot, request, controller.signal);
      source = remoteContext.source;
    }
    const image = await buildImage(images, containers, config, source, {
      dockerfile: remoteContext?.dockerfile ?? requestUrl.searchParams.get('dockerfile') ?? 'Dockerfile',
      tags: buildTags,
      quiet,
      buildArgs,
      labels,
      ...(requestUrl.searchParams.get('target') ? { target: requestUrl.searchParams.get('target')! } : {}),
      ...(requestUrl.searchParams.get('platform') ? { platform: requestUrl.searchParams.get('platform')! } : {}),
      ...(requestUrl.searchParams.get('networkmode') ? { networkMode: requestUrl.searchParams.get('networkmode')! } : {}),
      runHostConfig: parseBuildRunHostConfig(requestUrl.searchParams),
      ...(requestUrl.searchParams.get('session') ? {
        buildSession: buildSessions.secretProvider(requestUrl.searchParams.get('session')!),
      } : {}),
      pull: parseBooleanParameter(requestUrl.searchParams.get('pull')),
      noCache: parseBooleanParameter(requestUrl.searchParams.get('nocache')),
      cacheFrom,
      removeIntermediateContainers: parseBooleanParameter(requestUrl.searchParams.get('rm') ?? 'true'),
      forceRemoveIntermediateContainers: parseBooleanParameter(requestUrl.searchParams.get('forcerm')),
      ...(Object.keys(registryConfig).length > 0 ? { auth: registryConfig } : {}),
      signal: controller.signal,
      onProgress: writeProgress,
    });
    for (const tag of image.repoTags) {containers.events.emit('image', 'create', image.id, { name: tag });}
    if (buildOutput.nameCanonical) {
      await images.addRepoDigests(image.id, buildTags.map((tag) => imageReferenceDigest(parseImageReference(tag), image.manifestDigest)));
    }
    if (buildOutput.push) {
      const reportPushProgress = async (event: ImagePullProgress): Promise<void> => {
        if (!quiet) {await writeProgress({ stream: event.status + (event.id ? ' ' + event.id : '') + '\n' });}
      };
      if (buildOutput.pushByDigest) {
        const repositories = new Set(buildTags.map((tag) => parseImageReference(tag).familiarName));
        for (const repository of repositories) {
          const reference = parseImageReference(repository);
          const auth = registryAuthForBuildOutput(registryConfig, repository);
          await pushImageByDigest(images, repository, image, {
            insecureRegistries: outputInsecureRegistries(config.insecureRegistries, reference.registry, buildOutput.registryInsecure),
            ...(auth ? { auth } : {}),
            signal: controller.signal,
            onProgress: reportPushProgress,
          });
          containers.events.emit('image', 'push', image.id, { name: reference.familiarName + '@' + normalizeDigest(image.manifestDigest) });
        }
      } else {
        for (const tag of buildTags) {
          const reference = parseImageReference(tag);
          const auth = registryAuthForBuildOutput(registryConfig, tag);
          await pushImage(images, reference.familiarName, {
            tag: reference.tag ?? 'latest',
            insecureRegistries: outputInsecureRegistries(config.insecureRegistries, reference.registry, buildOutput.registryInsecure),
            ...(auth ? { auth } : {}),
            signal: controller.signal,
            onProgress: reportPushProgress,
          });
          containers.events.emit('image', 'push', image.id, { name: imageReferenceTag(reference) });
        }
      }
    }
    await remoteContext?.finished;
    if (started && !response.writableEnded) {response.end();}
    else if (!started) {sendJson(response, 200, {});}
  } catch (error) {
    if (response.headersSent) {
      const message = errorMessage(error);
      if (!response.destroyed && !response.writableEnded) {
        response.write(JSON.stringify({ error: message, errorDetail: { message, ...(error instanceof BuildCommandError ? { code: error.exitCode } : {}) } }) + '\n');
        response.end();
      }
      return;
    }
    throw error;
  } finally {
    response.off('close', abortOnDisconnect);
    await images.garbageCollectBlobs(() => plugins.referencedBlobDigests()).catch((error: unknown) => {
      console.error('Image build blob cleanup failed:', errorMessage(error));
    });
    await remoteContext?.cleanup();
  }
}

function parseBuildRunHostConfig(searchParams: URLSearchParams): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const integerFields = [
    ['memory', 'Memory', 0],
    ['memswap', 'MemorySwap', -1],
    ['cpushares', 'CpuShares', 0],
    ['cpuperiod', 'CpuPeriod', 0],
    ['cpuquota', 'CpuQuota', -1],
    ['shmsize', 'ShmSize', 0],
  ] as const;
  for (const [parameter, field, minimum] of integerFields) {
    const value = searchParams.get(parameter);
    if (value === null || value === '') {continue;}
    if (!/^-?\d+$/.test(value)) {throw new RequestApiError(400, parameter + ' must be an integer');}
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < minimum) {
      throw new RequestApiError(400, parameter + ' must be a safe integer greater than or equal to ' + minimum);
    }
    if (field !== 'ShmSize' || parsed > 0) {result[field] = parsed;}
  }
  const cpuSet = searchParams.get('cpusetcpus');
  if (cpuSet !== null) {result.CpusetCpus = cpuSet;}
  const extraHosts = searchParams.getAll('extrahosts').flatMap((value) => value.split(',').map((host) => host.trim()).filter(Boolean));
  if (extraHosts.length > 0) {result.ExtraHosts = extraHosts;}
  const ulimits = searchParams.get('ulimits');
  if (ulimits !== null && ulimits !== '') {
    let parsed: unknown;
    try {parsed = JSON.parse(ulimits) as unknown;}
    catch {throw new RequestApiError(400, 'ulimits must be a JSON array');}
    if (parsed !== null && !Array.isArray(parsed)) {throw new RequestApiError(400, 'ulimits must be a JSON array');}
    if (Array.isArray(parsed) && parsed.length > 0) {
      buildRlimits({ Ulimits: parsed });
      result.Ulimits = parsed;
    }
  }
  return result;
}

function parseBuildKitOutput(value: string | null): Readonly<{
  tags: readonly string[];
  push: boolean;
  pushByDigest: boolean;
  nameCanonical: boolean;
  registryInsecure: boolean;
}> {
  if (value === null || value.trim() === '') {
    return { tags: [], push: false, pushByDigest: false, nameCanonical: false, registryInsecure: false };
  }
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new RequestApiError(400, 'outputs must be a JSON array');}
  if (!Array.isArray(parsed)) {throw new RequestApiError(400, 'outputs must be a JSON array');}
  if (parsed.length !== 1) {throw new RequestApiError(400, 'outputs must contain one image output');}
  const tags: string[] = [];
  let push = false;
  let pushByDigest = false;
  let nameCanonical = false;
  let registryInsecure = false;
  for (const [index, output] of parsed.entries()) {
    if (!isJsonObject(output) || output.Type !== 'moby') {
      throw new RequestApiError(501, 'Build supports the moby image output');
    }
    const attributes = output.Attrs ?? {};
    if (!isJsonObject(attributes) || !Object.values(attributes).every((item) => typeof item === 'string')) {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs must contain string values');
    }
    const supportedAttributes = new Set(['name', 'type', 'unpack', 'push', 'push-by-digest', 'name-canonical', 'registry.insecure']);
    const unsupported = Object.keys(attributes).find((name) => !supportedAttributes.has(name));
    if (unsupported) {throw new RequestApiError(501, 'Build output attribute is not supported: ' + unsupported);}
    const outputType = attributes.type;
    if (outputType !== undefined && outputType !== 'image') {
      throw new RequestApiError(501, 'Build supports image outputs');
    }
    if (attributes.unpack !== undefined && attributes.unpack !== 'true' && attributes.unpack !== 'false') {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs.unpack must be true or false');
    }
    if (attributes.push !== undefined && attributes.push !== 'true' && attributes.push !== 'false') {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs.push must be true or false');
    }
    if (attributes['push-by-digest'] !== undefined && attributes['push-by-digest'] !== 'true' && attributes['push-by-digest'] !== 'false') {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs.push-by-digest must be true or false');
    }
    if (attributes['name-canonical'] !== undefined && attributes['name-canonical'] !== 'true' && attributes['name-canonical'] !== 'false') {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs.name-canonical must be true or false');
    }
    if (attributes['registry.insecure'] !== undefined && attributes['registry.insecure'] !== 'true' && attributes['registry.insecure'] !== 'false') {
      throw new RequestApiError(400, 'outputs[' + index + '].Attrs.registry.insecure must be true or false');
    }
    push = attributes.push === 'true';
    pushByDigest = attributes['push-by-digest'] === 'true';
    nameCanonical = attributes['name-canonical'] === 'true';
    registryInsecure = attributes['registry.insecure'] === 'true';
    if (pushByDigest) {push = true;}
    if (attributes.name !== undefined) {
      if (typeof attributes.name !== 'string') {throw new RequestApiError(400, 'outputs[' + index + '].Attrs.name must be a string');}
      const names = attributes.name.split(',').map((name: string) => name.trim()).filter(Boolean);
      if (names.length === 0) {throw new RequestApiError(400, 'outputs[' + index + '].Attrs.name must contain an image name');}
      tags.push(...names);
    }
  }
  return { tags, push, pushByDigest, nameCanonical, registryInsecure };
}

function outputInsecureRegistries(
  configured: readonly string[],
  registry: string,
  useHttp: boolean,
): readonly string[] {
  return useHttp ? [...new Set([...configured, registry])] : configured;
}

function registryAuthForBuildOutput(
  authConfig: Readonly<Record<string, unknown>>,
  image: string,
): ReturnType<typeof decodeRegistryAuthHeader> {
  const reference = parseImageReference(image);
  const value = authConfig[reference.registry]
    ?? authConfig['https://' + reference.registry + '/v1/']
    ?? (reference.registry === 'docker.io' ? authConfig['https://index.docker.io/v1/'] : undefined)
    ?? authConfig[reference.registryHost];
  if (!isJsonObject(value)) {return undefined;}
  return decodeRegistryAuthHeader(Buffer.from(JSON.stringify(value)).toString('base64url'), reference.registry);
}

function parseStringArrayParameter(value: string | null, name: string): string[] {
  if (value === null || value === '') {return [];}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new RequestApiError(400, name + ' must be a JSON array of strings');}
  if (parsed === null) {return [];}
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new RequestApiError(400, name + ' must be a JSON array of strings');
  }
  if (parsed.some((item) => item.trim() === '')) {throw new RequestApiError(400, name + ' entries must be non-empty image references');}
  return parsed;
}

function parseStringMap(value: string | null, name: string, allowNull: boolean): Record<string, string> {
  if (!value) {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new RequestApiError(400, name + ' must be a JSON object');}
  if (parsed === null) {return {};}
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {throw new RequestApiError(400, name + ' must be a JSON object');}
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item === 'string') {result[key] = item;}
    else if (item === null && allowNull) {continue;}
    else {throw new RequestApiError(400, name + ' values must be strings');}
  }
  return result;
}

function parseRegistryConfig(value: string | undefined): Record<string, unknown> {
  if (!value) {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as unknown;}
  catch {throw new RequestApiError(400, 'X-Registry-Config must be base64-encoded JSON');}
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {throw new RequestApiError(400, 'X-Registry-Config must contain a JSON object');}
  return parsed as Record<string, unknown>;
}

async function handleImagePush(
  request: IncomingMessage,
  response: ServerResponse,
  config: EngineConfig,
  images: ImageStore,
  requestUrl: URL,
  rawName: string,
  events: ContainerEngine['events'],
): Promise<void> {
  const reference = parseImageReference(decodePathParameter(rawName));
  const auth = decodeRegistryAuthHeader(headerValue(request.headers['x-registry-auth']), reference.registry);
  const controller = new AbortController();
  const abortOnDisconnect = (): void => {
    if (!response.writableEnded) {controller.abort(new Error('Client closed the image push connection'));}
  };
  response.once('close', abortOnDisconnect);

  let started = false;
  const writeProgress = async (event: ImagePullProgress): Promise<void> => {
    if (response.destroyed || response.writableEnded) {throw new Error('Image push response is no longer writable');}
    if (!started) {
      started = true;
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Transfer-Encoding', 'chunked');
    }
    const chunk: Record<string, unknown> = { status: event.status };
    if (event.id) {chunk.id = event.id;}
    if (event.progressDetail) {chunk.progressDetail = event.progressDetail;}
    if (event.error) {chunk.error = event.error;}
    if (!response.write(JSON.stringify(chunk) + '\n')) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {cleanup(); resolve();};
        const onClose = (): void => {cleanup(); reject(new Error('Image push response closed before progress was delivered'));};
        const cleanup = (): void => {response.off('drain', onDrain); response.off('close', onClose);};
        response.once('drain', onDrain);
        response.once('close', onClose);
      });
    }
  };

  try {
    await pushImage(images, reference.familiarName, {
      ...(requestUrl.searchParams.has('tag') ? { tag: requestUrl.searchParams.get('tag') ?? '' } : {}),
      ...(requestUrl.searchParams.has('platform') ? { platform: requestUrl.searchParams.get('platform') ?? '' } : {}),
      insecureRegistries: config.insecureRegistries,
      ...(auth ? { auth } : {}),
      signal: controller.signal,
      onProgress: writeProgress,
    });
    for (const image of await images.list()) {
      for (const tag of image.repoTags) {
        const taggedReference = parseImageReference(tag);
        if (taggedReference.registry === reference.registry && taggedReference.repository === reference.repository) {
          events.emit('image', 'push', image.id, { name: tag });
        }
      }
    }
    if (started && !response.writableEnded) {response.end();}
    else if (!started) {sendJson(response, 200, {});}
  } catch (error) {
    if (response.headersSent) {
      const message = errorMessage(error);
      if (!response.destroyed && !response.writableEnded) {
        response.write(JSON.stringify({ error: message, errorDetail: { message, code: statusCodeForError(error) } }) + '\n');
        response.end();
      }
      return;
    }
    throw error;
  } finally {
    response.off('close', abortOnDisconnect);
  }
}

async function handleImageGet(
  response: ServerResponse,
  images: ImageStore,
  names: readonly string[],
  platform: string | undefined,
): Promise<void> {
  const archive = await prepareImageArchive(images, names, platform);
  const tar = spawn('tar', ['--create', '--hard-dereference', '--file=-', '--directory=' + archive.directory, '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr: Buffer[] = [];
  let stderrSize = 0;
  tar.stderr?.on('data', (chunk: Buffer) => {
    if (stderrSize >= 64 * 1024) {return;}
    const bytes = Buffer.from(chunk);
    stderr.push(bytes.subarray(0, 64 * 1024 - stderrSize));
    stderrSize += bytes.length;
  });
  const closed = new Promise<number>((resolve, reject) => {
    tar.once('error', reject);
    tar.once('close', (code) => resolve(code ?? 1));
  });
  response.statusCode = 200;
  response.setHeader('Content-Type', 'application/x-tar');
  try {
    await pipeline(tar.stdout!, response);
    const code = await closed;
    if (code !== 0) {throw new Error(Buffer.concat(stderr).toString('utf8').trim() || 'Could not create image archive');}
  } catch (error) {
    tar.kill('SIGTERM');
    await closed.catch(() => undefined);
    throw new ImageEngineError(500, 'Could not stream image archive: ' + errorMessage(error), { cause: error });
  } finally {
    await archive.cleanup();
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new RequestApiError(413, 'Request body exceeded the 8 MiB limit');
    }
    chunks.push(chunk);
  }
  if (size === 0) {throw new RequestApiError(400, 'Request body must contain JSON');}
  try {return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;}
  catch {throw new RequestApiError(400, 'Request body is not valid JSON');}
}

async function readPluginPrivilegesBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {throw new RequestApiError(413, 'Plugin privileges body exceeded the 8 MiB limit');}
    chunks.push(chunk);
  }
  if (size === 0) {return [];}
  try {return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;}
  catch {throw new RequestApiError(400, 'Plugin privileges body is not valid JSON');}
}

async function readOptionalJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {throw new RequestApiError(413, 'Request body exceeded the 8 MiB limit');}
    chunks.push(chunk);
  }
  if (size === 0) {return {};}
  try {return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;}
  catch {throw new RequestApiError(400, 'Request body is not valid JSON');}
}

async function pruneContainers(
  containers: ContainerEngine,
  query: URLSearchParams,
): Promise<Readonly<{ ContainersDeleted: readonly string[]; SpaceReclaimed: number }>> {
  const filters = decodeImageFilters(query.get('filters'), ['label', 'label!', 'until']);
  const all = await containers.list(new URLSearchParams('all=1&size=1'));
  const candidates = all.filter((item) => item.State === 'created' || item.State === 'exited' || item.State === 'dead');
  const until = filters.until?.map(parseUntilFilter);
  const deleted: string[] = [];
  let reclaimed = 0;
  for (const item of candidates) {
    const id = typeof item.Id === 'string' ? item.Id : '';
    if (!id) {continue;}
    const created = typeof item.Created === 'number' ? item.Created : Number.NaN;
    if (until?.length && !until.some((limit) => created <= limit)) {continue;}
    const labels = typeof item.Labels === 'object' && item.Labels !== null && !Array.isArray(item.Labels)
      ? item.Labels as Record<string, unknown> : {};
    if (!matchesLabelFilters(labels, filters)) {continue;}
    // A container that started or disappeared since the listing must not stop the others from being pruned.
    try {await containers.remove(id);}
    catch (error) {
      if (error instanceof ImageEngineError && (error.statusCode === 404 || error.statusCode === 409)) {continue;}
      throw error;
    }
    deleted.push(id);
    if (typeof item.SizeRw === 'number') {reclaimed += item.SizeRw;}
  }
  return { ContainersDeleted: deleted, SpaceReclaimed: reclaimed };
}

async function pruneImageParents(
  images: ImageStore,
  containers: ContainerEngine,
  removed: ImageRemovalResult,
  parents: ReadonlyMap<string, string>,
): Promise<ImageRemovalResult> {
  const deleted = new Set(removed.flatMap((entry) => entry.Deleted ? [entry.Deleted] : []));
  const pending = [...deleted].flatMap((id) => parents.get(id) ? [parents.get(id)!] : []);
  const result: Array<{ Untagged?: string; Deleted?: string }> = [];
  while (pending.length) {
    const id = pending.pop()!;
    if (deleted.has(id)) {continue;}
    try {
      const parent = await images.find(id);
      if (parent.repoTags.length || parent.repoDigests.length || await containers.isImageInUse(id)) {continue;}
      const entries = await images.remove(id);
      if (!entries.some((entry) => entry.Deleted === id)) {continue;}
      result.push(...entries);
      deleted.add(id);
      if (parent.parentId) {pending.push(parent.parentId);}
    } catch (error) {
      if (![404, 409].includes(statusCodeForError(error))) {throw error;}
    }
  }
  return result;
}

async function pruneImages(
  images: ImageStore,
  containers: ContainerEngine,
  query: URLSearchParams,
  plugins: PluginEngine,
): Promise<Readonly<{ ImagesDeleted: readonly Record<string, string>[]; SpaceReclaimed: number }>> {
  const filters = decodeImageFilters(query.get('filters'), ['dangling', 'label', 'label!', 'until']);
  const dangling = filters.dangling ?? [];
  const pruneAllUnused = dangling.some((value) => value === 'false' || value === '0');
  if (dangling.some((value) => !['true', 'false', '1', '0'].includes(value))) {
    throw new RequestApiError(400, 'dangling filter must be true or false');
  }
  const until = filters.until?.map(parseUntilFilter);
  const summaries = await images.summary();
  const deleted: Array<Record<string, string>> = [];
  const remaining = new Map(summaries.map((image) => [image.Id, image]));
  const candidates = new Set<string>();
  for (const image of summaries) {
    if (!pruneAllUnused && image.RepoTags.some((tag) => tag !== '<none>:<none>')) {continue;}
    if (await containers.isImageInUse(image.Id)) {continue;}
    if (until?.length && !until.some((limit) => image.Created <= limit)) {continue;}
    if (!matchesLabelFilters(image.Labels, filters)) {continue;}
    candidates.add(image.Id);
  }
  let progress = true;
  while (progress && candidates.size) {
    progress = false;
    for (const id of candidates) {
      if ([...remaining.values()].some((image) => image.ParentId === id && image.Id !== id)) {continue;}
      deleted.push(...await images.remove(id, true) as Array<Record<string, string>>);
      remaining.delete(id);
      candidates.delete(id);
      progress = true;
    }
  }
  const spaceReclaimed = await images.garbageCollectBlobs(() => plugins.referencedBlobDigests());
  return { ImagesDeleted: deleted, SpaceReclaimed: spaceReclaimed };
}

function parseIntegerParameter(value: string | null, fallback: number, name: string): number {
  if (value === null || value === '') {return fallback;}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < -1) {throw new RequestApiError(400, name + ' must be an integer greater than or equal to -1');}
  return parsed;
}

function parseStopTimeoutParameter(value: string | null): number {
  if (value === null || value === '') {return 10;}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {throw new RequestApiError(400, 't must be an integer');}
  return parsed;
}

function parseConsoleDimension(value: string | null, name: string): number {
  if (value === null || value === '') {throw new RequestApiError(400, name + ' is required');}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new RequestApiError(400, name + ' must be an integer from 0 to 65535');
  }
  return parsed;
}

function parseBooleanParameter(value: string | null): boolean {
  if (value === null || value === '0' || value.toLowerCase() === 'false') {return false;}
  if (value === '1' || value.toLowerCase() === 'true') {return true;}
  throw new RequestApiError(400, 'Boolean query parameter must be true or false');
}

class RequestApiError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RequestApiError';
    this.statusCode = statusCode;
  }
}
