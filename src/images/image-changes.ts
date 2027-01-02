import { normalizeSignal } from '../containers/runtime.js';
import { DockerfileError, ImageEngineError } from './errors.js';
import { parseOciPlatform } from './platform.js';
import { parseHealthcheckInstruction } from './healthcheck.js';
import { exposedPortKeys } from './ports.js';
import {
  locateError,
  StageSteps,
  type BuildStep,
  type BuildStepReporter,
  type DockerfileLines,
} from './build-steps.js';
import {
  DockerfileSyntaxError,
  expandWord,
  expandWords,
  findHeredocMarkers,
  parseHeredocMarker,
  parseJsonForm,
  parseNameValues,
  splitArguments,
  splitFlags,
  splitQuotedWords,
  type DockerfileEnvironment,
  type HeredocMarker,
} from './dockerfile-words.js';
import type { RegistryManifests } from './pull.js';
import type { BuildImageLayer } from './create.js';
import type { ImagePullProgress, OciPlatform, RegistryAuth, StoredImage } from './types.js';
import type { NativeCacheBlob, NativeCacheNode } from '../daemon/buildkit-native-cache.js';
import { parseCopyMode, type CopyMode } from './copy-mode.js';
import { closestName, withSuggestion } from './suggestions.js';

export type BuildProgress = (event: Partial<ImagePullProgress> & Readonly<{ stream?: string; aux?: Readonly<{ ID: string }>; error?: string; errorDetail?: Readonly<{ message: string }> }>) => void | Promise<void>;

export type BuildImageOptions = Readonly<{
  dockerfile: string;
  dockerfileContent?: string;
  dockerignoreContent?: string;
  tags: readonly string[];
  quiet: boolean;
  buildArgs: Readonly<Record<string, string>>;
  labels: Readonly<Record<string, string>>;
  target?: string;
  platform?: string;
  networkMode?: string;
  runHostConfig?: Readonly<Record<string, unknown>>;
  buildSession?: Readonly<{
    getSecret: (id: string) => Promise<Buffer | undefined>;
    listenSshAgent: (
      id: string,
      socketPath: string,
      options: Readonly<{ uid: number; gid: number; mode: number }>,
    ) => Promise<(() => Promise<void>) | undefined>;
  }>;
  pull: boolean;
  noCache?: boolean;
  pruneStages?: boolean;
  cacheFrom?: readonly string[];
  remoteCache?: (key: string) => Promise<StoredImage | undefined>;
  remoteInstructionCache?: (key: string) => Promise<void>;
  onInstructionCache?: (key: string) => void;
  nativeCache?: { import?: (node: NativeCacheNode) => Promise<readonly NativeCacheBlob[] | undefined>;
    exportMode?: 'min' | 'max'; onExport?: (nodes: readonly NativeCacheNode[]) => void };
  exportBuildCache?: boolean;
  namedContexts?: Readonly<Record<string, () => Promise<Readonly<{ root: string; image?: StoredImage }>>>>;
  removeIntermediateContainers?: boolean;
  forceRemoveIntermediateContainers?: boolean;
  /** Behave as BuildKit where it differs from the classic builder. */
  buildkit?: boolean;
  auth?: Readonly<Record<string, unknown>>;
  /** Answers of registries that the check of the Dockerfile already got. */
  manifests?: RegistryManifests;
  registryAuth?: (image: string) => Promise<RegistryAuth | undefined>;
  resolveSourceImage?: (reference: string, platform?: string) => Promise<{ reference: string; pull?: boolean; checksum?: string }> | { reference: string; pull?: boolean; checksum?: string };
  fetchRemoteSource?: (source: string, checksum: string | undefined, directory: string) => Promise<string>;
  authorizeBuildContext?: () => Promise<void> | void;
  onSourceImage?: (reference: string, image: StoredImage) => void;
  signal?: AbortSignal;
  onProgress: BuildProgress;
  /** Shows the build as steps instead of text. */
  steps?: BuildStepReporter;
  /** More than one platform is built, so the steps name theirs. */
  multiPlatform?: boolean;
}>;

export type DockerfileHeredoc = HeredocMarker & Readonly<{ content: string }>;

/** The values of the variables, or a function that puts them into a word. */
export type WordValues = DockerfileEnvironment | ((word: string) => string);

export type DockerInstruction = Readonly<{ name: string; keyword: string; value: string; line: number; endLine?: number; escape?: string;
  heredocs?: readonly DockerfileHeredoc[]; comments?: readonly string[]; emptyContinuation?: number }>;

export type BuildStage = {
  index: number;
  name: string;
  buildId: string;
  rootfs: string;
  parentId?: string;
  cacheKey?: string;
  /** Identifies the content of `rootfs`. A cached step holds only its own changes, so it fits only the content it was made from. */
  contentKey?: string;
  cacheRecordKey?: string;
  /** What the running ADD downloaded. The files are needed for the cache key and for the step itself. */
  remoteFiles?: ReadonlyMap<string, RemoteFile>;
  config: Record<string, unknown>;
  platform: OciPlatform;
  shell: readonly string[];
  environment: Map<string, string>;
  /** The ARG values that are set. An ARG without a value stays out of the environment. */
  buildArgs: Map<string, string>;
  /** All ARG names, in the order in which the history of a RUN step lists them. */
  declaredArgs: Set<string>;
  /** What the last ARG instruction names, with the values for the history. */
  writtenArgs?: ReadonlyMap<string, string | undefined>;
  /** BuildKit lets an ARG that follows an ENV of the same name win. */
  argsAfterEnvironment: Set<string>;
  history: string[];
  /** The value of MAINTAINER. */
  author?: string;
  /** This stage has its own CMD, so an ENTRYPOINT keeps it. */
  commandIsSet?: boolean;
  layerBase?: StoredImage;
  layerDirectory?: string;
  retainLayer?: (digest: string) => void;
  layerSteps?: BuildImageLayer[];
  nativeNodes?: NativeCacheNode[];
  nativeEnvironment?: Map<string, string>;
  steps?: StageSteps;
  /** The step that runs now. */
  step?: BuildStep;
};

export type ParsedFrom = Readonly<{ image: string; name?: string; platform?: string }>;

export type RemoteFile = Readonly<{ path: string; name: string }>;

type ConfiguredStage = Pick<BuildStage, 'config' | 'shell' | 'environment' | 'buildArgs' | 'argsAfterEnvironment' | 'commandIsSet' | 'author'>;

/** Applies an instruction that changes only the configuration of the image. */
export function applyConfiguration(stage: ConfiguredStage, instruction: DockerInstruction, options: Pick<BuildImageOptions, 'buildkit' | 'labels'>): void {
  const environment = stageEnvironment(stage);
  const { value } = instruction;
  const expandOne = (word: string): string => expandWord(word, environment, { ...(instruction.escape ? { escape: instruction.escape } : {}) });
  switch (instruction.name) {
    case 'ENV': {
      const pairs = parseAssignments(instruction).map(([name, item]) => [expandOne(name), expandOne(item)] as const);
      for (const [name, item] of pairs) {
        stage.environment.set(name, item);
        stage.argsAfterEnvironment.delete(name);
      }
      writeEnvironment(stage);
      return;
    }
    case 'WORKDIR': {
      const path = expandOne(value);
      if (!path && !options.buildkit) {throw new DockerfileError('cannot normalize nothing');}
      // BuildKit records an absolute path the way it was written.
      stage.config.WorkingDir = options.buildkit && path.startsWith('/') ? path : resolveContainerPath(stage, path);
      return;
    }
    case 'USER':
      stage.config.User = expandOne(value);
      return;
    case 'LABEL': {
      const labels = objectValue(stage.config.Labels);
      for (const [key, item] of parseAssignments(instruction)) {labels[expandOne(key)] = expandOne(item);}
      stage.config.Labels = labels;
      return;
    }
    case 'EXPOSE': {
      const ports = objectValue(stage.config.ExposedPorts);
      for (const port of exposedPorts(instruction, environment)) {ports[port] = {};}
      stage.config.ExposedPorts = ports;
      return;
    }
    case 'VOLUME': {
      const volumes = objectValue(stage.config.Volumes);
      for (const path of volumePaths(instruction, environment)) {volumes[path] = {};}
      stage.config.Volumes = volumes;
      return;
    }
    case 'CMD':
      setCommand(stage.config, 'Cmd', parseCommand(value, stage.shell, options.buildkit === true));
      if (options.buildkit) {stage.config.ArgsEscaped = true;}
      stage.commandIsSet = true;
      return;
    case 'ENTRYPOINT':
      setCommand(stage.config, 'Entrypoint', parseCommand(value, stage.shell, options.buildkit === true));
      if (options.buildkit) {stage.config.ArgsEscaped = true;}
      // The command of the base image belongs to its own entrypoint.
      if (!stage.commandIsSet) {delete stage.config.Cmd;}
      return;
    case 'SHELL': {
      const shell = parseShell(instruction);
      stage.shell = shell;
      stage.config.Shell = shell;
      return;
    }
    case 'STOPSIGNAL':
      stage.config.StopSignal = stopSignal(expandOne(value));
      return;
    case 'MAINTAINER':
      stage.author = value;
      return;
    case 'ONBUILD': {
      const triggers = stringArray(stage.config, 'OnBuild');
      triggers.push(value);
      stage.config.OnBuild = triggers;
      return;
    }
    case 'HEALTHCHECK':
      stage.config.Healthcheck = parseHealthcheck(instruction);
      return;
    default:
      throw unknownInstruction(instruction);
  }
}

export function environmentFromConfig(config: Readonly<Record<string, unknown>>): Map<string, string> {
  const environment = new Map<string, string>();
  for (const entry of stringArray(config, 'Env')) {
    const separator = entry.indexOf('=');
    if (separator > 0) {environment.set(entry.slice(0, separator), entry.slice(separator + 1));}
  }
  return environment;
}

export const isRemoteSource = (instruction: Pick<DockerInstruction, 'name'>, source: string): boolean => instruction.name === 'ADD' && /^https?:\/\//i.test(source);

const DOCKERFILE_INSTRUCTIONS: ReadonlySet<string> = new Set(['ADD', 'ARG', 'CMD', 'COPY', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'FROM', 'HEALTHCHECK',
  'LABEL', 'MAINTAINER', 'ONBUILD', 'RUN', 'SHELL', 'STOPSIGNAL', 'USER', 'VOLUME', 'WORKDIR']);

const CHANGE_INSTRUCTIONS = new Set(['CMD', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'HEALTHCHECK', 'LABEL', 'ONBUILD', 'STOPSIGNAL', 'USER', 'VOLUME', 'WORKDIR']);

const COPY_FLAGS: ReadonlySet<string> = new Set(['--from', '--chown', '--chmod', '--exclude', '--parents', '--link', '--unpack', '--checksum']);

export function parseDockerfile(source: string): DockerInstruction[] {
  const logical: Array<{ text: string; line: number; endLine: number; heredocs?: readonly DockerfileHeredoc[];
    comments: readonly string[]; emptyContinuation?: number }> = [];
  let pending = '';
  let comments: string[] = [];
  let hasEmptyLine = false;
  let startLine = 1;
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let escape = '\\';
  let firstInstructionLine = 0;
  for (; firstInstructionLine < lines.length; firstInstructionLine += 1) {
    const directive = /^\s*#\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*?)\s*$/.exec(lines[firstInstructionLine]!);
    if (!directive?.[1]) {break;}
    const key = directive[1].toLowerCase();
    if (key === 'escape') {
      const value = directive[2];
      if (value !== '\\' && value !== '`') {
        throw new DockerfileSyntaxError("invalid escape token '" + value + "' does not match ` or \\");
      }
      escape = value;
    } else if (key !== 'syntax' && key !== 'check') {
      break;
    }
  }
  for (let index = firstInstructionLine; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*#/.test(line)) {
      const comment = line.trim().slice(1).trim();
      if (!pending && comment) {comments.push(comment);} else if (!pending) {comments = [];}
      continue;
    }
    // Docker skips empty lines inside an instruction and warns about them. The comments above stay with the next instruction.
    if (!line.trim()) {
      if (pending) {hasEmptyLine = true;}
      continue;
    }
    if (!pending) {startLine = index + 1;}
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed.endsWith(escape) && trimmed.at(-2) !== escape) {
      pending += trimmed.slice(0, -1);
    } else {
      const text = pending + line;
      const details = { comments, ...(hasEmptyLine ? { emptyContinuation: index + 1 } : {}) };
      comments = [];
      hasEmptyLine = false;
      const header = text.trim();
      const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(header);
      const name = match?.[1]?.toUpperCase() ?? '';
      const markers = match?.[2] ? heredocMarkers(name, match[2]) : [];
      if (markers.length > 0) {
        const heredocs: DockerfileHeredoc[] = [];
        let trigger = '';
        for (const marker of markers) {
          let content = '';
          let source = '\n';
          let terminated = false;
          while (index + 1 < lines.length) {
            const bodyLine = lines[++index]!;
            const normalizedLine = marker.stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine;
            if (normalizedLine === marker.delimiter) {
              terminated = true;
              break;
            }
            content += normalizedLine + '\n';
            source += bodyLine + '\n';
          }
          if (!terminated) {
            throw locateError(new DockerfileSyntaxError('unterminated heredoc'), { start: startLine, end: lines.length });
          }
          heredocs.push({ ...marker, content });
          trigger += source + marker.delimiter;
        }
        // The image keeps the text of an ONBUILD instruction, with its documents.
        logical.push(name === 'ONBUILD' ? { text: header + trigger, line: startLine, endLine: index + 1, ...details }
          : { text, line: startLine, endLine: index + 1, heredocs, ...details });
      } else {
        logical.push({ text, line: startLine, endLine: index + 1, ...details });
      }
      pending = '';
    }
  }
  if (pending) {logical.push({ text: pending, line: startLine, endLine: lines.length, comments });}
  const instructions: DockerInstruction[] = [];
  for (const line of logical) {
    const trimmed = line.text.trim();
    if (!trimmed) {continue;}
    const [, name = '', value = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed) ?? [];
    instructions.push({
      name: name.toUpperCase(),
      keyword: name,
      value,
      line: line.line,
      endLine: line.endLine,
      ...(line.comments.length ? { comments: line.comments } : {}),
      ...(line.emptyContinuation ? { emptyContinuation: line.emptyContinuation } : {}),
      ...(escape !== '\\' ? { escape } : {}),
      ...(line.heredocs ? { heredocs: line.heredocs } : {}),
    });
  }
  return instructions;
}

/** The here-documents that an instruction begins. ONBUILD can begin those of the instruction that it keeps. */
function heredocMarkers(instruction: string, value: string): readonly HeredocMarker[] {
  if (!value.includes('<<')) {return [];}
  if (instruction === 'ONBUILD') {
    const [, trigger = '', rest = ''] = /^(\S+)\s+([\s\S]*)$/.exec(value) ?? [];
    return trigger.toUpperCase() === 'ONBUILD' ? [] : heredocMarkers(trigger.toUpperCase(), rest);
  }
  if (!['RUN', 'COPY', 'ADD'].includes(instruction) || isJsonForm(splitFlags(value).rest)) {return [];}
  return findHeredocMarkers(value);
}

function isJsonForm(value: string): boolean {
  try {return parseJsonForm(value) !== undefined;}
  catch {return true;}
}

export function isHeredocSource(value: string): boolean {
  return parseHeredocMarker(value) !== undefined;
}

export function parseFrom(instruction: DockerInstruction, environment?: DockerfileEnvironment): ParsedFrom {
  const { flags, rest } = splitFlags(instruction.value);
  const expandOne = (word: string): string => environment ? expandWord(word, environment) : word;
  let platform: string | undefined;
  for (const flag of flags) {
    if (!flag.startsWith('--platform=')) {throw unknownFlag(instruction, flag, ['platform']);}
    platform = flag.slice('--platform='.length);
    if (environment) {platform = stagePlatform(platform, expandOne(platform), environment);}
  }
  const words = splitArguments(rest);
  if (words.length !== 1 && (words.length !== 3 || words[1]!.toLowerCase() !== 'as')) {
    throw dockerfileError(instruction, 'FROM requires either one or three arguments');
  }
  const image = expandOne(words[0]!);
  if (!image) {throw new DockerfileError('base name (' + words[0]! + ') should not be blank');}
  const name = words[2]?.toLowerCase();
  if (name !== undefined && !/^[a-z][a-z0-9-_.]*$/.test(name)) {
    throw dockerfileError(instruction, 'invalid name for build stage: ' + JSON.stringify(words[2]) + ', name can\'t start with a number or contain symbols');
  }
  return { image, ...(name ? { name } : {}), ...(platform ? { platform } : {}) };
}

function stagePlatform(text: string, value: string, environment: DockerfileEnvironment): string {
  const [, variable = ''] = /\$\{?(\w+)/.exec(text) ?? [];
  if (!value) {throw new DockerfileError(withSuggestion('empty platform value from expression ' + text, variable, environment.keys()));}
  try {parseOciPlatform(value);}
  catch (error) {throw new DockerfileError('failed to parse platform ' + text + ': ' + (error instanceof Error ? error.message : String(error)));}
  return value;
}

/** A relative mount target starts at the working directory of the stage. */
export function replaceVariables(word: string, values: WordValues, escape?: string): string {
  return typeof values === 'function' ? values(word) : expandWord(word, values, { ...(escape ? { escape } : {}) });
}

export function parseCommand(value: string, shell: readonly string[], buildkit: boolean): readonly string[] {
  const command = value.trim();
  return parseJsonForm(value) ?? [...shell, ...(command || buildkit ? [command] : [])];
}

export function parseCopyArguments(instruction: DockerInstruction, environment?: WordValues): Readonly<{
  sources: readonly string[];
  destination: string;
  from?: string;
  mode?: CopyMode;
  owner?: string;
  excludes: readonly string[];
  parents: boolean;
  link: boolean;
  unpack?: boolean;
  checksum?: string;
}> {
  const { flags, rest } = splitFlags(instruction.value);
  const expandOne = (word: string): string => environment ? replaceVariables(word, environment, instruction.escape) : word;
  let from: string | undefined;
  let mode: CopyMode | undefined;
  let owner: string | undefined;
  let unpack: boolean | undefined;
  let checksum: string | undefined;
  let parents = false;
  let link = false;
  const excludes: string[] = [];
  for (const flag of flags) {
    const separator = flag.indexOf('=');
    const name = separator < 0 ? flag : flag.slice(0, separator);
    const value = separator < 0 ? undefined : flag.slice(separator + 1);
    if (value === undefined && !['--link', '--parents', '--unpack', '--keep-git-dir'].includes(name)) {
      if (COPY_FLAGS.has(name)) {throw dockerfileError(instruction, 'missing a value on flag: ' + name);}
      throw unknownFlag(instruction, flag, [...COPY_FLAGS].map((item) => item.slice(2)));
    }
    if (name !== '--exclude' && flags.some((other) => other !== flag && other.split('=', 1)[0] === name)) {
      throw dockerfileError(instruction, 'duplicate flag specified: ' + name);
    }
    const enabled = (): boolean => value === undefined || parseDockerfileBoolean(value, instruction, name);
    switch (name) {
      case '--from': from = value!; break;
      case '--chown': owner = expandOne(value!); break;
      case '--chmod': {
        const text = expandOne(value!);
        // Without an environment only the dependencies of the instruction matter.
        if (!environment && text.includes('$')) {break;}
        try {mode = parseCopyMode(text);}
        catch {throw new DockerfileError('invalid chmod parameter: ' + JSON.stringify(text) + '. it should be octal string and between 0 and 07777, or a symbolic mode');}
        break;
      }
      case '--exclude': excludes.push(expandOne(value!)); break;
      case '--parents': parents = enabled(); break;
      case '--link': link = enabled(); break;
      case '--unpack':
        if (instruction.name !== 'ADD') {throw unknownFlag(instruction, flag, []);}
        unpack = enabled();
        break;
      case '--checksum': {
        if (instruction.name !== 'ADD') {throw unknownFlag(instruction, flag, []);}
        const text = expandOne(value!);
        if (!environment && text.includes('$')) {break;}
        checksum = text;
        break;
      }
      default: throw unknownFlag(instruction, flag, [...COPY_FLAGS].map((item) => item.slice(2)));
    }
  }
  const operands: string[] = [];
  const words = parseJsonForm(rest) ?? splitArguments(rest);
  for (let index = 0; index < words.length; index += 1) {
    let word = words[index]!;
    if ((word === '<<' || word === '<<-') && words[index + 1]) {word += words[++index]!;}
    operands.push(instruction.heredocs?.length && isHeredocSource(word) ? word : expandOne(word));
  }
  if (instruction.heredocs?.length && isHeredocSource(operands.at(-1) ?? '')) {
    throw dockerfileError(instruction, instruction.name + ' cannot accept a heredoc as a destination');
  }
  if (operands.length < 2) {
    throw dockerfileError(instruction, instruction.name + ' requires at least two arguments, but only one was provided. Destination could not be determined');
  }
  if (environment && checksum && (operands.length !== 2 || !isRemoteSource(instruction, operands[0]!))) {
    throw new DockerfileError('checksum requires HTTP(S) or Git sources');
  }
  return {
    sources: operands.slice(0, -1),
    destination: operands.at(-1)!,
    ...(from ? { from } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(owner ? { owner } : {}),
    excludes,
    parents,
    link,
    ...(unpack !== undefined ? { unpack } : {}),
    ...(checksum ? { checksum } : {}),
  };
}

function parseDockerfileBoolean(value: string, instruction: DockerInstruction, option: string): boolean {
  if (!value) {throw dockerfileError(instruction, 'missing a value on flag: ' + option);}
  if (value.toLowerCase() === 'true') {return true;}
  if (value.toLowerCase() === 'false') {return false;}
  throw dockerfileError(instruction, 'expecting boolean value for flag ' + option + ', not: ' + value);
}

export function parseAssignments(instruction: DockerInstruction): Array<readonly [string, string]> {
  const pairs = parseNameValues(instruction.name, instruction.value, instruction.escape);
  if (!pairs.length) {throw dockerfileError(instruction, instruction.name + ' requires at least one argument');}
  if (pairs.some(([name]) => !name)) {throw dockerfileError(instruction, instruction.name + ' names can not be blank');}
  return pairs;
}

/** Reads the names and the raw default values of an ARG instruction. One instruction can declare several arguments. */
export function parseArguments(instruction: DockerInstruction): ReadonlyArray<Readonly<{ name: string; fallback?: string }>> {
  const words = splitQuotedWords(instruction.value, instruction.escape);
  if (!words.length) {throw dockerfileError(instruction, 'ARG requires at least one argument');}
  return words.map((word) => {
    const separator = word.indexOf('=');
    const name = separator < 0 ? word : word.slice(0, separator);
    if (!name) {throw dockerfileError(instruction, 'ARG names can not be blank');}
    return { name, ...(separator < 0 ? {} : { fallback: word.slice(separator + 1) }) };
  });
}

export function stopSignal(value: string): string {
  try {normalizeSignal(value);}
  catch {throw new DockerfileError('invalid signal: ' + value);}
  return value;
}

function parseShell(instruction: DockerInstruction): readonly string[] {
  const shell = parseJsonForm(instruction.value);
  if (!shell) {throw dockerfileError(instruction, 'SHELL requires the arguments to be in JSON form');}
  if (!shell.length) {throw dockerfileError(instruction, 'SHELL requires at least one argument');}
  return shell;
}

function parseHealthcheck(instruction: DockerInstruction): Record<string, unknown> {
  try {return parseHealthcheckInstruction(instruction.value);}
  catch (error) {throw dockerfileError(instruction, error instanceof Error ? error.message : String(error));}
}

/** The ports of an EXPOSE instruction. Docker sorts the words before it expands them, which shows in the image history. */
export function exposedPorts(instruction: DockerInstruction, environment: DockerfileEnvironment): readonly string[] {
  const specifications = splitArguments(instruction.value).sort(compareText).flatMap((word) => expandWords(word, environment));
  try {return exposedPortKeys(specifications);}
  catch (error) {throw new DockerfileError(error instanceof Error ? error.message : String(error));}
}

export function volumePaths(instruction: DockerInstruction, environment: WordValues): readonly string[] {
  return (parseJsonForm(instruction.value) ?? splitArguments(instruction.value)).map((word) => {
    const path = replaceVariables(word, environment).trim();
    if (!path) {throw new DockerfileError('VOLUME specified can not be an empty string');}
    return path;
  });
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function checkInstruction(instruction: DockerInstruction): void {
  const { name, value } = instruction;
  if (!DOCKERFILE_INSTRUCTIONS.has(name)) {throw unknownInstruction(instruction);}
  const { flags, rest } = splitFlags(value);
  if (flags.length && !['FROM', 'RUN', 'COPY', 'ADD', 'HEALTHCHECK', 'ONBUILD'].includes(name)) {throw unknownFlag(instruction, flags[0]!, []);}
  switch (name) {
    case 'ARG': parseArguments(instruction); return;
    case 'ENV':
    case 'LABEL': parseAssignments(instruction); return;
    case 'FROM': parseFrom(instruction); return;
    case 'COPY':
    case 'ADD': parseCopyArguments(instruction); return;
    case 'SHELL': parseShell(instruction); return;
    case 'HEALTHCHECK': parseHealthcheck(instruction); return;
    case 'EXPOSE':
    case 'VOLUME':
      if (!rest) {throw dockerfileError(instruction, name + ' requires at least one argument');}
      if (name === 'VOLUME' && parseJsonForm(rest)?.some((path) => !path.trim())) {
        throw dockerfileError(instruction, 'VOLUME specified can not be an empty string');
      }
      return;
    case 'WORKDIR':
    case 'USER':
    case 'STOPSIGNAL':
    case 'MAINTAINER':
      if (!rest) {throw dockerfileError(instruction, name + ' requires exactly one argument');}
      return;
    case 'ONBUILD': {
      const trigger = /^\S*/.exec(value)![0].toUpperCase();
      if (!trigger) {throw dockerfileError(instruction, 'ONBUILD requires at least one argument');}
      if (trigger === 'ONBUILD') {throw dockerfileError(instruction, "Chaining ONBUILD via `ONBUILD ONBUILD` isn't allowed");}
      if (trigger === 'MAINTAINER' || trigger === 'FROM') {throw dockerfileError(instruction, trigger + " isn't allowed as an ONBUILD trigger");}
      return;
    }
    default:
  }
}

/**
 * Applies the instructions of `docker commit --change` and `docker import --change`. They follow the rules of the classic
 * builder, and only those that set the configuration are allowed.
 */
export function applyImageChanges(config: Record<string, unknown>, changes: string): void {
  if (!changes) {return;}
  const instructions = parseDockerfile(changes);
  if (!instructions.length) {throw new DockerfileError('file with no instructions');}
  for (const { name } of instructions) {
    if (!CHANGE_INSTRUCTIONS.has(name)) {throw new DockerfileError(name + ' is not a valid change command');}
  }
  for (const instruction of instructions) {
    try {checkInstruction(instruction);}
    catch (error) {
      // The lines of a list of changes mean nothing to the user.
      throw new DockerfileError((error instanceof Error ? error.message : String(error)).replace(/^dockerfile parse error on line \d+: /, ''));
    }
  }
  const shell = stringArray(config, 'Shell');
  const stage: ConfiguredStage = { config, shell: shell.length ? shell : ['/bin/sh', '-c'], environment: environmentFromConfig(config),
    buildArgs: new Map(), argsAfterEnvironment: new Set() };
  for (const instruction of instructions) {applyConfiguration(stage, instruction, { labels: {} });}
}

/** The variables that an instruction of the stage sees. */
export function stageEnvironment(stage: ConfiguredStage): Map<string, string> {
  const environment = new Map([...stage.buildArgs, ...stage.environment]);
  for (const name of stage.argsAfterEnvironment) {
    const value = stage.buildArgs.get(name);
    if (value !== undefined) {environment.set(name, value);}
  }
  return environment;
}

function setCommand(config: Record<string, unknown>, name: 'Cmd' | 'Entrypoint', command: readonly string[]): void {
  if (command.length) {config[name] = command;} else {delete config[name];}
}

function writeEnvironment(stage: ConfiguredStage): void {
  stage.config.Env = [...stage.environment].map(([key, value]) => key + '=' + value);
}

export function resolveContainerPath(stage: Pick<BuildStage, 'config'>, value: string): string {
  const workdir = typeof stage.config.WorkingDir === 'string' ? stage.config.WorkingDir : '/';
  const fullPath = value.startsWith('/') ? value : workdir.replace(/\/$/, '') + '/' + value;
  const parts: string[] = [];
  for (const part of fullPath.split('/')) {
    if (!part || part === '.') {continue;}
    if (part === '..') {parts.pop();} else {parts.push(part);}
  }
  return '/' + parts.join('/');
}

export function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

export function stringArray(value: Readonly<Record<string, unknown>>, key: string): string[] {
  const result = value[key];
  return Array.isArray(result) ? result.filter((entry): entry is string => typeof entry === 'string') : [];
}

export function dockerfileError(instruction: DockerInstruction, message: string): ImageEngineError {
  return locateError(new DockerfileError('dockerfile parse error on line ' + instruction.line + ': ' + message), linesOf(instruction));
}

export function linesOf(instruction: DockerInstruction): DockerfileLines {
  return { start: instruction.line, end: instruction.endLine ?? instruction.line };
}

export function unknownFlag(instruction: DockerInstruction, flag: string, known: readonly string[]): ImageEngineError {
  const name = flag.split('=', 1)[0]!;
  return dockerfileError(instruction, withSuggestion('unknown flag: ' + name, name.slice(2), known));
}

function unknownInstruction(instruction: DockerInstruction): ImageEngineError {
  const { keyword } = instruction;
  const match = closestName(keyword.toUpperCase(), DOCKERFILE_INSTRUCTIONS);
  return dockerfileError(instruction, 'unknown instruction: ' + keyword
    + (match ? ' (did you mean ' + (keyword === keyword.toLowerCase() ? match.toLowerCase() : match) + '?)' : ''));
}

export function isRecord(value: unknown): value is Record<string, unknown> {return typeof value === 'object' && value !== null && !Array.isArray(value);}
