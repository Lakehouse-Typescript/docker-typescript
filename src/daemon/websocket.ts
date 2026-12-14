import { createHash } from 'node:crypto';
import { type IncomingMessage } from 'node:http';
import { type Socket } from 'node:net';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { ImageEngineError } from '../images/errors.js';

export type WebSocketStream = Readonly<{
  input: PassThrough;
  write: (bytes: Buffer) => Promise<void>;
  close: () => void;
}>;

const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maximumFrameLength = 8 * 1024 * 1024;

export function acceptWebSocket(request: IncomingMessage, socket: Socket, head: Buffer): WebSocketStream {
  if ((request.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    throw new ImageEngineError(400, 'WebSocket upgrade is required');
  }
  if (!headerTokens(request.headers.connection).includes('upgrade')) {
    throw new ImageEngineError(400, 'Connection header must include Upgrade');
  }
  if (request.headers['sec-websocket-version'] !== '13') {
    throw new ImageEngineError(400, 'WebSocket version 13 is required');
  }
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !isWebSocketKey(key)) {
    throw new ImageEngineError(400, 'Sec-WebSocket-Key is invalid');
  }

  const accept = createHash('sha1').update(key + websocketGuid).digest('base64');
  const protocols = headerTokens(request.headers['sec-websocket-protocol']);
  const protocol = protocols.includes('binary') ? 'Sec-WebSocket-Protocol: binary\r\n' : '';
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
    + accept + '\r\n' + protocol + '\r\n');

  const input = new PassThrough();
  let buffered = Buffer.alloc(0);
  let fragmentOpen = false;
  let finished = false;

  const close = (): void => {
    if (finished) {return;}
    finished = true;
    void writeFrame(socket, 8, Buffer.from([0x03, 0xe8])).catch(() => undefined);
    input.end();
    socket.end();
  };

  const protocolError = (): void => {
    if (finished) {return;}
    finished = true;
    void writeFrame(socket, 8, Buffer.from([0x03, 0xea])).catch(() => undefined);
    input.end();
    socket.end();
  };

  const consume = (chunk: Buffer): void => {
    if (finished) {return;}
    buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
    while (buffered.length >= 2 && !finished) {
      const first = buffered[0]!;
      const second = buffered[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLength = second & 0x7f;
      let headerLength = 2;
      if ((first & 0x70) !== 0 || !masked) {protocolError(); return;}
      if (payloadLength === 126) {
        if (buffered.length < 4) {return;}
        payloadLength = buffered.readUInt16BE(2);
        headerLength = 4;
      } else if (payloadLength === 127) {
        if (buffered.length < 10) {return;}
        const largeLength = buffered.readBigUInt64BE(2);
        if (largeLength > BigInt(maximumFrameLength)) {protocolError(); return;}
        payloadLength = Number(largeLength);
        headerLength = 10;
      }
      if (payloadLength > maximumFrameLength) {protocolError(); return;}
      const controlFrame = opcode >= 8;
      if ((controlFrame && (!fin || payloadLength > 125))
        || ![0, 1, 2, 8, 9, 10].includes(opcode)) {protocolError(); return;}
      const frameLength = headerLength + 4 + payloadLength;
      if (buffered.length < frameLength) {return;}
      const mask = buffered.subarray(headerLength, headerLength + 4);
      const payload = Buffer.from(buffered.subarray(headerLength + 4, frameLength));
      for (let index = 0; index < payload.length; index++) {payload[index] = payload[index]! ^ mask[index % 4]!;}
      buffered = buffered.subarray(frameLength);

      if (opcode === 8) {
        finished = true;
        void writeFrame(socket, 8, payload.subarray(0, 125)).catch(() => undefined);
        input.end();
        socket.end();
        return;
      }
      if (opcode === 9) {void writeFrame(socket, 10, payload).catch(() => undefined); continue;}
      if (opcode === 10) {continue;}
      if (opcode === 1 || opcode === 2) {
        if (fragmentOpen) {protocolError(); return;}
        fragmentOpen = !fin;
      } else if (opcode === 0) {
        if (!fragmentOpen) {protocolError(); return;}
        if (fin) {fragmentOpen = false;}
      }
      if (payload.length > 0 && !input.write(payload)) {
        socket.pause();
        input.once('drain', () => socket.resume());
      }
    }
  };

  socket.on('data', consume);
  socket.once('close', () => {finished = true; input.end();});
  socket.once('error', () => {finished = true; input.destroy();});
  if (head.length > 0) {consume(head);}
  socket.resume();

  return {
    input,
    write: async (bytes) => {
      if (finished || socket.destroyed) {return;}
      const frame = encodeFrame(2, bytes);
      if (!socket.write(frame)) {await once(socket, 'drain');}
    },
    close,
  };
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

async function writeFrame(socket: Socket, opcode: number, payload: Buffer): Promise<void> {
  if (socket.destroyed) {return;}
  if (!socket.write(encodeFrame(opcode, payload))) {await once(socket, 'drain');}
}

function isWebSocketKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(value)) {return false;}
  return Buffer.from(value, 'base64').length === 16;
}

function headerTokens(value: string | string[] | undefined): string[] {
  return (Array.isArray(value) ? value.join(',') : value ?? '').split(',').map((token) => token.trim().toLowerCase()).filter(Boolean);
}
