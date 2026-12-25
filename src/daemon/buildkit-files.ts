import { execFile } from 'node:child_process';
import { chmod, link, lstat, lutimes, mkdir, open, readdir, readlink, symlink, utimes, type FileHandle } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import type { ClientHttp2Session, ClientHttp2Stream, IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http2';
import { bytesCodec, filePacketCodec, grpcFrame, grpcMessages } from './buildkit-codec.js';
import { rootlessOwnership, type Ownership } from '../images/root-ownership.js';

type FileStat = { path?: string; mode?: number; modTime?: number | string; linkname?: string; uid?: number; gid?: number; size?: number };
type Packet = { type?: number; stat?: FileStat; id?: number; data?: Buffer };

export async function sendBuildkitFiles(connection: ClientHttp2Session, root: string, exporterId: number,
  signal?: AbortSignal, owners?: Ownership): Promise<void> {
  const stream = connection.request({ ':method': 'POST', ':path': '/moby.filesync.v1.FileSend/DiffCopy',
    'content-type': 'application/grpc', te: 'trailers', 'buildkit-attachable-exporter-id': String(exporterId),
    'buildkit-exporter-multi-platform': '1' });
  stream.on('error', () => undefined);
  const abort = (): void => {stream.destroy(new Error('Build output transfer cancelled'));};
  if (signal?.aborted) {abort();}
  else {signal?.addEventListener('abort', abort, { once: true });}
  const outcome = trackOutcome(stream);
  const files = new Map<number, string>();
  const hardlinks = new Map<string, string>();
  let index = 0;
  let finished = false;
  const send = async (packet: Packet): Promise<void> => {
    if (stream.destroyed) {throw new Error('Build output connection closed');}
    await new Promise<void>((resolve, reject) => {
      stream.write(grpcFrame(filePacketCodec.requestSerialize(packet)), (error?: Error | null) => error ? reject(error) : resolve());
    });
  };
  const walk = async (directory: string, prefix = ''): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const info = await lstat(path, { bigint: true });
      const permissions = Number(info.mode);
      let mode = permissions & 0o777;
      if (permissions & 0o4000) {mode |= 0x800000;}
      if (permissions & 0o2000) {mode |= 0x400000;}
      if (permissions & 0o1000) {mode |= 0x100000;}
      if (info.isDirectory()) {mode |= 0x80000000;}
      else if (info.isSymbolicLink()) {mode |= 0x08000000;}
      else if (!info.isFile()) {throw new Error('Unsupported build output file: ' + relative);}
      const id = index++;
      if (info.isFile()) {files.set(id, path);}
      const inode = info.isFile() && info.nlink > 1n ? info.dev + ':' + info.ino : undefined;
      const linkname = info.isSymbolicLink() ? await readlink(path) : inode ? hardlinks.get(inode) : undefined;
      if (inode && !linkname) {hardlinks.set(inode, relative);}
      const owner = owners?.get(relative);
      const uid = owner?.uid ?? (rootlessOwnership() && Number(info.uid) === process.getuid?.() ? 0 : Number(info.uid));
      const gid = owner?.gid ?? (rootlessOwnership() && Number(info.gid) === process.getgid?.() ? 0 : Number(info.gid));
      await send({ stat: { path: relative, mode: mode >>> 0, uid, gid, size: inode && linkname ? 0 : Number(info.size),
        modTime: info.mtimeNs.toString(), ...(linkname ? { linkname } : {}) } });
      if (info.isDirectory()) {await walk(path, relative);}
    }
  };
  try {
    await walk(root);
    await send({});
    for await (const message of grpcMessages(stream)) {
      const packet = filePacketCodec.responseDeserialize(message) as Packet;
      if (packet.type === 4) {throw new Error('Build output transfer failed: ' + (packet.data?.toString() ?? 'unknown error'));}
      if (packet.type === 1) {
        const id = packet.id ?? 0;
        const path = files.get(id);
        if (!path) {throw new Error('Invalid build output file request');}
        files.delete(id);
        for await (const chunk of createReadStream(path)) {await send({ type: 2, id, data: Buffer.from(chunk) });}
        await send({ type: 2, id });
      } else if (packet.type === 3) {
        await send({ type: 3 });
        finished = true;
        stream.end();
      }
    }
    if (!finished || outcome.failed()) {throw outcome.error('Build output transfer did not complete');}
  } finally {
    signal?.removeEventListener('abort', abort);
    stream.close();
  }
}

export async function sendBuildkitBytes(connection: ClientHttp2Session, source: AsyncIterable<Buffer | string>,
  exporterId: number, signal?: AbortSignal): Promise<void> {
  const stream = connection.request({ ':method': 'POST', ':path': '/moby.filesync.v1.FileSend/DiffCopy',
    'content-type': 'application/grpc', te: 'trailers', 'buildkit-attachable-exporter-id': String(exporterId) });
  stream.on('error', () => undefined);
  const abort = (): void => {stream.destroy(new Error('Build output transfer cancelled'));};
  if (signal?.aborted) {abort();}
  else {signal?.addEventListener('abort', abort, { once: true });}
  const outcome = trackOutcome(stream);
  try {
    for await (const chunk of source) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < data.length; offset += 3 * 1024 * 1024) {
        const frame = grpcFrame(bytesCodec.requestSerialize({ data: data.subarray(offset, offset + 3 * 1024 * 1024) }));
        await new Promise<void>((resolve, reject) => stream.write(frame, (error?: Error | null) => error ? reject(error) : resolve()));
      }
    }
    stream.end();
    for await (const _message of grpcMessages(stream)) { /* The client acknowledges by closing the stream. */ }
    if (!outcome.succeeded()) {throw outcome.error('Build output transfer failed');}
  } finally {
    signal?.removeEventListener('abort', abort);
    stream.close();
  }
}

export async function receiveBuildkitFiles(
  connection: ClientHttp2Session,
  name: string,
  destination: string,
  followPaths: readonly string[] = [],
  signal?: AbortSignal,
  patterns?: Readonly<{ include?: readonly string[]; exclude?: readonly string[] }>,
): Promise<number> {
  await mkdir(destination, { recursive: true });
  const headers: OutgoingHttpHeaders = {
    ':method': 'POST', ':path': '/moby.filesync.v1.FileSync/DiffCopy',
    'content-type': 'application/grpc', te: 'trailers', 'dir-name': name,
  };
  for (const [key, values] of [['followpaths', followPaths], ['include-patterns', patterns?.include],
    ['exclude-patterns', patterns?.exclude]] as const) {
    if (values?.length) {
      headers[key] = values.map(encodeURIComponent);
      headers[key + '-encoded'] = '1';
    }
  }
  const stream = connection.request(headers);
  const abort = (): void => {stream.destroy(new Error('Build context transfer cancelled'));};
  if (signal?.aborted) {abort();}
  else {signal?.addEventListener('abort', abort, { once: true });}
  const files = new Map<number, { path: string; mode: number; time?: number; handle?: FileHandle }>();
  const directories: Array<{ path: string; mode: number; time?: number }> = [];
  const names = new Set<string>();
  // Directories that were made here. No other path can be below them, so they need no second check.
  const made = new Set<string>();
  let received = 0;
  const hardlinks: Array<{ path: string; target: string }> = [];
  let index = 0;
  let endedStats = false;
  let sentFin = false;
  const outcome = trackOutcome(stream);
  try {
    for await (const message of grpcMessages(stream)) {
      const packet = filePacketCodec.requestDeserialize(message) as Packet;
      if (packet.type === 4) {throw new Error('Build context transfer failed: ' + (packet.data?.toString() ?? 'unknown error'));}
      if ((packet.type ?? 0) === 0) {
        if (!packet.stat) {endedStats = true;}
        else {
          const stat = packet.stat;
          const path = await safeBuildPath(destination, stat.path ?? '', made);
          if (names.has(path)) {throw new Error('Duplicate build context path');}
          names.add(path);
          const mode = stat.mode ?? 0;
          const permissions = (mode & 0o777) | (mode & 0x800000 ? 0o4000 : 0)
            | (mode & 0x400000 ? 0o2000 : 0) | (mode & 0x100000 ? 0o1000 : 0);
          const time = stat.modTime ? Number(stat.modTime) / 1e9 : undefined;
          const id = index++;
          if (mode & 0x80000000) {
            await mkdir(path);
            made.add(path);
            directories.push({ path, mode: permissions, ...(time === undefined ? {} : { time }) });
          }
          else if (mode & 0x08000000) {
            await symlink(stat.linkname ?? '', path);
            if (time !== undefined) {await lutimes(path, time, time);}
          }
          else if (stat.linkname) {hardlinks.push({ path, target: await safeBuildPath(destination, stat.linkname) });}
          else if (mode & 0x02000000) {
            await promisify(execFile)('mkfifo', ['--mode=' + (mode & 0o777).toString(8), '--', path]);
            if (time !== undefined) {await utimes(path, time, time);}
          }
          else if ((mode & 0x07280000) === 0) {
            files.set(id, { path, mode: permissions, ...(time === undefined ? {} : { time }) });
            sendPacket(stream, { type: 1, id });
          } else {throw new Error('Unsupported build context file type: ' + (stat.path ?? ''));}
        }
      } else if (packet.type === 2) {
        const file = files.get(packet.id ?? 0);
        if (!file) {throw new Error('Invalid build context file response');}
        if (packet.data?.length) {
          received += packet.data.length;
          file.handle ??= await open(file.path, 'wx', file.mode);
          await file.handle.writeFile(packet.data);
        } else {
          file.handle ??= await open(file.path, 'wx', file.mode);
          await file.handle.close();
          await chmod(file.path, file.mode);
          if (file.time !== undefined) {await utimes(file.path, file.time, file.time);}
          files.delete(packet.id ?? 0);
        }
      } else if (packet.type === 3) {
        stream.end();
        break;
      }
      if (endedStats && files.size === 0 && !sentFin) {
        for (const entry of hardlinks) {await link(entry.target, entry.path);}
        for (const entry of directories.reverse()) {
          await chmod(entry.path, entry.mode);
          if (entry.time !== undefined) {await utimes(entry.path, entry.time, entry.time);}
        }
        sendPacket(stream, { type: 3 });
        sentFin = true;
      }
    }
    if (!sentFin || outcome.failed()) {throw outcome.error('Build context transfer did not complete');}
  } finally {
    signal?.removeEventListener('abort', abort);
    stream.close();
    for (const file of files.values()) {await file.handle?.close().catch(() => undefined);}
  }
  return received;
}

/** Notes how the client ended a call, and why. */
function trackOutcome(stream: ClientHttp2Stream): Readonly<{ failed: () => boolean; succeeded: () => boolean; error: (fallback: string) => Error }> {
  let status = '';
  let message = '';
  const read = (headers: IncomingHttpHeaders): void => {
    status = String(headers['grpc-status'] ?? '');
    message = String(headers['grpc-message'] ?? '');
    try {message = decodeURIComponent(message);} catch { /* It was not encoded. */ }
  };
  stream.on('response', read);
  stream.on('trailers', read);
  return {
    failed: () => status !== '' && status !== '0',
    succeeded: () => status === '0',
    error: (fallback) => new Error(message || fallback + (status ? ' (gRPC ' + status + ')' : '')),
  };
}

function sendPacket(stream: ClientHttp2Stream, packet: Packet): void {
  stream.write(grpcFrame(filePacketCodec.requestSerialize(packet)));
}

async function safeBuildPath(root: string, name: string, made?: ReadonlySet<string>): Promise<string> {
  if (!name || name.includes('\0') || posix.isAbsolute(name)
    || name.split('/').some((part) => part === '..' || part === '.' || part === '')) {
    throw new Error('Invalid build context path');
  }
  const path = join(root, name);
  const parent = dirname(name);
  if (parent !== '.' && !made?.has(join(root, parent))) {
    let current = root;
    for (const part of parent.split('/')) {
      current = join(current, part);
      const stat = await lstat(current).catch(() => undefined);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) {throw new Error('Invalid build context parent directory');}
    }
  }
  return path;
}
