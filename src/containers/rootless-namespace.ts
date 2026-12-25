import { spawn } from 'node:child_process';
import { mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runNetworkCommand, slirpApi, startSlirp, stopRootlessNetwork } from './network-hook.js';

export type RootlessNamespace = Readonly<{ pid: number; directory: string }>;

export class RootlessNamespaceManager {
  private pending: Promise<RootlessNamespace> | undefined;
  private readonly directory: string;
  private readonly processPath = fileURLToPath(new URL('./rootless-namespace-process.js', import.meta.url));

  constructor(dataRoot: string) {
    this.directory = join(dataRoot, 'networks', 'rootless');
  }

  async ensure(ipv6Required = false, transport = true): Promise<RootlessNamespace> {
    const previous = this.pending ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => this.ensureNamespace(transport));
    const pending = operation.finally(() => {if (this.pending === pending) {this.pending = undefined;}});
    this.pending = pending;
    const namespace = await pending;
    if (ipv6Required && (await readFile(join(this.directory, 'ipv6-enabled'), 'utf8').catch(() => '')) !== 'yes') {
      throw new Error('IPv6 networking is unavailable in the rootless network namespace');
    }
    return namespace;
  }

  async current(): Promise<RootlessNamespace | undefined> {
    const pid = Number((await readFile(join(this.directory, 'namespace.pid'), 'utf8').catch(() => '')).trim());
    if (!Number.isSafeInteger(pid) || pid <= 1) {return undefined;}
    const commandLine = await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '');
    return commandLine.includes(this.processPath) && commandLine.includes(this.directory)
      ? { pid, directory: this.directory } : undefined;
  }

  private async ensureNamespace(transport: boolean): Promise<RootlessNamespace> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const pidPath = join(this.directory, 'namespace.pid');
    const slirpPath = join(this.directory, 'slirp.pid');
    let pid = Number((await readFile(pidPath, 'utf8').catch(() => '')).trim());
    const commandLine = Number.isSafeInteger(pid) && pid > 1
      ? await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '') : '';
    const known = commandLine.includes(this.processPath) && commandLine.includes(this.directory);
    if (!known || !await isReachable(pid)) {
      if (known) {process.kill(pid, 'SIGTERM');}
      await stopRootlessNetwork(slirpPath);
      await rm(pidPath, { force: true });
      await rm(join(this.directory, 'transport-enabled'), { force: true });
      await rm(join(this.directory, 'ipv6-enabled'), { force: true });
      const readyPath = join(this.directory, 'namespace.ready');
      await rm(readyPath, { force: true });
      // Containers of a daemon that has its own user namespace share that namespace.
      const child = spawn('unshare', [
        ...(process.getuid?.() === 0 ? [] : ['--user', '--map-root-user']), '--net', process.execPath, this.processPath, readyPath,
      ], { detached: true, stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', () => {child.off('error', reject); resolve();});
      });
      child.unref();
      if (!child.pid) {throw new Error('Could not start the rootless network namespace');}
      pid = child.pid;
      try {
        let ready = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (child.exitCode !== null || child.signalCode !== null) {break;}
          if ((await readFile(readyPath, 'utf8').catch(() => '')).trim() === String(pid)) {
            ready = true;
            break;
          }
          await delay(25);
        }
        if (!ready) {throw new Error('The rootless network namespace did not become ready');}
        await writeFile(pidPath, String(pid), { mode: 0o600 });
      } catch (error) {
        child.kill('SIGTERM');
        await rm(readyPath, { force: true });
        throw error;
      }
      await rm(readyPath, { force: true });
    }
    if (!transport) {return { pid, directory: this.directory };}
    const transportMarker = join(this.directory, 'transport-enabled');
    if ((await readFile(transportMarker, 'utf8').catch(() => '')) !== 'yes') {
      await runNetworkCommand('nsenter', ['--target', String(pid), '--net', 'ip', 'link', 'set', 'lo', 'up']);
      await runNetworkCommand('nsenter', ['--target', String(pid), '--net', 'sysctl', '-w', 'net.ipv4.ip_forward=1']);
      await runNetworkCommand('nsenter', ['--target', String(pid), '--net', 'iptables', '-P', 'FORWARD', 'DROP']);
      // Slirp needs to return UDP host-forward traffic through its host gateway.
      // Block new container connections to that gateway while allowing replies.
      await blockHostGatewayConnections(pid, 'iptables', '10.0.2.2');
      await writeFile(transportMarker, 'yes', { mode: 0o600 });
    }
    const socket = (await readFile(slirpPath + '.socket-path', 'utf8').catch(() => '')).trim();
    let slirpReady = false;
    if (socket) {
      try {await slirpApi(socket, { execute: 'list_hostfwd' }); slirpReady = true;}
      catch {slirpReady = false;}
    }
    if (!slirpReady) {
      await stopRootlessNetwork(slirpPath, pid);
      const ipv6Marker = join(this.directory, 'ipv6-enabled');
      await rm(ipv6Marker, { force: true });
      const ipv6Available = (await readFile('/proc/sys/net/ipv6/conf/all/disable_ipv6', 'utf8').catch(() => '1')).trim() === '0';
      if (ipv6Available) {
        try {
          await runNetworkCommand('nsenter', ['--target', String(pid), '--net', 'sysctl', '-w', 'net.ipv6.conf.all.forwarding=1']);
          await runNetworkCommand('nsenter', ['--target', String(pid), '--net', 'ip6tables', '-P', 'FORWARD', 'DROP']);
          await blockHostGatewayConnections(pid, 'ip6tables', 'fd00::2');
          await startSlirp(pid, {
            ipAddress: '10.0.2.100', ipv6Address: 'fd00::100', ipv6Gateway: 'fd00::2',
            ipv6PrefixLength: 64, ports: {}, slirpPidPath: slirpPath,
          }, true);
          await writeFile(ipv6Marker, 'yes', { mode: 0o600 });
        } catch {
          await stopRootlessNetwork(slirpPath, pid);
        }
      }
      if ((await readFile(ipv6Marker, 'utf8').catch(() => '')) !== 'yes') {
        await startSlirp(pid, { ipAddress: '10.0.2.100', ports: {}, slirpPidPath: slirpPath }, true);
      }
    }
    return { pid, directory: this.directory };
  }

  async shutdown(): Promise<void> {
    await this.pending?.catch(() => undefined);
    const pidPath = join(this.directory, 'namespace.pid');
    const pid = Number((await readFile(pidPath, 'utf8').catch(() => '')).trim());
    const commandLine = Number.isSafeInteger(pid) && pid > 1
      ? await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '') : '';
    await stopRootlessNetwork(join(this.directory, 'slirp.pid'), commandLine.includes(this.processPath) ? pid : undefined);
    if (commandLine.includes(this.processPath) && commandLine.includes(this.directory)) {
      try {process.kill(pid, 'SIGTERM');}
      catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {throw error;}}
    }
    await rm(this.directory, { recursive: true, force: true });
  }
}

/** A daemon in its own user namespace cannot enter a network namespace that was created outside of it. */
async function isReachable(pid: number): Promise<boolean> {
  if (process.getuid?.() !== 0) {return true;}
  const [own, target] = await Promise.all(['self', String(pid)].map((name) => readlink('/proc/' + name + '/ns/user').catch(() => '')));
  return own !== '' && own === target;
}

async function blockHostGatewayConnections(pid: number, command: string, address: string): Promise<void> {
  const rule = ['-o', 'tap0', '-d', address, '-m', 'conntrack', '--ctstate', 'NEW', '-j', 'REJECT'];
  const prefix = ['--target', String(pid), '--net', command];
  // The output interface exists only after slirp starts, so install the rule by name.
  const check = await runNetworkCommand('nsenter', [...prefix, '-C', 'FORWARD', ...rule], true);
  if (check.code !== 0) {await runNetworkCommand('nsenter', [...prefix, '-I', 'FORWARD', '1', ...rule]);}
}
