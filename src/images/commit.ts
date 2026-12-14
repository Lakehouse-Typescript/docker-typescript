import { ImageEngineError } from './errors.js';
import { imageReferenceTag, parseImageReference } from './reference.js';
import { saveFilesystemImage } from './create.js';
import { ImageStore } from './store.js';
import { type StoredContainer } from '../containers/types.js';
import { type StoredImage } from './types.js';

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
  return saveFilesystemImage(images, {
    rootfsPath: container.rootfsPath,
    platform: container.imageConfig,
    config,
    tags,
    history: [],
    createdBy: 'docker commit',
    parentId: container.imageId,
    ...(options.author ? { author: options.author } : {}),
    ...(options.comment ? { comment: options.comment } : {}),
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
        config.Cmd = parseCommand(value);
        break;
      case 'ENTRYPOINT':
        config.Entrypoint = parseCommand(value);
        break;
      case 'ENV':
        applyEnvironment(config, value);
        break;
      case 'EXPOSE':
        config.ExposedPorts = { ...asObject(config.ExposedPorts), ...Object.fromEntries(parseWords(value).map((port) => [port, {}])) };
        break;
      case 'HEALTHCHECK':
        config.Healthcheck = parseHealthcheck(value);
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

function parseHealthcheck(value: string): Record<string, unknown> {
  if (value.toUpperCase() === 'NONE') {return { Test: ['NONE'] };}
  const match = /^(?:--(?:interval|timeout|start-period|start-interval|retries)(?:=|\s+)\S+\s+)*(CMD(?:-SHELL)?)\s+([\s\S]+)$/i.exec(value);
  if (!match?.[1] || !match[2]) {throw new ImageEngineError(400, 'HEALTHCHECK requires CMD or CMD-SHELL followed by a command');}
  return { Test: [match[1].toUpperCase(), match[2]] };
}

function parseCommand(value: string): readonly string[] {
  if (value.startsWith('[')) {return parseJsonStringArray(value, 'command');}
  return ['/bin/sh', '-c', value];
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
