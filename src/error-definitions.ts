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
