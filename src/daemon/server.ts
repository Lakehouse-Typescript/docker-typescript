import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants as fsConstants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createConnection, createServer as createNetServer, Socket } from 'node:net';
import {
  createEngineRequestHandler,
  createEngineUpgradeHandler,
} from './routes.js';
import { type EngineConfig, parseListenTarget } from './config.js';
import { openEngineState } from './state.js';
import { prepareIdMapping } from './id-mapping.js';
import { lockDataRoot } from './data-root-lock.js';
import { ImageStore } from '../images/store.js';
import { ContainerStore } from '../containers/store.js';
import { cleanupOrphanedContainerFiles } from '../containers/recovery.js';
import { ContainerEngine } from '../containers/engine.js';
import { ContainerdSnapshotter } from '../containers/containerd-snapshotter.js';
import { importAssignedNetworks, refreshAssignedSwarmTask, removeStaleAssignedSwarmTasks, resumeSwarmTasks, startAssignedSwarmTask, stopAssignedSwarmTask } from './swarm-tasks.js';
import { readTaskLog } from './swarm-logs.js';
import { SwarmTaskRunner } from './swarm-task-runner.js';
import { SwarmEngine } from '../swarm/engine.js';
import { SwarmControlServer } from '../swarm/control-server.js';
import { SwarmWorkerAgent } from '../swarm/worker-agent.js';
import { PluginEngine } from '../plugins/engine.js';
import { EngineEventBus } from '../engine/events.js';
import { BuildSessionManager } from './build-session.js';
import { BuildkitControl } from './buildkit-control.js';

type EngineServer = ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>;

export type RunningEngine = Readonly<{
  server: EngineServer;
  close: () => Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}>;

export async function startEngine(config: EngineConfig): Promise<RunningEngine> {
  if (platform() !== 'linux') {
    throw new Error('Docker TypeScript Engine currently requires a Linux host');
  }

  const target = parseListenTarget(config.host);
  if (target.kind === 'tcp' && !config.tls) {
    throw new Error('TCP listeners require mutual TLS; configure --tls-ca-cert, --tls-cert, and --tls-key');
  }
  if (target.kind === 'unix' && config.tls) {
    throw new Error('TLS certificate options require a TCP listener');
  }
  const tlsOptions = target.kind === 'tcp' && config.tls ? {
    ca: await readFile(config.tls.caCertPath),
    cert: await readFile(config.tls.certPath),
    key: await readFile(config.tls.keyPath),
    requestCert: true,
    rejectUnauthorized: true,
  } : undefined;
  const lock = await lockDataRoot(config.dataRoot);
  try {
    const engine = await startLockedEngine(config, target, tlsOptions);
    let closing: Promise<void> | undefined;
    const close = () => closing ??= engine.close().finally(() => lock.close());
    return { server: engine.server, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await lock.close();
    throw error;
  }
}

async function startLockedEngine(
  config: EngineConfig,
  target: ReturnType<typeof parseListenTarget>,
  tlsOptions: { ca: Buffer; cert: Buffer; key: Buffer; requestCert: boolean; rejectUnauthorized: boolean } | undefined,
): Promise<RunningEngine> {
  await prepareIdMapping(config.dataRoot);
  const state = await openEngineState(config.dataRoot);
  const snapshotter = config.containerd ? new ContainerdSnapshotter(config.containerd, config.dataRoot) : undefined;
  if (snapshotter) {await snapshotter.initialize();}
  const images = new ImageStore(config.dataRoot, snapshotter);
  await images.initialize();
  const events = new EngineEventBus();
  const plugins = new PluginEngine(config, images, events);
  await plugins.initialize();
  const containerStore = new ContainerStore(config.dataRoot);
  try {
    await containerStore.initialize();
    const stored = await containerStore.list();
    const native = stored.filter((container) => container.snapshotter === 'containerd-native');
    if (native.length && !snapshotter) {throw new Error('Existing containers require the configured containerd snapshotter');}
    if (snapshotter) {await snapshotter.pruneContainers(await containerStore.retainedIds());}
    await cleanupOrphanedContainerFiles(containerStore, Boolean(snapshotter));
  }
  catch (error) {await plugins.shutdown(); throw error;}
  const containers = new ContainerEngine(images, containerStore, {
    runcBinary: config.runcBinary,
    ...(config.initPath ? { initPath: config.initPath } : {}),
    ipv6: config.ipv6,
    cdiSpecDirs: config.cdiSpecDirs,
    ...(config.logConfig ? { logConfig: config.logConfig } : {}),
    events,
  });
  containers.setPluginClient(plugins);
  plugins.setUsageChecker((pluginName) => containers.isPluginInUse(pluginName));
  try {
    if (snapshotter) {await snapshotter.prune(images);}
    await containers.initialize();
  }
  catch (error) {await plugins.shutdown(); throw error;}
  const swarm = new SwarmEngine(config.dataRoot, config);
  const swarmControl = new SwarmControlServer(swarm, containers);
  const swarmWorker = new SwarmWorkerAgent(swarm, {
    start: (envelope, report, isWanted) => startAssignedSwarmTask(envelope, swarm, images, containers, plugins, config, report, isWanted),
    stop: (taskId, containerId, keep) => stopAssignedSwarmTask(taskId, containerId, containers, plugins, keep),
    removeStale: (assignedTaskIds) => removeStaleAssignedSwarmTasks(assignedTaskIds, swarm, containers, plugins),
    refresh: (envelope, containerId, report) => refreshAssignedSwarmTask(envelope, containerId, containers, plugins, report),
    importNetworks: (envelope) => importAssignedNetworks(envelope, swarm, containers),
    logs: (...args) => readTaskLog(containers, ...args),
    syncNetworks: async (networks, dataPathPort) => {
      const localNodeId = String((await swarm.info()).swarm.NodeID ?? '');
      for (const network of networks) {
        await containers.importSwarmNetwork(network, dataPathPort, localNodeId);
      }
    },
  });
  try {
    await swarm.initialize();
    await resumeSwarmTasks(containers, swarm);
    await swarmControl.startIfActive();
    swarmWorker.start();
  } catch (error) {await swarmWorker.stop().catch(() => undefined); await swarmControl.stop().catch(() => undefined); await plugins.shutdown(); throw error;}
  const buildSessions = new BuildSessionManager();
  const buildkit = new BuildkitControl(images, containers, config, buildSessions);
  const engineHandler = createEngineRequestHandler(config, state, images, containers, swarm, swarmControl, swarmWorker, plugins, buildSessions);
  const requestHandler = (request: IncomingMessage, response: ServerResponse): void => {
    if (target.kind === 'tcp' && !isSameOriginRequest(request)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Cross-origin requests are not accepted');
      return;
    }
    engineHandler(request, response);
  };
  const server: EngineServer = tlsOptions
    ? createHttpsServer(tlsOptions, requestHandler)
    : createHttpServer(requestHandler);
  const connections = new Set<Socket>();
  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.requestTimeout = 0;
  const upgradeHandler = createEngineUpgradeHandler(containers, buildSessions, buildkit);
  server.on('upgrade', (request, socket, head) => {
    if (!(socket instanceof Socket)) {
      socket.destroy();
      return;
    }
    if (target.kind === 'tcp' && !isSameOriginRequest(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    upgradeHandler(request, socket, head);
  });

  let listenerDirectory: FileHandle | undefined;
  let listenerPath: string | undefined;
  let socketStat: Stats | undefined;
  let publishedSocket = false;
  try {
    if (target.kind === 'unix') {
      if (Buffer.byteLength(target.path) > 108) {
        throw Object.assign(new Error('listen EINVAL: invalid argument ' + target.path), { code: 'EINVAL' });
      }
      const directory = dirname(target.path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporaryName = '.dts-' + randomBytes(12).toString('hex');
      listenerPath = join(directory, temporaryName);
      if (Buffer.byteLength(listenerPath) > 108) {
        listenerDirectory = await open(directory, 'r');
        listenerPath = '/proc/self/fd/' + listenerDirectory.fd + '/' + temporaryName;
      }
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };

      server.once('error', onError);
      server.once('listening', onListening);

      if (target.kind === 'unix') {
        server.listen(listenerPath!);
      } else {
        server.listen(target.port, target.host);
      }
    });
    if (target.kind === 'unix') {
      // Node unlinks the bound pathname on close. Publish a separate link so a
      // replacement at the public path remains intact.
      socketStat = await lstat(listenerPath!);
      await publishSocket(listenerPath!, target.path);
      publishedSocket = true;
      await unlink(listenerPath!);
    }
  } catch (error) {
    buildSessions.closeAll();
    buildkit.close();
    await swarmWorker.stop().catch(() => undefined);
    await swarmControl.stop().catch(() => undefined);
    await closeServer(server).catch(() => undefined);
    if (target.kind === 'unix' && publishedSocket && socketStat) {
      await unlinkOwnedSocket(target.path, socketStat).catch(() => undefined);
    }
    await listenerDirectory?.close().catch(() => undefined);
    await plugins.shutdown();
    throw error;
  }

  const swarmTasks = new SwarmTaskRunner({ config, images, containers, swarm, plugins });
  swarmTasks.start();
  const stopContainerReconciliation = containers.startReconciliation();
  let closing: Promise<void> | undefined;

  const close = () => closing ??= (async () => {
    buildSessions.closeAll();
    buildkit.close();
    try {
      await swarmTasks.stop();
      await stopContainerReconciliation();
      await swarmWorker.stop();
    } finally {
      try {
        await drainServer(server, connections);
        await containers.shutdown();
      } finally {
        try {
          await swarmControl.stop();
          if (target.kind === 'unix' && socketStat) {
            await unlinkOwnedSocket(target.path, socketStat);
          }
        } finally {
          try {await listenerDirectory?.close();} finally {await plugins.shutdown();}
        }
      }
    }
  })();
  return { server, close, [Symbol.asyncDispose]: close };
}

function isSameOriginRequest(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {return true;}
  if (typeof origin !== 'string' || origin === 'null' || !request.headers.host) {return false;}
  try {
    const parsed = new URL(origin);
    const requestOrigin = new URL('https://' + request.headers.host);
    return parsed.protocol === 'https:' && parsed.origin === origin
      && parsed.origin === requestOrigin.origin;
  } catch {
    return false;
  }
}

function closeServer(server: EngineServer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function drainServer(server: EngineServer, connections: Set<Socket>): Promise<void> {
  const closed = closeServer(server);
  const remaining = [...connections].map((socket) => new Promise<void>((resolve) => socket.once('close', () => resolve())));
  const deadline = setTimeout(() => {
    for (const socket of connections) {socket.destroy();}
  }, 5_000);
  deadline.unref();
  try {await Promise.all([closed, ...remaining]);}
  finally {clearTimeout(deadline);}
}

async function unlinkOwnedSocket(path: string, expected: Stats): Promise<void> {
  try {
    const current = await lstat(path);
    if (current.isSocket() && current.dev === expected.dev && current.ino === expected.ino) {await unlink(path);}
  } catch (error) {if (!isFileError(error, 'ENOENT')) {throw error;}}
}

function socketInUse(path: string): Error {
  return Object.assign(new Error('listen EADDRINUSE: address already in use ' + path), { code: 'EADDRINUSE' });
}

async function socketIsListening(path: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('connect', () => {socket.destroy(); resolve(true);});
    socket.once('error', (error) => {
      socket.destroy();
      if (isFileError(error, 'ECONNREFUSED') || isFileError(error, 'ENOENT')) {resolve(false);}
      else {reject(error);}
    });
    socket.setTimeout(2_000, () => {
      socket.destroy();
      reject(new Error('Timed out checking Unix socket ' + path));
    });
  });
}

async function socketPublicationKey(path: string): Promise<Buffer> {
  const directory = dirname(path);
  const name = createHash('sha256').update(basename(path)).digest('hex');
  const keyPath = join(directory, '.dts-' + name + '.key');
  const temporary = join(directory, '.dts-key-' + randomBytes(12).toString('hex'));
  const writer = await open(temporary, 'wx', 0o600);
  try {
    await writer.writeFile(randomBytes(32));
    await writer.close();
    try {await link(temporary, keyPath);}
    catch (error) {if (!isFileError(error, 'EEXIST')) throw error;}
  } finally {
    await writer.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
  const reader = await open(keyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = await reader.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size !== 32) {
      throw new Error('Invalid Unix socket publication key');
    }
    return await reader.readFile();
  } finally {
    await reader.close();
  }
}

async function publishSocket(listener: string, path: string): Promise<void> {
  // The private key keeps the crash-released abstract lock within the socket owner's control.
  const canonical = join(await realpath(dirname(path)), basename(path));
  const key = await socketPublicationKey(canonical);
  const lockPath = '\0docker-ts-' + createHash('sha256').update(key).update(canonical).digest('hex');
  const lock = createNetServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    lock.once('error', (error) => reject(isFileError(error, 'EADDRINUSE') ? socketInUse(path) : error));
    lock.listen(lockPath, () => {lock.off('error', reject); resolve();});
  });
  try {
    let existing: Stats | undefined;
    try {existing = await lstat(path);}
    catch (error) {if (!isFileError(error, 'ENOENT')) throw error;}
    if (existing) {
      if (!existing.isSocket() || existing.uid !== process.getuid?.() || await socketIsListening(path)) {
        throw socketInUse(path);
      }
      await unlinkOwnedSocket(path, existing);
    }
    try {await link(listener, path);}
    catch (error) {
      if (isFileError(error, 'EEXIST')) throw socketInUse(path);
      throw error;
    }
  } finally {
    await new Promise<void>((resolve) => lock.close(() => resolve()));
  }
}

function isFileError(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === code;
}
