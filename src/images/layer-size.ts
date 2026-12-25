import { open } from 'node:fs/promises';
import type { OciDescriptor } from './types.js';

/**
 * Tells how large the content of a layer is without compression, from the end of the file. This is only for layers
 * that an earlier version stored: later ones are measured while their content is checked. Returns the size of the
 * file when it does not tell.
 */
export async function estimateLayerSize(path: string, layer: OciDescriptor): Promise<number> {
  if (!layer.mediaType.toLowerCase().includes('gzip')) {return layer.size;}
  const file = await open(path).catch(() => undefined);
  if (!file) {return layer.size;}
  try {
    const { size } = await file.stat();
    const trailer = Buffer.alloc(4);
    const { bytesRead } = await file.read(trailer, 0, 4, Math.max(size - 4, 0));
    // A gzip file ends with the size of its last part. Content that seems to shrink has several parts or 4 GiB.
    const content = bytesRead === 4 ? trailer.readUInt32LE() : 0;
    return content >= layer.size * 0.9 ? content : layer.size;
  } catch {return layer.size;}
  finally {await file.close();}
}
