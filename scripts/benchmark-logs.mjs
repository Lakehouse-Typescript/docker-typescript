import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { driverLogPath, encodeDriverLog, encodeJsonLogBatch, encodeLocalLogBatch } from '../dist/containers/log-format.js';
import { readContainerLogs } from '../dist/containers/log-reader.js';
import { containerLogEventsPath } from '../dist/containers/log-storage.js';

const readers = [{ name: 'current', read: readContainerLogs }];
if (process.argv[2]) {
  const baseline = await import(pathToFileURL(resolve(process.argv[2], 'containers/log-reader.js')).href);
  readers.unshift({ name: 'baseline', read: baseline.readContainerLogs });
}
const root = await mkdtemp(join(tmpdir(), 'docker-ts-log-bench-'));
const time = 1_700_000_000_123;
const line = 'service started on port 8080\n';
const count = 25_000;
const data = Buffer.from(line.repeat(count));
const large = Buffer.from('x'.repeat(4 * 1024 * 1024) + '\n');
const results = [];

function expectedFrames(text, repeats) {
  const bytes = Buffer.from(text);
  const parts = [];
  for (let i = 0; i < bytes.length; i += 32768) {
    const frame = bytes.subarray(i, i + 32768);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(frame.length, 4);
    parts.push(header, frame);
  }
  return Buffer.concat(Array(repeats).fill(Buffer.concat(parts)));
}

async function measure(container, operation, expected, options = {}) {
  const settings = { streams: [1, 2], tail: Infinity, tty: false, timestamps: false, ...options };
  const runs = readers.map((reader) => ({ ...reader, wall: [], cpu: [] }));
  for (let i = -2; i < 11; i++) {
    // Alternate the order so both readers see the same changes in system load.
    for (const run of i % 2 ? [...runs].reverse() : runs) {
      const cpu = process.cpuUsage();
      const start = performance.now();
      const output = await run.read(container, {}, settings);
      const elapsed = performance.now() - start;
      const used = process.cpuUsage(cpu);
      assert.ok(output.equals(expected), operation);
      if (i >= 0) {
        run.wall.push(elapsed);
        run.cpu.push((used.user + used.system) / 1000);
      }
    }
  }
  const median = (samples) => Number(samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(3));
  for (const run of runs) {
    results.push({ operation, build: run.name, medianMs: median(run.wall), medianCpuMs: median(run.cpu) });
  }
}

try {
  for (const type of ['json-file', 'local']) {
    const container = { stdoutPath: join(root, 'stdout'), stderrPath: join(root, 'stderr'), hostConfig: { LogConfig: { Type: type } } };
    const path = driverLogPath(container, type);
    await writeFile(containerLogEventsPath(container.stdoutPath), JSON.stringify({ version: 2, driver: type }) + '\n');
    const encode = type === 'local' ? encodeLocalLogBatch : encodeJsonLogBatch;
    await writeFile(path, encode(1, data, time, {}));
    await measure(container, type + ' 25k lines', expectedFrames(line, count));
    await measure(container, type + ' 25k lines with timestamps',
      expectedFrames('2023-11-14T22:13:20.123000000Z ' + line, count), { timestamps: true });
    // Stress the reader with a single record spanning many reads. Normal writes split long lines.
    await writeFile(path, encodeDriverLog({ type }, 1, large, time, {}));
    await measure(container, type + ' single 4 MiB record', expectedFrames(large, 1));
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
