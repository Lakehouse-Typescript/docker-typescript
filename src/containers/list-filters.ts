import { matchesLabel, nameMatcher } from '../engine/filters.js';
import { InvalidImageReferenceError } from '../error-definitions.js';
import { ImageEngineError } from '../images/errors.js';
import type { ImageStore } from '../images/store.js';
import { containerHealthStatus } from './health.js';
import { publicNetworkId } from './network-ids.js';
import { containerPorts } from './network-settings.js';
import { isJsonObject } from './store.js';
import type { StoredContainer } from './types.js';

export const containerListFilters = ['ancestor', 'annotation', 'before', 'exited', 'expose', 'health', 'id', 'is-task', 'isolation',
  'label', 'name', 'network', 'publish', 'since', 'status', 'volume'];
const states = ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'];

type Filters = Readonly<Record<string, readonly string[]>>;
type Predicate = (container: StoredContainer) => boolean;

/** The store resolves IDs and time windows against its indexes. Check the other filters before building a summary. */
export async function containerMatcher(filters: Filters, images: ImageStore): Promise<Predicate> {
  const checks: Predicate[] = [];
  if (filters.status?.length) {
    const invalid = filters.status.find((value) => !states.includes(value));
    if (invalid !== undefined) {
      throw new ImageEngineError(400, "invalid filter 'status=" + invalid + "': invalid value for state (" + invalid
        + '): must be one of ' + states.join(', '));
    }
    const statuses = new Set(filters.status);
    checks.push(({ state }) => statuses.has(state.status));
  }
  if (filters.exited?.length) {
    const invalid = filters.exited.find((code) => !/^[+-]?[0-9]+$/.test(code) || !Number.isSafeInteger(Number(code)));
    if (invalid !== undefined) {
      throw new ImageEngineError(400, "invalid filter 'exited=" + invalid + "': the exit code must be an integer");
    }
    const codes = new Set(filters.exited.map(Number));
    checks.push(({ state }) => !state.running && state.status !== 'created' && codes.has(state.exitCode));
  }
  if (filters['is-task']) {
    const values = filters['is-task'];
    const managed = values.includes('true') || values.includes('1');
    if (managed === (values.includes('false') || values.includes('0'))
      || values.some((value) => !['true', 'false', '1', '0'].includes(value))) {
      throw new ImageEngineError(400, 'is-task filter must be true or false');
    }
    checks.push((container) => isSwarmTask(container) === managed);
  }
  if (filters.isolation?.length) {
    if (filters.isolation.some((value) => !['default', 'process', 'hyperv', ''].includes(value))) {
      throw new ImageEngineError(400, 'isolation filter must be default, process, or hyperv');
    }
    if (!filters.isolation.includes('default')) {checks.push(() => false);}
  }
  if (filters.name?.length) {
    const matches = nameMatcher(filters.name);
    checks.push(({ name }) => matches('/' + name) || matches(name));
  }
  if (filters.label?.length) {
    const labels = filters.label;
    checks.push(({ config }) => {
      const values = config.Labels;
      return isJsonObject(values) && labels.every((filter) => matchesLabel(values, filter));
    });
  }
  if (filters.annotation?.length) {
    const annotations = filters.annotation;
    checks.push(({ hostConfig, config }) => {
      const values = hostConfig.Annotations ?? config.Annotations;
      return isJsonObject(values) && annotations.every((filter) => matchesLabel(values, filter));
    });
  }
  if (filters.health?.length) {
    const health = filters.health;
    if (health.some((value) => !['starting', 'healthy', 'unhealthy', 'none'].includes(value))) {
      throw new ImageEngineError(400, 'health filter must be starting, healthy, unhealthy, or none');
    }
    checks.push((container) => health.includes(containerHealthStatus(container)));
  }
  if (filters.network?.length) {
    const networks = filters.network;
    const matches = (name: string, id: string): boolean => networks.some((value) =>
      name === value || publicNetworkId(id).startsWith(value));
    checks.push(({ network }) => {
      if (network.mode === 'host' || network.mode === 'none') {return matches(network.mode, network.mode);}
      return network.mode === 'bridge' && !!network.networkId && (matches(network.networkName, network.networkId)
        || !!network.secondaryEndpoints?.some((endpoint) => matches(endpoint.networkName, endpoint.networkId)));
    });
  }
  if (filters.volume?.length) {
    const volumes = new Set(filters.volume);
    checks.push(({ mounts }) => mounts.some((mount) => volumes.has(mount.name || mount.source) || volumes.has(mount.destination)));
  }
  if (filters.expose?.length || filters.publish?.length) {
    const exposed = portMatcher(filters.expose ?? []);
    const published = portMatcher(filters.publish ?? []);
    checks.push((container) => Object.entries(containerPorts(container)).some(([key, bindings]) => {
      const [number, protocol = 'tcp'] = key.split('/');
      return exposed(Number(number), protocol) || bindings?.some(({ HostPort }) => published(Number(HostPort), protocol));
    }));
  }
  if (filters.ancestor?.length) {
    const descendants = await matchingImages(images, filters.ancestor);
    checks.push(({ imageId }) => descendants.has(imageId));
  }
  return (container) => checks.every((check) => check(container));
}

function isSwarmTask(container: StoredContainer): boolean {
  if (container.swarmTask !== undefined) {return container.swarmTask;}
  // Older records identify managed tasks by the labels written by the task runner.
  const labels = container.config.Labels;
  return isJsonObject(labels) && ['task.id', 'service.id', 'node.id'].every((key) => typeof labels['com.docker.swarm.' + key] === 'string');
}

function portMatcher(filters: readonly string[]): (number: number, protocol: string) => boolean {
  const ranges = filters.flatMap((filter) => {
    const match = /^(\d+)(?:-(\d+))?(?:\/(tcp|udp|sctp)?)?$/i.exec(filter);
    if (!match) {return [];}
    const start = Number(match[1]), end = Number(match[2] ?? match[1]);
    return start >= 1 && end <= 65535 && start <= end ? [{ start, end, protocol: match[3]?.toLowerCase() ?? 'tcp' }] : [];
  });
  return (number, protocol) => ranges.some((range) => range.protocol === protocol && number >= range.start && number <= range.end);
}

async function matchingImages(images: ImageStore, references: readonly string[]): Promise<ReadonlySet<string>> {
  const selected = new Set<string>();
  for (const reference of new Set(references)) {
    try {selected.add((await images.find(reference)).id);}
    catch (error) {
      if (error instanceof InvalidImageReferenceError || (error instanceof ImageEngineError && error.statusCode < 500)) {continue;}
      throw error;
    }
  }
  if (!selected.size) {return selected;}
  const children = new Map<string, string[]>();
  for (const { id, parentId } of await images.list({ shared: true })) {
    if (!parentId) {continue;}
    const group = children.get(parentId) ?? [];
    group.push(id);
    children.set(parentId, group);
  }
  // Set iteration visits newly added descendants once, even when image histories overlap.
  for (const id of selected) {
    for (const child of children.get(id) ?? []) {selected.add(child);}
  }
  return selected;
}
