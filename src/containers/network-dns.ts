import { createSocket, type RemoteInfo } from 'node:dgram';
import { spawn } from 'node:child_process';
import { createServer, isIP } from 'node:net';
import { mkdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEndpointLink } from './network.js';
import { type ContainerNetwork, networkAttachments, type StoredContainer } from './types.js';
import { ContainerStore, isJsonObject } from './store.js';
import { networkNamespaceArgs } from './namespace-command.js';

type DnsAddressRecord = Readonly<{ ipv4: readonly string[]; ipv6: readonly string[] }>;
type DnsState = Readonly<{ records: Readonly<Record<string, DnsAddressRecord>>; upstreams: readonly string[] }>;
type SwarmDnsRecord = Readonly<{ name: string; ipv4: readonly string[]; ipv6: readonly string[] }>;
type DnsQuestion = Readonly<{ name: string; type: number; class: number; end: number }>;

export class NetworkDnsManager {
  private writeQueue: Promise<void> = Promise.resolve();
  private swarmRecords = new Map<string, readonly SwarmDnsRecord[]>();

  constructor(private readonly containers: ContainerStore, private readonly options: Readonly<{ runningOnly?: boolean }> = {}) {}

  async updateSwarmNetworkDnsRecords(records: readonly Record<string, unknown>[]): Promise<void> {
    const next = new Map<string, SwarmDnsRecord[]>();
    for (const value of records) {
      const networkId = typeof value.networkId === 'string' ? value.networkId : '';
      const name = typeof value.name === 'string' ? normalizeDnsName(value.name) : '';
      if (!networkId || !name) {continue;}
      const ipv4 = Array.isArray(value.ipv4) ? value.ipv4.filter((address): address is string => typeof address === 'string' && isIP(address) === 4) : [];
      const ipv6 = Array.isArray(value.ipv6) ? value.ipv6.filter((address): address is string => typeof address === 'string' && isIP(address) === 6) : [];
      if (ipv4.length === 0 && ipv6.length === 0) {continue;}
      const entries = next.get(networkId) ?? [];
      entries.push({ name, ipv4, ipv6 });
      next.set(networkId, entries);
    }
    this.swarmRecords = next;
    await this.refreshAll();
  }

  async updateSwarmNetworkDnsRecordsForNetwork(networkId: string, records: readonly Record<string, unknown>[]): Promise<void> {
    const entries: SwarmDnsRecord[] = [];
    for (const value of records) {
      const name = typeof value.name === 'string' ? normalizeDnsName(value.name) : '';
      if (!name) {continue;}
      const ipv4 = Array.isArray(value.ipv4) ? value.ipv4.filter((address): address is string => typeof address === 'string' && isIP(address) === 4) : [];
      const ipv6 = Array.isArray(value.ipv6) ? value.ipv6.filter((address): address is string => typeof address === 'string' && isIP(address) === 6) : [];
      if (ipv4.length > 0 || ipv6.length > 0) {entries.push({ name, ipv4, ipv6 });}
    }
    if (entries.length > 0) {this.swarmRecords.set(networkId, entries);}
    else {this.swarmRecords.delete(networkId);}
    await this.refreshAll();
  }

  async refreshAll(startingContainerId?: string, replacement?: StoredContainer): Promise<void> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolve) => {release = resolve;});
    await previous;
    try {
      const activeOnly = this.options.runningOnly === true;
      const included = [startingContainerId, replacement?.id].filter((id): id is string => id !== undefined);
      const stored = activeOnly
        ? await (this.containers.listActive?.(included) ?? this.containers.list())
        : await this.containers.list();
      const containers = stored.map((container) => container.id === replacement?.id ? replacement : container);
      const active = activeOnly ? containers.filter((container) => container.state.running || container.id === startingContainerId) : containers;
      if (activeOnly && replacement && stored.some((container) => container.id === replacement.id
        && hasEmbeddedDns(container.network, container.id)) && !hasEmbeddedDns(replacement.network, replacement.id)) {
        await this.stop(replacement.id);
      }
      const targets = activeOnly ? active.filter((container) => hasEmbeddedDns(container.network, container.id)) : active;
      for (const target of targets) {
        const targetEndpoints = networkAttachments(target.network, target.id);
        const dnsEndpoints = targetEndpoints.filter((endpoint) => endpoint.networkName !== 'bridge');
        const records = Object.create(null) as Record<string, { ipv4: string[]; ipv6: string[] }>;
        const peers = active.filter((container) => container.state.running
          || container.id === startingContainerId || container.id === target.id);
        for (const peer of peers) {
          const peerEndpoints = networkAttachments(peer.network, peer.id);
          for (const endpoint of peerEndpoints) {
            if (endpoint.networkName === 'bridge' || !dnsEndpoints.some((targetEndpoint) => targetEndpoint.networkId === endpoint.networkId)) {continue;}
            const names = containerDnsNames(peer, endpoint);
            for (const name of names) {
              const addresses = endpoint.ipamAddresses ?? [
                ...(endpoint.ipAddress ? [{ address: endpoint.ipAddress }] : []),
                ...(endpoint.ipv6Address ? [{ address: endpoint.ipv6Address }] : []),
              ];
              for (const assigned of addresses) {
                addDnsAddress(records, name, assigned.address);
                addDnsAddress(records, name + '.' + endpoint.networkName, assigned.address);
              }
            }
          }
        }
        for (const endpoint of dnsEndpoints) {
          for (const record of this.swarmRecords.get(endpoint.networkId) ?? []) {
            for (const address of record.ipv4) {
              addDnsAddress(records, record.name, address);
              addDnsAddress(records, record.name + '.' + endpoint.networkName, address);
            }
            for (const address of record.ipv6) {
              addDnsAddress(records, record.name, address);
              addDnsAddress(records, record.name + '.' + endpoint.networkName, address);
            }
          }
        }
        const linkedRecords = Object.create(null) as Record<string, { ipv4: string[]; ipv6: string[] }>;
        const resolvedBareAliases = new Map<string, string>();
        for (const endpoint of dnsEndpoints) {
          const linksByAlias = new Map<string, string>();
          for (const link of endpoint.links) {
            const parsed = parseEndpointLink(link);
            linksByAlias.set(parsed.alias, parsed.reference);
          }
          for (const [alias, reference] of linksByAlias) {
            const normalizedReference = normalizeDnsName(reference);
            const normalizedAlias = normalizeDnsName(alias);
            if (!normalizedReference || !normalizedAlias) {continue;}
            for (const peer of peers) {
              const peerEndpoint = networkAttachments(peer.network, peer.id)
                .find((candidate) => candidate.networkId === endpoint.networkId);
              if (!peerEndpoint || !containerDnsNames(peer, peerEndpoint).includes(normalizedReference)) {continue;}
              const resolvedNetworkId = resolvedBareAliases.get(normalizedAlias);
              if (resolvedNetworkId === undefined || resolvedNetworkId === endpoint.networkId) {
                addDnsAddress(linkedRecords, alias, peerEndpoint.ipAddress);
                addDnsAddress(linkedRecords, alias, peerEndpoint.ipv6Address ?? '');
                resolvedBareAliases.set(normalizedAlias, endpoint.networkId);
              }
              addDnsAddress(linkedRecords, alias + '.' + endpoint.networkName, peerEndpoint.ipAddress);
              addDnsAddress(linkedRecords, alias + '.' + endpoint.networkName, peerEndpoint.ipv6Address ?? '');
            }
          }
        }
        Object.assign(records, linkedRecords);
        const state: DnsState = { records, upstreams: await upstreamServers(target.hostConfig) };
        const statePath = networkDnsStatePath(this.containers, target.id);
        await writeJsonAtomically(statePath, state);
        const pidPath = networkDnsPidPath(this.containers, target.id);
        const enabled = dnsEndpoints.length > 0 && (!target.network.rootless || Boolean(target.network.bridgeName));
        if (target.state.running && enabled) {
          await startContainerNetworkDns(target.state.pid, statePath, pidPath);
        } else {
          await stopContainerNetworkDns(pidPath);
        }
      }
    } finally {
      release();
    }
  }

  async stop(containerId: string): Promise<void> {
    await stopContainerNetworkDns(networkDnsPidPath(this.containers, containerId));
  }
}

export function hasEmbeddedDns(network: ContainerNetwork, containerId: string): boolean {
  return networkAttachments(network, containerId).some((endpoint) => endpoint.networkName !== 'bridge')
    && (!network.rootless || Boolean(network.bridgeName));
}

export function networkDnsStatePath(containers: ContainerStore, containerId: string): string {
  return join(containers.dataRoot, 'containers', 'runtime-files', containerId, 'network-dns.json');
}

export function networkDnsPidPath(containers: ContainerStore, containerId: string): string {
  return join(containers.dataRoot, 'containers', 'runtime-files', containerId, 'network-dns.pid');
}

export async function startContainerNetworkDns(pid: number, statePath: string, pidPath: string): Promise<void> {
  const readyPath = pidPath + '.ready';
  await run('nsenter', ['--target', String(pid), '--net', 'ip', 'address', 'replace', '127.0.0.11/8', 'dev', 'lo']);
  await run('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'set', 'lo', 'up']);
  const existing = await readPid(pidPath);
  if (existing && await isNetworkDnsProcess(existing, statePath, pid)) {return;}
  await rm(pidPath, { force: true });
  await rm(readyPath, { force: true });
  const serverPath = fileURLToPath(new URL('./network-dns.js', import.meta.url));
  const child = spawn('nsenter', [...await networkNamespaceArgs([
    '--target', String(pid), '--net', process.execPath, serverPath, statePath, readyPath,
  ])], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolveSpawn, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {child.off('error', reject); resolveSpawn();});
  });
  child.unref();
  if (!child.pid) {throw new Error('Could not start the container DNS service');}
  await writeFile(pidPath, String(child.pid), { mode: 0o600 });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await rm(pidPath, { force: true });
      throw new Error('The container DNS service exited during startup');
    }
    try {
      await readFile(readyPath, 'utf8');
      return;
    } catch {
      await delay(25);
    }
  }
  process.kill(child.pid, 'SIGTERM');
  await rm(pidPath, { force: true });
  throw new Error('The container DNS service did not become ready');
}

const dnsRequestPath = (pidPath: string): string => pidPath + '.request';

/**
 * Called by the network hook of a rootless container before its process starts. The hook runs in the PID
 * namespace of the container, so the DNS service has to be started by the daemon. Waits until it answered.
 */
export async function requestNetworkDns(pidPath: string, timeout = 5_000): Promise<void> {
  const requestPath = dnsRequestPath(pidPath);
  // /proc still belongs to the host here, so this is the process ID that the daemon sees.
  const pid = await readlink('/proc/self');
  await writeFile(requestPath + '.tmp', pid, { mode: 0o600 });
  await rename(requestPath + '.tmp', requestPath);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && await readFile(requestPath).then(() => true, () => false)) {await delay(10);}
  await rm(requestPath, { force: true });
}

/** Starts the DNS service for a container whose network hook asks for it. */
export async function answerNetworkDnsRequest(statePath: string, pidPath: string, signal: AbortSignal): Promise<void> {
  const requestPath = dnsRequestPath(pidPath);
  while (!signal.aborted) {
    const pid = await readPid(requestPath);
    if (pid) {
      try {await startContainerNetworkDns(pid, statePath, pidPath);}
      finally {await rm(requestPath, { force: true });}
      return;
    }
    try {await delay(10, undefined, { ref: false, signal });}
    catch (error) {if (!signal.aborted) {throw error;}}
  }
}

export async function stopContainerNetworkDns(pidPath: string): Promise<void> {
  const pid = await readPid(pidPath);
  const statePath = pidPath.replace(/\.pid$/, '.json');
  if (pid && await isNetworkDnsProcess(pid, statePath)) {
    try {process.kill(pid, 'SIGTERM');}
    catch (error) {if (!isMissingProcess(error)) {throw error;}}
    for (let attempt = 0; attempt < 40 && await isNetworkDnsProcess(pid, statePath); attempt += 1) {
      await delay(25);
    }
  }
  await Promise.all([
    rm(pidPath, { force: true }),
    rm(pidPath + '.ready', { force: true }),
  ]);
}

async function run(command: string, args: readonly string[]): Promise<void> {
  if (command === 'nsenter') {
    args = await networkNamespaceArgs(args);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('close', (code) => code === 0
      ? resolve()
      : reject(new Error(command + ' ' + args.join(' ') + ' failed: ' + Buffer.concat(stderr).toString('utf8').trim())));
  });
}

async function readPid(path: string): Promise<number | undefined> {
  const value = Number((await readFile(path, 'utf8').catch(() => '')).trim());
  return Number.isSafeInteger(value) && value > 1 ? value : undefined;
}

async function isNetworkDnsProcess(pid: number, statePath: string, networkPid?: number): Promise<boolean> {
  try {
    const commandLine = await readFile('/proc/' + pid + '/cmdline', 'utf8');
    if (!commandLine.includes('network-dns.js') || !commandLine.includes(statePath)) {return false;}
    if (networkPid !== undefined) {
      const [serviceNetwork, containerNetwork] = await Promise.all([
        readlink('/proc/' + pid + '/ns/net'),
        readlink('/proc/' + networkPid + '/ns/net'),
      ]);
      if (serviceNetwork !== containerNetwork) {return false;}
    }
    return true;
  } catch {return false;}
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ESRCH';
}

async function upstreamServers(hostConfig: Readonly<Record<string, unknown>>): Promise<readonly string[]> {
  const configured = Array.isArray(hostConfig.Dns)
    ? hostConfig.Dns.filter((value): value is string => typeof value === 'string' && isIP(value) !== 0 && value !== '127.0.0.11')
    : [];
  if (configured.length > 0) {return [...new Set(configured)];}
  const resolverConfig = await readFile('/etc/resolv.conf', 'utf8').catch(() => '');
  const servers = resolverConfig.split('\n')
    .map((line) => /^\s*nameserver\s+([^\s#]+)/.exec(line)?.[1])
    .filter((value): value is string => typeof value === 'string' && isIP(value) !== 0 && !value.startsWith('127.') && value !== '::1');
  return servers.length > 0 ? [...new Set(servers)] : ['1.1.1.1'];
}

function containerDnsNames(container: StoredContainer, endpoint: ReturnType<typeof networkAttachments>[number]): readonly string[] {
  const configHostname = typeof container.config.Hostname === 'string' ? container.config.Hostname : '';
  const labels = isJsonObject(container.config.Labels) ? container.config.Labels : {};
  const isSwarmTask = typeof labels['com.docker.swarm.task.id'] === 'string';
  return [...new Set([
    container.name,
    container.id.slice(0, 12),
    configHostname,
    ...(isSwarmTask ? [] : endpoint.aliases),
  ].map(normalizeDnsName).filter(Boolean))];
}

function addDnsAddress(
  records: Record<string, { ipv4: string[]; ipv6: string[] }>,
  name: string,
  address: string,
): void {
  const normalizedName = normalizeDnsName(name);
  const family = isIP(address);
  if (!normalizedName || family === 0) {return;}
  const record = records[normalizedName] ?? { ipv4: [], ipv6: [] };
  const addresses = family === 4 ? record.ipv4 : record.ipv6;
  if (!addresses.includes(address)) {addresses.push(address);}
  records[normalizedName] = record;
}

function normalizeDnsName(value: string): string {
  const normalized = value.trim().replace(/\.$/, '').toLowerCase();
  if (!normalized || normalized.length > 253 || /\s/.test(normalized)
    || normalized.split('.').some((label) => label.length === 0 || label.length > 63)) {return '';}
  return normalized;
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = path + '.tmp-' + process.pid + '-' + Date.now();
  try {
    await writeFile(temporaryPath, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function serveDns(statePath: string, readyPath: string): Promise<void> {
  const udp = createSocket('udp4');
  const tcp = createServer((socket) => serveTcpClient(socket, statePath));
  const tcpClients = new Set<import('node:net').Socket>();
  tcp.on('connection', (socket) => {
    tcpClients.add(socket);
    socket.once('close', () => tcpClients.delete(socket));
  });
  udp.on('message', (message, remote) => {
    void answerDnsPacket(Buffer.from(message), statePath).then((answer) => sendUdp(udp, answer, remote)).catch(() => undefined);
  });
  udp.on('error', () => process.exitCode = 1);
  tcp.on('error', () => process.exitCode = 1);
  await Promise.all([
    new Promise<void>((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(53, '127.0.0.11', () => {udp.off('error', reject); resolve();});
    }),
    new Promise<void>((resolve, reject) => {
      tcp.once('error', reject);
      tcp.listen(53, '127.0.0.11', () => {tcp.off('error', reject); resolve();});
    }),
  ]);
  await writeFile(readyPath, String(process.pid), { mode: 0o600 });
  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      udp.close();
      for (const socket of tcpClients) {socket.destroy();}
      tcp.close(() => resolve());
      process.off('SIGTERM', shutdown);
      process.off('SIGINT', shutdown);
      void rm(readyPath, { force: true });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
}

function sendUdp(socket: ReturnType<typeof createSocket>, message: Buffer, remote: RemoteInfo): void {
  socket.send(message, remote.port, remote.address, () => undefined);
}

function serveTcpClient(socket: import('node:net').Socket, statePath: string): void {
  let buffered = Buffer.alloc(0);
  let processing = Promise.resolve();
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    processing = processing.then(async (): Promise<void> => {
      while (buffered.length >= 2) {
        const length = buffered.readUInt16BE(0);
        if (buffered.length < length + 2) {return;}
        const packet = buffered.subarray(2, length + 2);
        buffered = buffered.subarray(length + 2);
        const answer = await answerDnsPacket(packet, statePath);
        const frame = Buffer.alloc(answer.length + 2);
        frame.writeUInt16BE(answer.length, 0);
        answer.copy(frame, 2);
        socket.write(frame);
      }
    }).catch(() => {socket.destroy();});
  });
  socket.on('error', () => undefined);
}

export async function answerDnsPacket(packet: Buffer, statePath: string): Promise<Buffer> {
  const question = parseDnsQuestion(packet);
  if (!question || question.class !== 1) {return errorResponse(packet, question, 1);}
  const state = await readDnsState(statePath);
  const record = state.records[question.name];
  if (record && (question.type === 1 || question.type === 28)) {
    const addresses = question.type === 1 ? record.ipv4 : record.ipv6;
    return addressResponse(packet, question, addresses, question.type);
  }
  if (question.type === 12) {
    const name = reverseIpv4Name(question.name);
    if (name) {
      const recordName = Object.entries(state.records).find(([, addresses]) => addresses.ipv4.includes(name));
      if (recordName) {return ptrResponse(packet, question, recordName[0]);}
    }
  }
  return forwardDnsPacket(packet, state.upstreams, question);
}

function parseDnsQuestion(packet: Buffer): DnsQuestion | undefined {
  if (packet.length < 17 || packet.readUInt16BE(4) < 1) {return undefined;}
  const parsedName = readDnsName(packet, 12);
  if (!parsedName || parsedName.end + 4 > packet.length) {return undefined;}
  return {
    name: parsedName.name,
    type: packet.readUInt16BE(parsedName.end),
    class: packet.readUInt16BE(parsedName.end + 2),
    end: parsedName.end + 4,
  };
}

function readDnsName(packet: Buffer, offset: number): Readonly<{ name: string; end: number }> | undefined {
  const labels: string[] = [];
  let cursor = offset;
  let end = offset;
  let jumped = false;
  for (let steps = 0; steps < 128; steps += 1) {
    if (cursor >= packet.length) {return undefined;}
    const length = packet[cursor]!;
    if (length === 0) {
      if (!jumped) {end = cursor + 1;}
      return { name: labels.join('.').toLowerCase(), end };
    }
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= packet.length) {return undefined;}
      const pointer = ((length & 0x3f) << 8) | packet[cursor + 1]!;
      if (pointer >= packet.length) {return undefined;}
      if (!jumped) {end = cursor + 2;}
      cursor = pointer;
      jumped = true;
      continue;
    }
    if ((length & 0xc0) !== 0 || length > 63 || cursor + length + 1 > packet.length) {return undefined;}
    labels.push(packet.toString('ascii', cursor + 1, cursor + 1 + length));
    cursor += length + 1;
    if (!jumped) {end = cursor;}
  }
  return undefined;
}

function addressResponse(packet: Buffer, question: DnsQuestion, addresses: readonly string[], type: number): Buffer {
  const answers = addresses.flatMap((address) => {
    const bytes = type === 1 ? ipv4Bytes(address) : ipv6Bytes(address);
    return bytes ? [resourceRecord(bytes, type, 60)] : [];
  });
  return localResponse(packet, question, answers);
}

function ptrResponse(packet: Buffer, question: DnsQuestion, name: string): Buffer {
  return localResponse(packet, question, [resourceRecord(encodeDnsName(name), 12, 60)]);
}

function localResponse(packet: Buffer, question: DnsQuestion, answers: readonly Buffer[]): Buffer {
  const questionBytes = packet.subarray(12, question.end);
  const header = Buffer.from(packet.subarray(0, 12));
  const queryFlags = packet.readUInt16BE(2);
  header.writeUInt16BE(0x8080 | (queryFlags & 0x0100), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, questionBytes, ...answers]);
}

function resourceRecord(data: Buffer, type: number, ttl: number): Buffer {
  const record = Buffer.alloc(12 + data.length);
  record.writeUInt16BE(0xc00c, 0);
  record.writeUInt16BE(type, 2);
  record.writeUInt16BE(1, 4);
  record.writeUInt32BE(ttl, 6);
  record.writeUInt16BE(data.length, 10);
  data.copy(record, 12);
  return record;
}

function ipv4Bytes(address: string): Buffer | undefined {
  if (isIP(address) !== 4) {return undefined;}
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {return undefined;}
  return Buffer.from(parts);
}

function ipv6Bytes(address: string): Buffer | undefined {
  if (isIP(address) !== 6) {return undefined;}
  let expandedAddress = address.toLowerCase();
  const ipv4Tail = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(expandedAddress)?.[1];
  if (ipv4Tail) {
    const bytes = ipv4Bytes(ipv4Tail);
    if (!bytes) {return undefined;}
    expandedAddress = expandedAddress.slice(0, expandedAddress.length - ipv4Tail.length)
      + bytes.readUInt16BE(0).toString(16) + ':' + bytes.readUInt16BE(2).toString(16);
  }
  const halves = expandedAddress.split('::');
  if (halves.length > 2) {return undefined;}
  const left = halves[0] ? halves[0]!.split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1]!.split(':') : [];
  const missingGroups = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missingGroups < 0 || (halves.length === 1 && left.length !== 8)) {return undefined;}
  const groups = halves.length === 2
    ? [...left, ...Array.from({ length: missingGroups }, () => '0'), ...right]
    : left;
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) {return undefined;}
  const result = Buffer.alloc(16);
  groups.forEach((group, index) => result.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return result;
}

function encodeDnsName(name: string): Buffer {
  const labels = name.split('.').filter(Boolean).map((label) => {
    const value = Buffer.from(label, 'ascii');
    return Buffer.concat([Buffer.from([value.length]), value]);
  });
  return Buffer.concat([...labels, Buffer.from([0])]);
}

function reverseIpv4Name(name: string): string | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.in-addr\.arpa$/.exec(name);
  if (!match) {return undefined;}
  const address = [match[4], match[3], match[2], match[1]].join('.');
  return isIP(address) === 4 ? address : undefined;
}

async function forwardDnsPacket(packet: Buffer, upstreams: readonly string[], question: DnsQuestion): Promise<Buffer> {
  for (const upstream of upstreams) {
    const response = await queryUpstream(packet, upstream).catch(() => undefined);
    if (!response) {continue;}
    const responseCode = response.readUInt16BE(2) & 0x000f;
    if (responseCode === 0 || responseCode === 3 || (response.readUInt16BE(2) & 0x0200) !== 0) {return response;}
  }
  return errorResponse(packet, question, 2);
}

function queryUpstream(packet: Buffer, address: string): Promise<Buffer> {
  const normalized = address.split('%', 1)[0]!;
  const family = isIP(normalized);
  if (family === 0) {return Promise.reject(new Error('Invalid DNS upstream address'));}
  const socket = createSocket(family === 6 ? 'udp6' : 'udp4');
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('DNS upstream timed out')), 2_000);
    const finish = (error?: Error, message?: Buffer): void => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timeout);
      try {socket.close();} catch { /* The socket may already be closed. */ }
      error ? reject(error) : resolve(message ?? Buffer.alloc(0));
    };
    socket.once('error', (error) => finish(error));
    socket.once('message', (message) => finish(undefined, Buffer.from(message)));
    socket.send(packet, 53, normalized, (error) => {if (error) {finish(error);}});
  });
}

function errorResponse(packet: Buffer, question: DnsQuestion | undefined, responseCode: number): Buffer {
  const header = Buffer.alloc(12);
  if (packet.length >= 2) {packet.copy(header, 0, 0, 2);}
  const flags = packet.length >= 4 ? packet.readUInt16BE(2) : 0;
  header.writeUInt16BE(0x8080 | (flags & 0x0100) | responseCode, 2);
  if (question) {
    header.writeUInt16BE(1, 4);
    return Buffer.concat([header, packet.subarray(12, question.end)]);
  }
  return header;
}

async function readDnsState(path: string): Promise<DnsState> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (isRecord(value) && isRecord(value.records) && Array.isArray(value.upstreams)
      && value.upstreams.every((item) => typeof item === 'string')) {
      return { records: value.records as Record<string, DnsAddressRecord>, upstreams: value.upstreams as string[] };
    }
  } catch { /* The next state refresh will replace unreadable data. */ }
  return { records: {}, upstreams: ['1.1.1.1'] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const statePath = process.argv[2];
  const readyPath = process.argv[3];
  if (!statePath || !readyPath) {
    process.stderr.write('network DNS service requires state and ready paths\n');
    process.exitCode = 2;
  } else {
    void serveDns(statePath, readyPath).catch((error: unknown) => {
      process.stderr.write('network DNS service: ' + (error instanceof Error ? error.message : String(error)) + '\n');
      process.exitCode = 1;
    });
  }
}
