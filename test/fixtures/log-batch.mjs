import { LogFiles } from '../../dist/containers/log-storage.js';

/** Reads what a log has, or with open files what it has got since they were last read. */
export async function readLogBatch(paths, streams, files) {
  const log = files ?? await LogFiles.open(paths);
  const result = [];
  try {
    await log.update();
    for await (const chunks of log.batches(streams)) {result.push(...chunks);}
    await log.closeFinished();
  } finally {if (!files) {await log.close();}}
  return result;
}
