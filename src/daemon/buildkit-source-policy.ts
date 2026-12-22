import { RE2 } from 're2-wasm';
import { parseImageReference } from '../images/reference.js';
import { SourcePolicyError } from '../error-definitions.js';


export type SourcePolicy = {
  version?: number;
  rules?: Array<{
    action?: number;
    selector?: { identifier?: string; matchType?: number; constraints?: Array<{ key?: string; value?: string; condition?: number }> };
    updates?: { identifier?: string; attrs?: Record<string, string> };
  }>;
};
export type BuildSource = { identifier: string; attrs: Record<string, string> };
export type SourcePolicies = SourcePolicy | readonly SourcePolicy[];
export type PolicyPlatform = { os?: string; architecture?: string; variant?: string; osVersion?: string; osFeatures?: readonly string[] };
export type SourceEvaluator = (source: BuildSource, platform?: PolicyPlatform) => Promise<BuildSource>;

export async function evaluateSource(policy: SourcePolicies | undefined, evaluator: SourceEvaluator | undefined,
  source: BuildSource, platform?: PolicyPlatform): Promise<BuildSource> {
  return evaluator ? await evaluator(source, platform) : applySourcePolicy(policy, source);
}

export { SourcePolicyError } from '../error-definitions.js';

function invalid(message: string): never {throw new SourcePolicyError(3, 'Invalid source policy: ' + message);}

function expression(pattern: string, wildcard: boolean, global = false): RE2 {
  if (wildcard) {
    if (pattern.includes('**')) {return invalid('invalid wildcard **');}
    pattern = '^' + pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)') + '$';
  }
  try {return new RE2(pattern, global ? 'gu' : 'u');}
  catch {return invalid('invalid regular expression ' + JSON.stringify(pattern));}
}

// Go's regexp expansion accepts $1, ${name}, and $$.
function expand(format: string, match: readonly (string | undefined)[] & { groups?: Record<string, string> }): string {
  if (!match) {return format;}
  return format.replace(/\$\$|\$\{([a-zA-Z0-9_]+)\}|\$([a-zA-Z0-9_]+)/g, (token: string, braced: string | undefined, plain: string | undefined) => {
    if (token === '$$') {return '$';}
    const key = braced ?? plain ?? '';
    return /^\d+$/.test(key) && String(Number(key)) === key ? match[Number(key)] ?? '' : match.groups?.[key] ?? '';
  });
}

function matches(selector: NonNullable<NonNullable<SourcePolicy['rules']>[number]['selector']>, source: BuildSource): boolean {
  for (const constraint of selector.constraints ?? []) {
    const value = source.attrs[constraint.key ?? ''] ?? '';
    const expected = constraint.value ?? '';
    switch (constraint.condition ?? 0) {
      case 0: if (value !== expected) {return false;} break;
      case 1: if (value === expected) {return false;} break;
      case 2: if (!expression(expected, false).test(value)) {return false;} break;
      default: return invalid('unknown attribute condition');
    }
  }
  const pattern = selector.identifier ?? '';
  if (pattern === source.identifier) {return true;}
  switch (selector.matchType ?? 0) {
    case 0: return expression(pattern, true).test(source.identifier);
    case 1: return false;
    case 2: return expression(pattern, false).test(source.identifier);
    default: return invalid('unknown match type');
  }
}

export function applySourcePolicy(policy: SourcePolicies | undefined, input: BuildSource): BuildSource {
  if (Array.isArray(policy)) {
    let source = input;
    for (let iteration = 0; iteration <= 20; iteration++) {
      let changed = false;
      for (const entry of policy) {
        const next = applySingleSourcePolicy(entry, source);
        if (next !== source) {source = next; changed = true; break;}
      }
      if (!changed) {return source;}
    }
    throw new SourcePolicyError(3, 'Too many source policy mutations');
  }
  return applySingleSourcePolicy(policy as SourcePolicy | undefined, input);
}

function applySingleSourcePolicy(policy: SourcePolicy | undefined, input: BuildSource): BuildSource {
  if (!policy?.rules?.length) {return input;}
  const source = { identifier: input.identifier, attrs: { ...input.attrs } };
  for (let iteration = 0; iteration <= 20; iteration++) {
    let denied = false;
    let changed = false;
    for (const rule of policy.rules) {
      const selector = rule.selector ?? invalid('missing selector');
      if (!matches(selector, source)) {continue;}
      switch (rule.action ?? 0) {
        case 0: denied = false; break;
        case 1: denied = true; break;
        case 2: {
          const update = rule.updates ?? invalid('missing destination for convert rule');
          const pattern = selector.identifier ?? '';
          const format = update.identifier || pattern;
          let destination = format;
          if ((selector.matchType ?? 0) !== 1) {
            const type = selector.matchType ?? 0;
            if (type !== 0 && type !== 2) {return invalid('unknown match type');}
            if (type === 2) {
              destination = expression(pattern, false, true).replace(source.identifier, (...args: unknown[]) => {
                const captures = args.slice(0, -3) as Array<string | undefined> & { groups?: Record<string, string> };
                captures.groups = args.at(-1) as Record<string, string>;
                return expand(format, captures);
              });
            } else {
              const match = expression(pattern, true).exec(source.identifier);
              destination = match ? expand(format, match) : source.identifier;
            }
          }
          if (destination && destination !== source.identifier) {source.identifier = destination; changed = true;}
          for (const [key, value] of Object.entries(update.attrs ?? {})) {
            if ((source.attrs[key] ?? '') !== value) {source.attrs[key] = value; changed = true;}
          }
          break;
        }
        default: return invalid('unknown action');
      }
      if (changed) {break;}
    }
    if (changed) {continue;}
    if (denied) {throw new SourcePolicyError(7, 'Source ' + JSON.stringify(source.identifier) + ' denied by policy');}
    return source.identifier === input.identifier && Object.keys(source.attrs).length === Object.keys(input.attrs).length
      && Object.entries(source.attrs).every(([key, value]) => input.attrs[key] === value) ? input : source;
  }
  throw new SourcePolicyError(3, 'Too many source policy mutations');
}

export function imageBuildSource(reference: string): BuildSource {
  const parsed = parseImageReference(reference);
  const suffix = parsed.digest ? '@' + parsed.digest : ':' + (parsed.tag ?? 'latest');
  return { identifier: 'docker-image://' + parsed.registry + '/' + parsed.repository + suffix, attrs: {} };
}

export function policyImageReference(policy: SourcePolicies | undefined, reference: string): { reference: string; pull?: boolean; checksum?: string } {
  return sourceImageReference(applySourcePolicy(policy, imageBuildSource(reference)));
}

export function sourceImageReference(source: BuildSource): { reference: string; pull?: boolean; checksum?: string } {
  if (!source.identifier.startsWith('docker-image://') || Object.keys(source.attrs).some((key) => !['image.resolvemode', 'image.checksum'].includes(key))) {
    throw new SourcePolicyError(12, 'Source policy converted the image to an unsupported source');
  }
  return { reference: source.identifier.slice('docker-image://'.length),
    ...(source.attrs['image.resolvemode'] ? { pull: source.attrs['image.resolvemode'] === 'pull' } : {}),
    ...(source.attrs['image.checksum'] ? { checksum: source.attrs['image.checksum'] } : {}) };
}

export function verifyPolicyImageChecksum(checksum: string | undefined, image: { manifestDigest: string; indexDigest: string | null }): void {
  if (checksum && checksum !== (image.indexDigest ?? image.manifestDigest)) {
    throw new SourcePolicyError(3, 'BuildKit image source checksum mismatch');
  }
}
