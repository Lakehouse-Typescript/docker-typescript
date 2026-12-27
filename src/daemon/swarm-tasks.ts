import { mkdtemp, rm, statfs, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, posix } from 'node:path';
import type { EngineConfig } from './config.js';
import { asRecord, errorMessage, RequestApiError, statusCodeForError, stringArrayField } from './api-errors.js';
import { ContainerEngine, swarmFileDirectoryPrefix } from '../containers/engine.js';
import { isJsonObject } from '../containers/store.js';
import { isRootless } from '../engine/privileges.js';
import { ImageEngineError } from '../images/errors.js';
import { pullImage } from '../images/pull.js';
import { parseImageReference } from '../images/reference.js';
import { decodeRegistryAuthHeader } from '../images/registry-auth.js';
import { ImageStore } from '../images/store.js';
import { PluginEngine } from '../plugins/engine.js';
import { SwarmEngine } from '../swarm/engine.js';
import { DEFAULT_SWARM_POOLS, type SwarmAddressPools } from '../swarm/state.js';
import { expandSwarmContainerSpec, expandSwarmTemplate, swarmTemplateContext, type SwarmPayloadTemplateFunctions, type SwarmTemplateContext } from '../swarm/template.js';
import type { WorkerTaskEnvelope, WorkerTaskStatus } from '../swarm/worker-agent.js';

/** What a swarm says about its networks. */
export function swarmNetworkSettings(cluster: unknown): Readonly<{ dataPathPort: number; pools: SwarmAddressPools }> {
  const { DataPathPort, DefaultAddrPool, SubnetSize } = asRecord(cluster);
  const pools = stringArrayField(DefaultAddrPool);
  return {
    dataPathPort: typeof DataPathPort === 'number' ? DataPathPort : 4789,
    pools: pools.length > 0 && typeof SubnetSize === 'number' ? { pools, prefixLength: SubnetSize } : DEFAULT_SWARM_POOLS,
  };
}

export async function ensureSwarmIngressNetwork(containers: ContainerEngine, swarm: SwarmEngine): Promise<void> {
  if (isRootless()) {return;}
  const { dataPathPort, pools } = swarmNetworkSettings((await swarm.info()).cluster);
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
  }, 'active', dataPathPort, pools);
}

/** Brings the tasks of this node that the daemon left halfway into a state from which they go on. */
export async function resumeSwarmTasks(containers: ContainerEngine, swarm: SwarmEngine): Promise<void> {
  const info = await swarm.info();
  // A worker gets its tasks from the manager.
  if (!info.cluster || info.swarm.ControlAvailable !== true) {return;}
  await ensureSwarmIngressNetwork(containers, swarm);
  for (const task of await swarm.listTasks({})) {
    const taskId = String(task.ID);
    const state = String(asRecord(task.Status).State);
    if (task.NodeID !== info.swarm.NodeID || !['preparing', 'starting'].includes(state)) {continue;}
    const containerId = taskContainerIdFromApi(task);
    if (!containerId) {
      await swarm.updateTaskRuntime(taskId, { state: 'assigned', message: 'task resumed after daemon restart' });
      continue;
    }
    const observed = await observeSwarmTask(containerId, containers);
    await swarm.updateTaskRuntime(taskId, observed?.status
      ?? { state: 'failed', message: 'started', error: 'the daemon stopped before the container started', containerId });
  }
}

type ObservedTask = Readonly<{ state: string; status: SwarmTaskRuntimeUpdate; unhealthy?: true }>;

/** What a container says about its task. The result is undefined for a container that has not started yet. */
export async function observeSwarmTask(containerId: string, containers: ContainerEngine): Promise<ObservedTask | undefined> {
  let inspect: Record<string, unknown>;
  try {inspect = asRecord(await containers.inspect(containerId));}
  catch (error) {
    if (statusCodeForError(error) !== 404) {throw error;}
    return { state: 'failed', status: { state: 'failed', message: 'started', error: 'No such container: ' + containerId, containerId } };
  }
  const state = asRecord(inspect.State);
  if (state.Status === 'created') {return undefined;}
  const process = { containerId, ...(typeof state.Pid === 'number' && state.Pid > 0 ? { pid: state.Pid } : {}) };
  if (state.Running === true) {
    const health = asRecord(state.Health).Status;
    if (health === 'unhealthy') {
      return { state: 'failed', unhealthy: true, status: { state: 'failed', message: 'started', error: 'task: non-zero exit (137): dockerexec: unhealthy container', exitCode: 137, containerId } };
    }
    // A task with a health check runs once it is healthy. A rolling update waits for that.
    return health === 'starting' ? { state: 'starting', status: { state: 'starting', message: 'starting', ...process } }
      : { state: 'running', status: { state: 'running', message: 'started', ...process } };
  }
  const exitCode = typeof state.ExitCode === 'number' ? state.ExitCode : 1;
  const reason = typeof state.Error === 'string' && state.Error ? ': ' + state.Error : '';
  return exitCode === 0 && !reason ? { state: 'complete', status: { state: 'complete', message: 'finished', exitCode, containerId } }
    : { state: 'failed', status: { state: 'failed', message: 'started', error: 'task: non-zero exit (' + exitCode + ')' + reason, exitCode, containerId } };
}

export async function ensureSwarmTaskImage(reference: string, images: ImageStore, config: EngineConfig, registryAuthHeader?: string): Promise<void> {
  try {await images.find(reference); return;}
  catch (error) {if (statusCodeForError(error) !== 404) {throw error;}}
  const parsed = parseImageReference(reference);
  const auth = decodeRegistryAuthHeader(registryAuthHeader, parsed.registry);
  await pullImage(images, parsed.digest || parsed.tag ? reference : reference + ':latest', {
    insecureRegistries: config.insecureRegistries,
    ...(auth ? { auth } : {}),
  });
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
  pullImage: (reference: string) => Promise<void>;
  /** Tells whether the task should still run after its image arrived. */
  isWanted?: () => Promise<boolean>;
  claimTask: () => Promise<boolean>;
  updateTaskRuntime: (taskId: string, value: SwarmTaskRuntimeUpdate) => Promise<void>;
  resourceData?: SwarmTaskResourceData;
  recoverExisting?: boolean;
  /** Creates the networks of the task on this node. */
  importNetworks?: () => Promise<void>;
  assignmentNetworks?: readonly Record<string, unknown>[];
}>;

export async function executeSwarmTask(
  task: Record<string, unknown>,
  serviceSpec: Record<string, unknown>,
  context: SwarmTaskExecutionContext,
): Promise<Readonly<{ warnings: readonly string[]; containerId?: string; state?: string }>> {
  const warnings: string[] = [];
  const taskId = typeof task.ID === 'string' ? task.ID : '';
  const nodeId = typeof task.NodeID === 'string' ? task.NodeID : '';
  if (!taskId || !nodeId) {return { warnings };}
  // A task that no longer exists is not wanted.
  const isWanted = async (): Promise<boolean> => context.isWanted ? context.isWanted().catch(() => false) : true;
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
        const observed = await observeSwarmTask(existing, context.containers);
        if (observed && !observed.unhealthy) {
          const reservations = isJsonObject(task.NetworkReservations) ? parseSwarmTaskNetworkReservations(task.NetworkReservations) : {};
          const networkSettings = asRecord((await context.containers.inspect(existing)).NetworkSettings);
          const networkAttachments = context.assignmentNetworks ? swarmTaskNetworkAttachments(context.assignmentNetworks, networkSettings, reservations) : [];
          await context.updateTaskRuntime(taskId, { ...observed.status, ...(networkAttachments.length > 0 ? { networksAttachments: networkAttachments } : {}) });
          return { warnings, containerId: existing, state: observed.state };
        }
        // The container never ran or does not work. A new one takes its place.
        await stopAssignedSwarmTask(taskId, existing, context.containers, context.plugins);
        containerId = undefined;
      }
    }
    if (!await context.claimTask()) {return { warnings };}
    if (context.recoverExisting) {
      await context.updateTaskRuntime(taskId, { state: 'preparing', message: 'preparing' });
    }
    await context.importNetworks?.();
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

    await context.pullImage(imageReference);
    if (!await isWanted()) {return { warnings };}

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
      swarmTask: true,
      allowNonAttachableSwarmNetworks: true,
      swarmTaskNetworkReservations: networkReservations,
      ...(taskFiles ? {
        swarmFileDirectory: taskFiles.directory,
        swarmFileMounts: taskFiles.ownership,
      } : {}),
    });
    taskFileDirectory = undefined;
    containerId = created.Id;
    if (!await isWanted()) {
      // The node left the swarm in the meantime, and nobody else knows this container.
      await stopAssignedSwarmTask(taskId, containerId, context.containers, context.plugins);
      return { warnings };
    }
    if (networkMode === 'host' && Array.isArray(endpointSpec.Ports) && endpointSpec.Ports.length > 0) {
      const warning = 'Published ports are discarded when using host network mode';
      if (!warnings.includes(warning)) {warnings.push(warning);}
    }
    await context.updateTaskRuntime(taskId, { state: 'starting', message: 'container created', containerId });
    await context.containers.start(containerId);
    const inspect = await context.containers.inspect(containerId);
    const networkSettings = asRecord(inspect.NetworkSettings);
    const portStatus = swarmTaskPortStatus(endpointSpec, networkSettings, networkMode);
    const networkAttachments = swarmTaskNetworkAttachments(taskNetworking.networks, networkSettings, networkReservations);
    const observed = await observeSwarmTask(containerId, context.containers);
    // The next look at the container reports one that ended at once.
    const status = observed?.state === 'starting' ? observed.status : { state: 'running', message: 'started', containerId,
      ...(observed?.status.pid !== undefined ? { pid: observed.status.pid } : {}) };
    await context.updateTaskRuntime(taskId, {
      ...status,
      ...(portStatus ? { portStatus } : {}),
      ...(networkAttachments.length > 0 ? { networksAttachments: networkAttachments } : {}),
    });
    context.containers.events.emit('task', 'start', taskId, { name: taskName, service: String(task.ServiceID ?? ''), container: containerId });
    warnings.push(...created.Warnings);
    return { warnings, containerId, state: status.state };
  } catch (error) {
    const message = errorMessage(error);
    // Another task takes the place of this one. The container may run already.
    if (containerId) {await context.containers.stop(containerId).catch(() => undefined);}
    await context.updateTaskRuntime(taskId, {
      state: containerId ? 'failed' : 'rejected',
      message: containerId ? 'starting' : 'preparing',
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

/** Tasks from a manager whose containers are not healthy yet. */
const startingTasks = new Set<string>();

export async function startAssignedSwarmTask(
  envelope: WorkerTaskEnvelope,
  swarm: SwarmEngine,
  images: ImageStore,
  containers: ContainerEngine,
  plugins: PluginEngine,
  config: EngineConfig,
  report: (taskId: string, status: WorkerTaskStatus) => Promise<void>,
  isWanted: () => boolean = () => true,
): Promise<string | undefined> {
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
    swarm, images, containers, plugins, config, claimTask: async () => isWanted(), isWanted: async () => isWanted(), resourceData, recoverExisting: true,
    importNetworks: () => importAssignedNetworks(envelope, swarm, containers),
    pullImage: (reference) => ensureSwarmTaskImage(reference, images, config, envelope.registryAuth),
    ...(envelope.networks ? { assignmentNetworks: envelope.networks } : {}),
    updateTaskRuntime: report,
  });
  if (result.state === 'starting') {startingTasks.add(taskId);}
  return result.containerId ?? (taskId ? await findSwarmTaskContainer(taskId, containers) : undefined);
}

export async function importAssignedNetworks(envelope: WorkerTaskEnvelope, swarm: Pick<SwarmEngine, 'info'>, containers: ContainerEngine): Promise<void> {
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  for (const network of envelope.networks ?? []) {await containers.importSwarmNetwork(network, envelope.dataPathPort ?? 4789, localNodeId);}
}

/** Stops the container of a task. It stays with its log if `keep` is set. */
export async function stopAssignedSwarmTask(
  taskId: string,
  containerId: string | undefined,
  containers: ContainerEngine,
  plugins: PluginEngine,
  keep = false,
): Promise<void> {
  await plugins.releaseSwarmTask(taskId);
  const target = containerId ?? await findSwarmTaskContainer(taskId, containers);
  if (!target) {return;}
  await containers.stop(target).catch((error: unknown) => {if (![304, 404].includes(statusCodeForError(error))) {throw error;}});
  if (keep) {return;}
  // Another request may be removing it.
  await containers.remove(target, true, true).catch((error: unknown) => {if (![404, 409].includes(statusCodeForError(error))) {throw error;}});
}

/** Removes everything that the swarm started on this node after the node left it. */
export async function removeSwarmNodeResources(nodeId: string, containers: ContainerEngine, plugins: PluginEngine): Promise<void> {
  // A node whose swarm is locked does not know its ID. It is in no other swarm, so all tasks are its own.
  const summaries = (await containers.list(new URLSearchParams('all=1'))).filter((summary) => {
    const labels = asRecord(summary.Labels);
    return typeof labels['com.docker.swarm.task.id'] === 'string' && (nodeId === '' || labels['com.docker.swarm.node.id'] === nodeId);
  });
  await Promise.all(summaries.map((summary) => stopAssignedSwarmTask(String(asRecord(summary.Labels)['com.docker.swarm.task.id']), String(summary.Id), containers, plugins)));
  await plugins.releaseStaleSwarmTasks([]);
  // The networks belong to the swarm. A container that the user connected to one keeps it.
  for (const network of await containers.listNetworks(new URLSearchParams({ filters: '{"scope":["swarm"]}' }))) {
    await containers.removeNetwork(String(network.Id)).catch((error: unknown) => {
      if (!(error instanceof ImageEngineError) || (error.statusCode !== 403 && error.statusCode !== 404)) {throw error;}
    });
  }
}

/** Removes the containers of tasks that this node no longer has, and returns the tasks. */
export async function removeStaleAssignedSwarmTasks(
  assignedTaskIds: readonly string[],
  swarm: Pick<SwarmEngine, 'info'>,
  containers: ContainerEngine,
  plugins: PluginEngine,
): Promise<readonly string[]> {
  const stale: string[] = [];
  const localNodeId = String(asRecord((await swarm.info()).swarm).NodeID ?? '');
  const assigned = new Set(assignedTaskIds);
  const summaries = await containers.list(new URLSearchParams('all=1'));
  for (const summary of summaries) {
    const labels = asRecord(summary.Labels);
    const taskId = labels['com.docker.swarm.task.id'];
    if (labels['com.docker.swarm.node.id'] !== localNodeId || typeof taskId !== 'string' || assigned.has(taskId)) {continue;}
    await stopAssignedSwarmTask(taskId, typeof summary.Id === 'string' ? summary.Id : undefined, containers, plugins);
    stale.push(taskId);
  }
  await plugins.releaseStaleSwarmTasks(assignedTaskIds);
  return stale;
}

/** Reports what happened to the container or the plugin of a task. */
export async function refreshAssignedSwarmTask(
  envelope: WorkerTaskEnvelope,
  containerId: string | undefined,
  containers: ContainerEngine,
  plugins: PluginEngine,
  report: (taskId: string, status: WorkerTaskStatus) => Promise<void>,
): Promise<void> {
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
  const observed = await observeSwarmTask(id, containers);
  if (!observed || observed.state === 'starting') {return;}
  if (observed.state === 'running') {
    if (startingTasks.delete(taskId)) {await report(taskId, observed.status);}
    return;
  }
  startingTasks.delete(taskId);
  if (observed.unhealthy) {await containers.stop(id);}
  await report(taskId, observed.status);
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

export async function resolveSwarmTaskNetworking(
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
    if (!isRootless()) {await ensureSwarmIngressNetwork(containers, swarm);}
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

export async function reserveSwarmServiceNetworkVirtualIPs(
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

export async function syncSwarmTaskNetworkReservations(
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
      const bindings = portBindings[key] ?? [];
      if ((port.PublishMode ?? 'ingress') === 'host') {
        portBindings[key] = [...bindings, {
          HostIp: '0.0.0.0',
          HostPort: typeof port.PublishedPort === 'number' ? String(port.PublishedPort) : '0',
        }];
      } else if (isRootless() && protocol !== 'sctp') {
        // The daemon passes the connections to the port of the service on to this one.
        portBindings[key] = [...bindings, { HostIp: '127.0.0.1', HostPort: '0' }];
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

export function taskContainerIdFromApi(task: Record<string, unknown>): string | undefined {
  const containerStatus = asRecord(asRecord(task.Status).ContainerStatus);
  return typeof containerStatus.ContainerID === 'string' ? containerStatus.ContainerID : undefined;
}
