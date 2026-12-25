import { createHash, randomBytes } from 'node:crypto';
import { isJsonObject } from '../containers/store.js';
import type { StoredService, StoredTask, UpdateRecord } from './state.js';

/** What the scheduler has to know about a node. */
export type SchedulingNode = Readonly<{
  id: string;
  hostname: string;
  role: string;
  availability: string;
  ready: boolean;
  labels: Readonly<Record<string, string>>;
  engineLabels: Readonly<Record<string, string>>;
  os: string | undefined;
  architecture: string | undefined;
  nanoCpus?: number;
  memoryBytes?: number;
}>;

export type OrchestrationInput = Readonly<{
  services: readonly StoredService[];
  tasks: readonly StoredTask[];
  nodes: readonly SchedulingNode[];
  /** The node of this daemon. Only tasks that should run are sent to the other nodes. */
  localNodeId: string;
  index: number;
  now: number;
  /** How many tasks to keep for each replica. A negative number keeps all. */
  historyLimit: number;
  /** Gives a service that goes back to its previous specification the ports of that specification. Fails if another service has them. */
  allocatePorts: (spec: Readonly<Record<string, unknown>>, service: StoredService) => Record<string, unknown>[];
}>;

export type OrchestrationResult = Readonly<{
  services: readonly StoredService[];
  tasks: readonly StoredTask[];
  index: number;
  created: readonly StoredTask[];
  changed: boolean;
}>;

type UpdateConfig = Readonly<{ parallelism: number; delay: number; failureAction: string; monitor: number; maxFailureRatio: number; startFirst: boolean }>;

const NANOSECONDS = 1_000_000;
/** How long a new task waits for the one that it replaces. */
const REPLACED_TASK_TIMEOUT = 60_000;
/** How long a node has to report that it stopped a task, on top of the time that the task has to stop. */
const STOP_REPORT_TIMEOUT = 60_000;
const DEFAULT_MONITOR = 5_000;
const DEFAULT_STOP_GRACE_PERIOD = 10_000;

const asObject = (value: unknown): Record<string, unknown> => isJsonObject(value) ? value : {};
const stateOf = (task: StoredTask): string => String(task.status.State);
const timestampOf = (task: StoredTask): number => Date.parse(String(task.status.Timestamp ?? task.updatedAt));
/** Durations of the API are in nanoseconds. */
const milliseconds = (value: unknown, fallback: number): number => typeof value === 'number' ? value / NANOSECONDS : fallback;

export function isTerminalTaskState(state: string): boolean {
  return ['complete', 'shutdown', 'failed', 'rejected', 'remove', 'orphaned'].includes(state);
}

/** Tells whether a task should run now or as soon as the one that it replaces is gone. */
export function isWantedTask(task: StoredTask): boolean {return task.desiredState === 'running' || task.desiredState === 'ready';}

export function isJobService(spec: Readonly<Record<string, unknown>>): boolean {
  const mode = asObject(spec.Mode);
  return Object.hasOwn(mode, 'ReplicatedJob') || Object.hasOwn(mode, 'GlobalJob');
}

export function isGlobalService(spec: Readonly<Record<string, unknown>>): boolean {
  const mode = asObject(spec.Mode);
  return Object.hasOwn(mode, 'Global') || Object.hasOwn(mode, 'GlobalJob');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {return value.map(canonical);}
  if (!isJsonObject(value)) {return value;}
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left < right ? -1 : 1)
    .map(([key, item]) => [key, canonical(item)]));
}

/** Specifications never change in place. */
const digests = new WeakMap<object, string>();

/**
 * Identifies the part of a service specification that a running task depends on. A change of the replicas or of the
 * update settings does not replace tasks. Neither does a change of the constraints while the node still matches them.
 */
export function taskDigest(spec: Readonly<Record<string, unknown>>): string {
  const known = digests.get(spec);
  if (known) {return known;}
  const template = { ...asObject(spec.TaskTemplate) };
  const { Constraints: _constraints, ...placement } = asObject(template.Placement);
  const digest = createHash('sha256').update(JSON.stringify(canonical([{ ...template, Placement: placement }, spec.EndpointSpec ?? {}, spec.Networks ?? []])))
    .digest('hex').slice(0, 32);
  digests.set(spec, digest);
  return digest;
}

/** Tells whether a task runs what its service asks for now. */
export function isCurrentTask(task: StoredTask, service: StoredService): boolean {
  if (task.digest !== undefined) {return task.digest === taskDigest(service.spec);}
  // Tasks of older versions have no digest. Their service replaced them at each change.
  return JSON.stringify(canonical(task.spec)) === JSON.stringify(canonical(service.spec.TaskTemplate));
}

export function placementConstraintsMatch(value: unknown, node: SchedulingNode): boolean {
  if (value === undefined || value === null) {return true;}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {return false;}
  const resolve = (key: string): string | undefined => key === 'node.id' ? node.id
    : key === 'node.hostname' ? node.hostname
      : key === 'node.role' ? node.role
        : key === 'node.platform.os' ? node.os
          : key === 'node.platform.arch' ? node.architecture
            : key.startsWith('node.labels.') ? node.labels[key.slice('node.labels.'.length)]
              : key.startsWith('engine.labels.') ? node.engineLabels[key.slice('engine.labels.'.length)]
                : undefined;
  return value.every((expression) => {
    const match = /^(.+?)(==|!=)(.+)$/.exec(expression.trim());
    if (!match?.[1] || !match[2] || match[3] === undefined) {return false;}
    const actual = resolve(match[1].trim());
    if (match[2] === '!=') {return actual !== match[3].trim();}
    return actual === match[3].trim();
  });
}

function updateConfig(value: unknown): UpdateConfig {
  const config = asObject(value);
  const parallelism = typeof config.Parallelism === 'number' ? config.Parallelism : 1;
  return {
    parallelism: parallelism > 0 ? parallelism : Number.POSITIVE_INFINITY,
    delay: milliseconds(config.Delay, 0),
    failureAction: typeof config.FailureAction === 'string' && config.FailureAction ? config.FailureAction : 'pause',
    monitor: config.Monitor ? milliseconds(config.Monitor, DEFAULT_MONITOR) : DEFAULT_MONITOR,
    maxFailureRatio: typeof config.MaxFailureRatio === 'number' ? config.MaxFailureRatio : 0,
    startFirst: config.Order === 'start-first',
  };
}

const normalizedArchitecture = (value: unknown): string => ({ x86_64: 'amd64', aarch64: 'arm64', x86: '386', i386: '386' })[String(value).toLowerCase()]
  ?? String(value).toLowerCase();

/**
 * Compares what the services ask for with the tasks that exist and returns the tasks as they should be now: missing
 * replicas, replacements for failed ones, the next steps of rolling updates, and the nodes for tasks without one. It
 * does nothing else, so each call moves the swarm one step on and can follow a restart of the daemon.
 */
export function orchestrate(input: OrchestrationInput): OrchestrationResult {
  const { now, localNodeId } = input;
  const timestamp = new Date(now).toISOString();
  const nodes = new Map(input.nodes.map((node) => [node.id, node]));
  const services = new Map(input.services.map((service) => [service.id, service]));
  const tasks = new Map(input.tasks.map((task) => [task.id, task]));
  const created = new Set<string>();
  let index = input.index;
  let changed = false;

  const setTask = (task: StoredTask, change: Partial<StoredTask>): StoredTask => {
    const updated = { ...task, ...change, version: ++index, updatedAt: timestamp };
    tasks.set(task.id, updated);
    changed = true;
    return updated;
  };
  const deleteTask = (task: StoredTask): void => {tasks.delete(task.id); created.delete(task.id); changed = true;};
  const setService = (service: StoredService, change: Partial<StoredService>): StoredService => {
    const updated = { ...service, ...change };
    services.set(service.id, updated);
    changed = true;
    return updated;
  };
  const tasksOf = (service: StoredService): StoredTask[] => [...tasks.values()].filter((task) => task.serviceId === service.id);

  /** Asks for the end of a task. The node of the task stops its container and reports that. */
  const stopTask = (task: StoredTask, desiredState: 'shutdown' | 'remove'): void => {
    const neverSent = task.nodeId !== localNodeId && task.desiredState === 'ready';
    const started = !['new', 'pending'].includes(stateOf(task)) && !neverSent;
    setTask(task, { desiredState, stopRequestedAt: timestamp, ...(started || isTerminalTaskState(stateOf(task)) ? {}
      : { status: { ...task.status, State: 'shutdown', Timestamp: timestamp, Message: 'shutdown' } }) });
  };

  const createTask = (service: StoredService, slot: number, nodeId: string, change: Partial<StoredTask>): StoredTask => {
    const id = randomBytes(16).toString('hex').slice(0, 25);
    const template = asObject(service.spec.TaskTemplate);
    const task: StoredTask = {
      id,
      version: ++index,
      createdAt: timestamp,
      updatedAt: timestamp,
      name: String(service.spec.Name) + '.' + (isGlobalService(service.spec) ? nodeId : slot) + '.' + id,
      labels: Object.fromEntries(Object.entries(asObject(asObject(template.ContainerSpec).Labels)).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      spec: JSON.parse(JSON.stringify(template)) as Record<string, unknown>,
      digest: taskDigest(service.spec),
      serviceId: service.id,
      slot,
      nodeId,
      attempt: 0,
      ...(isJobService(service.spec) ? { jobIteration: service.jobIteration ?? service.version } : {}),
      status: nodeId ? { Timestamp: timestamp, State: 'assigned', Message: 'scheduler assigned task to node' }
        : { Timestamp: timestamp, State: 'pending', Message: 'pending task scheduling' },
      desiredState: 'running',
      ...change,
    };
    tasks.set(id, task);
    created.add(id);
    changed = true;
    return task;
  };

  /** A global service has one task for each node. The tasks of the others have a number, which starts at 0 for jobs. */
  const replicaKey = (service: StoredService, task: StoredTask): string => isGlobalService(service.spec) ? task.nodeId : String(task.slot);

  const mayRestart = (task: StoredTask, service: StoredService): boolean => {
    const policy = asObject(task.spec.RestartPolicy);
    const condition = typeof policy.Condition === 'string' ? policy.Condition : 'any';
    if (condition === 'none' || (condition === 'on-failure' && stateOf(task) === 'complete')) {return false;}
    const maxAttempts = typeof policy.MaxAttempts === 'number' ? policy.MaxAttempts : 0;
    // The attempts count again after a change of the service.
    if (maxAttempts <= 0 || !isCurrentTask(task, service)) {return true;}
    const window = milliseconds(policy.Window, 0);
    if (window <= 0) {return (task.attempt ?? 0) < maxAttempts;}
    return tasksOf(service).filter((other) => replicaKey(service, other) === replicaKey(service, task)
      && other.digest === task.digest && (other.attempt ?? 0) > 0 && now - Date.parse(other.createdAt) <= window).length < maxAttempts;
  };

  /** Ends a task and creates its replacement when the restart policy allows that. */
  const restartTask = (task: StoredTask, service: StoredService, immediately = false): void => {
    if (!mayRestart(task, service)) {
      setTask(task, { desiredState: 'shutdown', notRestarted: service.version });
      return;
    }
    const attempt = isCurrentTask(task, service) ? (task.attempt ?? 0) + 1 : 0;
    const delay = immediately ? 0 : milliseconds(asObject(task.spec.RestartPolicy).Delay, 5_000);
    // Two tasks of one replica could use the same data. A node that is down cannot say when its task has ended.
    const stops = !isTerminalTaskState(stateOf(task)) && nodes.get(task.nodeId)?.ready === true;
    stopTask(task, 'shutdown');
    createTask(service, task.slot, isGlobalService(service.spec) ? task.nodeId : '',
      { desiredState: 'ready', attempt, startAfter: new Date(now + delay).toISOString(), ...(stops ? { replaces: [task.id] } : {}) });
  };

  const constraintsOf = (service: StoredService): unknown => asObject(asObject(service.spec.TaskTemplate).Placement).Constraints;
  const nodeKeepsTask = (task: StoredTask, service: StoredService): boolean => {
    const node = nodes.get(task.nodeId);
    return node !== undefined && node.ready && node.availability !== 'drain' && placementConstraintsMatch(constraintsOf(service), node);
  };
  const wantedByReplica = (service: StoredService): Map<string, StoredTask[]> => {
    const replicas = new Map<string, StoredTask[]>();
    for (const task of tasksOf(service)) {
      if (isWantedTask(task)) {replicas.set(replicaKey(service, task), [...replicas.get(replicaKey(service, task)) ?? [], task]);}
    }
    return replicas;
  };
  const gaveUp = (service: StoredService, key: string): boolean => tasksOf(service).some((task) => replicaKey(service, task) === key && task.notRestarted === service.version);

  /** Replaces a task that ended or that has to leave its node. */
  const endOrRestart = (task: StoredTask, service: StoredService): void => {
    const ended = isTerminalTaskState(stateOf(task));
    const leaves = task.nodeId !== '' && !nodeKeepsTask(task, service);
    if (!ended && !leaves) {return;}
    // A global service has no task for a node that it cannot use. The other services move the task.
    if (leaves && isGlobalService(service.spec)) {stopTask(task, 'shutdown');}
    else {restartTask(task, service, !ended);}
  };

  const restartEndedTasks = (service: StoredService): void => {
    for (const task of tasksOf(service)) {
      if (!isWantedTask(task)) {continue;}
      endOrRestart(task, service);
    }
  };

  const scale = (service: StoredService): void => {
    const replicas = wantedByReplica(service);
    if (isGlobalService(service.spec)) {
      for (const node of nodes.values()) {
        if (node.ready && node.availability === 'active' && placementConstraintsMatch(constraintsOf(service), node)
          && !replicas.has(node.id) && !gaveUp(service, node.id)) {createTask(service, 0, node.id, {});}
      }
      return;
    }
    const wanted = Number(asObject(asObject(service.spec.Mode).Replicated).Replicas ?? 1);
    if (replicas.size > wanted) {
      // Replicas that run stay before others, and each node loses its last ones first.
      const isRunning = (group: readonly StoredTask[]): boolean => group.some((task) => stateOf(task) === 'running');
      const ordered = [...replicas].sort(([leftKey, left], [rightKey, right]) => Number(isRunning(right)) - Number(isRunning(left)) || Number(leftKey) - Number(rightKey));
      const onNode = new Map<string, number>();
      const ranked = ordered.map(([key, group], position) => {
        const nodeId = group[0]!.nodeId;
        const rank = onNode.get(nodeId) ?? 0;
        onNode.set(nodeId, rank + 1);
        return { key, group, position, rank, running: isRunning(group) };
      }).sort((left, right) => Number(right.running) - Number(left.running) || left.rank - right.rank || left.position - right.position);
      const removed = new Set(ranked.slice(wanted).map(({ key }) => key));
      for (const task of tasksOf(service)) {
        if (!removed.has(replicaKey(service, task))) {continue;}
        if (isTerminalTaskState(stateOf(task))) {deleteTask(task);}
        else {stopTask(task, 'remove');}
      }
      return;
    }
    let count = replicas.size;
    for (let slot = 1; count < wanted; slot += 1) {
      if (replicas.has(String(slot))) {continue;}
      count += 1;
      if (!gaveUp(service, String(slot))) {createTask(service, slot, '', {});}
    }
  };

  const finishUpdate = (service: StoredService, state: string, message: string): void => {
    const { update: _update, ...rest } = service;
    services.set(service.id, { ...rest, updateStatus: { ...service.updateStatus, State: state, Message: message,
      ...(state.endsWith('completed') ? { CompletedAt: timestamp } : {}) } });
    changed = true;
  };

  const rollBack = (service: StoredService, message: string): void => {
    const { update: _update, previousSpec, ...rest } = service;
    const spec = previousSpec ?? service.spec;
    const allocatedEndpointPorts = input.allocatePorts(spec, service);
    services.set(service.id, { ...rest, spec, version: ++index, updatedAt: timestamp, allocatedEndpointPorts,
      updateStatus: { State: 'rollback_started', StartedAt: timestamp, Message: message } });
    changed = true;
  };

  /** Replaces the tasks that run an older specification, a few at a time. */
  const updateTasks = (current: StoredService): void => {
    let service = current;
    const status = String(service.updateStatus?.State ?? '');
    if (status === 'paused' || status === 'rollback_paused') {return;}
    const rollback = status === 'rollback_started';
    const config = updateConfig(rollback ? service.spec.RollbackConfig : service.spec.UpdateConfig);
    const outdated = (): [string, StoredTask[]][] => [...wantedByReplica(service)].filter(([, group]) => group.some((task) => !isCurrentTask(task, service)))
      .sort(([left], [right]) => Number(left) - Number(right) || (left < right ? -1 : 1));
    let replicas = outdated();
    if (!service.update) {
      if (replicas.length === 0) {
        if (rollback || status === 'updating') {finishUpdate(service, rollback ? 'rollback_completed' : 'completed', rollback ? 'rollback completed' : 'update completed');}
        return;
      }
      service = setService(service, { update: { total: replicas.length, tasks: {} },
        ...(rollback ? {} : { updateStatus: { State: 'updating', StartedAt: timestamp, Message: 'update in progress' } }) });
    }
    const update = service.update!;
    const records: Record<string, UpdateRecord> = { ...update.tasks };
    let failedTask = '';
    for (const [id, record] of Object.entries(records)) {
      const task = tasks.get(id);
      const state = task ? stateOf(task) : 'remove';
      const next = { ...record };
      if (task && state === 'running') {next.startedAt ??= timestampOf(task); next.finishedAt ??= now;}
      if (isTerminalTaskState(state)) {
        next.finishedAt ??= now;
        if (task && !next.failed && ['failed', 'rejected', 'complete'].includes(state)
          && (next.startedAt === undefined || timestampOf(task) - next.startedAt <= config.monitor)) {next.failed = true; failedTask = id;}
      }
      records[id] = next;
    }
    const save = (): void => {
      if (JSON.stringify(records) !== JSON.stringify(update.tasks)) {service = setService(service, { update: { ...update, tasks: records } });}
    };
    const failures = Object.values(records).filter((record) => record.failed).length;
    if (failedTask && failures / update.total > config.maxFailureRatio && config.failureAction !== 'continue') {
      const cause = ' due to failure or early termination of task ' + failedTask;
      if (rollback) {finishUpdate(service, 'rollback_paused', 'rollback paused' + cause);}
      else if (config.failureAction === 'rollback' && service.previousSpec) {
        try {rollBack(service, 'update rolled back' + cause);}
        catch (error) {finishUpdate(service, 'paused', 'update paused' + cause + '; rollback failed: ' + (error instanceof Error ? error.message : String(error)));}
      }
      else {finishUpdate(service, 'paused', 'update paused' + cause);}
      return;
    }
    // With the order start-first the older task ends when the new one runs.
    for (const [, group] of replicas) {
      if (group.some((task) => isCurrentTask(task, service) && stateOf(task) === 'running')) {
        for (const task of group) {if (!isCurrentTask(task, service)) {stopTask(task, 'shutdown');}}
      }
    }
    replicas = outdated();
    let busy = Object.values(records).filter((record) => record.finishedAt === undefined || now < record.finishedAt + config.delay).length;
    for (const [, group] of replicas) {
      if (busy >= config.parallelism) {break;}
      if (group.some((task) => isCurrentTask(task, service))) {continue;}
      const { slot, nodeId } = group[0]!;
      if (!config.startFirst) {for (const task of group) {stopTask(task, 'shutdown');}}
      const task = createTask(service, slot, isGlobalService(service.spec) ? nodeId : '', config.startFirst ? {}
        : { desiredState: 'ready', replaces: group.filter((old) => old.nodeId).map((old) => old.id) });
      records[task.id] = {};
      busy += 1;
    }
    save();
    const finished = Object.values(records).map((record) => record.finishedAt);
    if (outdated().length === 0 && finished.every((time) => time !== undefined)
      && now >= Math.max(0, ...finished.map(Number)) + config.delay + config.monitor) {
      finishUpdate(service, rollback ? 'rollback_completed' : 'completed', rollback ? 'rollback completed' : 'update completed');
    }
  };

  const runJob = (service: StoredService): void => {
    const iteration = service.jobIteration ?? service.version;
    for (const task of tasksOf(service)) {
      if ((task.jobIteration ?? service.version) === iteration) {continue;}
      if (isTerminalTaskState(stateOf(task))) {deleteTask(task);}
      else if (task.desiredState !== 'remove') {stopTask(task, 'remove');}
    }
    for (const task of tasksOf(service)) {
      if (!isWantedTask(task)) {continue;}
      if (stateOf(task) === 'complete') {setTask(task, { desiredState: 'complete' });}
      else {endOrRestart(task, service);}
    }
    const current = tasksOf(service);
    const isDone = (task: StoredTask): boolean => stateOf(task) === 'complete' || isWantedTask(task);
    if (isGlobalService(service.spec)) {
      for (const node of nodes.values()) {
        if (node.ready && node.availability === 'active' && placementConstraintsMatch(constraintsOf(service), node)
          && !current.some((task) => task.nodeId === node.id && (isDone(task) || task.notRestarted === service.version))) {createTask(service, 0, node.id, {});}
      }
      return;
    }
    // One replica that failed for good ends the job.
    if (current.some((task) => task.notRestarted === service.version)) {return;}
    const mode = asObject(asObject(service.spec.Mode).ReplicatedJob);
    const remaining = Number(mode.TotalCompletions ?? 1) - current.filter((task) => stateOf(task) === 'complete').length;
    let active = current.filter((task) => isWantedTask(task) && !isTerminalTaskState(stateOf(task))).length;
    for (let slot = 0; active < Math.min(remaining, Number(mode.MaxConcurrent ?? 1)); slot += 1) {
      if (current.some((task) => task.slot === slot && isDone(task))) {continue;}
      createTask(service, slot, '', {});
      active += 1;
    }
  };

  const reservations = (task: StoredTask): Readonly<{ cpus: number; memory: number }> => {
    const value = asObject(asObject(task.spec.Resources).Reservations);
    return { cpus: Number(value.NanoCPUs ?? 0), memory: Number(value.MemoryBytes ?? 0) };
  };
  const hostPorts = (service: StoredService | undefined): string[] => {
    const ports = asObject(service?.spec.EndpointSpec).Ports;
    return Array.isArray(ports) ? ports.map(asObject).filter((port) => port.PublishMode === 'host' && port.PublishedPort)
      .map((port) => String(port.PublishedPort) + '/' + String(port.Protocol ?? 'tcp')) : [];
  };

  /** Chooses the node for a task, or says why no node can run it. */
  const chooseNode = (task: StoredTask, service: StoredService): Readonly<{ nodeId: string; reason: string }> => {
    const placement = asObject(task.spec.Placement);
    const present = [...tasks.values()].filter((other) => other.id !== task.id && other.nodeId && !isTerminalTaskState(stateOf(other)));
    const needed = reservations(task);
    const ports = hostPorts(service);
    const platforms = Array.isArray(placement.Platforms) ? placement.Platforms.map(asObject) : [];
    const maxReplicas = Number(placement.MaxReplicas ?? 0);
    const wantedHere = (node: SchedulingNode): StoredTask[] => present.filter((other) => other.nodeId === node.id && isWantedTask(other));
    const count = (number: number): string => number === 1 ? '1 node' : number + ' nodes';
    const checks: readonly Readonly<{ passes: (node: SchedulingNode) => boolean; explain: (failures: number) => string }>[] = [
      { passes: (node) => node.ready && node.availability === 'active', explain: (failures) => count(failures) + ' not available for new tasks' },
      {
        passes: (node) => {
          const used = wantedHere(node).map(reservations);
          return (needed.cpus === 0 || node.nanoCpus === undefined || used.reduce((sum, item) => sum + item.cpus, needed.cpus) <= node.nanoCpus)
            && (needed.memory === 0 || node.memoryBytes === undefined || used.reduce((sum, item) => sum + item.memory, needed.memory) <= node.memoryBytes);
        },
        explain: (failures) => 'insufficient resources on ' + count(failures),
      },
      { passes: (node) => placementConstraintsMatch(placement.Constraints, node), explain: (failures) => 'scheduling constraints not satisfied on ' + count(failures) },
      {
        passes: (node) => platforms.length === 0 || platforms.some((platform) => (!platform.OS || !node.os || platform.OS === node.os)
          && (!platform.Architecture || !node.architecture || normalizedArchitecture(platform.Architecture) === normalizedArchitecture(node.architecture))),
        explain: (failures) => 'unsupported platform on ' + count(failures),
      },
      {
        passes: (node) => ports.length === 0 || !wantedHere(node).some((other) => hostPorts(services.get(other.serviceId)).some((port) => ports.includes(port))),
        explain: (failures) => 'host-mode port already in use on ' + count(failures),
      },
      {
        passes: (node) => maxReplicas <= 0 || wantedHere(node).filter((other) => other.serviceId === task.serviceId).length < maxReplicas,
        explain: () => 'max replicas per node limit exceed',
      },
    ];
    const failures = checks.map(() => 0);
    let candidates = [...nodes.values()].filter((node) => {
      const failed = checks.findIndex((check) => !check.passes(node));
      if (failed >= 0) {failures[failed]! += 1;}
      return failed < 0;
    });
    if (candidates.length === 0) {
      const reasons = checks.map((check, position) => ({ failures: failures[position]!, text: check.explain(failures[position]!) }))
        .filter((reason) => reason.failures > 0).sort((left, right) => right.failures - left.failures).map((reason) => reason.text);
      return { nodeId: '', reason: 'no suitable node' + (reasons.length > 0 ? ' (' + reasons.join('; ') + ')' : '') };
    }
    const load = (matches: (node: SchedulingNode) => boolean): number => present.filter((other) => isWantedTask(other) && other.serviceId === task.serviceId
      && nodes.has(other.nodeId) && matches(nodes.get(other.nodeId)!)).length;
    for (const preference of Array.isArray(placement.Preferences) ? placement.Preferences : []) {
      const descriptor = String(asObject(asObject(preference).Spread).SpreadDescriptor ?? '');
      const labels = descriptor.startsWith('node.labels.') ? (node: SchedulingNode): string => node.labels[descriptor.slice('node.labels.'.length)] ?? ''
        : descriptor.startsWith('engine.labels.') ? (node: SchedulingNode): string => node.engineLabels[descriptor.slice('engine.labels.'.length)] ?? '' : undefined;
      if (!labels) {continue;}
      const groups = [...new Set(candidates.map(labels))].map((value) => ({ value, load: load((node) => labels(node) === value) }));
      const best = groups.sort((left, right) => left.load - right.load)[0]!.value;
      candidates = candidates.filter((node) => labels(node) === best);
    }
    const total = (node: SchedulingNode): number => wantedHere(node).length;
    candidates.sort((left, right) => load((node) => node.id === left.id) - load((node) => node.id === right.id) || total(left) - total(right));
    return { nodeId: candidates[0]!.id, reason: '' };
  };

  const schedule = (): void => {
    for (const task of [...tasks.values()]) {
      const service = services.get(task.serviceId);
      if (!service || task.nodeId || !isWantedTask(task) || stateOf(task) !== 'pending') {continue;}
      const { nodeId, reason } = chooseNode(task, service);
      if (nodeId) {
        setTask(task, { nodeId, status: { Timestamp: timestamp, State: 'assigned', Message: 'scheduler assigned task to node' } });
      } else if (task.status.Err !== reason) {
        setTask(task, { status: { Timestamp: timestamp, State: 'pending', Message: 'pending task scheduling', Err: reason } });
      }
    }
  };

  const trimHistory = (service: StoredService): void => {
    if (input.historyLimit < 0) {return;}
    // The restart policy counts the attempts in the history.
    const maxAttempts = Number(asObject(asObject(service.spec.TaskTemplate).RestartPolicy).MaxAttempts ?? 0);
    const limit = maxAttempts > 0 ? Math.max(input.historyLimit, maxAttempts + 1) : input.historyLimit;
    const replicas = new Map<string, StoredTask[]>();
    for (const task of tasksOf(service)) {replicas.set(replicaKey(service, task), [...replicas.get(replicaKey(service, task)) ?? [], task]);}
    for (const group of replicas.values()) {
      let excess = group.length - limit;
      for (const task of group.sort((left, right) => left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : left.version - right.version)) {
        if (excess <= 0) {break;}
        if (!isTerminalTaskState(stateOf(task)) || isWantedTask(task) || task.notRestarted === service.version || (service.update && service.update.tasks[task.id])
          || (stateOf(task) === 'complete' && isJobService(service.spec))) {continue;}
        deleteTask(task);
        excess -= 1;
      }
    }
  };

  for (const task of [...tasks.values()]) {
    if (!services.has(task.serviceId) && task.desiredState !== 'remove') {stopTask(task, 'remove');}
  }
  for (const task of [...tasks.values()]) {
    if (task.desiredState === 'remove' && isTerminalTaskState(stateOf(task))) {deleteTask(task); continue;}
    if (isWantedTask(task) || isTerminalTaskState(stateOf(task)) || task.nodeId === localNodeId) {continue;}
    // The other node is gone, or it does not report the end of its task.
    const grace = milliseconds(asObject(task.spec.ContainerSpec).StopGracePeriod, DEFAULT_STOP_GRACE_PERIOD) + STOP_REPORT_TIMEOUT;
    if (!nodes.get(task.nodeId)?.ready) {
      setTask(task, { status: { ...task.status, State: 'orphaned', Timestamp: timestamp, Message: 'the node of the task is down' } });
    } else if (now - Date.parse(task.stopRequestedAt ?? task.updatedAt) > grace) {
      setTask(task, { status: { ...task.status, State: 'shutdown', Timestamp: timestamp, Message: 'shutdown' } });
    }
  }
  for (const service of [...services.values()]) {
    if (isJobService(service.spec)) {runJob(service);}
    else {
      restartEndedTasks(service);
      scale(service);
      updateTasks(service);
    }
  }
  for (const task of [...tasks.values()]) {
    if (task.desiredState !== 'ready' || isTerminalTaskState(stateOf(task)) || (task.startAfter && now < Date.parse(task.startAfter))) {continue;}
    const waits = (task.replaces ?? []).some((id) => {
      const replaced = tasks.get(id);
      return replaced !== undefined && !isTerminalTaskState(stateOf(replaced));
    });
    if (waits && now - Date.parse(task.createdAt) < REPLACED_TASK_TIMEOUT) {continue;}
    const { startAfter: _startAfter, replaces: _replaces, ...rest } = task;
    tasks.set(task.id, { ...rest, desiredState: 'running', version: ++index, updatedAt: timestamp });
    changed = true;
  }
  schedule();
  for (const service of services.values()) {trimHistory(service);}

  return {
    services: [...services.values()],
    tasks: [...tasks.values()],
    index,
    created: [...created].flatMap((id) => tasks.get(id) ?? []),
    changed,
  };
}
