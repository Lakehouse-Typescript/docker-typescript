import { arch, platform as operatingSystem } from 'node:os';
import { ImageEngineError } from './errors.js';
import { quoteGoString } from './dockerfile-words.js';
import { type OciPlatform } from './types.js';

const architectureAliases: Readonly<Record<string, string>> = {
  x64: 'amd64', x86_64: 'amd64', 'x86-64': 'amd64', ia32: '386', i386: '386', i686: '386',
  aarch64: 'arm64', armhf: 'arm', armel: 'arm', armv7l: 'arm',
};
const impliedArmVariants: Readonly<Record<string, string>> = { armhf: 'v7', armel: 'v6', armv7l: 'v7' };

const SYSTEMS: ReadonlySet<string> = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'js', 'linux', 'nacl',
  'netbsd', 'openbsd', 'plan9', 'solaris', 'windows', 'zos']);
const ARCHITECTURES: ReadonlySet<string> = new Set(['386', 'amd64', 'amd64p32', 'arm', 'armbe', 'arm64', 'arm64be', 'ppc64', 'ppc64le', 'loong64', 'mips',
  'mipsle', 'mips64', 'mips64le', 'mips64p32', 'mips64p32le', 'ppc', 'riscv', 'riscv64', 's390', 's390x', 'sparc', 'sparc64', 'wasm']);

export function hostOciPlatform(): OciPlatform {
  const { os, architecture } = normalizeOciPlatform({ os: operatingSystem(), architecture: arch() });
  return { os, architecture: architecture === 'ppc64' ? 'ppc64le' : architecture };
}

/** Reads `os`, `architecture`, `os/architecture` or `os/architecture/variant`. */
export function parseOciPlatform(text: string): OciPlatform {
  const invalid = (reason: string): ImageEngineError => new ImageEngineError(400, reason + ': invalid argument');
  if (text.includes('*')) {throw invalid(quoteGoString(text) + ': wildcards not yet supported');}
  const parts = text.split('/');
  for (const [index, part] of parts.entries()) {
    if (index === 0 && !/^[A-Za-z0-9_-]+$/.test(part)) {
      throw invalid(quoteGoString(part) + ' is an invalid OS component of ' + quoteGoString(text)
        + ': OSAndVersion specifier component must match ' + quoteGoString('^([A-Za-z0-9_-]+)(?:\\(([A-Za-z0-9_.%-]*)((?:\\+[A-Za-z0-9_.%-]+)*)\\))?$'));
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(part)) {
      throw invalid(quoteGoString(part) + ' is an invalid component of ' + quoteGoString(text) + ': platform specifier component must match "^[A-Za-z0-9_.-]+$"');
    }
  }
  const [first = '', second, variant] = parts;
  if (parts.length > 3) {throw invalid(quoteGoString(text) + ': cannot parse platform specifier');}
  if (second !== undefined) {
    const platform = normalizeOciPlatform({ os: first, architecture: second, ...(variant ? { variant } : {}) });
    // Any variant will do when the text names none.
    if (!variant && !Object.hasOwn(impliedArmVariants, second.toLowerCase())) {return { os: platform.os, architecture: platform.architecture };}
    return platform.architecture === 'arm64' && !platform.variant ? { ...platform, variant: 'v8' } : platform;
  }
  const host = hostOciPlatform();
  const { os } = normalizeOciPlatform({ os: first, architecture: '' });
  if (SYSTEMS.has(os)) {return { os, architecture: host.architecture };}
  const { architecture, variant: implied } = normalizeOciPlatform({ os: '', architecture: first });
  if (!ARCHITECTURES.has(architecture)) {throw invalid(quoteGoString(text) + ': unknown operating system or architecture');}
  return { os: host.os, architecture, ...(implied && Object.hasOwn(impliedArmVariants, first.toLowerCase()) ? { variant: implied } : {}) };
}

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
