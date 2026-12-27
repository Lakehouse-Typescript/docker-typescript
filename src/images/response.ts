import { ImageEngineError } from './errors.js';

/** Bound the bytes read from the registry even for a chunked response. */
export async function readResponseLimited(
  response: Response,
  maxBytes: number,
  message = 'Registry response exceeded the configured size limit',
  status = 502,
): Promise<Buffer> {
  if (!response.body) {return Buffer.alloc(0);}
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {return Buffer.concat(chunks, size);}
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new ImageEngineError(status, message);
      }
      if (value.byteLength) {chunks.push(value);}
    }
  } finally {
    reader.releaseLock();
  }
}
