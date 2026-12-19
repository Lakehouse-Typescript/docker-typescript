import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { connect, isIP, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';
import { parseSyslogConfig, type SyslogAddress, type SyslogConfig } from './syslog-config.js';
import { type ContainerLogStream } from './log-writer.js';
import { openUnixgram } from './unix-datagram.js';

type Transport = { send: (message: Buffer) => Promise<void>; close: () => void };

export class SyslogTransport {
  private constructor(
    private readonly config: SyslogConfig, private readonly transport: Transport,
    private readonly tag: string, private readonly host: string,
  ) {}

  static async open(options: Readonly<Record<string, string>>, tag: string): Promise<SyslogTransport> {
    const config = parseSyslogConfig(options);
    const address = config.address ?? await defaultAddress();
    const transport = await openTransport(address, options);
    return new SyslogTransport(config, transport, tag, hostname());
  }

  async send(stream: ContainerLogStream, data: Buffer, time: number): Promise<void> {
    const line = data.at(-1) === 0x0a ? data.subarray(0, -1) : data;
    if (!line.length) {return;}
    const priority = this.config.facility * 8 + (stream === 1 ? 6 : 3);
    const date = new Date(time);
    const stamp = syslogStamp(date);
    const pid = process.pid;
    let header: string;
    switch (this.config.format) {
      case 'rfc3164':
        header = `<${priority}>${stamp} ${this.host} ${this.tag}[${pid}]: `;
        break;
      case 'rfc5424':
      case 'rfc5424micro': {
        const iso = date.toISOString();
        const timestamp = this.config.format === 'rfc5424micro'
          ? iso.replace(/\.(\d{3})Z$/, (_, millis: string) => '.' + millis + '000Z') : iso.replace(/\.\d{3}Z$/, 'Z');
        header = `<${priority}>1 ${timestamp} ${this.host} ${this.tag} ${pid} ${this.tag} - `;
        break;
      }
      default:
        header = `<${priority}>${stamp} ${this.tag}[${pid}]: `;
    }
    let message = Buffer.concat([Buffer.from(header), line]);
    const address = this.config.address;
    if (address?.protocol === 'tcp+tls' && (this.config.format === 'rfc5424' || this.config.format === 'rfc5424micro')) {
      message = Buffer.concat([Buffer.from(message.length + ' '), message]);
    } else if (address?.protocol === 'tcp' || address?.protocol === 'tcp+tls' || address?.protocol === 'unix') {
      message = Buffer.concat([message, Buffer.from('\n')]);
    }
    await this.transport.send(message);
  }

  close(): void {this.transport.close();}
}

function syslogStamp(date: Date): string {
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()];
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${month} ${String(date.getDate()).padStart(2, ' ')} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function defaultAddress(): Promise<SyslogAddress> {
  for (const path of ['/dev/log', '/var/run/syslog', '/var/run/log']) {
    if (await stat(path).then((info) => info.isSocket(), () => false)) {return { protocol: 'unixgram', host: path };}
  }
  throw new Error('No local syslog socket is available');
}

async function openTransport(address: SyslogAddress, options: Readonly<Record<string, string>>): Promise<Transport> {
  if (address.protocol === 'unixgram') {return openUnixgram(address.host);}
  if (address.protocol === 'udp') {
    const resolved = await lookup(address.host);
    const socket = createSocket(resolved.family === 6 ? 'udp6' : 'udp4');
    try {
      const connected = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
      socket.connect(address.port!, resolved.address);
      await connected;
    } catch (error) {socket.close(); throw error;}
    socket.on('error', () => undefined);
    return {
      send: (message) => new Promise<void>((resolve, reject) => socket.send(message, (error) => error ? reject(error) : resolve())),
      close: () => socket.close(),
    };
  }
  let socket = await connectStream(address, options);
  let closed = false;
  return {
    send: async (message) => {
      if (closed) {throw new Error('Syslog connection closed');}
      try {await writeStream(socket, message);}
      catch {
        socket.destroy();
        if (closed) {throw new Error('Syslog connection closed');}
        socket = await connectStream(address, options);
        await writeStream(socket, message);
      }
    },
    close: () => {closed = true; socket.end();},
  };
}

async function connectStream(address: SyslogAddress, options: Readonly<Record<string, string>>): Promise<Socket> {
  let socket: Socket;
  if (address.protocol === 'tcp+tls') {
    const tlsOptions: ConnectionOptions = { host: address.host, port: address.port!,
      ...(isIP(address.host) ? {} : { servername: address.host }),
      rejectUnauthorized: !('syslog-tls-skip-verify' in options) };
    const [ca, cert, key] = await Promise.all(['syslog-tls-ca-cert', 'syslog-tls-cert', 'syslog-tls-key']
      .map((name) => options[name] ? readFile(options[name]!) : undefined));
    if (ca) {tlsOptions.ca = ca;}
    if (cert) {tlsOptions.cert = cert;}
    if (key) {tlsOptions.key = key;}
    socket = connectTls(tlsOptions);
  } else {
    socket = address.protocol === 'unix' ? connect(address.host) : connect(address.port!, address.host);
  }
  try {await once(socket, address.protocol === 'tcp+tls' ? 'secureConnect' : 'connect', { signal: AbortSignal.timeout(5000) });}
  catch (error) {socket.destroy(); throw error;}
  socket.on('error', () => undefined);
  return socket;
}

function writeStream(socket: Socket, message: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed || !socket.writable || socket.writableEnded) {reject(new Error('Syslog connection closed')); return;}
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error('Syslog write timed out'));
    }, 5000);
    socket.write(message, (error) => {
      clearTimeout(timeout);
      if (error) {reject(error);} else {resolve();}
    });
  });
}
