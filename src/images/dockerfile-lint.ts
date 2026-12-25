import { posix } from 'node:path';
import { dockerfileLinesOf, locateError } from './build-steps.js';
import { quoteGoString, type DockerfileEnvironment } from './dockerfile-words.js';
import { DockerfileError } from './errors.js';
import { matchesOciPlatform, parseOciPlatform } from './platform.js';
import { imageNameProblem } from './reference.js';
import { closestName } from './suggestions.js';
import type { OciPlatform } from './types.js';

export type LintInstruction = Readonly<{
  name: string;
  /** The name as it stands in the file. */
  keyword: string;
  value: string;
  line: number;
  endLine?: number;
  /** The comment lines directly above. */
  comments?: readonly string[];
  /** The line where an instruction ends that has empty lines inside. */
  emptyContinuation?: number;
}>;

export type LintStage = Readonly<{ image: string; name?: string; platform?: string }>;
export type LintBaseImage = Readonly<{ environment: DockerfileEnvironment; platform: OciPlatform;
  /** The instructions that the image adds to a stage with ONBUILD. */
  triggers: readonly string[] }>;

/** What the rules need from the parser of the builder. */
export type LintSource<Instruction extends LintInstruction> = Readonly<{
  text: string;
  instructions: readonly Instruction[];
  /** Reads a FROM instruction without expanding variables. */
  stage: (instruction: Instruction) => LintStage;
  /** Expands the variables of one word, or of the text of a here-document. */
  expand: (word: string, environment: DockerfileEnvironment, isFile?: boolean) => string;
  /** Passes everything in an instruction that can hold variables to `expand`, and yields the variables that it sets. */
  trace: (instruction: Instruction, expand: (word: string, isFile?: boolean) => string) => Iterable<readonly [string, string | undefined]>;
  /** Throws when the name or the platform of a stage is not valid. */
  checkStages: () => void;
  /** The stages and images that an instruction takes files from. */
  imageSources: (instruction: Instruction) => readonly string[];
  /** The files that COPY and ADD take from the build context. */
  contextSources: (instruction: Instruction, environment: DockerfileEnvironment) => readonly string[];
  /** Reads an instruction that ONBUILD adds to a stage. */
  trigger: (text: string, instruction: Instruction) => Instruction;
}>;

export type LintOptions = Readonly<{
  /** Rules to skip or to add, in the form of the `check` directive. It wins over the directive. */
  check?: string | undefined;
  /** The variables that the client and the platform give. */
  arguments: ReadonlyMap<string, string>;
  /** The variables that do not come from the client. */
  defaults: ReadonlyMap<string, string>;
  platform: OciPlatform;
  /** The instructions that the build runs. Leave it out to check all stages. */
  used?: ReadonlySet<LintInstruction> | undefined;
  /** The names of stages and images that the client replaces with a build context. */
  replaced?: (name: string) => boolean;
  /** Returns undefined for an image that is not known. */
  baseImage: (reference: string, platform: string) => Promise<LintBaseImage | undefined>;
  /** Gives a test for the files that `.dockerignore` leaves out. It is not asked for before the images are known. */
  ignored: () => Promise<((path: string) => boolean) | undefined>;
}>;

type LineRange = Readonly<{ start: { line: number }; end: { line: number } }>;
export type DockerfileWarning = Readonly<{ ruleName: string; description: string; url: string; detail: string;
  location: Readonly<{ sourceIndex: number; ranges: readonly LineRange[] }> }>;

const RULE_URL = 'https://docs.docker.com/go/dockerfile/rule/';
const RULES = {
  StageNameCasing: ['Stage names should be lowercase', 'stage-name-casing'],
  FromAsCasing: ["The 'as' keyword should match the case of the 'from' keyword", 'from-as-casing'],
  NoEmptyContinuation: ['Empty continuation lines will become errors in a future release', 'no-empty-continuation'],
  ConsistentInstructionCasing: ['All commands within the Dockerfile should use the same casing (either upper or lower)', 'consistent-instruction-casing'],
  DuplicateStageName: ['Stage names should be unique', 'duplicate-stage-name'],
  ReservedStageName: ['Reserved words should not be used as stage names', 'reserved-stage-name'],
  JSONArgsRecommended: ['JSON arguments recommended for ENTRYPOINT/CMD to prevent unintended behavior related to OS signals', 'json-args-recommended'],
  MaintainerDeprecated: ['The MAINTAINER instruction is deprecated, use a label instead to define an image author', 'maintainer-deprecated'],
  UndefinedArgInFrom: ['FROM command must use declared ARGs', 'undefined-arg-in-from'],
  WorkdirRelativePath: ['Relative workdir without an absolute workdir declared within the build can have unexpected results if the base image changes', 'workdir-relative-path'],
  UndefinedVar: ['Variables should be defined before their use', 'undefined-var'],
  MultipleInstructionsDisallowed: ['Multiple instructions of the same type should not be used in the same stage', 'multiple-instructions-disallowed'],
  LegacyKeyValueFormat: ['Legacy key/value format with whitespace separator should not be used', 'legacy-key-value-format'],
  InvalidBaseImagePlatform: ['Base image platform does not match expected target platform', ''],
  RedundantTargetPlatform: ['Setting platform to predefined $TARGETPLATFORM in FROM is redundant as this is the default behavior', 'redundant-target-platform'],
  SecretsUsedInArgOrEnv: ['Sensitive data should not be used in the ARG or ENV commands', 'secrets-used-in-arg-or-env'],
  InvalidDefaultArgInFrom: ['Default value for global ARG results in an empty or invalid base image name', 'invalid-default-arg-in-from'],
  FromPlatformFlagConstDisallowed: ['FROM --platform flag should not use a constant value', 'from-platform-flag-const-disallowed'],
  CopyIgnoredFile: ['Attempting to Copy file that is excluded by .dockerignore', 'copy-ignored-file'],
  InvalidDefinitionDescription: ['Comment for build stage or argument should follow the format: `# <arg/stage name> <description>`. If this is not '
    + 'intended to be a description comment, add an empty line or comment between the instruction and the comment.', 'invalid-definition-description'],
  ExposeProtoCasing: ['Protocol in EXPOSE instruction should be lowercase', 'expose-proto-casing'],
  ExposeInvalidFormat: ['IP address and host-port mapping should not be used in EXPOSE instruction. This will become an error in a future release',
    'expose-invalid-format'],
} as const;
type RuleName = keyof typeof RULES;
/** These rules only run when a build asks for them. */
const EXPERIMENTAL: ReadonlySet<RuleName> = new Set(['InvalidDefinitionDescription']);

type LintConfig = Readonly<{ skip: ReadonlySet<string>; experimental: ReadonlySet<string>; error: boolean }>;

/** Reads options such as `skip=JSONArgsRecommended,StageNameCasing;error=true`. */
function parseCheck(value: string): LintConfig {
  let skip = new Set<string>();
  let experimental = new Set<string>();
  let error = false;
  for (const part of value.trim() ? value.trim().split(';') : []) {
    const separator = part.indexOf('=');
    if (separator < 0) {throw new DockerfileError('failed to parse check options: invalid check option ' + quoteGoString(part));}
    const key = part.slice(0, separator).trim();
    const text = part.slice(separator + 1).trim();
    const names = new Set(text.split(',').map((name) => name.trim()));
    if (key === 'skip') {skip = names;}
    else if (key === 'experimental') {experimental = names;}
    else if (key !== 'error') {throw new DockerfileError('failed to parse check options: invalid check option ' + quoteGoString(key));}
    else if (/^(?:1|t|true)$/i.test(text)) {error = true;}
    else if (!/^(?:0|f|false)$/i.test(text)) {
      throw new DockerfileError('failed to parse check options: failed to parse check option ' + quoteGoString(part)
        + ': strconv.ParseBool: parsing ' + quoteGoString(text) + ': invalid syntax');
    }
  }
  return { skip, experimental, error };
}

/** The `check` directive has to stand above everything but other directives. */
function checkDirective(text: string): string | undefined {
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const directive = /^\s*#\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!directive) {return undefined;}
    if (directive[1]!.toLowerCase() === 'check') {return directive[2]!.split(/\s/, 1)[0];}
  }
  return undefined;
}

/** Checks the options that a client gives for a whole build. */
export function validateCheckOption(check: string): void {
  try {parseCheck(check);}
  catch (error) {
    if (error instanceof DockerfileError) {throw new DockerfileError(error.message.replace('check options', 'build-arg:BUILDKIT_DOCKERFILE_CHECK'));}
    throw error;
  }
}

/** Tells whether a build has to stop when there are warnings. */
export function failsOnWarnings(text: string, check: string | undefined): boolean {
  return parseCheck(check ?? checkDirective(text) ?? '').error;
}

export function warningsError(warnings: readonly DockerfileWarning[]): DockerfileError {
  return new DockerfileError('lint violation found for rules: ' + [...new Set(warnings.map(({ ruleName }) => ruleName))].join(', '));
}

/** An environment that remembers which of its variables were looked up. */
class TracedEnvironment extends Map<string, string> {
  readonly missing = new Set<string>();
  readonly found = new Set<string>();

  override get(name: string): string | undefined {
    const value = super.get(name);
    (value === undefined ? this.missing : this.found).add(name);
    return value;
  }
}

const COMMON_IMAGES = ['alpine', 'busybox', 'centos', 'debian', 'golang', 'ubuntu', 'fedora'];

type StageState = {
  /** Undefined when the base image is not known. */
  environment: Map<string, string> | undefined;
  declared: Set<string>;
  shell: boolean;
  workdir: boolean;
  once: Map<string, LintInstruction>;
  triggers: string[];
};

/** Finds what BuildKit warns about in a Dockerfile. Warnings that come before an error are added to `warnings`, too. */
export async function dockerfileWarnings<Instruction extends LintInstruction>(source: LintSource<Instruction>, options: LintOptions,
  warnings: DockerfileWarning[] = []): Promise<readonly DockerfileWarning[]> {
  const config = parseCheck(options.check ?? checkDirective(source.text) ?? '');
  const add = (rule: RuleName, detail: string, instruction: LintInstruction, line?: number): void => {
    // A comment above an instruction can change the rules for it.
    const local = instruction.comments?.map((comment) => /^check\s*=\s*(\S+)/i.exec(comment)?.[1]).find((check) => check !== undefined);
    const { skip, experimental } = local ? parseCheckOrNothing(local) : { skip: undefined, experimental: undefined };
    const listed = (first: ReadonlySet<string>, second: ReadonlySet<string> | undefined): boolean =>
      [first, second].some((names) => names?.has('all') || names?.has(rule));
    if (EXPERIMENTAL.has(rule) ? !listed(config.experimental, experimental) : listed(config.skip, skip)) {return;}
    const [description, page] = RULES[rule];
    warnings.push({ ruleName: rule, description, url: page && RULE_URL + page + '/', detail,
      location: { sourceIndex: 0, ranges: lineRanges(line ?? instruction.line, line ?? instruction.endLine ?? instruction.line) } });
  };
  const { instructions } = source;
  for (const instruction of instructions) {
    if (instruction.emptyContinuation) {add('NoEmptyContinuation', 'Empty continuation line', instruction, instruction.emptyContinuation);}
  }
  const firstStage = instructions.findIndex(({ name }) => name === 'FROM');
  for (const instruction of instructions) {checkSpelling(instruction, source, add);}
  const stages = instructions.flatMap((instruction, index) => {
    if (instruction.name !== 'FROM') {return [];}
    const next = instructions.findIndex(({ name }, position) => position > index && name === 'FROM');
    return [{ instruction, ...source.stage(instruction), body: instructions.slice(index + 1, next < 0 ? undefined : next) }];
  });
  checkStageNames(stages, add);
  checkCasing(instructions.slice(firstStage), add);

  const globals = instructions.slice(0, firstStage);
  const defaults = globalArguments(source, globals, new Map(), options.defaults);
  for (const { instruction, image } of stages) {
    const name = expandOrNothing(source, image, defaults);
    if (name !== undefined && imageNameProblem(name) !== undefined) {
      add('InvalidDefaultArgInFrom', 'Default value for ARG ' + image + ' results in empty or invalid base image name', instruction);
    }
  }

  const environment = globalArguments(source, globals, options.arguments, options.defaults);
  const names = new Set([...environment.keys(), ...globals.flatMap((instruction) => [...source.trace(instruction, String)].map(([name]) => name))]);
  const bases = stages.map((stage) => {
    const { instruction } = stage;
    const expandFrom = (word: string): Readonly<{ text: string; variables: TracedEnvironment }> => {
      const variables = new TracedEnvironment(environment);
      const text = expandOrNothing(source, word, variables) ?? '';
      for (const name of variables.missing) {
        if (!names.has(name)) {add('UndefinedArgInFrom', "FROM argument '" + name + "' is not declared" + suggestion(name, names), instruction);}
      }
      return { text, variables };
    };
    const image = expandFrom(stage.image).text;
    const platform = stage.platform === undefined ? undefined : expandFrom(stage.platform);
    if (platform) {checkPlatform(stage, platform.text, platform.variables, environment, add);}
    return { image, platform: platform?.text };
  });
  source.checkStages();

  const isStage = (name: string, before: number): boolean =>
    stages.some((stage, index) => index < before && (stage.name === name.toLowerCase() || String(index) === name));
  const isUsed = (instruction: LintInstruction): boolean => !options.used || options.used.has(instruction);
  const loader = new ImageLoader(options, stages.flatMap(({ name }) => name ?? []));
  for (const [index, { instruction, name, body }] of stages.entries()) {
    if (!isUsed(instruction) || (name && options.replaced?.(name))) {continue;}
    const { image, platform } = bases[index]!;
    if (!isStage(image, index)) {loader.request(image, platform, instruction);}
    for (const command of body) {
      for (const from of source.imageSources(command)) {if (!isStage(from, stages.length)) {loader.request(from, undefined, command);}}
    }
  }
  await loader.finish();
  const ignored = await options.ignored();

  const states = new Map<string, StageState>();
  for (const [index, stage] of stages.entries()) {
    const { instruction, name = '' } = stage;
    const { image, platform } = bases[index]!;
    const isKnown = !name || !options.replaced?.(name);
    const base = isKnown ? states.get(image.toLowerCase()) : undefined;
    const loaded = isKnown && !base ? await loader.find(image, platform) : undefined;
    if (loaded && loaded !== SCRATCH) {checkImagePlatform(image, loaded.platform, platform ? parseOciPlatform(platform) : options.platform, instruction, add);}
    const inherited = (base ?? loaded)?.environment;
    const state: StageState = { environment: inherited && new Map(inherited), declared: new Set(base?.declared), shell: base?.shell ?? false,
      workdir: base?.workdir ?? false, once: new Map(), triggers: [] };
    states.set(String(index), state);
    if (name) {states.set(name.toLowerCase(), state);}
    if (!isUsed(instruction) || !isKnown) {continue;}
    // With an image that defines no variables, PATH still has a value.
    if (state.environment && !state.environment.has('PATH')) {state.environment.set('PATH', '');}
    const triggers = (base ?? loaded)?.triggers.map((text) => source.trigger(text, instruction)) ?? [];
    for (const command of [...triggers, ...stage.body]) {
      if (command.name === 'ONBUILD') {state.triggers.push(command.value);}
      try {checkCommand(command, state, source, environment, options, ignored, add);}
      catch (error) {
        // Without the variables of the base image, a mistake that they cause says nothing.
        if (state.environment) {throw locateError(error, linesOf(command));}
      }
    }
  }
  return warnings;
}

const SCRATCH: LintBaseImage = { environment: new Map(), platform: { os: '', architecture: '' }, triggers: [] };

/** Asks for all images at the same time, and reports the first one in the file that fails. */
class ImageLoader {
  private readonly images = new Map<string, Promise<LintBaseImage | undefined>>();

  constructor(private readonly options: LintOptions, private readonly stageNames: readonly string[]) {}

  request(image: string, platform: string | undefined, instruction: LintInstruction): void {
    const key = image + '\0' + (platform ?? '');
    if (image.toLowerCase() === 'scratch') {this.images.set(key, Promise.resolve(SCRATCH));}
    if (this.images.has(key) || this.options.replaced?.(image)) {return;}
    const load = async (): Promise<LintBaseImage | undefined> => {
      const problem = imageNameProblem(image);
      if (problem) {throw new DockerfileError('failed to parse stage name ' + quoteGoString(image) + ': ' + problem);}
      try {return await this.options.baseImage(image, platform ? platformText(parseOciPlatform(platform)) : platformText(this.options.platform));}
      catch (error) {
        const match = closestName(image, [...this.stageNames, ...COMMON_IMAGES.flatMap((name) => [name, name + ':latest'])]);
        if (match !== undefined && error instanceof Error) {error.message += ' (did you mean ' + match + '?)';}
        throw error;
      }
    };
    const loading = load().catch((error: unknown) => {throw locateError(error, linesOf(instruction));});
    loading.catch(() => undefined);
    this.images.set(key, loading);
  }

  async finish(): Promise<void> {
    await Promise.allSettled(this.images.values());
    for (const image of this.images.values()) {await image;}
  }

  find(image: string, platform: string | undefined): Promise<LintBaseImage | undefined> | undefined {return this.images.get(image + '\0' + (platform ?? ''));}
}

function checkImagePlatform(image: string, actual: OciPlatform, expected: OciPlatform, instruction: LintInstruction, add: Report): void {
  if (matchesOciPlatform({ os: expected.os, architecture: expected.architecture }, { os: actual.os, architecture: actual.architecture })) {return;}
  add('InvalidBaseImagePlatform', 'Base image ' + image + ' was pulled with platform ' + quoteGoString(platformText(actual))
    + ', expected ' + quoteGoString(platformText(expected)) + ' for current build', instruction);
}

/** Expands a word whose mistakes are reported somewhere else. */
function expandOrNothing<Instruction extends LintInstruction>(source: LintSource<Instruction>, word: string,
  environment: DockerfileEnvironment): string | undefined {
  try {return source.expand(word, environment);} catch {return undefined;}
}

type Report = (rule: RuleName, detail: string, instruction: LintInstruction, line?: number) => void;

function parseCheckOrNothing(value: string): Partial<LintConfig> {
  try {return parseCheck(value);} catch {return {};}
}

/** The rules that look at the text of one instruction only. */
function checkSpelling<Instruction extends LintInstruction>(instruction: Instruction, source: LintSource<Instruction>, add: Report): void {
  const { name, keyword } = instruction;
  const describe = (type: string, names: readonly string[]): void => {
    const comment = instruction.comments?.at(-1);
    if (comment === undefined || names.length === 0 || names.includes(comment.split(' ', 1)[0]!)) {return;}
    add('InvalidDefinitionDescription', 'Comment for ' + type + ' should follow the format: `# '
      + (names.length > 1 ? '<arg_key>' : names[0]!) + ' <description>`', instruction);
  };
  if (name === 'MAINTAINER') {add('MaintainerDeprecated', 'Maintainer instruction is deprecated in favor of using label', instruction);}
  if (name === 'ARG') {describe('ARG', [...source.trace(instruction, String)].map(([argument]) => argument));}
  if (name !== 'FROM') {return;}
  const [, as, stage] = /\s(as)\s+(\S+)\s*$/i.exec(instruction.value) ?? [];
  if (!as || !stage) {return;}
  if (stage !== stage.toLowerCase()) {add('StageNameCasing', "Stage name '" + stage + "' should be lowercase", instruction);}
  const lower = keyword === keyword.toLowerCase();
  if ((lower || keyword === keyword.toUpperCase()) && as !== (lower ? as.toLowerCase() : as.toUpperCase())) {
    add('FromAsCasing', "'" + as + "' and '" + keyword + "' keywords' casing do not match", instruction);
  }
  describe('FROM', [stage.toLowerCase()]);
}

function checkStageNames(stages: ReadonlyArray<Readonly<{ instruction: LintInstruction; name?: string }>>, add: Report): void {
  const seen = new Set<string>();
  for (const { instruction, name } of stages) {
    if (!name) {continue;}
    if (name === 'scratch' || name === 'context') {
      add('ReservedStageName', 'Stage name should not use the same name as reserved stage ' + quoteGoString(name), instruction);
    }
    if (seen.has(name)) {add('DuplicateStageName', 'Duplicate stage name ' + quoteGoString(name) + ', stage names should be unique', instruction);}
    seen.add(name);
  }
}

function checkCasing(instructions: readonly LintInstruction[], add: Report): void {
  const isLower = (keyword: string): boolean => keyword === keyword.toLowerCase();
  const isUpper = (keyword: string): boolean => keyword === keyword.toUpperCase();
  const lowercase = instructions.filter(({ keyword }) => isLower(keyword)).length > instructions.filter(({ keyword }) => isUpper(keyword)).length;
  for (const instruction of instructions) {
    if (lowercase ? isLower(instruction.keyword) : isUpper(instruction.keyword)) {continue;}
    add('ConsistentInstructionCasing', "Command '" + instruction.keyword + "' should match the case of the command majority ("
      + (lowercase ? 'lowercase' : 'uppercase') + ')', instruction);
  }
}

function checkPlatform(stage: LintStage & Readonly<{ instruction: LintInstruction }>, text: string, variables: TracedEnvironment,
  environment: DockerfileEnvironment, add: Report): void {
  if (variables.found.size === 1 && !variables.missing.size && variables.found.has('TARGETPLATFORM') && text === environment.get('TARGETPLATFORM')) {
    add('RedundantTargetPlatform', 'Setting platform to predefined ' + stage.platform + ' in FROM is redundant as this is the default behavior', stage.instruction);
  }
  if (variables.found.size || variables.missing.size) {return;}
  let platform: OciPlatform;
  try {platform = parseOciPlatform(text);} catch {return;}
  if (stage.name && (stage.name.includes(platform.os) || stage.name.includes(platform.architecture))) {return;}
  add('FromPlatformFlagConstDisallowed', 'FROM --platform flag should not use constant value ' + quoteGoString(text), stage.instruction);
}

/** The rules for the instructions that a stage runs. They follow the variables of the stage. */
function checkCommand<Instruction extends LintInstruction>(instruction: Instruction, state: StageState, source: LintSource<Instruction>,
  globals: DockerfileEnvironment, options: LintOptions, ignored: ((path: string) => boolean) | undefined, add: Report): void {
  const { name, value } = instruction;
  const expand = (word: string, isFile?: boolean): string => {
    const variables = new TracedEnvironment(state.environment);
    try {return source.expand(word, variables, isFile);}
    finally {
      for (const missing of state.environment ? variables.missing : []) {
        if (state.declared.has(missing)) {continue;}
        add('UndefinedVar', "Usage of undefined variable '$" + missing + "'" + suggestion(missing, state.environment!.keys(), '$'), instruction);
      }
    }
  };
  const isAssignment = name === 'ENV' || name === 'ARG';
  if ((name === 'ENV' || name === 'LABEL') && !/^(?:"[^"]*"|'[^']*'|[^\s"'=])+=/.test(value)) {
    add('LegacyKeyValueFormat', '"' + instruction.keyword + ' key=value" should be used instead of legacy "' + instruction.keyword + ' key value" format', instruction);
  }
  for (const [key, item] of source.trace(instruction, expand)) {
    if (isAssignment && holdsSecret(key)) {
      add('SecretsUsedInArgOrEnv', 'Do not use ARG or ENV instructions for sensitive data (' + name + ' ' + quoteGoString(key) + ')', instruction);
    }
    if (name === 'ENV') {state.environment?.set(key, item ?? ''); continue;}
    // A value from the client takes the place of the default, which is then not read.
    const selected = options.arguments.get(key) ?? (item === undefined ? globals.get(key) : expand(item));
    state.declared.add(key);
    if (selected !== undefined) {state.environment?.set(key, selected);}
  }
  if (name === 'WORKDIR') {
    const path = source.expand(value, state.environment ?? new Map());
    if (!state.workdir && !path.startsWith('/')) {
      add('WorkdirRelativePath', 'Relative workdir ' + quoteGoString(path) + ' can have unexpected results if the base image changes', instruction);
    }
    state.workdir = true;
  }
  if (name === 'SHELL') {state.shell = true;}
  if (['CMD', 'ENTRYPOINT', 'HEALTHCHECK'].includes(name)) {
    const previous = state.once.get(name);
    if (previous) {
      add('MultipleInstructionsDisallowed', 'Multiple ' + instruction.keyword
        + ' instructions should not be used in the same stage because only the last one will be used', previous);
    }
    state.once.set(name, instruction);
  }
  if ((name === 'CMD' || name === 'ENTRYPOINT') && !state.shell && !isJsonList(value)) {
    add('JSONArgsRecommended', 'JSON arguments recommended for ' + instruction.keyword + ' to prevent unintended behavior related to OS signals', instruction);
  }
  if (name === 'EXPOSE') {checkPorts(source.expand(value, state.environment ?? new Map()).split(/\s+/).filter(Boolean), instruction, add);}
  if ((name === 'COPY' || name === 'ADD') && ignored) {
    for (const path of source.contextSources(instruction, state.environment ?? new Map())) {
      const file = posix.normalize(path).replace(/(.)\/$/, '$1');
      if (ignored(file)) {
        add('CopyIgnoredFile', 'Attempting to ' + (name === 'ADD' ? 'Add' : 'Copy') + ' file ' + quoteGoString(file) + ' that is excluded by .dockerignore', instruction);
      }
    }
  }
}

function checkPorts(ports: readonly string[], instruction: LintInstruction, add: Report): void {
  for (const port of ports) {
    const separator = port.lastIndexOf('/');
    const protocol = separator < 0 ? '' : port.slice(separator + 1);
    if (protocol !== protocol.toLowerCase()) {add('ExposeProtoCasing', "Defined protocol '" + port + "' in EXPOSE instruction should be lowercase", instruction);}
    if ((separator < 0 ? port : port.slice(0, separator)).includes(':')) {
      add('ExposeInvalidFormat', "EXPOSE instruction should not define an IP address or host-port mapping, found '" + port + "'", instruction);
    }
  }
}

function holdsSecret(name: string): boolean {
  return /(?:_|^)(?:apikey|auth|credentials?|key|password|pword|passwd|secret|token)(?:_|$)/i.test(name) && !/(?:_|^)(?:public|file|version)(?:_|$)/i.test(name);
}

function isJsonList(value: string): boolean {
  try {return Array.isArray(JSON.parse(value));} catch {return false;}
}

function globalArguments<Instruction extends LintInstruction>(source: LintSource<Instruction>, instructions: readonly Instruction[],
  supplied: ReadonlyMap<string, string>, defaults: ReadonlyMap<string, string>): Map<string, string> {
  const environment = new Map(defaults);
  for (const instruction of instructions) {
    for (const [name, value] of source.trace(instruction, String)) {
      const selected = supplied.get(name) ?? (value === undefined ? undefined : expandOrNothing(source, value, environment));
      if (selected !== undefined) {environment.set(name, selected);}
    }
  }
  return environment;
}

function platformText({ os, architecture, variant }: OciPlatform): string {
  return [os, architecture, variant].filter(Boolean).join('/');
}

function suggestion(name: string, known: Iterable<string>, prefix = ''): string {
  const match = closestName(name, known);
  return match === undefined ? '' : ' (did you mean ' + prefix + match + '?)';
}

function linesOf({ line, endLine }: LintInstruction): Readonly<{ start: number; end: number }> {
  return { start: line, end: endLine ?? line };
}

function lineRanges(start: number, end: number): LineRange[] {
  return Array.from({ length: Math.max(end - start, 0) + 1 }, (_item, index) => ({ start: { line: start + index }, end: { line: start + index } }));
}

/** The answer to a client that only wants a file to be checked. */
export function lintResult(source: string, filename: string, warnings: readonly DockerfileWarning[], error?: unknown): Readonly<Record<string, Buffer>> {
  const lines = dockerfileLinesOf(error);
  const message = error instanceof Error ? error.message : String(error);
  const result = { warnings, sources: [{ filename, data: Buffer.from(source).toString('base64') }],
    ...(error === undefined ? {} : { buildError: { message,
      ...(lines ? { location: { sourceIndex: 0, ranges: lineRanges(lines.start, lines.end) } } : {}) } }) };
  const text = warnings.map((warning) => '\nWARNING: ' + warning.ruleName + ' - ' + warning.url + '\n' + warning.detail + '\n').join('')
    + (error === undefined ? '' : message + '\n');
  return { 'result.json': Buffer.from(JSON.stringify(result, null, 2)), 'result.txt': Buffer.from(text),
    'result.statuscode': Buffer.from(warnings.length || error !== undefined ? '1' : '0'), version: Buffer.from('1.0.0') };
}
