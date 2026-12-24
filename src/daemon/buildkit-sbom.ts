import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ContainerEngine } from '../containers/engine.js';
import { resolveImageRootfsSubpath } from '../containers/rootfs.js';
import type { ImageStore } from '../images/store.js';
import { ImageEngineError } from '../images/errors.js';
import { parseImageReference } from '../images/reference.js';
import { pullImage } from '../images/pull.js';
import type { EngineConfig } from './config.js';
import type { BuildSessionManager } from './build-session.js';
import { evaluateSource, imageBuildSource, sourceImageReference, verifyPolicyImageChecksum, type SourceEvaluator, type SourcePolicies } from './buildkit-source-policy.js';
import { attestationAttributes, ProvenanceError } from './buildkit-provenance.js';
import type { StoredImage } from '../images/types.js';

export type SbomOptions = { generator: string; parameters: Record<string, string> };
export type SbomStatement = { filename: string; predicateType: string; subject?: unknown[]; predicate: object };

export function sbomOptions(attrs: Record<string, string>): SbomOptions | undefined {
  const value = attestationAttributes(attrs)['attest:sbom'];
  if (value === undefined) {return undefined;}
  const fields = Object.fromEntries(value.split(',').filter(Boolean).map((field) => {
    const split = field.indexOf('=');
    return split < 0 ? [field, ''] : [field.slice(0, split), field.slice(split + 1)];
  }));
  if (fields.disabled && ['true', '1', 't', 'TRUE', 'True', 'T'].includes(fields.disabled)) {return undefined;}
  if (fields.disabled && !['false', '0', 'f', 'FALSE', 'False', 'F'].includes(fields.disabled)) {
    throw new ProvenanceError(3, 'Invalid SBOM disabled flag');
  }
  const generator = fields.generator ?? 'docker/buildkit-syft-scanner:stable-1';
  if (!generator) {throw new ProvenanceError(3, 'SBOM generator is required');}
  const parameters = Object.fromEntries(Object.entries(fields).filter(([key]) => !['type', 'generator', 'disabled'].includes(key)));
  if (Object.keys(parameters).some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
    throw new ProvenanceError(3, 'Invalid SBOM scanner parameter');
  }
  return { generator, parameters };
}

function strings(value: unknown): string[] {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value) || value.some((part) => typeof part !== 'string' || part.includes('\0'))) {
    throw new ProvenanceError(3, 'Invalid SBOM scanner image configuration');
  }
  return value as string[];
}

export async function scanSbom(context: { images: ImageStore; containers: ContainerEngine; config: EngineConfig;
  sessions: BuildSessionManager; session: string; signal: AbortSignal; policies: SourcePolicies; evaluateSource?: SourceEvaluator },
  image: StoredImage, options: SbomOptions): Promise<SbomStatement[]> {
  const resolved = sourceImageReference(await evaluateSource(context.policies, context.evaluateSource, imageBuildSource(options.generator)));
  const reference = parseImageReference(resolved.reference);
  let scanner: StoredImage | undefined;
  if (!resolved.pull) {
    try {scanner = await context.images.find(resolved.reference);}
    catch (error) {if (!(error instanceof ImageEngineError) || error.statusCode !== 404) {throw error;}}
  }
  if (!scanner) {
    const auth = await context.sessions.registryAuth(context.session, reference.registryHost);
    scanner = (await pullImage(context.images, reference.tag || reference.digest ? resolved.reference : resolved.reference + ':latest', {
      ...(auth ? { auth } : {}), insecureRegistries: context.config.insecureRegistries, signal: context.signal,
    }))[0];
  }
  if (!scanner) {throw new ProvenanceError(5, 'SBOM scanner image was not found');}
  verifyPolicyImageChecksum(resolved.checksum, scanner);
  const config = scanner.config.config ?? {};
  const args = [...strings(config.Entrypoint), ...strings(config.Cmd)];
  if (!args.length) {throw new ProvenanceError(3, 'SBOM scanner image requires a command');}
  const root = await resolveImageRootfsSubpath(context.images, image, '.');
  const directory = await mkdtemp(join(context.images.dataRoot, '.build-sbom-'));
  let container: string | undefined;
  const cancel = (): void => {if (container) {void context.containers.kill(container).catch(() => undefined);}};
  try {
    await chmod(directory, 0o777);
    const env = [...strings(config.Env), 'BUILDKIT_SCAN_DESTINATION=/run/out/', 'BUILDKIT_SCAN_SOURCE=/run/src/core/sbom',
      ...Object.entries(options.parameters).map(([key, value]) => 'BUILDKIT_SCAN_' + key + '=' + value)];
    const created = await context.containers.create({ Image: scanner.id, Entrypoint: args, Cmd: [], Env: env,
      WorkingDir: typeof config.WorkingDir === 'string' ? config.WorkingDir : '/',
      User: typeof config.User === 'string' ? config.User : '',
      HostConfig: { NetworkMode: 'bridge', Tmpfs: { '/tmp': 'exec' }, Mounts: [
        { Type: 'bind', Source: root, Target: '/run/src/core/sbom', ReadOnly: true },
        { Type: 'bind', Source: directory, Target: '/run/out', ReadOnly: false },
      ] } }, 'sbom-' + randomUUID());
    container = created.Id;
    context.signal.addEventListener('abort', cancel, { once: true });
    context.signal.throwIfAborted();
    await context.containers.start(container);
    const result = await context.containers.wait(container, 'not-running', context.signal);
    if (result.StatusCode !== 0) {throw new ProvenanceError(13, 'SBOM scanner exited with code ' + result.StatusCode);}
    const entries = (await readdir(directory)).sort();
    if (!entries.length || entries.length > 16) {throw new ProvenanceError(3, 'Invalid SBOM scanner output');}
    const statements: SbomStatement[] = [];
    for (const name of entries) {
      const path = join(directory, name);
      const info = await lstat(path);
      if (!info.isFile() || info.size > 80 * 1024 * 1024) {throw new ProvenanceError(3, 'Invalid SBOM scanner output file');}
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let statement: Omit<SbomStatement, 'filename'>;
      try {
        const actual = await file.stat();
        if (!actual.isFile() || actual.size > 80 * 1024 * 1024) {throw new ProvenanceError(3, 'Invalid SBOM scanner output file');}
        try {statement = JSON.parse(await file.readFile('utf8')) as Omit<SbomStatement, 'filename'>;}
        catch {throw new ProvenanceError(3, 'Invalid SBOM scanner JSON');}
      } finally {await file.close();}
      if (!statement || statement.predicateType !== 'https://spdx.dev/Document' || !statement.predicate
        || typeof statement.predicate !== 'object' || Array.isArray(statement.predicate)) {
        throw new ProvenanceError(3, 'Invalid SBOM scanner statement');
      }
      statements.push({ ...statement, filename: name });
    }
    return statements;
  } finally {
    context.signal.removeEventListener('abort', cancel);
    if (container) {await context.containers.remove(container, true, true).catch(() => undefined);}
    await rm(directory, { recursive: true, force: true });
  }
}
