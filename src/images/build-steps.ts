import type { ImagePullProgress } from './types.js';
import { expandWord, type DockerfileEnvironment } from './dockerfile-words.js';

/** One entry in the progress display of a build client. */
export interface BuildStep {
  log(text: string, stream: 1 | 2): void;
  /** Reports a part of the step, such as the download of one layer. */
  report(part: BuildStepPart): void;
  /** Ends the step. Only the first call counts. */
  end(result?: BuildStepResult): void;
}

export type BuildStepPart = Readonly<{ id: string; current?: number; total?: number; done?: boolean }>;
export type BuildStepResult = Readonly<{ cached?: boolean; error?: unknown }>;

export interface BuildStepReporter {
  /** Starts a step. A key that was used before gives a step that shows nothing, because the client knows it already. */
  begin(key: string, name: string): BuildStep;
}

/** Runs an operation as one step of the display. */
export async function reportStep<T>(reporter: BuildStepReporter | undefined, key: string, name: string,
  run: (step: BuildStep | undefined) => Promise<T>): Promise<T> {
  const step = reporter?.begin(key, name);
  try {
    const result = await run(step);
    step?.end();
    return result;
  } catch (error) {
    step?.end({ error });
    throw error;
  }
}

/** Notes the steps that it passes on, so that a later build with the same result can show them again. */
export class RecordedSteps implements BuildStepReporter {
  readonly shown: Array<Readonly<{ key: string; name: string }>> = [];

  constructor(private readonly reporter: BuildStepReporter) {}

  begin(key: string, name: string): BuildStep {
    if (!this.shown.some((step) => step.key === key)) {this.shown.push({ key, name });}
    return this.reporter.begin(key, name);
  }

  replay(steps: ReadonlyArray<Readonly<{ key: string; name: string }>>): void {
    for (const { key, name } of steps) {this.begin(key, name).end({ cached: true });}
  }
}

/** Shows the download of an image as the parts of a step. */
export function reportDownload(step: BuildStep | undefined, event: ImagePullProgress): void {
  if (!step || !event.id) {return;}
  if (event.progressDetail) {step.report({ id: 'sha256:' + event.id, ...event.progressDetail });}
  else if (event.status === 'Pull complete') {step.report({ id: 'sha256:' + event.id, done: true });}
}

/** Names the steps of one stage the way BuildKit does: `[linux/amd64 base 2/3] RUN make`. */
export class StageSteps {
  private started = 0;

  constructor(private readonly reporter: BuildStepReporter,
    private readonly stage: Readonly<{ key: string; name: string; platform?: string }>, private total: number) {}

  /** Makes room for the steps that the base image adds with ONBUILD. */
  extend(count: number): void {this.total += count;}

  begin(command: string, sharedKey?: string): BuildStep {
    this.started += 1;
    const { platform, name, key } = this.stage;
    const position = String(this.started).padStart(String(this.total).length) + '/' + this.total;
    return this.reporter.begin(sharedKey ?? key + ':' + this.started, '[' + [platform, name, position].filter(Boolean).join(' ') + '] ' + command);
  }
}

/** The text of an instruction in the progress display, with the variables that have a value. */
export function displayInstruction(name: string, value: string, environment: DockerfileEnvironment,
  options: Readonly<{ escape?: string; script?: string }> = {}): string {
  const text = name + ' ' + value + (options.script === undefined ? '' : ' (' + summarizeScript(options.script) + ')');
  try {
    return expandWord(text, environment, { ...(options.escape ? { escape: options.escape } : {}), display: name === 'RUN' });
  } catch {return text;}
}

function summarizeScript(script: string): string {
  const [first = '', ...rest] = script.trim().split('\n');
  return first + (rest.length ? '...' : '');
}

export type DockerfileLines = Readonly<{ start: number; end: number }>;
const errorLines = new WeakMap<Error, DockerfileLines>();

/** Remembers which lines of the Dockerfile an error is about. The first, most exact place wins. */
export function locateError<T>(error: T, lines: DockerfileLines): T {
  if (error instanceof Error && !errorLines.has(error)) {errorLines.set(error, lines);}
  return error;
}

export function dockerfileLinesOf(error: unknown): DockerfileLines | undefined {
  return error instanceof Error ? errorLines.get(error) : undefined;
}
