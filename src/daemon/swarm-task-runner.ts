import type { EngineConfig } from './config.js';
import { asRecord, errorMessage, statusCodeForError } from './api-errors.js';
import { ensureSwarmTaskImage, executeSwarmTask, observeSwarmTask, reserveSwarmServiceNetworkVirtualIPs, resolveSwarmTaskNetworking, stopAssignedSwarmTask,
  syncSwarmTaskNetworkReservations, taskContainerIdFromApi } from './swarm-tasks.js';
import { RootlessSwarmIngress } from './swarm-ingress.js';
import { ContainerEngine } from '../containers/engine.js';
import { isRootless } from '../engine/privileges.js';
import { ImageStore } from '../images/store.js';
import { PluginEngine } from '../plugins/engine.js';
import { SwarmEngine } from '../swarm/engine.js';
import { isTerminalTaskState } from '../swarm/orchestrator.js';

const INTERVAL = 1_000;
/** Each start can copy an image and each stop can wait for a process. */
const MAX_OPERATIONS = 16;
const STOP_TIMEOUT = 10_000;
const RETRY_DELAY = 5_000;

type Task = Record<string, unknown>;
type Context = Readonly<{ config: EngineConfig; images: ImageStore; containers: ContainerEngine; swarm: SwarmEngine; plugins: PluginEngine }>;

/**
 * Lets the orchestrator decide what has to happen and does that for the tasks of this node: pulls images, starts and
 * stops containers, and reports how they are. Tasks of one service change at the same time, so a task that needs long
 * to stop or to pull its image holds up no other one.
 */
export class SwarmTaskRunner {
  private readonly operations = new Map<string, Promise<void>>();
  private readonly pulls = new Map<string, Promise<void>>();
  /** The version of each service for which the virtual addresses were reserved. */
  private readonly reserved = new Map<string, unknown>();
  /** When to try again what failed, for each task. */
  private readonly retries = new Map<string, number>();
  /** The addresses of the tasks changed, and the networks do not know that yet. */
  private routesOutdated = false;
  private knownTasks: ReadonlySet<string> | undefined;
  private pass: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;

  private readonly ingress: RootlessSwarmIngress | undefined;

  constructor(private readonly context: Context) {
    this.ingress = isRootless() ? new RootlessSwarmIngress(context.containers) : undefined;
  }

  start(): void {
    this.context.swarm.onChange(() => this.wake());
    this.timer = setInterval(() => this.wake(), INTERVAL);
    this.timer.unref();
    this.wake();
  }

  /** Looks for work now. */
  wake(): void {
    if (this.stopped) {return;}
    if (this.pass) {this.again = true; return;}
    this.pass = this.run()
      .catch(async (error: unknown) => {
        // The node may have left the swarm in the meantime.
        const manager = await this.isManager().catch(() => true);
        if (!this.stopped && manager) {console.error('Swarm task reconciliation failed:', errorMessage(error));}
      })
      .finally(() => {
        this.pass = undefined;
        if (this.again) {this.again = false; this.wake();}
      });
  }

  /** Starts nothing more and waits for a short time until the current work is done. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([this.pass, ...this.operations.values()]),
      new Promise((resolve) => {timeout = setTimeout(resolve, STOP_TIMEOUT);}),
    ]);
    clearTimeout(timeout);
    await this.ingress?.close();
  }

  /** The worker agent runs the tasks of a node that is not a manager. */
  private async isManager(): Promise<boolean> {
    const info = await this.context.swarm.info();
    return Boolean(info.cluster) && info.swarm.ControlAvailable === true;
  }

  private async run(): Promise<void> {
    const { swarm, containers, plugins } = this.context;
    const info = await swarm.info();
    if (!info.cluster || info.swarm.ControlAvailable !== true) {
      this.knownTasks = undefined;
      await this.ingress?.close();
      return;
    }
    const nodeId = String(info.swarm.NodeID ?? '');
    const isLocal = (task: Task): boolean => task.NodeID === nodeId;
    let changed = false;
    for (const task of (await swarm.listTasks({})).filter(isLocal)) {changed = await this.observe(task) || changed;}
    const services = await swarm.listServices({}, false);
    changed = await this.reserveAddresses(services) || changed;
    const created = await swarm.reconcileTasks();
    for (const task of created) {containers.events.emit('task', 'create', String(task.ID), { name: String(task.Name), service: String(task.ServiceID) });}
    const tasks = (await swarm.listTasks({})).filter(isLocal);
    await this.removeOldContainers(nodeId, tasks);
    for (const task of tasks) {
      if (this.stopped || this.operations.size >= MAX_OPERATIONS) {break;}
      const work = this.workFor(task);
      if (work) {this.operate(String(task.ID), work);}
    }
    await this.ingress?.update(services, tasks);
    if (changed || created.length > 0 || this.routesOutdated) {await this.updateRoutes();}
    await plugins.releaseStaleSwarmTasks(tasks.filter((task) => task.DesiredState === 'running' && asRecord(task.Spec).Runtime === 'plugin'
      && !isTerminalTaskState(String(asRecord(task.Status).State))).map((task) => String(task.ID)));
  }

  /** Gives each service its virtual addresses, which do not depend on the nodes of its tasks. Returns whether there was one without. */
  private async reserveAddresses(services: readonly Readonly<Record<string, unknown>>[]): Promise<boolean> {
    const { swarm, containers } = this.context;
    let changed = false;
    for (const id of this.reserved.keys()) {if (!services.some((service) => service.ID === id)) {this.reserved.delete(id);}}
    for (const service of services) {
      const id = String(service.ID);
      const spec = asRecord(service.Spec);
      const template = asRecord(spec.TaskTemplate);
      const version = asRecord(service.Version).Index;
      if (template.Runtime === 'plugin' || this.reserved.get(id) === version || Date.now() < (this.retries.get(id) ?? 0)) {continue;}
      try {
        const { networks } = await resolveSwarmTaskNetworking(template, spec, String(spec.Name ?? ''), containers, swarm);
        await reserveSwarmServiceNetworkVirtualIPs(id, networks, swarm, containers);
        this.reserved.set(id, version);
        this.retries.delete(id);
        changed = true;
      } catch (error) {
        this.retries.set(id, Date.now() + RETRY_DELAY);
        console.error('Swarm service ' + String(spec.Name) + ' has no virtual address:', errorMessage(error));
      }
    }
    return changed;
  }

  private operate(taskId: string, work: () => Promise<void>): void {
    if (this.operations.has(taskId) || Date.now() < (this.retries.get(taskId) ?? 0)) {return;}
    this.retries.delete(taskId);
    this.operations.set(taskId, work()
      .catch((error: unknown) => {
        this.retries.set(taskId, Date.now() + RETRY_DELAY);
        // A task can disappear while it stops, for example when the node leaves the swarm.
        if (![404, 503].includes(statusCodeForError(error))) {console.error('Swarm task ' + taskId + ' failed:', errorMessage(error));}
      })
      .finally(() => {this.operations.delete(taskId); this.wake();}));
  }

  private workFor(task: Task): (() => Promise<void>) | undefined {
    if (this.operations.has(String(task.ID))) {return undefined;}
    const state = String(asRecord(task.Status).State);
    if (task.DesiredState === 'shutdown' || task.DesiredState === 'remove') {
      return isTerminalTaskState(state) ? undefined : () => this.stopTask(task);
    }
    if (task.DesiredState === 'running') {return state === 'assigned' || state === 'ready' ? () => this.startTask(task) : undefined;}
    // The image is there before the older task stops for good.
    return task.DesiredState === 'ready' && state === 'assigned' && asRecord(task.Spec).Runtime !== 'plugin' ? () => this.prepareTask(task) : undefined;
  }

  /** Reports what happened to a container. Returns whether that is new. */
  private async observe(task: Task): Promise<boolean> {
    const { swarm, containers, plugins } = this.context;
    const taskId = String(task.ID);
    const state = String(asRecord(task.Status).State);
    if (this.operations.has(taskId) || !['running', 'starting'].includes(state)) {return false;}
    if (asRecord(task.Spec).Runtime === 'plugin') {
      const pluginSpec = asRecord(asRecord(task.Spec).PluginSpec);
      if (state !== 'running' || task.DesiredState !== 'running' || await plugins.swarmTaskMatches(taskId, String(task.ServiceID ?? ''), pluginSpec.Disabled === true)) {return false;}
      await plugins.releaseSwarmTask(taskId);
      await swarm.updateTaskRuntime(taskId, { state: 'failed', message: 'plugin no longer matches its service specification' });
      return true;
    }
    const containerId = taskContainerIdFromApi(task);
    if (!containerId) {return false;}
    const observed = await observeSwarmTask(containerId, containers);
    if (!observed || observed.state === state) {return false;}
    if (observed.unhealthy) {
      this.operate(taskId, async () => {
        await containers.stop(containerId);
        await swarm.updateTaskRuntime(taskId, observed.status);
      });
      return false;
    }
    await swarm.updateTaskRuntime(taskId, observed.status);
    return true;
  }

  private async prepareTask(task: Task): Promise<void> {
    const { swarm } = this.context;
    const taskId = String(task.ID);
    await swarm.updateTaskRuntime(taskId, { state: 'preparing', message: 'preparing' });
    try {
      await this.pull(task);
    } catch (error) {
      await swarm.updateTaskRuntime(taskId, { state: 'rejected', message: 'preparing', error: errorMessage(error) });
      return;
    }
    await swarm.updateTaskRuntime(taskId, { state: 'ready', message: 'prepared' });
  }

  /** Tasks that need the same image share one pull. */
  private async pull(task: Task): Promise<void> {
    const reference = String(asRecord(asRecord(task.Spec).ContainerSpec).Image ?? '');
    const key = String(task.ServiceID) + ' ' + reference;
    const pull = this.pulls.get(key) ?? this.context.swarm.serviceRegistryAuth(String(task.ServiceID))
      .then((auth) => ensureSwarmTaskImage(reference, this.context.images, this.context.config, auth))
      .finally(() => this.pulls.delete(key));
    this.pulls.set(key, pull);
    await pull;
  }

  /** Tells the networks which tasks there are. The next pass tries again what failed, because the tasks can go on without it. */
  private async updateRoutes(): Promise<void> {
    this.routesOutdated = false;
    try {await syncSwarmTaskNetworkReservations([], this.context.swarm, this.context.containers);}
    catch (error) {
      this.routesOutdated = true;
      if (!this.stopped && statusCodeForError(error) !== 503) {console.error('Swarm network update failed:', errorMessage(error));}
    }
  }

  private async startTask(task: Task): Promise<void> {
    const { swarm, containers, images, plugins, config } = this.context;
    const taskId = String(task.ID);
    const service = await swarm.inspectService(String(task.ServiceID));
    const serviceSpec = asRecord(service.Spec);
    await executeSwarmTask(task, serviceSpec, {
      swarm, images, containers, plugins, config,
      pullImage: () => this.pull(task),
      isWanted: async () => (await swarm.inspectTask(taskId)).DesiredState === 'running',
      claimTask: () => swarm.claimTask(taskId),
      updateTaskRuntime: async (id, value) => {
        await swarm.updateTaskRuntime(id, value);
        await this.updateRoutes();
      },
    });
  }

  private async stopTask(task: Task): Promise<void> {
    const { swarm, containers, plugins } = this.context;
    const taskId = String(task.ID);
    // No new connection reaches the task from now on.
    await this.updateRoutes();
    await plugins.releaseSwarmTask(taskId);
    // The container stays, with its log, until the history of the service drops the task.
    const containerId = await swarm.taskContainerId(taskId);
    if (containerId) {await containers.stop(containerId).catch((error: unknown) => {if (![304, 404].includes(statusCodeForError(error))) {throw error;}});}
    await swarm.updateTaskRuntime(taskId, { state: 'shutdown', message: 'shutdown' });
    await this.updateRoutes();
  }

  /** Removes the containers of tasks that the history no longer has. */
  private async removeOldContainers(nodeId: string, tasks: readonly Task[]): Promise<void> {
    const { containers, plugins } = this.context;
    const current = new Set(tasks.map((task) => String(task.ID)));
    if (this.knownTasks && [...this.knownTasks].every((id) => current.has(id))) {this.knownTasks = current; return;}
    // The next pass looks again unless there was nothing to remove.
    this.knownTasks = current;
    for (const summary of await containers.list(new URLSearchParams('all=1'))) {
      const labels = asRecord(summary.Labels);
      const taskId = labels['com.docker.swarm.task.id'];
      if (labels['com.docker.swarm.node.id'] !== nodeId || typeof taskId !== 'string' || current.has(taskId)) {continue;}
      this.knownTasks = undefined;
      this.operate(taskId, () => stopAssignedSwarmTask(taskId, String(summary.Id), containers, plugins));
    }
  }
}
