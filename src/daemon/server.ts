import { createServer, type Server } from 'node:http';
import { type Stats } from 'node:fs';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { dirname } from 'node:path';
import {
  createEngineRequestHandler,
  createEngineUpgradeHandler,
  removeStaleAssignedSwarmTasks,
  refreshAssignedSwarmTask,
  resumeSwarmTasks,
  startAssignedSwarmTask,
  startSwarmTaskReconciler,
  stopAssignedSwarmTask,
} from './routes.js';
import { type EngineConfig, parseListenTarget } from './config.js';
import { openEngineState } from './state.js';
import { ImageStore } from '../images/store.js';
import { ContainerStore } from '../containers/store.js';
import { ContainerEngine } from '../containers/engine.js';
import { SwarmEngine } from '../swarm/engine.js';
import { SwarmControlServer } from '../swarm/control-server.js';
import { SwarmWorkerAgent } from '../swarm/worker-agent.js';
import { PluginEngine } from '../plugins/engine.js';
import { EngineEventBus } from '../engine/events.js';
import { BuildSessionManager } from './build-session.js';

export type RunningEngine = Readonly<{
  server: Server;
  close: () => Promise<void>;
}>;

export async function startEngine(config: EngineConfig): Promise<RunningEngine> {
  if (platform() !== 'linux') {
    throw new Error('Docker TypeScript Engine currently requires a Linux host');
  }

  const target = parseListenTarget(config.host);
  const state = await openEngineState(config.dataRoot);
  const images = new ImageStore(config.dataRoot);
  await images.initialize();
  const events = new EngineEventBus();
  const plugins = new PluginEngine(config, images, events);
  await plugins.initialize();
  const containerStore = new ContainerStore(config.dataRoot);
  try {await containerStore.initialize();}
  catch (error) {await plugins.shutdown(); throw error;}
  const containers = new ContainerEngine(images, containerStore, {
    runcBinary: config.runcBinary,
    ipv6: config.ipv6,
    cdiSpecDirs: config.cdiSpecDirs,
    events,
  });
  containers.setPluginClient(plugins);
  plugins.setUsageChecker((pluginName) => containers.isPluginInUse(pluginName));
  try {await containers.initialize();}
  catch (error) {await plugins.shutdown(); throw error;}
  const swarm = new SwarmEngine(config.dataRoot, config);
  const swarmControl = new SwarmControlServer(swarm, containers);
  const swarmWorker = new SwarmWorkerAgent(swarm, {
    start: (envelope, report) => startAssignedSwarmTask(envelope, swarm, images, containers, plugins, config, report),
    stop: (taskId, containerId) => stopAssignedSwarmTask(taskId, containerId, containers, plugins),
    removeStale: (assignedTaskIds) => removeStaleAssignedSwarmTasks(assignedTaskIds, swarm, containers, plugins),
    refresh: (envelope, containerId, report) => refreshAssignedSwarmTask(envelope, containerId, swarm, containers, plugins, report),
    syncNetworks: async (networks, dataPathPort) => {
      const localNodeId = String((await swarm.info()).swarm.NodeID ?? '');
      for (const network of networks) {
        await containers.importSwarmNetwork(network, dataPathPort, localNodeId);
      }
    },
  });
  try {
    await swarm.initialize();
    await resumeSwarmTasks(config, images, containers, swarm, plugins);
    await swarmControl.startIfActive();
    swarmWorker.start();
  } catch (error) {await swarmWorker.stop().catch(() => undefined); await swarmControl.stop().catch(() => undefined); await plugins.shutdown(); throw error;}
  const buildSessions = new BuildSessionManager();
  const server = createServer(createEngineRequestHandler(config, state, images, containers, swarm, swarmControl, swarmWorker, plugins, buildSessions));
  server.on('upgrade', createEngineUpgradeHandler(containers, buildSessions));

  try {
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
        void mkdir(dirname(target.path), { recursive: true, mode: 0o700 })
          .then(() => {
            try {
              server.listen(target.path);
            } catch (error) {
              reject(error);
            }
          }, reject);
      } else {
        server.listen(target.port, target.host);
      }
    });
  } catch (error) {
    buildSessions.closeAll();
    await swarmWorker.stop().catch(() => undefined);
    await swarmControl.stop().catch(() => undefined);
    await closeServer(server).catch(() => undefined);
    await plugins.shutdown();
    throw error;
  }

  let socketStat: Stats | undefined;
  if (target.kind === 'unix') {
    try {
      socketStat = await lstat(target.path);
      if (!socketStat.isSocket()) {
        throw new Error('Listener path exists and is not a Unix socket: ' + target.path);
      }
    } catch (error) {
      buildSessions.closeAll();
      await swarmWorker.stop().catch(() => undefined);
      await swarmControl.stop().catch(() => undefined);
      await closeServer(server).catch(() => undefined);
      await plugins.shutdown();
      throw error;
    }
  }

  const stopSwarmTaskReconciler = startSwarmTaskReconciler(config, images, containers, swarm, plugins);

  return {
    server,
    close: async () => {
      stopSwarmTaskReconciler();
      buildSessions.closeAll();
      await swarmWorker.stop();
      await closeServer(server);
      await swarmControl.stop();
      if (target.kind === 'unix' && socketStat) {
        try {
          const currentStat = await lstat(target.path);
          if (currentStat.isSocket() && currentStat.dev === socketStat.dev && currentStat.ino === socketStat.ino) {
            await unlink(target.path);
          }
        } catch (error) {
          if (!isMissingFile(error)) {
            throw error;
          }
        }
      }
      await plugins.shutdown();
    },
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
