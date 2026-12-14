import { request as httpRequest } from 'node:http';
import { ImageEngineError } from '../images/errors.js';

const MAX_PLUGIN_RESPONSE_BYTES = 4 * 1024 * 1024;

export function callPluginSocket(
  socketPath: string,
  method: string,
  payload: unknown,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest({
      socketPath,
      path: '/' + method.replace(/^\/+/, ''),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PLUGIN_RESPONSE_BYTES) {
          response.destroy(new ImageEngineError(502, 'Plugin response exceeded the 4 MiB size limit'));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.once('end', () => {
        if (response.statusCode !== 200) {
          rejectPromise(new ImageEngineError(500, 'Plugin method ' + method + ' returned HTTP ' + response.statusCode));
          return;
        }
        const bytes = Buffer.concat(chunks, size);
        if (bytes.length === 0) {resolvePromise({}); return;}
        try {
          const parsed: unknown = JSON.parse(bytes.toString('utf8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('response must be an object');
          }
          resolvePromise(parsed as Record<string, unknown>);
        } catch (error) {
          rejectPromise(new ImageEngineError(502, 'Plugin method ' + method + ' returned invalid JSON: ' + errorMessage(error)));
        }
      });
      response.once('error', rejectPromise);
    });
    request.setTimeout(Math.max(100, timeoutMs), () => request.destroy(new Error('Plugin method timed out: ' + method)));
    request.once('error', rejectPromise);
    request.end(JSON.stringify(payload ?? {}));
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
