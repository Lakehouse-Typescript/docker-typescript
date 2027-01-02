import { ImageEngineError } from '../error-definitions.js';
export { ImageEngineError } from '../error-definitions.js';

export class RegistryRequestError extends ImageEngineError {
  readonly registryStatus: number;
  /** The reason that the registry gave, without the failed operation. */
  readonly detail: string;

  constructor(registryStatus: number, message: string, detail = '') {
    const statusCode = registryStatus === 404 ? 404
      : registryStatus === 401 || registryStatus === 403 ? 401
      : 500;
    super(statusCode, message);
    this.name = 'RegistryRequestError';
    this.registryStatus = registryStatus;
    this.detail = detail;
  }
}

export class ImageNotFoundError extends ImageEngineError {
  constructor(reference: string) {
    super(404, 'No such image: ' + withDefaultTag(reference));
    this.name = 'ImageNotFoundError';
  }
}

function withDefaultTag(reference: string): string {
  const name = reference.slice(reference.lastIndexOf('/') + 1);
  return reference === '' || /[@:,]/.test(name) || /^[a-f0-9]{64}$/.test(reference) ? reference : reference + ':latest';
}

/** A fault in the Dockerfile or in the files that it refers to, not in the builder. */
export class DockerfileError extends ImageEngineError {
  constructor(message: string, options?: ErrorOptions) {
    super(400, message, options);
    this.name = 'DockerfileError';
  }
}

/** A RUN command that failed. Docker clients exit with the code of the command. */
export class BuildCommandError extends ImageEngineError {
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(500, message);
    this.name = 'BuildCommandError';
    this.exitCode = exitCode;
  }
}

export class InvalidRegistryAuthError extends ImageEngineError {
  constructor(message = 'Invalid registry authentication configuration') {
    super(400, message);
    this.name = 'InvalidRegistryAuthError';
  }
}

export function isBuildCommandError<Value extends BuildCommandError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is BuildCommandError & { readonly statusCode: Value };
export function isBuildCommandError(error: unknown, ...statuses: BuildCommandError['statusCode'][]): error is BuildCommandError;
export function isBuildCommandError(error: unknown, ...statuses: BuildCommandError['statusCode'][]): error is BuildCommandError {
  return error instanceof BuildCommandError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}

export function isDockerfileError<Value extends DockerfileError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is DockerfileError & { readonly statusCode: Value };
export function isDockerfileError(error: unknown, ...statuses: DockerfileError['statusCode'][]): error is DockerfileError;
export function isDockerfileError(error: unknown, ...statuses: DockerfileError['statusCode'][]): error is DockerfileError {
  return error instanceof DockerfileError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}

export function isImageNotFoundError<Value extends ImageNotFoundError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is ImageNotFoundError & { readonly statusCode: Value };
export function isImageNotFoundError(error: unknown, ...statuses: ImageNotFoundError['statusCode'][]): error is ImageNotFoundError;
export function isImageNotFoundError(error: unknown, ...statuses: ImageNotFoundError['statusCode'][]): error is ImageNotFoundError {
  return error instanceof ImageNotFoundError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}

export function isInvalidRegistryAuthError<Value extends InvalidRegistryAuthError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is InvalidRegistryAuthError & { readonly statusCode: Value };
export function isInvalidRegistryAuthError(error: unknown, ...statuses: InvalidRegistryAuthError['statusCode'][]): error is InvalidRegistryAuthError;
export function isInvalidRegistryAuthError(error: unknown, ...statuses: InvalidRegistryAuthError['statusCode'][]): error is InvalidRegistryAuthError {
  return error instanceof InvalidRegistryAuthError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}

export function isRegistryRequestError<Value extends RegistryRequestError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is RegistryRequestError & { readonly statusCode: Value };
export function isRegistryRequestError(error: unknown, ...statuses: RegistryRequestError['statusCode'][]): error is RegistryRequestError;
export function isRegistryRequestError(error: unknown, ...statuses: RegistryRequestError['statusCode'][]): error is RegistryRequestError {
  return error instanceof RegistryRequestError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}
