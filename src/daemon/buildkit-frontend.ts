import { randomUUID } from 'node:crypto';
import { performServerHandshake, type ServerHttp2Session, type ServerHttp2Stream, type IncomingHttpHeaders } from 'node:http2';
import { Duplex, PassThrough } from 'node:stream';
import type { ContainerEngine } from '../containers/engine.js';
import { subscribeLiveOutput } from '../containers/live-output.js';
import type { StoredImage } from '../images/types.js';
import { supportedBuildPlatforms } from '../containers/build-platform.js';

type FrontendStreamHandler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void;

/**
 * The release tags of the official Dockerfile frontend. The built-in one reads the same language, and it can use the build cache
 * without a download. A digest, a `-labs` tag or BUILDKIT_SYNTAX still selects the image itself.
 */
const OFFICIAL_FRONTEND = /^(?:docker\.io\/)?docker\/dockerfile(?::(?:latest|1(?:\.\d+){0,2}))?$/;

export function missingFrontendCapability(requested: string | undefined, labels: Readonly<Record<string, string>> | undefined,
  digest: string): string | undefined {
  const caps = (value: string | undefined): string[] => (value ?? '').split(',').map((cap) => cap.split('+', 1)[0]!).filter(Boolean);
  const supported = new Set(caps(labels?.['moby.buildkit.frontend.caps']));
  // These published frontends support inputs without declaring the capability.
  if (['sha256:9ac1c43a60e31dca741a6fe8314130a9cd4c4db0311fbbc636ff992ef60ae76d',
    'sha256:080bd74d8778f83e7b670de193362d8c593c8b14f5c8fb919d28ee8feda0d069',
    'sha256:60543a9d92b92af5088fb2938fb09b2072684af8384399e153e137fe081f8ab4',
    'sha256:de85b2f3a3e8a2f7fe48e8e84a65f6fdd5cd5183afa6412fff9caa6871649c44'].includes(digest)) {
    supported.add('moby.buildkit.frontend.inputs');
  }
  return caps(requested).find((cap) => !supported.has(cap));
}

export function dockerfileFrontend(source: string, options: Readonly<Record<string, string>>): { source: string; cmdline: string } | undefined {
  if (Object.hasOwn(options, 'cmdline')) {return undefined;}
  const result = (cmdline: string): { source: string; cmdline: string } | undefined => {
    const trimmed = cmdline.trim();
    return trimmed ? { source: trimmed.split(' ', 1)[0]!, cmdline: trimmed } : undefined;
  };
  if (Object.hasOwn(options, 'build-arg:BUILDKIT_SYNTAX')) {return result(options['build-arg:BUILDKIT_SYNTAX']!);}
  const frontend = dockerfileDirective(source);
  return frontend !== undefined && !OFFICIAL_FRONTEND.test(frontend.trim()) ? result(frontend) : undefined;
}

/** Finds the frontend that the first lines of a Dockerfile ask for. */
function dockerfileDirective(source: string): string | undefined {
  const content = source.replace(/^\uFEFF/, '').replace(/^#![^\n]*(?:\n|$)/, '');
  for (const prefix of ['#', '//']) {
    for (const line of content.split(/\r?\n/)) {
      if (!line.startsWith(prefix)) {break;}
      const directive = /^\s*([a-zA-Z][a-zA-Z0-9]*)\s*=\s*(.+?)\s*$/.exec(line.slice(prefix.length));
      if (!directive || !['syntax', 'escape', 'check'].includes(directive[1]!.toLowerCase())) {break;}
      if (directive[1]!.toLowerCase() === 'syntax') {return directive[2]!;}
    }
  }
  try {
    const json = JSON.parse(content) as { syntax?: unknown };
    if (typeof json?.syntax === 'string') {return json.syntax;}
  } catch { /* The Dockerfile is not a JSON directive. */ }
  return undefined;
}

export function frontendEnvironment(options: Readonly<Record<string, string>>, session: string,
  platforms: Awaited<ReturnType<typeof supportedBuildPlatforms>>): string[] {
  return [
    ...Object.entries(options).map(([key, value], index) => 'BUILDKIT_FRONTEND_OPT_' + index + '=' + key + '=' + value),
    'BUILDKIT_SESSION_ID=' + session,
    'BUILDKIT_WORKERS=' + JSON.stringify([{ id: 'docker-typescript',
      labels: { 'org.mobyproject.buildkit.worker.snapshotter': 'vfs' }, platforms }]),
    'BUILDKIT_EXPORTEDPRODUCT=buildkit',
  ];
}

export async function runFrontendContainer(containers: ContainerEngine, image: StoredImage,
  options: Readonly<Record<string, string>>, sessionId: string, signal: AbortSignal,
  onStream: FrontendStreamHandler): Promise<void> {
  signal.throwIfAborted();
  const config = image.config.config ?? {};
  const entrypoint = Array.isArray(config.Entrypoint) && config.Entrypoint.every((arg) => typeof arg === 'string')
    ? config.Entrypoint as string[] : ['/run'];
  const workingDir = typeof config.WorkingDir === 'string' && config.WorkingDir ? config.WorkingDir : '/';
  const labels = config.Labels as Record<string, string> | undefined;
  const networkNone = /^(1|t|true)$/i.test(labels?.['moby.buildkit.frontend.network.none'] ?? '');
  const env = frontendEnvironment(options, sessionId, await supportedBuildPlatforms());
  const created = await containers.create({ Image: image.id, Entrypoint: entrypoint, Cmd: [], Env: env,
    WorkingDir: workingDir, OpenStdin: true, HostConfig: { NetworkMode: networkNone ? 'none' : 'bridge', LogConfig: { Type: 'none' } },
  }, 'buildkit-frontend-' + randomUUID());
  const id = created.Id;
  const input = new PassThrough();
  const output = new PassThrough();
  const streams = { readable: output, writable: input };
  const transport = Duplex.from(streams as unknown as Parameters<typeof Duplex.from>[0]);
  transport.on('error', () => undefined);
  let server: ServerHttp2Session | undefined;
  let unsubscribe = (): void => undefined;
  let stderr = Buffer.alloc(0);
  const abort = (): void => {void containers.kill(id).catch(() => undefined);};
  try {
    const record = await containers.containers.get(id);
    unsubscribe = subscribeLiveOutput(record.stdoutPath, async (stream, data) => {
      if (stream === 2) {
        stderr = Buffer.concat([stderr, data]).subarray(-64 * 1024);
      } else if (!output.destroyed) {
        await new Promise<void>((resolve, reject) => output.write(data, (error) => error ? reject(error) : resolve()));
      }
    });
    server = performServerHandshake(transport);
    server.on('error', () => undefined);
    server.on('stream', onStream);
    signal.addEventListener('abort', abort, { once: true });
    signal.throwIfAborted();
    await containers.start(id);
    const stdin = containers.containerStdin(id);
    if (!stdin) {throw new Error('BuildKit frontend stdin is unavailable');}
    stdin.on('error', () => undefined);
    input.pipe(stdin);
    const result = await containers.wait(id, 'not-running', signal);
    if (result.StatusCode !== 0) {
      throw new Error('BuildKit frontend exited with code ' + result.StatusCode + (stderr.length ? ': ' + stderr.toString().trim() : ''));
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
    server?.destroy();
    transport.destroy();
    input.destroy();
    output.destroy();
    await containers.remove(id, true, true).catch(() => undefined);
  }
}
