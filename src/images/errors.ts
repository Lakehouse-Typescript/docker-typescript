export class ImageEngineError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ImageEngineError';
    this.statusCode = statusCode;
  }
}

export class RegistryRequestError extends ImageEngineError {
  readonly registryStatus: number;

  constructor(registryStatus: number, message: string) {
    const statusCode = registryStatus === 404 ? 404
      : registryStatus === 401 || registryStatus === 403 ? 401
      : 500;
    super(statusCode, message);
    this.name = 'RegistryRequestError';
    this.registryStatus = registryStatus;
  }
}

export class ImageNotFoundError extends ImageEngineError {
  constructor(reference: string) {
    super(404, 'No such image: ' + reference);
    this.name = 'ImageNotFoundError';
  }
}

export class InvalidRegistryAuthError extends ImageEngineError {
  constructor(message = 'Invalid registry authentication configuration') {
    super(400, message);
    this.name = 'InvalidRegistryAuthError';
  }
}
