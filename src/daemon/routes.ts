import { platform } from 'node:os';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { ApiVersionError, assertSupportedApiVersion, compareApiVersions, ENGINE_API_VERSION, MIN_ENGINE_API_VERSION } from '../engine/api-version.js';
import { asRecord, errorMessage, RequestApiError, statusCodeForError } from './api-errors.js';
import { type EngineConfig } from './config.js';
import { assertSupportedFilters, filterValues, matchesLabel, matchesLabelFilters, parseUntilFilter } from '../engine/filters.js';
import { type EngineState } from './state.js';
import { BuildCommandError, ImageEngineError } from '../images/errors.js';
import { imageReferenceDigest, imageReferenceTag, normalizeDigest, parseImageReference } from '../images/reference.js';
import { decodeRegistryAuthHeader } from '../images/registry-auth.js';
import { pullImage } from '../images/pull.js';
import { pushImage, pushImageByDigest } from '../images/push.js';
import { loadImageArchive, prepareImageArchive } from '../images/archive.js';
import { buildImage, openRemoteBuildContext, openTextBuildContext, pruneBuildCache, type BuildCachePruneOptions, type BuildProgress, type RemoteBuildContext } from '../images/build.js';
import { ImageStore, type ImageRemovalResult } from '../images/store.js';
import { getImageAttestations } from '../images/attestations.js';
import { type ImagePullProgress, type ImageSummary } from '../images/types.js';
import { searchImages } from '../images/search.js';
import { inspectDistribution } from '../images/distribution.js';
import { authenticateRegistry } from '../images/login.js';
import { importImage } from '../images/import.js';
import { ContainerEngine } from '../containers/engine.js';
import { buildRlimits } from '../containers/runtime.js';
import { discoverCdiDevices } from '../containers/cdi.js';
import { containerFilesystemChanges, containerPathStat, exportContainer, getContainerPathArchive } from '../containers/archive.js';
import { putContainerArchive } from '../containers/archive-upload.js';
import { containerStats, previousCpuStats, type ContainerCpuSample } from '../containers/stats.js';
import { setTimeout as delay } from 'node:timers/promises';
import { booleanQuery } from '../engine/boolean-query.js';
import { eventMatches, type EngineEvent } from '../engine/events.js';
import { parseLogOptions } from '../containers/log-reader.js';
import { isJsonObject } from '../containers/store.js';
import { acceptWebSocket } from './websocket.js';
import { SwarmEngine } from '../swarm/engine.js';
import { SwarmControlServer } from '../swarm/control-server.js';
import type { SwarmWorkerAgent } from '../swarm/worker-agent.js';
import { PluginEngine } from '../plugins/engine.js';
import { BuildSessionManager } from './build-session.js';
import type { BuildkitControl } from './buildkit-control.js';
import { systemDiskUsage } from './disk-usage.js';
import { swarmTaskLogs, type SwarmLogContext } from './swarm-logs.js';
import { removeNetwork, servicesByNetwork } from './swarm-networks.js';
import { ensureSwarmIngressNetwork, removeSwarmNodeResources, resolveSwarmTaskNetworking, resumeSwarmTasks, swarmNetworkSettings, syncSwarmTaskNetworkReservations } from './swarm-tasks.js';
import { imageIndexDescriptor, imageManifestSummaries, inspectedImage, listedImage, mergePlatforms, selectImageInspectVariant } from './image-responses.js';
import { engineInfo, engineVersion } from './system-info.js';

const versionedPathPattern = /^\/v(\d+\.\d+)(\/.*|$)/;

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
    sendJson(response, 200, await engineVersion(config));
    return;
  }

  if (request.method === 'GET' && path === '/info') {
    const [imageList, containerList, swarmInfo, cdiDevices] = await Promise.all([
      images.list(), containers.list(new URLSearchParams('all=1')), swarm.info(), discoverCdiDevices(config.cdiSpecDirs),
    ]);
    sendJson(response, 200, await engineInfo({ config, state, apiVersion: apiVersion ?? ENGINE_API_VERSION, imageCount: imageList.length,
      containers: containerList, swarm: swarmInfo, plugins: plugins.info(), eventListeners: containers.events.listenerCount, cdiDevices }));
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
      await plugins.disable(name, booleanQuery(requestUrl.searchParams.get('force')));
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
    const removed = await plugins.remove(decodePathParameter(pluginDeleteMatch[1]), booleanQuery(requestUrl.searchParams.get('force')));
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
    const wasActive = Boolean((await swarm.info()).cluster);
    const nodeId = await swarm.init(await readJsonBody(request));
    try {
      // A forced new cluster can have other addresses.
      await swarmControl.stop();
      await swarmControl.startIfActive();
      await ensureSwarmIngressNetwork(containers, swarm);
    }
    catch (error) {
      await swarmControl.stop().catch(() => undefined);
      if (!wasActive) {await swarm.leave(true).catch(() => undefined);}
      throw error;
    }
    sendJson(response, 200, nodeId);
    return;
  }

  if (request.method === 'POST' && path === '/swarm/leave') {
    const nodeId = String((await swarm.info()).swarm.NodeID ?? '');
    await swarm.leave(booleanQuery(requestUrl.searchParams.get('force')));
    await swarmWorker.leave();
    await swarmControl.stop();
    await removeSwarmNodeResources(nodeId, containers, plugins);
    sendJson(response, 200, {});
    return;
  }

  if (request.method === 'POST' && path === '/swarm/update') {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    await swarm.update(version, await readJsonBody(request), {
      rotateWorkerToken: booleanQuery(requestUrl.searchParams.get('rotateWorkerToken')),
      rotateManagerToken: booleanQuery(requestUrl.searchParams.get('rotateManagerToken')),
      rotateManagerUnlockKey: booleanQuery(requestUrl.searchParams.get('rotateManagerUnlockKey')),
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
    await swarmControl.startIfActive();
    await resumeSwarmTasks(containers, swarm);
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
      await swarm.removeNode(nodeId, booleanQuery(requestUrl.searchParams.get('force')));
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
    const includeStatus = booleanQuery(requestUrl.searchParams.get('status'));
    sendJson(response, 200, await swarm.listServices(
      filters,
      includeStatus,
    ));
    return;
  }

  /** A service whose networks do not exist or do not fit together is refused before anything is stored. */
  const checkNetworks = async (spec: Readonly<Record<string, unknown>>): Promise<void> => {
    if (asRecord(spec.TaskTemplate).Runtime === 'plugin') {return;}
    await resolveSwarmTaskNetworking(asRecord(spec.TaskTemplate), spec, String(spec.Name ?? ''), containers, swarm);
  };

  if (request.method === 'POST' && path === '/services/create') {
    const registryAuth = headerValue(request.headers['x-registry-auth']);
    const created = await swarm.createService(await readJsonBody(request), registryAuth ? { registryAuth } : {}, checkNetworks);
    const service = await swarm.inspectService(created.ID);
    containers.events.emit('service', 'create', created.ID, { name: String(asRecord(service.Spec).Name ?? '') });
    sendJson(response, 201, { ID: created.ID, Warnings: created.Warnings });
    return;
  }

  const serviceLogsMatch = /^\/services\/(.+)\/logs$/.exec(path);
  if (request.method === 'GET' && serviceLogsMatch?.[1]) {
    const reference = decodePathParameter(serviceLogsMatch[1]);
    const { ID, Spec } = await swarm.inspectService(reference);
    await sendSwarmLogs(response, request, { service: [String(ID)] }, asRecord(Spec).TaskTemplate, requestUrl.searchParams, apiVersion,
      { containers, swarm, remote: swarmControl.logs });
    return;
  }

  const serviceUpdateMatch = /^\/services\/(.+)\/update$/.exec(path);
  if (request.method === 'POST' && serviceUpdateMatch?.[1]) {
    const version = parseRequiredVersionParameter(requestUrl.searchParams.get('version'), 'version');
    const registryAuth = headerValue(request.headers['x-registry-auth']);
    const registryAuthFrom = requestUrl.searchParams.get('registryAuthFrom');
    const reference = decodePathParameter(serviceUpdateMatch[1]);
    const { ID: serviceId } = await swarm.inspectService(reference);
    await swarm.updateService(reference, version, await readJsonBody(request), {
      rollback: requestUrl.searchParams.get('rollback') === 'previous',
      ...(registryAuth ? { registryAuth } : {}),
      ...(registryAuthFrom ? { registryAuthFrom } : {}),
    }, checkNetworks);
    const service = await swarm.inspectService(String(serviceId));
    containers.events.emit('service', 'update', String(serviceId), { name: String(asRecord(service.Spec).Name ?? '') });
    sendJson(response, 200, { Warnings: null });
    return;
  }

  const serviceMatch = /^\/services\/(.+)$/.exec(path);
  if (serviceMatch?.[1]) {
    const reference = decodePathParameter(serviceMatch[1]);
    if (request.method === 'GET') {
      sendJson(response, 200, await swarm.inspectService(reference, booleanQuery(requestUrl.searchParams.get('insertDefaults'))));
      return;
    }
    if (request.method === 'DELETE') {
      const service = await swarm.inspectService(reference);
      const serviceId = String(service.ID ?? reference);
      const serviceName = String(asRecord(service.Spec).Name ?? reference);
      await swarm.removeService(reference);
      await syncSwarmTaskNetworkReservations(await containers.listNetworks(new URLSearchParams()), swarm, containers);
      containers.events.emit('service', 'destroy', serviceId, { name: serviceName });
      sendJson(response, 200, {});
      return;
    }
  }

  if (request.method === 'GET' && path === '/tasks') {
    sendJson(response, 200, await swarm.listTasks(decodeEventFilters(requestUrl.searchParams.get('filters'))));
    return;
  }

  const taskLogsMatch = /^\/tasks\/(.+)\/logs$/.exec(path);
  if (request.method === 'GET' && taskLogsMatch?.[1]) {
    const reference = decodePathParameter(taskLogsMatch[1]);
    const { ID, Spec } = await swarm.inspectTask(reference);
    await sendSwarmLogs(response, request, { id: [String(ID)] }, Spec, requestUrl.searchParams, apiVersion,
      { containers, swarm, remote: swarmControl.logs });
    return;
  }

  const taskMatch = /^\/tasks\/(.+)$/.exec(path);
  if (request.method === 'GET' && taskMatch?.[1]) {
    sendJson(response, 200, await swarm.inspectTask(decodePathParameter(taskMatch[1])));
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
    sendJson(response, 200, await systemDiskUsage(images, containers, requestUrl.searchParams, apiVersion ?? ENGINE_API_VERSION));
    return;
  }

  if (request.method === 'GET' && path === '/events') {
    await streamEvents(response, containers.events, requestUrl.searchParams, apiVersion ?? ENGINE_API_VERSION);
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
    const { dataPathPort, pools } = swarmNetworkSettings(swarmInfo.cluster);
    sendJson(response, 201, await containers.createNetwork(body,
      swarmState === 'active' ? 'active' : swarmState === 'locked' ? 'locked' : 'inactive', dataPathPort, pools));
    return;
  }

  if (request.method === 'POST' && path === '/networks/prune') {
    sendJson(response, 200, await containers.pruneNetworks(requestUrl.searchParams, await servicesByNetwork(swarm)));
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
      await removeNetwork(reference, swarm, containers);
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
      await containers.removeVolume(name, booleanQuery(requestUrl.searchParams.get('force')));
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
      booleanQuery(requestUrl.searchParams.get('size')),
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
    parseLogOptions(requestUrl.searchParams);
    const contentType = logStreamContentType(await containers.hasTerminal(decodePathParameter(containerLogsMatch[1])), apiVersion);
    await containers.validateLogs(decodePathParameter(containerLogsMatch[1]), requestUrl.searchParams);
    const controller = new AbortController();
    const abort = (): void => {if (!response.writableEnded) {controller.abort(new Error('Log stream connection closed'));}};
    request.once('aborted', abort);
    response.once('close', abort);
    const output = containers.streamLogs(decodePathParameter(containerLogsMatch[1]), requestUrl.searchParams, controller.signal);
    const begin = (): void => {
      response.statusCode = 200;
      response.setHeader('Content-Type', contentType);
      response.setHeader('Connection', 'close');
      response.flushHeaders();
    };
    try {
      if (booleanQuery(requestUrl.searchParams.get('follow'))) {begin();}
      // A log that cannot be read gives an error as the answer.
      for (let next = await output.next(); !next.done; next = await output.next()) {
        if (!response.headersSent) {begin();}
        if (controller.signal.aborted || response.destroyed) {break;}
        if (!response.write(next.value)) {await waitForStreamDrain(response, controller.signal);}
      }
      if (!response.headersSent) {begin();}
    } finally {
      await output.return();
      request.off('aborted', abort);
      response.off('close', abort);
      if (response.headersSent && !response.writableEnded && !response.destroyed) {response.end();}
    }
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
    const stream = booleanQuery(requestUrl.searchParams.get('stream') ?? 'true');
    const oneShot = booleanQuery(requestUrl.searchParams.get('one-shot'));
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
        {
          copyUidGid: booleanQuery(requestUrl.searchParams.get('copyUIDGID')),
          noOverwriteDirNonDir: booleanQuery(requestUrl.searchParams.get('noOverwriteDirNonDir')),
        },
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
    const force = booleanQuery(requestUrl.searchParams.get('force'));
    const removeVolumes = booleanQuery(requestUrl.searchParams.get('v'));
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
    const pause = requestUrl.searchParams.has('pause') ? booleanQuery(requestUrl.searchParams.get('pause')) : true;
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
    const sharedSize = booleanQuery(requestUrl.searchParams.get('shared-size'));
    const version = apiVersion ?? ENGINE_API_VERSION;
    const showManifests = booleanQuery(requestUrl.searchParams.get('manifests'));
    const includeIdentity = booleanQuery(requestUrl.searchParams.get('identity'));
    if (includeIdentity && !showManifests) {throw new RequestApiError(400, 'identity requires manifests=true');}
    const [metadata, containersByImage] = await Promise.all([
      images.listMetadata({ sharedSize, includeManifests: showManifests }),
      containers.containers.idsByImage(),
    ]);
    const recordsById = new Map(metadata.records.map((record) => [record.id, record]));
    const listed = filterImageSummaries(metadata.summaries, requestUrl.searchParams)
      .map((summary) => ({ ...summary, Containers: containersByImage.get(summary.Id)?.length ?? 0 }));
    const output = await Promise.all(mergePlatforms(listed, metadata).map(async (summary) => {
      const record = recordsById.get(summary.Id);
      const indexDigest = metadata.indexDigests.get(summary.Id);
      return listedImage({
        ...summary,
        ...(indexDigest ? { Descriptor: await imageIndexDescriptor(images, indexDigest) } : {}),
        ...(showManifests && record ? { Manifests: await imageManifestSummaries(images, record, containersByImage) } : {}),
      }, version);
    }));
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
    booleanQuery(requestUrl.searchParams.get('quiet'));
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
    const manifests = booleanQuery(requestUrl.searchParams.get('manifests'));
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
    if (manifests) {result.Manifests = await imageManifestSummaries(images, image, await containers.containers.idsByImage());}
    sendJson(response, 200, inspectedImage(result, apiVersion ?? ENGINE_API_VERSION));
    return;
  }

  const imageAttestationsMatch = /^\/images\/(.+)\/attestations$/.exec(path);
  if (request.method === 'GET' && imageAttestationsMatch?.[1]) {
    const platforms = requestUrl.searchParams.getAll('platform');
    if (platforms.length > 1) {throw new RequestApiError(400, 'Only one platform may be selected');}
    sendJson(response, 200, await getImageAttestations(images, decodePathParameter(imageAttestationsMatch[1]), {
      ...(platforms[0] !== undefined ? { platform: platforms[0] } : {}),
      types: requestUrl.searchParams.getAll('type'),
      includeStatement: booleanQuery(requestUrl.searchParams.get('statement')),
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
    const force = booleanQuery(requestUrl.searchParams.get('force'));
    const noPrune = booleanQuery(requestUrl.searchParams.get('noprune'));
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

const MAX_PENDING_EVENT_BYTES = 1024 * 1024;

async function streamEvents(
  response: ServerResponse,
  events: ContainerEngine['events'],
  query: URLSearchParams,
  apiVersion: string,
): Promise<void> {
  const since = query.has('since') ? parseEventTimestamp(query.get('since')!, 'since') : undefined;
  const until = query.has('until') ? parseEventTimestamp(query.get('until')!, 'until') : undefined;
  if (since !== undefined && until !== undefined && since > until) {
    throw new RequestApiError(400, '`since` time (' + Math.floor(since / 1e9) + ') cannot be after `until` time (' + Math.floor(until / 1e9) + ')');
  }
  const filters = decodeEventFilters(query.get('filters'));
  const includeRestarting = compareApiVersions(apiVersion, '1.57') >= 0;
  const history = since === undefined ? [] : events.since(since)
    .filter((event) => until === undefined || event.timeNano <= until)
    .map((event) => eventForApiVersion(event, includeRestarting))
    .filter((event) => eventMatches(event, filters));
  response.statusCode = 200;
  response.setHeader('Content-Type', 'application/jsonl');
  response.setHeader('Cache-Control', 'no-cache');
  response.flushHeaders();
  if (response.destroyed) {return;}

  await new Promise<void>((resolve, reject) => {
    const pending: string[] = [];
    let pendingBytes = 0;
    let blocked = false;
    let expired = false;
    let finished = false;
    let timer: NodeJS.Timeout | undefined;

    function finish(error?: Error): void {
      if (finished) {return;}
      finished = true;
      unsubscribe();
      response.off('close', finish);
      response.off('error', finish);
      response.off('drain', drain);
      if (timer) {clearTimeout(timer);}
      if (error) {reject(error); return;}
      if (!response.destroyed && !response.writableEnded) {response.end();}
      resolve();
    }

    function checkDeadline(): void {
      if (until === undefined || finished) {return;}
      const waitMs = (until - Date.now() * 1_000_000) / 1_000_000;
      if (waitMs > 0) {
        timer = setTimeout(checkDeadline, Math.min(2_147_483_647, waitMs));
        return;
      }
      expired = true;
      unsubscribe();
      if (!blocked) {finish();}
    }

    function write(event: EngineEvent | string): void {
      try {
        const line = typeof event === 'string' ? event : eventLine(event);
        if (blocked) {
          // Stop this stream on overflow so the reader can detect a gap and reconnect.
          pendingBytes += Buffer.byteLength(line);
          if (pendingBytes > MAX_PENDING_EVENT_BYTES) {response.destroy(); return;}
          pending.push(line);
        } else if (!response.write(line)) {
          blocked = true;
          response.once('drain', drain);
        }
      } catch (error) {
        // A failed response must not throw back into the operation publishing the event.
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    }

    function drain(): void {
      blocked = false;
      while (!blocked && !finished && history.length > 0) {write(history.shift()!);}
      while (!blocked && !finished && pending.length > 0) {
        const line = pending.shift()!;
        pendingBytes -= Buffer.byteLength(line);
        write(line);
      }
      if (expired && !blocked) {finish();}
    }

    const unsubscribe = events.subscribe((rawEvent) => {
      if (response.destroyed || rawEvent.internal || (since !== undefined && rawEvent.timeNano < since)
        || (until !== undefined && rawEvent.timeNano > until)) {return;}
      const event = eventForApiVersion(rawEvent, includeRestarting);
      if (eventMatches(event, filters)) {write(event);}
    });
    response.once('close', finish);
    response.once('error', finish);
    drain();
    checkDeadline();
  });
}

function eventForApiVersion(event: EngineEvent, includeRestarting: boolean): EngineEvent {
  if (includeRestarting || !Object.hasOwn(event.Actor.Attributes, 'restarting')) {return event;}
  const { restarting: _restarting, ...attributes } = event.Actor.Attributes;
  return { ...event, Actor: { ...event.Actor, Attributes: attributes } };
}

async function sendSwarmLogs(
  response: ServerResponse,
  request: IncomingMessage,
  tasks: Readonly<Record<string, readonly string[]>>,
  template: unknown,
  query: URLSearchParams,
  apiVersion: string | undefined,
  context: SwarmLogContext,
): Promise<void> {
  parseLogOptions(query);
  if (!/^(?:|all|\d+)$/.test(query.get('tail') ?? '')) {throw new RequestApiError(400, 'tail value must be a positive integer or "all"');}
  const terminal = asRecord(asRecord(template).ContainerSpec).TTY === true;
  const controller = new AbortController();
  const abort = (): void => {if (!response.writableEnded) {controller.abort();}};
  request.once('aborted', abort);
  response.once('close', abort);
  response.statusCode = 200;
  response.setHeader('Content-Type', logStreamContentType(terminal, apiVersion));
  if (booleanQuery(query.get('follow'))) {response.setHeader('Connection', 'close');}
  response.flushHeaders();
  try {
    for await (const chunk of swarmTaskLogs(tasks, query, terminal, context, controller.signal)) {
      if (controller.signal.aborted || response.destroyed) {break;}
      if (!response.write(chunk)) {await waitForStreamDrain(response, controller.signal);}
    }
  } finally {
    request.off('aborted', abort);
    response.off('close', abort);
    if (!response.writableEnded && !response.destroyed) {response.end();}
  }
}

function eventLine(event: EngineEvent): string {
  const legacy = event.Type === 'container' || event.Type === 'image'
    ? { status: event.Action, id: event.Actor.ID, ...(event.Type === 'container' && event.Actor.Attributes.image
      ? { from: event.Actor.Attributes.image } : {}) }
    : {};
  return JSON.stringify({ ...event, ...legacy }) + '\n';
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
  const supportedFilters = new Set(['until', 'id', 'parent', 'type', 'description', 'inuse', 'shared', 'private', 'label', 'label!']);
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
  const all = query.has('all') ? booleanQuery(query.get('all')) : undefined;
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

function setEngineHeaders(response: ServerResponse, apiVersion?: string): void {
  response.setHeader('Api-Version', apiVersion ?? ENGINE_API_VERSION);
  response.setHeader('Docker-Experimental', 'false');
  response.setHeader('Ostype', platform());
  response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(value));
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
  if (!booleanQuery(query.get('all'))) {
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
  const quiet = booleanQuery(requestUrl.searchParams.get('q'));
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
      pull: booleanQuery(requestUrl.searchParams.get('pull')),
      noCache: booleanQuery(requestUrl.searchParams.get('nocache')),
      cacheFrom,
      removeIntermediateContainers: booleanQuery(requestUrl.searchParams.get('rm') ?? 'true'),
      forceRemoveIntermediateContainers: booleanQuery(requestUrl.searchParams.get('forcerm')),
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
    const requestedTag = requestUrl.searchParams.get('tag') || reference.tag;
    await pushImage(images, decodePathParameter(rawName), {
      ...(requestedTag ? { tag: requestedTag } : {}),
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
          if (!requestedTag || taggedReference.tag === requestedTag) {events.emit('image', 'push', image.id, { name: tag });}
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
  const tar = spawn('tar', ['--create', '--hard-dereference', '--file=-', '--owner=0', '--group=0', '--numeric-owner',
    '--directory=' + archive.directory, '--', ...archive.entries], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  const all = await containers.list(new URLSearchParams('all=1'));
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
    // The size is only a report. A container with damaged files must still be removable.
    const size = await containers.inspect(id, true).then(({ SizeRw }) => typeof SizeRw === 'number' ? SizeRw : 0, () => 0);
    // A container that started or disappeared since the listing must not stop the others from being pruned.
    try {await containers.remove(id);}
    catch (error) {
      if (error instanceof ImageEngineError && (error.statusCode === 404 || error.statusCode === 409)) {continue;}
      throw error;
    }
    deleted.push(id);
    reclaimed += size;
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

