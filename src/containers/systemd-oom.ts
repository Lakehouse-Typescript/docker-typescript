import type { MessageBus } from 'dbus-native';
import { access, readFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonHostUid } from '../engine/privileges.js';
import { resolveCgroupPaths } from './stats.js';

const destination = 'org.freedesktop.systemd1';
const managerPath = '/org/freedesktop/systemd1';
const managerInterface = destination + '.Manager';
const propertiesInterface = 'org.freedesktop.DBus.Properties';
const unavailableCount = (1n << 64n) - 1n;

export type SystemdOomScope = Readonly<{
  check(final?: boolean): Promise<boolean>;
  close(): void;
}>;

export function retainedOomSlice(group: string, id: string): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(id)) {return undefined;}
  const parts = group.split(':');
  if (parts.length !== 3 || parts[1] !== 'docker' || parts[2] !== id) {return undefined;}
  const slice = parts[0]!;
  const suffix = 'docker_oom' + id + '.slice';
  return /^(?:[A-Za-z0-9_.@-]+\.slice)$/.test(slice) && (slice === suffix || slice.endsWith('-' + suffix))
    ? slice : undefined;
}

export class SystemdOomTracker {
  private connection: Promise<MessageBus> | undefined;
  private version: Promise<number | undefined> | undefined;
  private closed = false;

  async prepare(group: string, id: string): Promise<string> {
    const parts = group.split(':');
    const parent = parts[0] ?? '';
    if (parts.length !== 3 || parts[1] !== 'docker' || parts[2] !== id || !/^[0-9a-f]{64}$/.test(id)
      || !/^(?:[A-Za-z0-9_.@-]+\.slice|-)$/.test(parent) || this.closed) {return group;}
    const version = await this.managerVersion();
    if (version === undefined || version >= 259) {return group;}
    if (!await this.hasMemoryController()) {return group;}

    const slice = (parent === '-' ? '' : parent.slice(0, -6) + '-') + 'docker_oom' + id + '.slice';
    let started = false;
    try {
      const bus = await this.bus();
      const mounts = await readFile('/proc/self/mountinfo', 'utf8');
      if (/(?:^|[, ])memory_localevents(?:[, \n]|$)/m.test(mounts)) {return group;}
      // A previous run may have left the slice active after an interrupted daemon.
      await this.release(slice);
      await this.managerCall(bus, 'StartUnit', 'ss', [slice, 'replace']);
      started = true;
      for (let attempt = 0; attempt < 80; attempt++) {
        const path = await this.unitProperty(bus, slice, 'org.freedesktop.systemd1.Slice', 'ControlGroup').catch(() => undefined);
        if (typeof path === 'string' && path.startsWith('/') && !path.split('/').includes('..')) {
          const paths = resolveCgroupPaths('0::' + path, mounts);
          if (paths.unified) {
            const available = await access(join(paths.unified, 'memory.events')).then(() => true, () => false);
            if (available) {return slice + ':docker:' + id;}
          }
        }
        await delay(25);
      }
    } catch { /* The scope counter remains available when a slice cannot be prepared. */ }
    if (started) {await this.release(slice);}
    return group;
  }

  private async hasMemoryController(): Promise<boolean> {
    const controllers = await readFile('/sys/fs/cgroup/cgroup.controllers', 'utf8').catch(() => undefined);
    return controllers === undefined || controllers.trim().split(/\s+/).includes('memory');
  }

  async release(slice: string): Promise<void> {
    if (this.closed || !/^[A-Za-z0-9_.@-]+\.slice$/.test(slice) || !/docker_oom[0-9a-f]{64}\.slice$/.test(slice)) {return;}
    try {
      const bus = await this.bus();
      await this.managerCall(bus, 'StopUnit', 'ss', [slice, 'replace']);
      for (let attempt = 0; attempt < 80; attempt++) {
        const state = await this.unitProperty(bus, slice, 'org.freedesktop.systemd1.Unit', 'ActiveState').catch(() => undefined);
        if (state === undefined || state === 'inactive' || state === 'failed') {return;}
        await delay(25);
      }
    } catch { /* The unit may already have been collected. */ }
  }

  private managerVersion(): Promise<number | undefined> {
    if (this.version) {return this.version;}
    const version = this.bus().then(async (bus) => {
      const value: unknown = await bus.invoke({
        destination, path: managerPath, interface: propertiesInterface, member: 'Get',
        signature: 'ss', body: [managerInterface, 'Version'],
      }, { timeout: 1_000 });
      const match = typeof value === 'string' ? /^\D*(\d+)/.exec(value) : null;
      return match?.[1] ? Number(match[1]) : undefined;
    }).catch(() => undefined);
    this.version = version;
    void version.then((value) => {if (value === undefined && this.version === version) {this.version = undefined;}});
    return version;
  }

  private managerCall(bus: MessageBus, member: string, signature: string, body: string[]): Promise<unknown> {
    return Promise.resolve(bus.invoke(
      { destination, path: managerPath, interface: managerInterface, member, signature, body }, { timeout: 1_000 },
    ));
  }

  private async unitProperty(bus: MessageBus, unit: string, iface: string, name: string): Promise<unknown> {
    const path: unknown = await this.managerCall(bus, 'GetUnit', 's', [unit]);
    if (typeof path !== 'string' || !path.startsWith(managerPath + '/unit/')) {return undefined;}
    return bus.invoke({
      destination, path, interface: propertiesInterface, member: 'Get', signature: 'ss', body: [iface, name],
    }, { timeout: 1_000 });
  }

  async open(unit: string): Promise<SystemdOomScope | undefined> {
    if (this.closed || !/^[A-Za-z0-9_.@:-]+\.scope$/.test(unit)) {return undefined;}
    let bus: MessageBus | undefined;
    let referenced = false;
    const managerCall = (member: string) => bus!.invoke({
      destination, path: managerPath, interface: managerInterface, member, signature: 's', body: [unit],
    }, { timeout: 1_000 });
    const unref = (): void => {
      if (referenced && bus) {
        referenced = false;
        void managerCall('UnrefUnit').catch(() => undefined);
      }
    };
    try {
      bus = await this.bus();
      await managerCall('RefUnit');
      referenced = true;
      const path = await managerCall('GetUnit') as unknown;
      if (typeof path !== 'string' || !path.startsWith(managerPath + '/unit/')) {unref(); return undefined;}
      const property = (iface: string, name: string): Promise<unknown> => Promise.resolve(bus!.invoke({
        destination, path, interface: propertiesInterface, member: 'Get', signature: 'ss', body: [iface, name],
      }, { timeout: 1_000 }));
      const count = await property(destination + '.Scope', 'OOMKills');
      if (typeof count !== 'bigint' || count === unavailableCount) {unref(); return undefined;}
      return {
        async check(final = false): Promise<boolean> {
          try {
            for (let attempt = 0; attempt < (final ? 21 : 1); attempt++) {
              const kills = await property(destination + '.Scope', 'OOMKills');
              if (typeof kills === 'bigint' && kills > 0n && kills !== unavailableCount) {return true;}
              if (!final || await property(destination + '.Unit', 'ActiveState') !== 'active') {return false;}
              await delay(25);
            }
          } catch { /* The kernel counter remains available when the bus is unavailable. */ }
          return false;
        },
        close: unref,
      };
    } catch {
      unref();
      return undefined;
    }
  }

  close(): void {
    this.closed = true;
    const connection = this.connection;
    this.connection = undefined;
    if (connection) {void connection.then((bus) => bus.close()).catch(() => undefined);}
  }

  private bus(): Promise<MessageBus> {
    if (this.closed) {return Promise.reject(new Error('Systemd monitor is closed'));}
    if (this.connection) {return this.connection;}
    const connection = import('dbus-native').then(({ sessionBus, systemBus }) => {
      const uid = daemonHostUid();
      const busAddress = process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unix:path=/run/user/' + uid + '/bus';
      const stream = uid === process.getuid?.() ? undefined : connectAsHostUser(busAddress, uid);
      const bus = uid === 0 ? systemBus() : sessionBus({ busAddress, ...(stream ? { stream } : {}) });
      const discard = () => {if (this.connection === connection) {this.connection = undefined;}};
      bus.on('error', discard);
      bus.connection.on('error', discard);
      bus.connection.on('close', discard);
      return bus;
    });
    this.connection = connection;
    void connection.catch(() => {if (this.connection === connection) {this.connection = undefined;}});
    return connection;
  }
}

/**
 * Connects to a message bus from inside a user namespace. The bus compares the login name with the host UID of
 * the connection, but the client library sends the UID that the namespace shows.
 */
function connectAsHostUser(busAddress: string, uid: number): Socket | undefined {
  const path = /(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/.exec(busAddress)?.[1];
  if (!path) {return undefined;}
  const socket = createConnection(decodeURIComponent(path));
  const write = socket.write.bind(socket) as (data: unknown, ...rest: unknown[]) => boolean;
  const visible = 'AUTH EXTERNAL ' + Buffer.from(String(process.getuid?.() ?? 0)).toString('hex') + '\r\n';
  socket.write = ((data: unknown, ...rest: unknown[]) =>
    write(data === visible ? 'AUTH EXTERNAL ' + Buffer.from(String(uid)).toString('hex') + '\r\n' : data, ...rest)) as Socket['write'];
  return socket;
}
