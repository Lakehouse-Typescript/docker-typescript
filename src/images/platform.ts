import { type OciPlatform } from './types.js';

const architectureAliases: Readonly<Record<string, string>> = {
  x64: 'amd64', x86_64: 'amd64', 'x86-64': 'amd64', ia32: '386', i386: '386', i686: '386',
  aarch64: 'arm64', armhf: 'arm', armel: 'arm', armv7l: 'arm',
};
const impliedArmVariants: Readonly<Record<string, string>> = { armhf: 'v7', armel: 'v6', armv7l: 'v7' };

export function normalizeOciPlatform(platform: OciPlatform): OciPlatform {
  const { os, architecture: rawArchitecture, variant: rawVariant, ...details } = platform;
  const system = os.toLowerCase() === 'macos' ? 'darwin' : os.toLowerCase();
  const input = rawArchitecture.toLowerCase();
  const architecture = Object.hasOwn(architectureAliases, input) ? architectureAliases[input]! : input;
  let variant = rawVariant?.toLowerCase();
  if (Object.hasOwn(impliedArmVariants, input)) {variant = impliedArmVariants[input];}
  else if (['ia32', 'i386', 'i686'].includes(input) || (architecture === 'amd64' && variant === 'v1')) {variant = undefined;}
  else if (architecture === 'arm64') {
    if (variant && ['8', 'v8', 'v8.0'].includes(variant)) {variant = undefined;}
    else if (variant && ['9', '9.0', 'v9.0'].includes(variant)) {variant = 'v9';}
  } else if (architecture === 'arm') {
    if (!variant || variant === '7') {variant = 'v7';}
    else if (['5', '6', '8'].includes(variant)) {variant = 'v' + variant;}
  }
  return { ...details, os: system, architecture, ...(variant ? { variant } : {}) };
}

export function matchesOciPlatform(actual: OciPlatform, requested: OciPlatform): boolean {
  const current = normalizeOciPlatform(actual);
  const target = normalizeOciPlatform(requested);
  const hasVariant = requested.variant !== undefined || Object.hasOwn(impliedArmVariants, requested.architecture.toLowerCase());
  return current.os === target.os && current.architecture === target.architecture
    && (!hasVariant || current.variant === target.variant);
}
