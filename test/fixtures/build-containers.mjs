import { randomBytes } from 'node:crypto';
import { rename } from 'node:fs/promises';

/** Encodes output in the format of the Engine API: the stream number, the length and the data. */
export function logFrame(stream, text) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

/**
 * A container engine for builds that runs no processes. `run` stands for the command: it gets the request and the
 * root filesystem of the container, and returns the exit code (0 by default) or `{ code, stdout, stderr }`.
 */
export function buildContainers(run = () => 0) {
  const records = new Map();
  const engine = {
    /** The requests that created a container, in order. */
    requests: [],
    /** The names of the methods that were called, in order. */
    calls: [],
    /** Containers that were not removed yet. */
    records,
    containers: { async get(id) {return records.get(id);} },
    async create(body, name, platform, { rootfs } = {}) {
      engine.calls.push('create');
      engine.requests.push(body);
      const id = randomBytes(32).toString('hex');
      records.set(id, { id, name, body, image: rootfs?.image, rootfsPath: rootfs?.path });
      return { Id: id, Warnings: [] };
    },
    async start(id) {
      engine.calls.push('start');
      const record = records.get(id);
      const result = await run({ body: record.body, rootfs: record.rootfsPath, image: record.image, id }) ?? 0;
      record.result = typeof result === 'number' ? { code: result } : result;
    },
    async wait(id) {engine.calls.push('wait'); return { StatusCode: records.get(id).result?.code ?? 0 };},
    async *output(id) {
      engine.calls.push('logs');
      const { stdout, stderr } = records.get(id).result ?? {};
      if (stdout) {yield { stream: 1, data: Buffer.from(stdout) };}
      if (stderr) {yield { stream: 2, data: Buffer.from(stderr) };}
    },
    async kill() {engine.calls.push('kill');},
    async releaseRootfs(id, destination) {
      engine.calls.push('releaseRootfs');
      const record = records.get(id);
      if (record.rootfsPath !== destination) {await rename(record.rootfsPath, destination);}
    },
    async remove(id, force, volumes) {
      engine.calls.push('remove');
      engine.removals.push({ force, volumes });
      records.delete(id);
    },
    removals: [],
  };
  return engine;
}
