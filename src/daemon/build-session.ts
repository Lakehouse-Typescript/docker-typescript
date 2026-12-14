import { connect as connectHttp2, constants as http2Constants, type ClientHttp2Session } from 'node:http2';
import type { IncomingMessage } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { chmod, chown } from 'node:fs/promises';
import { ImageEngineError } from '../images/errors.js';

const SECRET_METHOD = '/moby.buildkit.secrets.v1.Secrets/GetSecret';
const SSH_CHECK_METHOD = '/moby.sshforward.v1.SSH/CheckAgent';
const SSH_FORWARD_METHOD = '/moby.sshforward.v1.SSH/ForwardAgent';
const MAX_GRPC_MESSAGE_BYTES = 4 * 1024 * 1024;
const SECRET_TIMEOUT_MS = 30_000;

type BuildSession = {
  id: string;
  methods: ReadonlySet<string>;
  connection: ClientHttp2Session;
  closed: boolean;
};

export class BuildSessionManager {
  private readonly sessions = new Map<string, BuildSession>();
  private readonly reservedIds = new Set<string>();
  private closed = false;

  async acceptUpgrade(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    if (this.closed) {throw new ImageEngineError(503, 'Build session service is closing');}
    if (request.method !== 'POST') {throw new ImageEngineError(400, 'Build session requires POST');}
    const upgrade = firstHeader(request, 'upgrade')?.toLowerCase();
    if (upgrade !== 'h2c') {throw new ImageEngineError(400, 'Build session requires Upgrade: h2c');}
    const connection = headerValues(request, 'connection').join(',').toLowerCase().split(',').map((value) => value.trim());
    if (!connection.includes('upgrade')) {throw new ImageEngineError(400, 'Build session requires Connection: Upgrade');}

    const id = firstHeader(request, 'x-docker-expose-session-uuid')?.trim();
    if (!id || id.length > 512 || /[\r\n\0]/.test(id)) {
      throw new ImageEngineError(400, 'Build session requires a valid session UUID');
    }
    if (this.sessions.has(id) || this.reservedIds.has(id)) {
      throw new ImageEngineError(409, 'Build session is already connected');
    }
    if (socket.destroyed) {throw new ImageEngineError(400, 'Build session connection is closed');}

    this.reservedIds.add(id);
    try {
      socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n');
      if (head.length > 0) {socket.unshift(head);}
      const session: BuildSession = {
        id,
        methods: new Set(headerValues(request, 'x-docker-expose-session-grpc-method').map((value) => value.toLowerCase())),
        connection: connectHttp2('http://buildkit-session', {
          createConnection: () => socket,
          settings: { enablePush: false },
        }),
        closed: false,
      };
      this.sessions.set(id, session);
      session.connection.on('error', () => session.connection.destroy());
      session.connection.once('close', () => this.removeSession(session));
      socket.once('close', () => this.removeSession(session));
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      this.reservedIds.delete(id);
    }
  }

  secretProvider(sessionId: string): Readonly<{
    getSecret: (id: string) => Promise<Buffer | undefined>;
    listenSshAgent: (
      id: string,
      socketPath: string,
      options: Readonly<{ uid: number; gid: number; mode: number }>,
    ) => Promise<(() => Promise<void>) | undefined>;
  }> {
    return {
      getSecret: (id) => this.getSecret(sessionId, id),
      listenSshAgent: (id, socketPath, options) => this.listenSshAgent(sessionId, id, socketPath, options),
    };
  }

  async getSecret(sessionId: string, secretId: string): Promise<Buffer | undefined> {
    const session = this.sessions.get(normalizeSessionId(sessionId));
    if (!session || session.closed || session.connection.destroyed
      || !session.methods.has(SECRET_METHOD.toLowerCase())) {
      return undefined;
    }

    const result = await requestGrpcUnary(session.connection, SECRET_METHOD, encodeStringField(1, secretId));
    if (result.status === 5 || result.status === 12) {return undefined;}
    if (result.status !== 0) {throw new Error('Build session secret request failed with gRPC status ' + result.status);}
    return decodeBytesField(decodeGrpcFrame(result.frame), 1);
  }

  async listenSshAgent(
    sessionId: string,
    id: string,
    socketPath: string,
    options: Readonly<{ uid: number; gid: number; mode: number }>,
  ): Promise<(() => Promise<void>) | undefined> {
    const session = this.sessions.get(normalizeSessionId(sessionId));
    if (!session || session.closed || session.connection.destroyed
      || !session.methods.has(SSH_CHECK_METHOD.toLowerCase())
      || !session.methods.has(SSH_FORWARD_METHOD.toLowerCase())) {
      return undefined;
    }
    const check = await requestGrpcUnary(session.connection, SSH_CHECK_METHOD, encodeStringField(1, id));
    if (check.status === 5 || check.status === 12) {return undefined;}
    if (check.status !== 0) {throw new Error('Build session SSH agent check failed with gRPC status ' + check.status);}

    const connections = new Set<Socket>();
    const listener: Server = createServer((connection) => {
      connections.add(connection);
      connection.once('close', () => connections.delete(connection));
      forwardSshAgent(session.connection, id, connection);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {listener.off('listening', onListening); reject(error);};
        const onListening = (): void => {listener.off('error', onError); resolve();};
        listener.once('error', onError);
        listener.once('listening', onListening);
        listener.listen(socketPath);
      });
      await chmod(socketPath, options.mode);
      const daemonUid = process.getuid?.() ?? 0;
      const daemonGid = process.getgid?.() ?? daemonUid;
      if (daemonUid === 0) {await chown(socketPath, options.uid, options.gid);}
      else if (options.uid !== 0 || options.gid !== 0) {
        throw new ImageEngineError(501, 'RUN SSH mount ownership requires a rootful daemon');
      }
    } catch (error) {
      for (const connection of connections) {connection.destroy();}
      await closeListener(listener);
      throw error;
    }

    return async () => {
      for (const connection of connections) {connection.destroy();}
      await closeListener(listener);
    };
  }

  closeAll(): void {
    this.closed = true;
    for (const session of this.sessions.values()) {
      session.closed = true;
      session.connection.destroy();
    }
    this.sessions.clear();
    this.reservedIds.clear();
  }

  private removeSession(session: BuildSession): void {
    session.closed = true;
    if (this.sessions.get(session.id) === session) {this.sessions.delete(session.id);}
  }
}

async function requestGrpcUnary(
  connection: ClientHttp2Session,
  method: string,
  requestMessage: Buffer,
): Promise<Readonly<{ status: number; frame: Buffer }>> {
  const frame = encodeGrpcFrame(requestMessage);
  return new Promise((resolve, reject) => {
    const stream = connection.request({
      ':method': 'POST',
      ':path': method,
      'content-type': 'application/grpc',
      te: 'trailers',
      'grpc-encoding': 'identity',
      'grpc-accept-encoding': 'identity',
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let httpStatus: number | undefined;
    let grpcStatus: number | undefined;
    let settled = false;
    const timer = setTimeout(() => {
      stream.close(http2Constants.NGHTTP2_CANCEL);
      finish(new Error('Build session gRPC request timed out'));
    }, SECRET_TIMEOUT_MS);
    const finish = (error?: Error, value?: Readonly<{ status: number; frame: Buffer }>): void => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timer);
      if (error) {reject(error);}
      else {resolve(value!);}
    };
    stream.once('response', (headers) => {
      const status = headers[':status'];
      httpStatus = typeof status === 'number' ? status : Number(status);
      const directStatus = headers['grpc-status'];
      if (directStatus !== undefined) {grpcStatus = Number(directStatus);}
    });
    stream.once('trailers', (headers) => {
      const status = headers['grpc-status'];
      if (status !== undefined) {grpcStatus = Number(status);}
    });
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > MAX_GRPC_MESSAGE_BYTES + 5) {
        stream.close(http2Constants.NGHTTP2_CANCEL);
        finish(new Error('Build session gRPC response exceeds the 4 MiB limit'));
        return;
      }
      chunks.push(bytes);
    });
    stream.once('error', (error: Error) => finish(new Error('Build session gRPC request failed: ' + error.message)));
    stream.once('end', () => {
      if (httpStatus !== 200) {
        finish(new Error('Build session returned HTTP status ' + String(httpStatus ?? 'unknown')));
        return;
      }
      if (grpcStatus === undefined || !Number.isInteger(grpcStatus)) {
        finish(new Error('Build session response is missing a valid gRPC status'));
        return;
      }
      const responseBytes = Buffer.concat(chunks, length);
      try {finish(undefined, { status: grpcStatus, frame: responseBytes });}
      catch (error) {finish(error instanceof Error ? error : new Error(String(error)));}
    });
    stream.end(frame);
  });
}

function encodeStringField(field: number, value: string): Buffer {
  const data = Buffer.from(value, 'utf8');
  const tag = encodeVarint((field << 3) | 2);
  const size = encodeVarint(data.length);
  return Buffer.concat([tag, size, data]);
}

function encodeGrpcFrame(message: Buffer): Buffer {
  if (message.length > MAX_GRPC_MESSAGE_BYTES) {throw new ImageEngineError(400, 'Build session gRPC message exceeds the 4 MiB limit');}
  const frame = Buffer.allocUnsafe(message.length + 5);
  frame[0] = 0;
  frame.writeUInt32BE(message.length, 1);
  message.copy(frame, 5);
  return frame;
}

function decodeGrpcFrame(frame: Buffer): Buffer {
  if (frame.length < 5 || frame[0] !== 0) {throw new Error('Build session returned an invalid gRPC frame');}
  const messageLength = frame.readUInt32BE(1);
  if (messageLength > MAX_GRPC_MESSAGE_BYTES || frame.length !== messageLength + 5) {
    throw new Error('Build session returned an invalid gRPC message length');
  }
  return Buffer.from(frame.subarray(5));
}

function decodeBytesField(message: Buffer, wantedField: number): Buffer {
  let offset = 0;
  let data = Buffer.alloc(0);
  while (offset < message.length) {
    const [tag, nextOffset] = readVarint(message, offset);
    offset = nextOffset;
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (field === wantedField && wireType === 2) {
      const [size, afterSize] = readVarint(message, offset);
      offset = afterSize;
      if (size > message.length - offset) {throw new Error('Build session returned a truncated secret value');}
      data = Buffer.from(message.subarray(offset, offset + size));
      offset += size;
    } else if (wireType === 0) {
      [, offset] = readVarint(message, offset);
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const [size, afterSize] = readVarint(message, offset);
      offset = afterSize + size;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error('Build session returned an unsupported protobuf field');
    }
    if (offset > message.length) {throw new Error('Build session returned a truncated protobuf message');}
  }
  return data;
}

function encodeBytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(value.length), value]);
}

function forwardSshAgent(connection: ClientHttp2Session, id: string, socket: Socket): void {
  const stream = connection.request({
    ':method': 'POST',
    ':path': SSH_FORWARD_METHOD,
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-encoding': 'identity',
    'grpc-accept-encoding': 'identity',
    'buildkit.ssh.id': id,
  });
  let grpcStatus: number | undefined;
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let outputPaused = false;
  let streamEnded = false;
  let socketEnded = false;

  const closeWithError = (): void => {
    if (!socket.destroyed) {socket.destroy();}
    if (!stream.destroyed) {stream.close(http2Constants.NGHTTP2_CANCEL);}
  };
  const drainMessages = (): void => {
    if (outputPaused || socket.destroyed) {return;}
    while (pending.length >= 5) {
      const messageLength = pending.readUInt32BE(1);
      if (pending[0] !== 0 || messageLength > MAX_GRPC_MESSAGE_BYTES) {closeWithError(); return;}
      if (pending.length < messageLength + 5) {return;}
      let bytes: Buffer;
      try {bytes = decodeBytesField(decodeGrpcFrame(pending.subarray(0, messageLength + 5)), 1);}
      catch {closeWithError(); return;}
      pending = pending.subarray(messageLength + 5);
      if (bytes.length > 0 && !socket.write(bytes)) {
        outputPaused = true;
        stream.pause();
        socket.once('drain', () => {
          outputPaused = false;
          stream.resume();
          drainMessages();
        });
        return;
      }
    }
  };

  stream.once('response', (headers) => {
    if (headers[':status'] !== 200) {closeWithError();}
    const status = headers['grpc-status'];
    if (status !== undefined) {grpcStatus = Number(status);}
  });
  stream.once('trailers', (headers) => {
    const status = headers['grpc-status'];
    if (status !== undefined) {grpcStatus = Number(status);}
  });
  stream.on('data', (chunk: Buffer | string) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    pending = pending.length > 0 ? Buffer.concat([pending, bytes]) : bytes;
    drainMessages();
  });
  stream.once('end', () => {
    streamEnded = true;
    if (pending.length > 0 || grpcStatus !== 0) {closeWithError(); return;}
    socketEnded = true;
    socket.end();
  });
  stream.once('error', closeWithError);
  socket.on('data', (chunk: Buffer) => {
    const message = encodeBytesField(1, chunk);
    if (!stream.write(encodeGrpcFrame(message))) {
      socket.pause();
      stream.once('drain', () => socket.resume());
    }
  });
  socket.once('end', () => {
    socketEnded = true;
    stream.end();
  });
  socket.once('error', closeWithError);
  socket.once('close', () => {
    if (!socketEnded && !streamEnded && !stream.destroyed) {stream.close(http2Constants.NGHTTP2_CANCEL);}
  });
}

function closeListener(listener: Server): Promise<void> {
  if (!listener.listening) {return Promise.resolve();}
  return new Promise((resolve) => listener.close(() => resolve()));
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0x7f) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function readVarint(value: Buffer, start: number): readonly [number, number] {
  let result = 0;
  let multiplier = 1;
  for (let offset = start; offset < value.length && offset < start + 10; offset += 1) {
    const byte = value[offset]!;
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(result)) {throw new Error('Build session protobuf value exceeds the safe integer range');}
      return [result, offset + 1];
    }
    multiplier *= 128;
  }
  throw new Error('Build session returned an invalid protobuf varint');
}

function firstHeader(request: IncomingMessage, name: string): string | undefined {
  return headerValues(request, name)[0];
}

function headerValues(request: IncomingMessage, name: string): string[] {
  const lowerName = name.toLowerCase();
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === lowerName) {
      values.push(request.rawHeaders[index + 1] ?? '');
    }
  }
  return values;
}

function normalizeSessionId(value: string): string {
  const separator = value.indexOf(':');
  return separator >= 0 && separator < value.length - 1 ? value.slice(separator + 1) : value;
}
