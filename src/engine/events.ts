import { parseImageReference } from '../images/reference.js';

export type EngineEvent = Readonly<{
  Type: string;
  Action: string;
  Actor: Readonly<{ ID: string; Attributes: Readonly<Record<string, string>> }>;
  scope: 'local';
  time: number;
  timeNano: number;
  /** Set for what happens to a container that clients do not see. */
  internal?: true;
}>;

const EVENT_HISTORY_LIMIT = 512;

export class EngineEventBus {
  private history: EngineEvent[] = [];
  private readonly listeners = new Set<(event: EngineEvent) => void>();

  get listenerCount(): number {
    return this.listeners.size;
  }

  emit(type: string, action: string, id: string, attributes: Readonly<Record<string, string>> = {}, internal = false): EngineEvent {
    const now = Date.now();
    const event: EngineEvent = {
      Type: type,
      Action: action,
      Actor: { ID: id, Attributes: { ...attributes } },
      scope: 'local',
      time: Math.floor(now / 1_000),
      timeNano: now * 1_000_000,
      ...(internal ? { internal } : {}),
    };
    if (!internal) {this.history.push(event);}
    if (this.history.length > EVENT_HISTORY_LIMIT) {this.history.splice(0, this.history.length - EVENT_HISTORY_LIMIT);}
    for (const listener of this.listeners) {listener(event);}
    return event;
  }

  since(timeNano: number): readonly EngineEvent[] {
    return this.history.filter((event) => event.timeNano >= timeNano);
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function eventMatches(event: EngineEvent, filters: Readonly<Record<string, readonly string[]>>): boolean {
  for (const [key, values] of Object.entries(filters)) {
    if (values.length === 0) {continue;}
    if (key === 'label') {
      if (!values.every((value) => matchesOne(event, key, value))) {return false;}
      continue;
    }
    if (!values.some((value) => matchesOne(event, key, value))) {return false;}
  }
  return true;
}

function matchesOne(event: EngineEvent, key: string, value: string): boolean {
  const attributes = event.Actor.Attributes;
  switch (key) {
    case 'type': return event.Type === value;
    case 'event': return event.Action === value || (['health_status', 'exec_create', 'exec_start'].includes(value)
      && event.Action.startsWith(value + ':'));
    case 'scope': return event.scope === value;
    case 'container':
    case 'volume':
    case 'network':
      return event.Type === key && (event.Actor.ID.startsWith(value) || attributes.name === value.replace(/^\//, '')
        || attributes.name === value);
    case 'image': {
      const name = event.Type === 'image' ? attributes.name ?? '' : attributes.image ?? '';
      return [event.Actor.ID, name].some((reference) => {
        if (reference === value) {return true;}
        try {return parseImageReference(reference).familiarName === value;}
        catch {return false;}
      });
    }
    case 'label': {
      const separator = value.indexOf('=');
      const label = separator < 0 ? value : value.slice(0, separator);
      const expected = separator < 0 ? undefined : value.slice(separator + 1);
      const actual = attributes[label];
      return actual !== undefined && (expected === undefined || actual === expected);
    }
    default:
      return attributes[key] === value || event.Actor.ID === value;
  }
}
