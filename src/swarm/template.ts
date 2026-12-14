import { createEngine, type EngineConfig, type TemplateFunc } from '@promptctl/go-template-js';

export type SwarmTemplateContext = Readonly<{
  Service: Readonly<{ ID: string; Name: string; Labels: Readonly<Record<string, string>> }>;
  Node: Readonly<{ ID: string; Hostname: string; Platform: Readonly<{ Architecture: string; OS: string }> }>;
  Task: Readonly<{ ID: string; Name: string; Slot: string }>;
}>;

export type SwarmPayloadTemplateFunctions = Readonly<{
  env: (name: string) => string;
  secret: (target: string) => string;
  config: (target: string) => string;
}>;

type TemplateFunctions = Partial<SwarmPayloadTemplateFunctions>;

export function swarmTemplateContext(
  task: Readonly<Record<string, unknown>>,
  service: Readonly<Record<string, unknown>>,
  nodeDescription: Readonly<Record<string, unknown>>,
): SwarmTemplateContext {
  const nodePlatform = asRecord(nodeDescription.Platform);
  const nodeId = stringValue(task.NodeID);
  const slot = typeof task.Slot === 'number' && task.Slot !== 0 ? String(task.Slot) : nodeId;
  return {
    Service: {
      ID: stringValue(task.ServiceID),
      Name: stringValue(service.Name),
      Labels: stringMap(service.Labels),
    },
    Node: {
      ID: nodeId,
      Hostname: stringValue(nodeDescription.Hostname),
      Platform: {
        Architecture: stringValue(nodePlatform.Architecture),
        OS: stringValue(nodePlatform.OS),
      },
    },
    Task: {
      ID: stringValue(task.ID),
      Name: stringValue(task.Name),
      Slot: slot,
    },
  };
}

export function expandSwarmTemplate(
  source: string,
  context: SwarmTemplateContext,
  extraFunctions: TemplateFunctions = {},
): string {
  const funcs: NonNullable<EngineConfig<string>['funcs']> = {
    join: {
      fn: (...values: never[]) => {
        const [separator, ...parts] = values as unknown as string[];
        if (separator === undefined) {throw new Error('join requires a separator');}
        return parts.join(separator);
      },
      argTypes: ['string'],
      arity: { kind: 'variadic' },
    },
  };
  for (const name of ['env', 'secret', 'config'] as const) {
    const fn = extraFunctions[name];
    if (!fn) {continue;}
    funcs[name] = {
      fn: fn as TemplateFunc['fn'],
      argTypes: ['string'],
      arity: { kind: 'exact' },
    };
  }
  const engine = createEngine<string>({ fromString: (value) => value, missingKey: 'error', funcs });
  return engine.parse(source).evaluate(context).join('');
}

export function expandSwarmContainerSpec(
  containerSpec: Readonly<Record<string, unknown>>,
  context: SwarmTemplateContext,
): Record<string, unknown> {
  const expanded = structuredClone(containerSpec) as Record<string, unknown>;
  if (Array.isArray(expanded.Env)) {
    expanded.Env = expanded.Env.map((value) => {
      if (typeof value !== 'string') {return value;}
      const separator = value.indexOf('=');
      if (separator < 0) {return value;}
      return value.slice(0, separator + 1) + expandSwarmTemplate(value.slice(separator + 1), context);
    });
  }
  if (typeof expanded.Hostname === 'string') {
    expanded.Hostname = expandSwarmTemplate(expanded.Hostname, context);
  }
  if (Array.isArray(expanded.Mounts)) {
    expanded.Mounts = expanded.Mounts.map((value) => {
      if (!isRecord(value)) {return value;}
      const mount = { ...value };
      for (const field of ['Source', 'Target'] as const) {
        if (typeof mount[field] === 'string') {mount[field] = expandSwarmTemplate(mount[field] as string, context);}
      }
      if (isRecord(mount.VolumeOptions)) {
        const volumeOptions = { ...mount.VolumeOptions };
        volumeOptions.Labels = expandStringMap(volumeOptions.Labels, context);
        if (isRecord(volumeOptions.DriverConfig)) {
          volumeOptions.DriverConfig = {
            ...volumeOptions.DriverConfig,
            Options: expandStringMap(volumeOptions.DriverConfig.Options, context),
          };
        }
        mount.VolumeOptions = volumeOptions;
      }
      return mount;
    });
  }
  return expanded;
}

function expandStringMap(value: unknown, context: SwarmTemplateContext): unknown {
  if (!isRecord(value)) {return value;}
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    typeof item === 'string' ? expandSwarmTemplate(item, context) : item,
  ]));
}

function stringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) {return {};}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
