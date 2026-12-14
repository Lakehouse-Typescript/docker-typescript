export const ENGINE_API_VERSION = '1.57' as const;
export const MIN_ENGINE_API_VERSION = '1.40' as const;

export type EngineApiVersion = `${number}.${number}`;

export type ParsedApiVersion = Readonly<{
  major: number;
  minor: number;
  text: EngineApiVersion;
}>;

export class ApiVersionError extends Error {
  readonly requestedVersion: string;

  constructor(requestedVersion: string) {
    super('Unsupported Engine API version: ' + requestedVersion);
    this.name = 'ApiVersionError';
    this.requestedVersion = requestedVersion;
  }
}

export function parseApiVersion(value: string): ParsedApiVersion {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) {
    throw new ApiVersionError(value);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    throw new ApiVersionError(value);
  }

  return { major, minor, text: value as EngineApiVersion };
}

export function compareApiVersions(left: string, right: string): number {
  const a = parseApiVersion(left);
  const b = parseApiVersion(right);
  return a.major - b.major || a.minor - b.minor;
}

export function isSupportedApiVersion(value: string): boolean {
  try {
    return compareApiVersions(value, MIN_ENGINE_API_VERSION) >= 0
      && compareApiVersions(value, ENGINE_API_VERSION) <= 0;
  } catch {
    return false;
  }
}

export function assertSupportedApiVersion(value: string): EngineApiVersion {
  if (!isSupportedApiVersion(value)) {
    throw new ApiVersionError(value);
  }
  return value as EngineApiVersion;
}
