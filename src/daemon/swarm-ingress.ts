import { asRecord, errorMessage } from './api-errors.js';
import type { ContainerEngine } from '../containers/engine.js';
import { tcpProxy, udpProxy, type PortProxy } from '../containers/rootless-port-proxy.js';

const RETRY_DELAY = 5_000;

type Entry = {
  targets: readonly number[];
  next: number;
  listeners: readonly PortProxy[];
  /** When to try again to open a port that is in use, or 0 for one that is open. */
  retryAt: number;
};
type ApiObject = Readonly<Record<string, unknown>>;

/**
 * The published ports of services in rootless mode. The kernel cannot route them to the tasks there, because each
 * container has a network of its own. So each task publishes its port on the loopback address, and the daemon listens
 * on the port of the service and gives each new connection to the next task.
 */
export class RootlessSwarmIngress {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly containers: ContainerEngine) {}

  /** Opens and closes ports so that they match the services and the tasks of this node. */
  async update(services: readonly ApiObject[], tasks: readonly ApiObject[]): Promise<void> {
    const wanted = new Map<string, number[]>();
    for (const service of services) {
      const ports = asRecord(service.Endpoint).Ports;
      const published = (Array.isArray(ports) ? ports.map(asRecord) : []).filter((port) => port.PublishMode === 'ingress'
        && (port.Protocol === 'tcp' || port.Protocol === 'udp'));
      if (published.length === 0) {continue;}
      const running = tasks.filter((task) => task.ServiceID === service.ID && task.DesiredState === 'running' && asRecord(task.Status).State === 'running');
      const bindings = await Promise.all(running.map((task) => this.loopbackPorts(String(asRecord(asRecord(task.Status).ContainerStatus).ContainerID ?? ''))));
      for (const port of published) {
        wanted.set(String(port.Protocol) + '/' + String(port.PublishedPort), bindings.flatMap((item) => item[String(port.TargetPort) + '/' + String(port.Protocol)] ?? []));
      }
    }
    for (const key of this.entries.keys()) {if (!wanted.has(key)) {await this.closeEntry(key);}}
    for (const [key, targets] of wanted) {
      const entry = this.entries.get(key);
      if (entry && (entry.retryAt === 0 || Date.now() < entry.retryAt)) {entry.targets = targets; continue;}
      await this.open(key, targets);
    }
  }

  async close(): Promise<void> {await Promise.all([...this.entries.keys()].map((key) => this.closeEntry(key)));}

  private async open(key: string, targets: readonly number[]): Promise<void> {
    const [protocol, port] = key.split('/');
    const again = this.entries.has(key);
    const entry: Entry = { targets, next: 0, listeners: [], retryAt: 0 };
    this.entries.set(key, entry);
    const target = async (current?: number): Promise<number> => {
      if (current !== undefined && entry.targets.includes(current)) {return current;}
      const chosen = entry.targets[entry.next++ % entry.targets.length];
      if (chosen === undefined) {throw new Error('No task of the service is running');}
      return chosen;
    };
    const proxy = protocol === 'tcp' ? tcpProxy : udpProxy;
    const listen = (hostIp: string): Promise<PortProxy> => proxy({ hostIp, hostPort: Number(port), protocol: protocol === 'tcp' ? 'tcp' : 'udp' }, target);
    try {
      const ipv4 = await listen('0.0.0.0');
      // A host without IPv6 has only the first listener.
      const ipv6 = await listen('::').catch(() => undefined);
      entry.listeners = ipv6 ? [ipv4, ipv6] : [ipv4];
    } catch (error) {
      if (!again) {console.error('Swarm could not publish port ' + port + '/' + protocol + ':', errorMessage(error));}
      entry.retryAt = Date.now() + RETRY_DELAY;
    }
  }

  private async closeEntry(key: string): Promise<void> {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    await Promise.all((entry?.listeners ?? []).map((listener) => listener.close()));
  }

  private async loopbackPorts(containerId: string): Promise<Record<string, number[]>> {
    // A task whose container is gone has no port.
    const inspect = containerId ? await this.containers.inspect(containerId).catch(() => undefined) : undefined;
    const ports = asRecord(asRecord(asRecord(inspect).NetworkSettings).Ports);
    return Object.fromEntries(Object.entries(ports).map(([port, bindings]) => [port, (Array.isArray(bindings) ? bindings.map(asRecord) : [])
      .filter((binding) => binding.HostIp === '127.0.0.1').map((binding) => Number(binding.HostPort))]));
  }
}
