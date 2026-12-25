import { createReadStream, type ReadStream } from 'node:fs';
import { createGunzip, type Gunzip } from 'node:zlib';

// Node's defaults (64 KiB reads, 16 KiB of output) cost a thread pool round trip per chunk, which is several
// times slower for layers of many megabytes.
const READ_BYTES = 1024 * 1024;
const OUTPUT_BYTES = 256 * 1024;

export function readLayer(path: string): ReadStream {
  return createReadStream(path, { highWaterMark: READ_BYTES });
}

export function gunzipLayer(): Gunzip {
  return createGunzip({ chunkSize: OUTPUT_BYTES });
}
