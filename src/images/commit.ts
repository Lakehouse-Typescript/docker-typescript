import { createHash } from 'node:crypto';
import { ImageEngineError } from './errors.js';
import { parseHealthcheckInstruction } from './healthcheck.js';
import { exposedPortKeys } from './ports.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { saveFilesystemDiff } from './layer-diff.js';
import { resolveImageRootfsSubpath } from '../containers/rootfs.js';
import { containerDiffExclusions } from '../containers/diff.js';
import { containerImage } from '../containers/image.js';
import { ImageStore } from './store.js';
import { type StoredContainer } from '../containers/types.js';
import { asOciLayerDescriptor, type OciImageConfiguration, type OciManifest, type StoredImage } from './types.js';

export type CommitImageOptions = Readonly<{
  repository?: string;
  tag?: string;
  author?: string;
  comment?: string;
  changes?: string;
  config?: Readonly<Record<string, unknown>>;
}>;

export async function commitContainerImage(images: ImageStore, container: StoredContainer, options: CommitImageOptions): Promise<StoredImage> {
  const imageConfig = container.imageConfig.config ?? {};
  const config: Record<string, unknown> = { ...imageConfig, ...container.config, ...(options.config ?? {}) };
  for (const key of ['AttachStdin', 'AttachStdout', 'AttachStderr', 'Tty', 'OpenStdin', 'StdinOnce', 'NetworkDisabled', 'Hostname', 'Image']) {
    delete config[key];
  }
  applyImageChanges(config, options.changes ?? '');
  const tags = options.repository
    ? [imageReferenceTag(parseImageReference(options.repository, options.tag))]
    : [];
  const parent = await containerImage(images, container);
  const diffIds = parent.config.rootfs?.diff_ids;
  if (!diffIds || diffIds.length !== parent.manifest.layers.length) {
    throw new ImageEngineError(500, 'Parent image has inconsistent filesystem layers');
  }
  const lower = await resolveImageRootfsSubpath(images, parent, '.');
  return images.withBlobTransaction(async () => {
    const layer = await saveFilesystemDiff(images, lower, container.rootfsPath, containerDiffExclusions(container));
    const created = new Date().toISOString();
    const history = [...(parent.config.history ?? [])];
    const historicalLayers = history.filter((item) => !item.empty_layer).length;
    if (historicalLayers > diffIds.length) {throw new ImageEngineError(500, 'Parent image has inconsistent history');}
    for (let index = historicalLayers; index < diffIds.length; index++) {history.push({ created_by: '' });}
    history.push({ created, created_by: 'docker commit', ...(options.author ? { author: options.author } : {}),
      ...(options.comment ? { comment: options.comment } : {}) });
    const { author: _parentAuthor, ...baseConfig } = parent.config;
    const imageConfig: OciImageConfiguration = { ...baseConfig, created, config,
      ...(options.author ? { author: options.author } : {}), rootfs: { type: 'layers', diff_ids: [...diffIds, layer.digest] }, history };
    const configBytes = Buffer.from(JSON.stringify(imageConfig));
    const configDigest = 'sha256:' + createHash('sha256').update(configBytes).digest('hex');
    const manifest: OciManifest = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length },
      layers: [...parent.manifest.layers.map(asOciLayerDescriptor), { mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layer }] };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const manifestDigest = 'sha256:' + createHash('sha256').update(manifestBytes).digest('hex');
    await images.putBlobBuffer(configDigest, configBytes);
    await images.putBlobBuffer(manifestDigest, manifestBytes);
    const firstTag = options.repository ? parseImageReference(options.repository, options.tag) : undefined;
    return images.commit({ id: configDigest, configDigest, manifestDigest, parentId: parent.id, indexDigest: null,
      registry: firstTag?.registry ?? '', repository: firstTag?.repository ?? '', platform: parent.platform,
      repoTags: tags, repoDigests: [], manifest, config: imageConfig,
      size: configBytes.length + manifestBytes.length + manifest.layers.reduce((sum, item) => sum + item.size, 0),
      lastTagTime: tags.length ? created : null });
  });
}

export function applyImageChanges(config: Record<string, unknown>, changes: string): void {
  for (const rawLine of changes.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {continue;}
    const match = /^([A-Za-z]+)\s+([\s\S]+)$/.exec(line);
    if (!match?.[1] || !match[2]) {throw new ImageEngineError(400, 'Invalid commit change instruction: ' + line);}
    const instruction = match[1].toUpperCase();
    const value = match[2].trim();
    switch (instruction) {
      case 'CMD':
        config.Cmd = parseCommand(value, config.Shell);
        break;
      case 'ENTRYPOINT':
        config.Entrypoint = parseCommand(value, config.Shell);
        break;
      case 'ENV':
        applyEnvironment(config, value);
        break;
      case 'EXPOSE':
        config.ExposedPorts = { ...asObject(config.ExposedPorts), ...Object.fromEntries(exposedPortKeys(parseWords(value)).map((port) => [port, {}])) };
        break;
      case 'HEALTHCHECK':
        config.Healthcheck = parseHealthcheckInstruction(value);
        break;
      case 'LABEL':
        config.Labels = { ...asObject(config.Labels), ...parseAssignments(value, instruction) };
        break;
      case 'MAINTAINER':
        config.Maintainer = value;
        break;
      case 'ONBUILD': {
        const current = Array.isArray(config.OnBuild) ? config.OnBuild.filter((item): item is string => typeof item === 'string') : [];
        config.OnBuild = [...current, value];
        break;
      }
      case 'SHELL':
        config.Shell = parseJsonStringArray(value, instruction);
        break;
      case 'STOPSIGNAL':
        config.StopSignal = value;
        break;
      case 'USER':
        config.User = value;
        break;
      case 'VOLUME': {
        const paths = value.startsWith('[') ? parseJsonStringArray(value, instruction) : parseWords(value);
        config.Volumes = { ...asObject(config.Volumes), ...Object.fromEntries(paths.map((path) => [path, {}])) };
        break;
      }
      case 'WORKDIR':
        config.WorkingDir = value;
        break;
      default:
        throw new ImageEngineError(400, 'Commit change instruction is not supported: ' + instruction);
    }
  }
}

function applyEnvironment(config: Record<string, unknown>, value: string): void {
  const words = parseWords(value);
  if (words.length === 0) {throw new ImageEngineError(400, 'ENV requires one or more assignments');}
  const entries = Array.isArray(config.Env) ? config.Env.filter((item): item is string => typeof item === 'string') : [];
  const environment = new Map<string, string>();
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator > 0) {environment.set(entry.slice(0, separator), entry.slice(separator + 1));}
  }
  if (words[0]!.includes('=')) {
    for (const assignment of words) {
      const separator = assignment.indexOf('=');
      if (separator < 1) {throw new ImageEngineError(400, 'ENV assignments must use KEY=value syntax');}
      environment.set(assignment.slice(0, separator), assignment.slice(separator + 1));
    }
  } else {
    if (words.length < 2) {throw new ImageEngineError(400, 'ENV requires a value');}
    environment.set(words[0]!, words.slice(1).join(' '));
  }
  config.Env = [...environment].map(([key, item]) => key + '=' + item);
}

function parseCommand(value: string, configuredShell: unknown): readonly string[] {
  if (value.startsWith('[')) {return parseJsonStringArray(value, 'command');}
  const shell = Array.isArray(configuredShell) && configuredShell.length > 0 && configuredShell.every((part) => typeof part === 'string')
    ? configuredShell as string[] : ['/bin/sh', '-c'];
  return [...shell, value];
}

function parseJsonStringArray(value: string, instruction: string): readonly string[] {
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, instruction + ' must contain a valid JSON string array');}
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, instruction + ' must contain a valid JSON string array');
  }
  return parsed;
}

function parseAssignments(value: string, instruction: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const assignment of parseWords(value)) {
    const separator = assignment.indexOf('=');
    if (separator < 1) {throw new ImageEngineError(400, instruction + ' assignments must use KEY=value syntax');}
    result[assignment.slice(0, separator)] = assignment.slice(separator + 1);
  }
  return result;
}

function parseWords(value: string): string[] {
  const result: string[] = [];
  let current = '';
  let quote = '';
  let escaped = false;
  for (const character of value) {
    if (escaped) {current += character; escaped = false; continue;}
    if (character === '\\' && quote !== "'") {escaped = true; continue;}
    if (quote) {
      if (character === quote) {quote = '';}
      else {current += character;}
      continue;
    }
    if (character === '"' || character === "'") {quote = character; continue;}
    if (/\s/.test(character)) {
      if (current) {result.push(current); current = '';}
      continue;
    }
    current += character;
  }
  if (escaped) {current += '\\';}
  if (quote) {throw new ImageEngineError(400, 'Unterminated quote in commit change instruction');}
  if (current) {result.push(current);}
  return result;
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value as Record<string, unknown> } : {};
}
