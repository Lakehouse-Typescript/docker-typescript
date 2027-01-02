import { DockerApiError } from './error-definitions.js';

export {
  BuildCommandError,
  DockerfileError,
  ImageNotFoundError,
  InvalidRegistryAuthError,
  RegistryRequestError,
  isBuildCommandError,
  isDockerfileError,
  isImageNotFoundError,
  isInvalidRegistryAuthError,
  isRegistryRequestError,
} from './images/errors.js';
export { RuntimeStartError, isRuntimeStartError } from './containers/command-errors.js';
export { RequestApiError, isRequestApiError } from './daemon/api-errors.js';
export {
  ApiVersionError,
  DockerApiError,
  ImageEngineError,
  InvalidImageReferenceError,
  LlbError,
  ProvenanceError,
  SourcePolicyError,
  isApiVersionError,
  isImageEngineError,
  isInvalidImageReferenceError,
  isLlbError,
  isProvenanceError,
  isSourcePolicyError,
} from './error-definitions.js';

/** Match DockerApiError and optionally narrow its HTTP status. */
export function isDockerApiError<Code extends DockerApiError['statusCode']>(
  error: unknown, statusCode: Code, ...others: Code[]
): error is DockerApiError & { readonly statusCode: Code };
export function isDockerApiError(
  error: unknown, ...statuses: DockerApiError['statusCode'][]
): error is DockerApiError;
export function isDockerApiError(
  error: unknown, ...statuses: DockerApiError['statusCode'][]
): error is DockerApiError {
  return error instanceof DockerApiError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}
