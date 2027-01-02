export class ApiVersionError extends Error {
  readonly requestedVersion: string;

  constructor(requestedVersion: string) {
    super('Unsupported Engine API version: ' + requestedVersion);
    this.name = 'ApiVersionError';
    this.requestedVersion = requestedVersion;
  }
}

export class DockerApiError extends Error {
  readonly statusCode: number;
  readonly response: unknown;

  constructor(statusCode: number, message: string, response: unknown) {
    super(message);
    this.name = 'DockerApiError';
    this.statusCode = statusCode;
    this.response = response;
  }
}

export class ImageEngineError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ImageEngineError';
    this.statusCode = statusCode;
  }
}

export class InvalidImageReferenceError extends Error {
  constructor(reference: string, detail: string) {
    super(
      'Invalid image reference ' + JSON.stringify(reference) + ': ' + detail,
    );
    this.name = 'InvalidImageReferenceError';
  }
}

export class LlbError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class ProvenanceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class SourcePolicyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function isApiVersionError(error: unknown): error is ApiVersionError {
  return error instanceof ApiVersionError;
}

export function isImageEngineError<Value extends ImageEngineError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is ImageEngineError & { readonly statusCode: Value };
export function isImageEngineError(error: unknown, ...statuses: ImageEngineError['statusCode'][]): error is ImageEngineError;
export function isImageEngineError(error: unknown, ...statuses: ImageEngineError['statusCode'][]): error is ImageEngineError {
  return error instanceof ImageEngineError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}

export function isInvalidImageReferenceError(error: unknown): error is InvalidImageReferenceError {
  return error instanceof InvalidImageReferenceError;
}

export function isLlbError<Value extends LlbError['status']>(
  error: unknown, status: Value, ...others: Value[]
): error is LlbError & { readonly status: Value };
export function isLlbError(error: unknown, ...statuses: LlbError['status'][]): error is LlbError;
export function isLlbError(error: unknown, ...statuses: LlbError['status'][]): error is LlbError {
  return error instanceof LlbError &&
    (statuses.length === 0 || statuses.includes(error.status));
}

export function isProvenanceError<Value extends ProvenanceError['status']>(
  error: unknown, status: Value, ...others: Value[]
): error is ProvenanceError & { readonly status: Value };
export function isProvenanceError(error: unknown, ...statuses: ProvenanceError['status'][]): error is ProvenanceError;
export function isProvenanceError(error: unknown, ...statuses: ProvenanceError['status'][]): error is ProvenanceError {
  return error instanceof ProvenanceError &&
    (statuses.length === 0 || statuses.includes(error.status));
}

export function isSourcePolicyError<Value extends SourcePolicyError['status']>(
  error: unknown, status: Value, ...others: Value[]
): error is SourcePolicyError & { readonly status: Value };
export function isSourcePolicyError(error: unknown, ...statuses: SourcePolicyError['status'][]): error is SourcePolicyError;
export function isSourcePolicyError(error: unknown, ...statuses: SourcePolicyError['status'][]): error is SourcePolicyError {
  return error instanceof SourcePolicyError &&
    (statuses.length === 0 || statuses.includes(error.status));
}
