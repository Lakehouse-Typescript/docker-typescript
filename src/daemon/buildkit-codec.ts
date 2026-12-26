import { fileURLToPath } from 'node:url';
import { loadSync } from '@grpc/proto-loader';
import type { MethodDefinition, ServiceDefinition } from '@grpc/grpc-js';

const definitions = loadSync(fileURLToPath(new URL('./buildkit.proto', import.meta.url)), {
  defaults: false,
  longs: Number,
  oneofs: true,
}) as unknown as Record<string, ServiceDefinition>;
const gatewayDefinitions = loadSync(fileURLToPath(new URL('./buildkit-gateway.proto', import.meta.url)), {
  defaults: false, longs: Number, oneofs: true,
}) as unknown as Record<string, ServiceDefinition>;
const llbDefinitions = loadSync(fileURLToPath(new URL('./buildkit-llb.proto', import.meta.url)), {
  defaults: false, longs: Number, oneofs: true,
}) as unknown as Record<string, ServiceDefinition>;

export const llbOpCodec = llbDefinitions['buildkit.llb.LlbCodec']!.OpMessage as MethodDefinition<unknown, unknown>;
export const llbDefinitionCodec = llbDefinitions['buildkit.llb.LlbCodec']!.DefinitionMessage as MethodDefinition<unknown, unknown>;

export function gatewayMethod(name: string): MethodDefinition<unknown, unknown> | undefined {
  return gatewayDefinitions['moby.buildkit.v1.frontend.LLBBridge']?.[name] as MethodDefinition<unknown, unknown> | undefined;
}

export const policyCodec = gatewayDefinitions['moby.buildkit.v1.frontend.PolicyCodec']!.CheckPolicy as MethodDefinition<unknown, unknown>;
export const statusCodec = gatewayDefinitions['moby.buildkit.v1.frontend.StatusCodec']!.Encode as MethodDefinition<unknown, unknown>;
export const contentCodecs = gatewayDefinitions['moby.buildkit.v1.frontend.ContentCodec']!;

export function controlMethod(name: string): MethodDefinition<unknown, unknown> | undefined {
  return definitions['moby.buildkit.v1.Control']?.[name] as MethodDefinition<unknown, unknown> | undefined;
}

export const filePacketCodec = definitions['moby.buildkit.v1.FileCodec']!.Packet as MethodDefinition<unknown, unknown>;
export const credentialsCodec = definitions['moby.buildkit.v1.Auth']!.Credentials as MethodDefinition<unknown, unknown>;
export const bytesCodec = definitions['moby.buildkit.v1.BytesCodec']!.Packet as MethodDefinition<unknown, unknown>;

export function grpcFrame(message: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(message.length + 5);
  frame[0] = 0;
  frame.writeUInt32BE(message.length, 1);
  message.copy(frame, 5);
  return frame;
}

export async function* grpcMessages(source: AsyncIterable<Buffer | string>): AsyncGenerator<Buffer> {
  const header = Buffer.allocUnsafe(5);
  let headerBytes = 0;
  let length = 0;
  let payload = Buffer.alloc(0);
  let received = 0;
  for await (const chunk of source) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      if (headerBytes < header.length) {
        const copied = bytes.copy(header, headerBytes, offset);
        offset += copied;
        headerBytes += copied;
        if (headerBytes < header.length) {break;}
        length = header.readUInt32BE(1);
        if (header[0] !== 0 || length > 4 * 1024 * 1024) {throw new Error('Invalid BuildKit gRPC frame');}
      }

      // Grow with received data, without reserving a whole message on the strength of its header.
      const count = Math.min(length - received, bytes.length - offset);
      if (received + count > payload.length) {
        const capacity = Math.min(length, Math.max(received + count, payload.length * 2));
        const grown = Buffer.allocUnsafe(capacity);
        payload.copy(grown, 0, 0, received);
        payload = grown;
      }
      bytes.copy(payload, received, offset, offset + count);
      offset += count;
      received += count;
      if (received === length) {
        yield payload;
        headerBytes = received = 0;
        payload = Buffer.alloc(0);
      }
    }
  }
  if (headerBytes) {throw new Error('Incomplete BuildKit gRPC frame');}
}
