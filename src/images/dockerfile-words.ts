import { DockerfileError } from './errors.js';

/**
 * The word rules of a Dockerfile. An instruction is first split into raw words, which keep their quotes and escapes.
 * Each word is then expanded exactly once, so a substituted value is never read as Dockerfile text again.
 */
export type DockerfileEnvironment = ReadonlyMap<string, string>;

export type ExpandOptions = Readonly<{
  escape?: string;
  /** A here-document keeps its quotes: they are part of the file. */
  keepQuotes?: boolean;
  /** For text that a person reads: quotes stay visible, and so does a variable without a value. */
  display?: boolean;
}>;

/**
 * Docker names the file in front of these errors: its parser reports them before it looks at the instructions.
 * @internal
 */
export class DockerfileSyntaxError extends DockerfileError {}

const DEFAULT_ESCAPE = '\\';
const SPECIAL_PARAMETERS = new Set(['@', '*', '#', '?', '-', '$', '!']);

/** Replaces the variables of one word and removes its quotes and escapes. */
export function expandWord(word: string, environment: DockerfileEnvironment, options: ExpandOptions = {}): string {
  return new WordExpander(word, environment, options).expand().text;
}

/** Expands like expandWord, then splits at the white space that no quote or escape protects. */
export function expandWords(word: string, environment: DockerfileEnvironment, options: ExpandOptions = {}): string[] {
  return new WordExpander(word, environment, options).expand().words;
}

type Expansion = Readonly<{ text: string; words: string[] }>;

class WordExpander {
  private readonly characters: readonly string[];
  private readonly escape: string;
  private readonly keepQuotes: boolean;
  private readonly display: boolean;
  private position = 0;

  constructor(private readonly source: string, private readonly environment: DockerfileEnvironment, options: ExpandOptions) {
    this.characters = [...source];
    this.escape = options.escape ?? DEFAULT_ESCAPE;
    this.keepQuotes = options.keepQuotes === true;
    this.display = options.display === true;
  }

  expand(): Expansion {
    try {return this.readUntil(undefined, false);}
    catch (error) {
      if (!(error instanceof DockerfileError)) {throw error;}
      throw new DockerfileError('failed to process ' + JSON.stringify(this.source) + ': ' + error.message, { cause: error });
    }
  }

  private peek(): string | undefined {return this.characters[this.position];}

  private readUntil(stop: string | undefined, keepEscapes: boolean): Expansion {
    let text = '';
    const words = new WordList();
    for (let character = this.peek(); character !== undefined; character = this.peek()) {
      if (stop !== undefined && character === stop) {
        this.position += 1;
        return { text, words: words.finish() };
      }
      if (!this.keepQuotes && character === "'") {
        const quoted = this.readSingleQuotes();
        text += quoted;
        words.addProtected(quoted);
      } else if (!this.keepQuotes && character === '"') {
        const quoted = this.readDoubleQuotes(keepEscapes);
        text += quoted;
        words.addProtected(quoted);
      } else if (character === '$') {
        const value = this.readVariable();
        text += value;
        words.add(value);
      } else {
        this.position += 1;
        if (character !== this.escape) {text += character; words.add(character); continue;}
        if (keepEscapes) {text += character; words.addProtected(character);}
        const escaped = this.peek();
        if (escaped === undefined) {break;}
        this.position += 1;
        text += escaped;
        words.addProtected(escaped);
      }
    }
    if (stop !== undefined) {throw new DockerfileError('unexpected end of statement while looking for matching ' + stop);}
    return { text, words: words.finish() };
  }

  private readSingleQuotes(): string {
    const end = this.characters.indexOf("'", this.position + 1);
    if (end < 0) {throw new DockerfileError('unexpected end of statement while looking for matching single-quote');}
    const content = this.characters.slice(this.position + 1, end).join('');
    this.position = end + 1;
    return this.display ? "'" + content + "'" : content;
  }

  private readDoubleQuotes(keepEscapes: boolean): string {
    this.position += 1;
    let content = '';
    for (let character = this.peek(); character !== undefined; character = this.peek()) {
      if (character === '"') {this.position += 1; return this.display ? '"' + content + '"' : content;}
      if (character === '$') {content += this.readVariable(); continue;}
      this.position += 1;
      if (character !== this.escape) {content += character; continue;}
      if (keepEscapes) {content += character;}
      const escaped = this.peek();
      if (escaped === undefined) {break;}
      // Inside double quotes only these three characters can be escaped.
      if (escaped === '"' || escaped === '$' || escaped === this.escape) {content += escaped; this.position += 1;}
      else if (!keepEscapes) {content += character;}
    }
    throw new DockerfileError('unexpected end of statement while looking for matching double-quote');
  }

  private readVariable(): string {
    this.position += 1;
    if (this.peek() !== '{') {
      const name = this.readName();
      return name ? this.environment.get(name) ?? (this.display ? '$' + name : '') : '$';
    }
    this.position += 1;
    if (this.peek() === undefined) {throw new DockerfileError("syntax error: missing '}'");}
    if (this.peek() === '{' || this.peek() === '}' || this.peek() === ':') {throw new DockerfileError('syntax error: bad substitution');}
    const name = this.readName();
    const value = this.environment.get(name);
    if (this.display && value === undefined) {
      const start = this.position;
      this.readOperand('}', true);
      return '${' + name + this.characters.slice(start, this.position).join('');
    }
    let operator = this.peek();
    if (operator !== undefined) {this.position += 1;}
    if (operator === '}') {return value ?? '';}
    if (operator === '/') {return this.replacePattern(value ?? '');}
    let modifier = operator ?? '';
    const emptyIsUnset = operator === ':';
    if (emptyIsUnset) {
      operator = this.peek();
      if (operator !== undefined) {this.position += 1;}
      modifier += operator ?? '';
    }
    const isPattern = operator === '#' || operator === '%';
    if (operator === undefined || !['+', '-', '?', '#', '%'].includes(operator) || (emptyIsUnset && isPattern)) {
      throw new DockerfileError('unsupported modifier (' + (modifier || '\uFFFD') + ') in substitution');
    }
    const word = this.readOperand('}', isPattern);
    const missing = value === undefined || (emptyIsUnset && value === '');
    switch (operator) {
      case '-': return missing ? word : value;
      case '+': return missing ? '' : word;
      case '?':
        if (!missing) {return value;}
        throw new DockerfileError(name + ': ' + (word || 'is not allowed to be ' + (value === undefined ? 'unset' : 'empty')));
      default: {
        const longest = word.startsWith(operator);
        const pattern = longest ? word.slice(1) : word;
        return operator === '#' ? removePrefix(value ?? '', pattern, longest) : removeSuffix(value ?? '', pattern, longest);
      }
    }
  }

  private replacePattern(value: string): string {
    const all = this.peek() === '/';
    if (all) {this.position += 1;}
    const pattern = this.readOperand('/', true);
    const replacement = this.readOperand('}', true);
    return value.replace(new RegExp(patternSource(pattern, true), all ? 'gsu' : 'su'), () => replacement);
  }

  private readOperand(stop: string, keepEscapes: boolean): string {
    try {return this.readUntil(stop, keepEscapes).text;}
    catch (error) {
      if (error instanceof DockerfileError && this.peek() === undefined) {
        throw new DockerfileError("syntax error: missing '" + stop + "'" + (stop === '/' ? ' in ${}' : ''), { cause: error });
      }
      throw error;
    }
  }

  private readName(): string {
    const first = this.peek();
    if (first === undefined) {return '';}
    if (SPECIAL_PARAMETERS.has(first)) {this.position += 1; return first;}
    const allowed = /\p{Nd}/u.test(first) ? /\p{Nd}/u : /[\p{L}\p{Nd}_]/u;
    let name = '';
    for (let character = this.peek(); character !== undefined && allowed.test(character); character = this.peek()) {
      name += character;
      this.position += 1;
    }
    return name;
  }
}

class WordList {
  private readonly words: string[] = [];
  private current = '';
  private started = false;

  /** Adds text whose white space separates words. */
  add(text: string): void {
    for (const character of text) {
      if (isSpace(character)) {this.finishWord();}
      else {this.current += character; this.started = true;}
    }
  }

  /** Adds quoted or escaped text. An empty quoted text is a word as well. */
  addProtected(text: string): void {this.current += text; this.started = true;}

  finish(): string[] {this.finishWord(); return this.words;}

  private finishWord(): void {
    if (this.started) {this.words.push(this.current);}
    this.current = '';
    this.started = false;
  }
}

function removePrefix(value: string, pattern: string, longest: boolean): string {
  return value.replace(new RegExp('^(?:' + patternSource(pattern, longest) + ')', 'su'), '');
}

function removeSuffix(value: string, pattern: string, longest: boolean): string {
  const suffix = new RegExp('^(?:' + patternSource(pattern, true) + ')$', 'su');
  const characters = [...value];
  // The shortest suffix is the last position that matches, the longest is the first.
  for (let step = 0; step <= characters.length; step += 1) {
    const start = longest ? step : characters.length - step;
    if (suffix.test(characters.slice(start).join(''))) {return characters.slice(0, start).join('');}
  }
  return value;
}

/** Translates a shell pattern with `*`, `?` and escapes into a regular expression. */
function patternSource(pattern: string, longest: boolean): string {
  let source = '';
  const characters = [...pattern];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (character === '*') {source += longest ? '.*' : '.*?'; continue;}
    if (character === '?') {source += '.'; continue;}
    if (character === '\\') {
      index += 1;
      const escaped = characters[index];
      if (escaped === undefined || !'*?\\/}'.includes(escaped)) {
        throw new DockerfileError('invalid pattern (' + pattern + ") in substitution: invalid escape '\\" + (escaped ?? '\uFFFD') + "'");
      }
      source += quoteForExpression(escaped);
      continue;
    }
    source += quoteForExpression(character);
  }
  return source;
}

function quoteForExpression(character: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(character) ? '\\' + character : character;
}

/** Splits the leading `--name=value` flags of an instruction from its arguments. Quotes and escapes of a flag are removed. */
export function splitFlags(value: string): Readonly<{ flags: readonly string[]; rest: string }> {
  const flags: string[] = [];
  let position = 0;
  while (position < value.length) {
    while (position < value.length && isSpace(value[position]!)) {position += 1;}
    if (!value.startsWith('--', position)) {break;}
    let flag = '';
    let quote = '';
    for (; position < value.length; position += 1) {
      const character = value[position]!;
      if (character === '\\') {
        position += 1;
        flag += value[position] ?? '';
      } else if (quote) {
        if (character === quote) {quote = '';}
        else {flag += character;}
      } else if (character === '"' || character === "'") {quote = character;}
      else if (isSpace(character)) {break;}
      else {flag += character;}
    }
    if (flag === '--') {break;}
    flags.push(flag);
  }
  return { flags, rest: value.slice(position).trim() };
}

/** Splits at white space only. Quotes have no meaning here, as in COPY, EXPOSE and FROM. */
export function splitArguments(value: string): string[] {
  return value.split(/\s+/u).filter(Boolean);
}

/**
 * Splits like a shell, but keeps the quotes and escapes in the words. For here-documents, white space after `<<` belongs
 * to the word, and a line with an open quote has no words.
 */
export function splitQuotedWords(value: string, escape = DEFAULT_ESCAPE, heredocs = false): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (!quote && isSpace(character)) {
      if (word) {words.push(word);}
      word = '';
      continue;
    }
    word += character;
    if (heredocs && !quote && character === '<' && value[index + 1] === '<') {
      const [marker] = /^<\s*/u.exec(value.slice(index + 1))!;
      word += marker;
      index += marker.length;
    } else if (character === escape && quote !== "'") {
      index += 1;
      word += value[index] ?? '';
    } else if (quote) {
      if (character === quote) {quote = '';}
    } else if (character === '"' || character === "'") {quote = character;}
  }
  if (heredocs && quote) {return [];}
  if (word) {words.push(word);}
  return words;
}

/** What a here-document marker says, such as `<<EOF` or `<<-"EOF"`. Quotes in the marker keep variables in the document as they are. */
export type HeredocMarker = Readonly<{ marker: string; delimiter: string; stripTabs: boolean; expand: boolean }>;

/** Reads a word as a here-document marker. The marker has to be the whole word, so `$((1<<10))` and `<<<text` are none. */
export function parseHeredocMarker(word: string): HeredocMarker | undefined {
  const [, dash, name = ''] = /^\d*<<(-?)\s*([^<]*)$/u.exec(word) ?? [];
  if (!name) {return undefined;}
  // Markers have no variables. The stand-in keeps the dollar signs out of the expansion.
  const names = expandWords(name.replaceAll('$', '\uE000'), new Map()).map((item) => item.replaceAll('\uE000', '$'));
  if (names.length !== 1) {return undefined;}
  const quotes = (text: string): number => text.split(/['"]/).length;
  return { marker: word, delimiter: names[0]!, stripTabs: dash === '-', expand: quotes(names[0]!) === quotes(name) };
}

/** Finds the here-document markers of a line. */
export function findHeredocMarkers(line: string): HeredocMarker[] {
  return splitQuotedWords(line, DEFAULT_ESCAPE, true).flatMap((word) => parseHeredocMarker(word) ?? []);
}

/** Reads `name=value …` or the older `name value` form of ENV and LABEL. Names and values are still raw words. */
export function parseNameValues(instruction: string, value: string, escape = DEFAULT_ESCAPE): Array<readonly [string, string]> {
  const words = splitQuotedWords(value, escape);
  if (!words.length) {return [];}
  if (!words[0]!.includes('=')) {
    const match = /^(\S+)\s+(\S[\s\S]*)$/u.exec(value.trim());
    if (!match) {throw new DockerfileSyntaxError(instruction + ' must have two arguments');}
    return [[match[1]!, match[2]!]];
  }
  return words.map((word) => {
    const separator = word.indexOf('=');
    if (separator < 0) {
      throw new DockerfileSyntaxError("Syntax error - can't find = in " + JSON.stringify(word) + '. Must be of the form: name=value');
    }
    return [word.slice(0, separator), word.slice(separator + 1)] as const;
  });
}

/** Reads the `["a", "b"]` form. Returns undefined for any text that is not a JSON array: Docker reads that as a shell command. */
export function parseJsonForm(value: string): readonly string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) {return undefined;}
  let parsed: unknown;
  try {parsed = JSON.parse(trimmed) as unknown;}
  catch {return undefined;}
  if (!Array.isArray(parsed)) {return undefined;}
  if (!parsed.every((item): item is string => typeof item === 'string')) {
    throw new DockerfileSyntaxError('when using JSON array syntax, arrays must be comprised of strings only');
  }
  return parsed;
}

function isSpace(character: string): boolean {
  return /\s/u.test(character);
}

/** Quotes text as Go does, which is how Docker shows commands in its messages. */
export function quoteGoString(text: string): string {
  const names: Readonly<Record<string, string>> = { '\x07': '\\a', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '"': '\\"', '\\': '\\\\' };
  return '"' + text.replace(/[\x00-\x1f"\\\x7f]/g, (character) => names[character]
    ?? '\\x' + character.charCodeAt(0).toString(16).padStart(2, '0')) + '"';
}
