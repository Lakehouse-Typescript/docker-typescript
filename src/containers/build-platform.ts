import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { endianness, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { OciPlatform } from '../images/types.js';

export const buildEmulatorTarget = '/dev/.buildkit_qemu_emulator';

const emulatorNames: Readonly<Record<string, string>> = {
  amd64: 'x86_64', arm64: 'aarch64', arm: 'arm', '386': 'i386', riscv64: 'riscv64',
  s390x: 's390x', ppc64: 'ppc64', ppc64le: 'ppc64le', mips64: 'mips64', mips64le: 'mips64el', loong64: 'loongarch64',
};
const buildkitNames: Readonly<Record<string, string>> = { mips64le: 'mips64le', loong64: 'loong64' };

type DiscoveryOptions = Readonly<{ path?: string; binfmtDirectory?: string; hostArchitecture?: string }>;

export function nativeBuildArchitecture(): string {
  if (process.arch === 'x64') {return 'amd64';}
  if (process.arch === 'ia32') {return '386';}
  if (process.arch === 'ppc64') {return endianness() === 'LE' ? 'ppc64le' : 'ppc64';}
  return process.arch;
}

async function installedEmulator(architecture: string, path: string): Promise<string | undefined> {
  const name = (Object.hasOwn(buildkitNames, architecture) ? buildkitNames[architecture] : undefined)
    ?? (Object.hasOwn(emulatorNames, architecture) ? emulatorNames[architecture] : undefined)
    ?? (/^[a-z0-9_]+$/.test(architecture) ? architecture : undefined);
  if (!name) {return undefined;}
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory)) {continue;}
    const candidate = join(directory, 'buildkit-qemu-' + name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) {return await realpath(candidate);}
    } catch { /* Continue searching PATH. */ }
  }
  return undefined;
}

async function registeredPlatforms(directory: string): Promise<Set<string>> {
  const found = new Set<string>();
  try {
    if ((await readFile(join(directory, 'status'), 'utf8')).trim() !== 'enabled') {return found;}
    for (const entry of await readdir(directory)) {
      if (!entry.startsWith('qemu-')) {continue;}
      const registration = await readFile(join(directory, entry), 'utf8').catch(() => '');
      // The fixed-interpreter flag makes the emulator available inside the build rootfs.
      if (!/^enabled$/m.test(registration) || !/^flags:\s*[^\n]*F/m.test(registration)) {continue;}
      const name = entry.slice(5).replace(/-static$/, '');
      for (const [architecture, emulator] of Object.entries(emulatorNames)) {
        if (name === emulator) {found.add(architecture);}
      }
    }
  } catch { /* binfmt_misc may be unavailable. */ }
  return found;
}

export async function buildEmulator(platform: OciPlatform, options: DiscoveryOptions = {}): Promise<string | undefined> {
  const host = options.hostArchitecture ?? nativeBuildArchitecture();
  if (platform.os !== 'linux' || platform.architecture === host) {return undefined;}
  const executable = await installedEmulator(platform.architecture, options.path ?? process.env.PATH ?? '');
  if (!executable) {return undefined;}
  const registered = await registeredPlatforms(options.binfmtDirectory ?? '/proc/sys/fs/binfmt_misc');
  return registered.has(platform.architecture) ? undefined : executable;
}

export type PreparedBuildEmulator = Readonly<{ source: string; cleanup: () => Promise<void> }>;

export async function prepareBuildEmulator(platform: OciPlatform, options: DiscoveryOptions = {}): Promise<PreparedBuildEmulator | undefined> {
  const executable = await buildEmulator(platform, options);
  if (!executable) {return undefined;}
  const directory = await mkdtemp(join(tmpdir(), 'build-emulator-'));
  const source = join(directory, 'emulator');
  const cleanup = (): Promise<void> => rm(directory, { recursive: true, force: true });
  try {
    await copyFile(executable, source);
    await chmod(source, 0o555);
    return { source, cleanup };
  } catch (error) {await cleanup(); throw error;}
}

export async function supportedBuildPlatforms(options: DiscoveryOptions = {}): Promise<OciPlatform[]> {
  const host = options.hostArchitecture ?? nativeBuildArchitecture();
  const architectures = await registeredPlatforms(options.binfmtDirectory ?? '/proc/sys/fs/binfmt_misc');
  const path = options.path ?? process.env.PATH ?? '';
  await Promise.all(Object.keys(emulatorNames).map(async (architecture) => {
    if (await installedEmulator(architecture, path)) {architectures.add(architecture);}
  }));
  architectures.delete(host);
  return [host, ...[...architectures].sort()].map((architecture) => ({ os: 'linux', architecture }));
}
