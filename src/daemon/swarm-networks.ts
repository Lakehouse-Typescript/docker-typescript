import { setTimeout as delay } from 'node:timers/promises';
import { type ContainerEngine } from '../containers/engine.js';
import { type SwarmEngine } from '../swarm/engine.js';
import { asRecord, RequestApiError } from './api-errors.js';

/** The time in which the tasks of a removed service end, with the usual grace period and some reserve. */
const TASK_END_TIMEOUT = 30_000;

/** Returns the service that uses each network. The keys are the names and IDs that the services have for the networks. */
export async function servicesByNetwork(swarm: Pick<SwarmEngine, 'info' | 'listServices'>): Promise<ReadonlyMap<string, string>> {
  const users = new Map<string, string>();
  const node = asRecord((await swarm.info()).swarm);
  // Only a manager knows the services. On a locked one, the call below says so.
  if (node.LocalNodeState !== 'locked' && node.ControlAvailable !== true) {return users;}
  for (const { ID, Spec } of await swarm.listServices({}, false)) {
    const spec = asRecord(Spec);
    for (const networks of [asRecord(spec.TaskTemplate).Networks, spec.Networks]) {
      for (const network of Array.isArray(networks) ? networks : []) {users.set(String(asRecord(network).Target), String(ID));}
    }
  }
  return users;
}

/** Removes a network of this node or of the swarm. Tasks that are stopping get the time to leave it. */
export async function removeNetwork(
  reference: string,
  swarm: Pick<SwarmEngine, 'info' | 'listServices'>,
  containers: Pick<ContainerEngine, 'inspectNetwork' | 'list' | 'removeNetwork'>,
  timeout = TASK_END_TIMEOUT,
): Promise<void> {
  const network = await containers.inspectNetwork(reference);
  const id = String(network.Id);
  if (network.Scope === 'swarm') {
    const services = await servicesByNetwork(swarm);
    const service = services.get(id) ?? services.get(String(network.Name));
    if (service) {throw new RequestApiError(400, 'rpc error: code = FailedPrecondition desc = network ' + id + ' is in use by service ' + service);}
    const deadline = Date.now() + timeout;
    const attached = new URLSearchParams({ filters: JSON.stringify({ network: [id], label: ['com.docker.swarm.task.id'] }) });
    while (Date.now() < deadline && (await containers.list(attached)).length > 0) {await delay(100);}
  }
  await containers.removeNetwork(id);
}
