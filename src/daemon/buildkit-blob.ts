import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, chown, mkdir, utimes } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ImageEngineError } from '../images/errors.js';
import { getRegistryOrigin, normalizeDigest, parseImageReference } from '../images/reference.js';
import { RegistryClient } from '../images/registry-client.js';
import type { BuildSessionManager } from './build-session.js';

type BlobContext = { sessions: BuildSessionManager; session: string; signal: AbortSignal;
  config: { insecureRegistries: readonly string[] } };

export async function fetchBuildkitBlob(context: BlobContext, identifier: string, destination: string,
  options?: { session?: string; store?: string }): Promise<void> {
  const match = /^(oci-layout|docker-image)\+blob:\/\/(.+)@([^@]+)$/.exec(identifier);
  if (!match) {throw new ImageEngineError(400, 'Invalid BuildKit image blob reference');}
  const reference = parseImageReference(match[2] + '@' + match[3]);
  const digest = normalizeDigest(match[3]!);
  const algorithm = digest.split(':', 1)[0]!;
  let expectedSize: number | undefined;
  let source: AsyncIterable<Uint8Array>;
  if (match[1] === 'oci-layout') {
    const store = context.sessions.contentStore(options?.session || context.session, 'oci:' + (options?.store || match[2]), context.signal);
    const info = await store.info(digest);
    if (!info) {throw new ImageEngineError(404, 'BuildKit image blob was not found');}
    expectedSize = info.size;
    source = store.read(digest);
  } else {
    const auth = await context.sessions.registryAuth(context.session, reference.registryHost);
    const client = new RegistryClient(getRegistryOrigin(reference, context.config.insecureRegistries), auth);
    const response = await client.fetchBlob(reference.repository, digest, context.signal);
    if (!response.body) {throw new ImageEngineError(502, 'BuildKit image blob is empty');}
    source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
  }
  const hash = createHash(algorithm);
  let size = 0;
  const chunks = async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      context.signal.throwIfAborted();
      size += chunk.byteLength;
      if (expectedSize !== undefined && size > expectedSize) {throw new ImageEngineError(502, 'BuildKit image blob size mismatch');}
      hash.update(chunk);
      yield chunk;
    }
  };
  await pipeline(Readable.from(chunks()), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal: context.signal });
  if ((expectedSize !== undefined && size !== expectedSize) || algorithm + ':' + hash.digest('hex') !== digest) {
    throw new ImageEngineError(502, 'BuildKit image blob digest or size mismatch');
  }
}

export async function buildkitBlobSource(context: BlobContext, identifier: string, attrs: Record<string, string>, root: string): Promise<void> {
  const allowed = ['http.filename', 'http.perm', 'http.uid', 'http.gid', 'image.recordtype', 'oci.session', 'oci.store'];
  if (Object.keys(attrs).some((key) => !allowed.includes(key))) {throw new ImageEngineError(400, 'Invalid BuildKit image blob attributes');}
  const number = (value: string | undefined, fallback: number): number => {
    if (value === undefined) {return fallback;}
    if (!/^(?:0[0-7]*|[1-9][0-9]*|0x[0-9a-f]+)$/i.test(value)) {throw new ImageEngineError(400, 'Invalid BuildKit image blob file attributes');}
    const result = Number(/^0[0-7]+$/.test(value) ? '0o' + value.slice(1) : value);
    if (!Number.isSafeInteger(result) || result > 0xffffffff) {throw new ImageEngineError(400, 'Invalid BuildKit image blob file attributes');}
    return result;
  };
  const mode = number(attrs['http.perm'], 0o600) || 0o600;
  if (mode > 0o7777) {throw new ImageEngineError(400, 'Invalid BuildKit image blob file mode');}
  const uid = number(attrs['http.uid'], 0);
  const gid = number(attrs['http.gid'], 0);
  const digest = /@([^@]+)$/.exec(identifier)?.[1];
  const name = posix.basename((attrs['http.filename'] || digest?.split(':')[1] || 'download').trim());
  const filename = !name || name === '.' || name === '..' || /[\x00-\x1f\x7f-\x9f]/.test(name) ? 'download' : name;
  await mkdir(root);
  const path = join(root, filename);
  await fetchBuildkitBlob(context, identifier, path, { ...(attrs['oci.session'] ? { session: attrs['oci.session'] } : {}),
    ...(attrs['oci.store'] ? { store: attrs['oci.store'] } : {}) });
  await chmod(path, mode);
  if (uid || gid) {await chown(path, uid, gid);}
  await utimes(path, 0, 0);
}
