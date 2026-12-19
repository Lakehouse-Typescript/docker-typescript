import { randomUUID } from 'node:crypto';
import { constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import type { MethodDefinition } from '@grpc/grpc-js';
import { ImageEngineError } from '../images/errors.js';
import { contentCodecs, grpcFrame, grpcMessages } from './buildkit-codec.js';

const SERVICE = '/containerd.services.content.v1.Content/';
const codec = (name: string): MethodDefinition<unknown, unknown> => contentCodecs[name] as MethodDefinition<unknown, unknown>;

export class SessionContentStore {
  constructor(private readonly connection: ClientHttp2Session, private readonly methods: ReadonlySet<string>,
    private readonly storeId: string, private readonly signal: AbortSignal) {}

  private open(name: string): { stream: ClientHttp2Stream; status: () => number; close: () => void } {
    this.signal.throwIfAborted();
    if (!this.methods.has((SERVICE + name).toLowerCase())) {throw new ImageEngineError(400, 'Build session does not provide content ' + name);}
    const stream = this.connection.request({ ':method': 'POST', ':path': SERVICE + name, 'content-type': 'application/grpc',
      te: 'trailers', 'buildkit-attachable-store-id': this.storeId });
    let status = -1;
    stream.on('response', (headers) => {if (headers['grpc-status'] !== undefined) {status = Number(headers['grpc-status']);}});
    stream.on('trailers', (headers) => {if (headers['grpc-status'] !== undefined) {status = Number(headers['grpc-status']);}});
    const abort = (): void => {stream.close(constants.NGHTTP2_CANCEL);};
    this.signal.addEventListener('abort', abort, { once: true });
    return { stream, status: () => {this.signal.throwIfAborted(); return status;},
      close: () => {this.signal.removeEventListener('abort', abort); stream.close();} };
  }

  async info(digest: string): Promise<{ digest: string; size: number } | undefined> {
    const call = this.open('Info');
    call.stream.end(grpcFrame(codec('Info').requestSerialize({ digest })));
    try {
      let response: { info?: { digest?: string; size?: number } } | undefined;
      for await (const message of grpcMessages(call.stream)) {response = codec('Info').responseDeserialize(message) as typeof response;}
      const status = call.status();
      if (status === 5) {return undefined;}
      if (status !== 0 || response?.info?.digest !== digest || !Number.isSafeInteger(response.info.size ?? 0) || (response.info.size ?? 0) < 0) {
        throw new ImageEngineError(502, 'Build content info failed with gRPC status ' + status);
      }
      return { digest, size: response.info.size ?? 0 };
    } finally {call.close();}
  }

  async *read(digest: string): AsyncGenerator<Buffer> {
    const call = this.open('Read');
    call.stream.end(grpcFrame(codec('Read').requestSerialize({ digest })));
    let offset = 0;
    try {
      for await (const message of grpcMessages(call.stream)) {
        const packet = codec('Read').responseDeserialize(message) as { offset?: number; data?: Buffer };
        if ((packet.offset ?? 0) !== offset) {throw new ImageEngineError(502, 'Build content read has an invalid offset');}
        const data = packet.data ?? Buffer.alloc(0);
        offset += data.length;
        yield data;
      }
      const status = call.status();
      if (status !== 0) {throw new ImageEngineError(status === 5 ? 404 : 502, 'Build content read failed with gRPC status ' + status);}
    } finally {call.close();}
  }

  async write(digest: string, size: number, chunks: AsyncIterable<Buffer | string>): Promise<boolean> {
    const existing = await this.info(digest);
    if (existing) {
      if (existing.size !== size) {throw new ImageEngineError(502, 'Build content size mismatch');}
      return true;
    }
    const call = this.open('Write');
    const ref = 'cache-' + randomUUID();
    let final: { action?: number; digest?: string; offset?: number } | undefined;
    const receive = (async () => {
      for await (const message of grpcMessages(call.stream)) {final = codec('Write').responseDeserialize(message) as typeof final;}
      return call.status();
    })();
    void receive.catch(() => undefined);
    const send = (value: object): Promise<void> => new Promise((resolve, reject) => {
      call.stream.write(grpcFrame(codec('Write').requestSerialize(value)), (error?: Error | null) => error ? reject(error) : resolve());
    });
    try {
      let offset = 0;
      for await (const chunk of chunks) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let start = 0; start < data.length; start += 512 * 1024) {
          const part = data.subarray(start, start + 512 * 1024);
          await send({ action: 1, ref, total: size, expected: digest, offset, data: part });
          offset += part.length;
        }
      }
      if (offset !== size) {throw new ImageEngineError(502, 'Build content write size mismatch');}
      await send({ action: 2, ref, total: size, expected: digest, offset });
      call.stream.end();
      const status = await receive;
      if (status === 6) {return true;}
      if (status !== 0 || final?.action !== 2 || final.digest !== digest || (final.offset ?? 0) !== size) {
        throw new ImageEngineError(502, 'Build content write failed with gRPC status ' + status);
      }
      return false;
    } catch (error) {
      call.stream.destroy();
      await receive.catch(() => undefined);
      if (!this.signal.aborted && (await this.info(digest).catch(() => undefined))?.size === size) {return true;}
      throw error;
    } finally {call.close();}
  }
}
