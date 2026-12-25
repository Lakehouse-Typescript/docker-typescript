import { createHash } from 'node:crypto';
import type { BuildStep, BuildStepPart, BuildStepReporter } from '../images/build-steps.js';

type Timestamp = Readonly<{ seconds: number; nanos: number }>;

const PART_INTERVAL_MS = 100;
const HIDDEN_STEP: BuildStep = { log: () => undefined, report: () => undefined, end: () => undefined };

/** Turns the steps of one build into the vertexes, logs and statuses that BuildKit clients display. */
export class BuildkitProgress implements BuildStepReporter {
  private readonly known = new Set<string>();

  constructor(private readonly reference: string, readonly publish: (value: object) => void) {}

  digest(key: string): string {
    return 'sha256:' + createHash('sha256').update(this.reference + '\0' + key).digest('hex');
  }

  begin(key: string, name: string): BuildStep {
    if (this.known.has(key)) {return HIDDEN_STEP;}
    this.known.add(key);
    return new VertexStep(this.digest(key), name, this.publish);
  }
}

class VertexStep implements BuildStep {
  private readonly started = timestamp();
  private readonly parts = new Map<string, { started: Timestamp; reportedAt: number; current: number; total: number }>();
  private ended = false;

  constructor(private readonly digest: string, private readonly name: string, private readonly publish: (value: object) => void) {
    publish({ vertexes: [{ digest, name, started: this.started }] });
  }

  log(text: string, stream: 1 | 2): void {
    this.publish({ logs: [{ vertex: this.digest, timestamp: timestamp(), stream, msg: Buffer.from(text) }] });
  }

  report(part: BuildStepPart): void {
    const previous = this.parts.get(part.id);
    const now = Date.now();
    if (previous && !part.done && now - previous.reportedAt < PART_INTERVAL_MS) {return;}
    const state = { started: previous?.started ?? timestamp(), reportedAt: now,
      current: part.current ?? previous?.total ?? 0, total: part.total ?? previous?.total ?? 0 };
    this.parts.set(part.id, state);
    this.publish({ statuses: [{ ID: part.id, vertex: this.digest, name: part.id, current: state.current, total: state.total,
      timestamp: timestamp(), started: state.started, ...(part.done ? { completed: timestamp() } : {}) }] });
  }

  end(result: Parameters<BuildStep['end']>[0] = {}): void {
    if (this.ended) {return;}
    this.ended = true;
    const { cached, error } = result;
    this.publish({ vertexes: [{ digest: this.digest, name: this.name, started: this.started, completed: timestamp(),
      ...(cached ? { cached } : {}), ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }) }] });
  }
}

function timestamp(milliseconds = Date.now()): Timestamp {
  const seconds = Math.floor(milliseconds / 1000);
  return { seconds, nanos: (milliseconds % 1000) * 1_000_000 };
}
