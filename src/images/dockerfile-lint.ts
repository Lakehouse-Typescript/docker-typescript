type Instruction = Readonly<{ name: string; value: string; line: number }>;
export type DockerfileWarning = { ruleName: string; description: string; url: string; detail: string;
  location: { sourceIndex: number; ranges: Array<{ start: { line: number }; end: { line: number } }> } };

const rules: Record<string, readonly [string, string]> = {
  StageNameCasing: ['Stage names should be lowercase', 'stage-name-casing'],
  FromAsCasing: ["The 'as' keyword should match the case of the 'from' keyword", 'from-as-casing'],
  DuplicateStageName: ['Stage names should be unique', 'duplicate-stage-name'],
  ReservedStageName: ['Reserved words should not be used as stage names', 'reserved-stage-name'],
  JSONArgsRecommended: ['JSON arguments recommended for ENTRYPOINT/CMD to prevent unintended behavior related to OS signals', 'json-args-recommended'],
  MaintainerDeprecated: ['The MAINTAINER instruction is deprecated, use a label instead to define an image author', 'maintainer-deprecated'],
  UndefinedArgInFrom: ['FROM command must use declared ARGs', 'undefined-arg-in-from'],
  WorkdirRelativePath: ['Relative workdir without an absolute workdir declared within the build can have unexpected results if the base image changes', 'workdir-relative-path'],
  MultipleInstructionsDisallowed: ['Multiple instructions of the same type should not be used in the same stage', 'multiple-instructions-disallowed'],
  LegacyKeyValueFormat: ['Legacy key/value format with whitespace separator should not be used', 'legacy-key-value-format'],
  SecretsUsedInArgOrEnv: ['Sensitive data should not be used in the ARG or ENV commands', 'secrets-used-in-arg-or-env'],
  RedundantTargetPlatform: ['Setting platform to predefined $TARGETPLATFORM in FROM is redundant as this is the default behavior', 'redundant-target-platform'],
};

export function dockerfileWarnings(source: string, instructions: readonly Instruction[],
  options: Readonly<Record<string, string>>): DockerfileWarning[] {
  const lines = source.split(/\r?\n/);
  const check = /^\s*#\s*check\s*=\s*(\S+)/im.exec(source)?.[1] ?? options['build-arg:BUILDKIT_DOCKERFILE_CHECK'] ?? '';
  const skip = new Set(/(?:^|;)skip=([^;]+)/.exec(check)?.[1]?.split(',') ?? []);
  const warnings: DockerfileWarning[] = [];
  const add = (ruleName: string, detail: string, line: number): void => {
    const rule = rules[ruleName];
    if (!rule || skip.has('all') || skip.has(ruleName)) {return;}
    warnings.push({ ruleName, description: rule[0], url: 'https://docs.docker.com/go/dockerfile/rule/' + rule[1] + '/',
      detail, location: { sourceIndex: 0, ranges: [{ start: { line }, end: { line } }] } });
  };
  const globals = new Set(['BUILDPLATFORM', 'BUILDOS', 'BUILDARCH', 'BUILDVARIANT', 'TARGETPLATFORM',
    'TARGETOS', 'TARGETARCH', 'TARGETVARIANT', 'TARGETSTAGE']);
  const stages = new Set<string>();
  const once = new Map<string, number>();
  let inStage = false;
  let workdirSet = false;
  let shellSet = false;
  for (const instruction of instructions) {
    const { name, value, line } = instruction;
    if (name === 'ARG' && !inStage) {globals.add(value.split('=')[0]!.trim());}
    if (name === 'FROM') {
      inStage = true;
      workdirSet = false;
      shellSet = false;
      once.clear();
      const original = /^\s*(\S+)/.exec(lines[line - 1] ?? '')?.[1] ?? 'FROM';
      const alias = /\s+(as)\s+(\S+)\s*$/i.exec(value);
      if (alias) {
        const keyword = alias[1]!;
        const stage = alias[2]!;
        if (stage !== stage.toLowerCase()) {add('StageNameCasing', "Stage name '" + stage + "' should be lowercase", line);}
        if ((original === original.toUpperCase()) !== (keyword === keyword.toUpperCase())
          || (original !== original.toUpperCase() && original !== original.toLowerCase())) {
          add('FromAsCasing', "'" + keyword + "' and '" + original + "' keywords' casing do not match", line);
        }
        const normalized = stage.toLowerCase();
        if (normalized === 'scratch' || normalized === 'context') {
          add('ReservedStageName', 'Stage name should not use the same name as reserved stage ' + JSON.stringify(normalized), line);
        }
        if (stages.has(normalized)) {add('DuplicateStageName', 'Duplicate stage name ' + JSON.stringify(normalized) + ', stage names should be unique', line);}
        stages.add(normalized);
      }
      for (const match of value.matchAll(/\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*)/g)) {
        const arg = match[1]!;
        if (!globals.has(arg)) {add('UndefinedArgInFrom', "FROM argument '" + arg + "' is not declared", line);}
      }
      if (/^--platform=\$\{?TARGETPLATFORM\}?(?:\s|$)/.test(value)) {
        add('RedundantTargetPlatform', 'Setting platform to predefined $TARGETPLATFORM in FROM is redundant as this is the default behavior', line);
      }
    }
    if (name === 'MAINTAINER') {add('MaintainerDeprecated', 'Maintainer instruction is deprecated in favor of using label', line);}
    if ((name === 'ENV' || name === 'LABEL') && !value.split(/\s/)[0]?.includes('=')) {
      add('LegacyKeyValueFormat', '"' + name + ' key=value" should be used instead of legacy "' + name + ' key value" format', line);
    }
    if (name === 'ARG' || name === 'ENV') {
      const keys = name === 'ARG' ? [value.split('=')[0]!.trim()]
        : value.split(/\s+/).map((part) => part.split('=')[0]!).filter(Boolean);
      for (const key of keys) {
        if (/(?:_|^)(?:apikey|auth|credentials?|key|password|pword|passwd|secret|token)(?:_|$)/i.test(key)
          && !/(?:_|^)(?:public|file|version)(?:_|$)/i.test(key)) {
          add('SecretsUsedInArgOrEnv', 'Do not use ARG or ENV instructions for sensitive data (' + name + ' ' + JSON.stringify(key) + ')', line);
        }
      }
    }
    if (name === 'WORKDIR' && !workdirSet) {
      if (!value.startsWith('/')) {add('WorkdirRelativePath', 'Relative workdir ' + JSON.stringify(value) + ' can have unexpected results if the base image changes', line);}
      workdirSet = true;
    }
    if (name === 'SHELL') {shellSet = true;}
    if (['CMD', 'ENTRYPOINT', 'HEALTHCHECK'].includes(name)) {
      const previous = once.get(name);
      if (previous !== undefined) {
        add('MultipleInstructionsDisallowed', 'Multiple ' + name + ' instructions should not be used in the same stage because only the last one will be used', previous);
      }
      once.set(name, line);
    }
    if ((name === 'CMD' || name === 'ENTRYPOINT') && !value.trimStart().startsWith('[') && !shellSet) {
      add('JSONArgsRecommended', 'JSON arguments recommended for ' + name + ' to prevent unintended behavior related to OS signals', line);
    }
  }
  warnings.sort((left, right) => {
    const first = left.location as { ranges: Array<{ start: { line: number } }> };
    const second = right.location as { ranges: Array<{ start: { line: number } }> };
    return first.ranges[0]!.start.line - second.ranges[0]!.start.line;
  });
  return warnings;
}

export function lintDockerfile(source: string, instructions: readonly Instruction[], filename: string,
  options: Readonly<Record<string, string>>): Readonly<Record<string, Buffer>> {
  const warnings = dockerfileWarnings(source, instructions, options);
  const result = { warnings, sources: [{ filename, data: Buffer.from(source).toString('base64') }] };
  const text = warnings.map((warning) => '\nWARNING: ' + warning.ruleName + ' - ' + warning.url + '\n' + warning.detail + '\n').join('');
  return { 'result.json': Buffer.from(JSON.stringify(result, null, 2)), 'result.txt': Buffer.from(text),
    'result.statuscode': Buffer.from(warnings.length ? '1' : '0'), version: Buffer.from('1.0.0') };
}

export function dockerfileLintError(source: string, filename: string, error: unknown): Readonly<Record<string, Buffer>> {
  const message = error instanceof Error ? error.message : String(error);
  const line = Number(/\bline (\d+)\b/i.exec(message)?.[1] ?? 1);
  const result = { warnings: [], sources: [{ filename, data: Buffer.from(source).toString('base64') }],
    buildError: { message, location: { sourceIndex: 0, ranges: [{ start: { line }, end: { line } }] } } };
  return { 'result.json': Buffer.from(JSON.stringify(result, null, 2)), 'result.txt': Buffer.from(message + '\n'),
    'result.statuscode': Buffer.from('1'), version: Buffer.from('1.0.0') };
}
