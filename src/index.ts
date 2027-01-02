export { startEngine, type RunningEngine } from './daemon/server.js';
export {
  DockerApiError,
  DockerClient,
  DockerContainer,
  DockerContainersClient,
  DockerExec,
  type DockerClientOptions,
  type DockerClientTlsOptions,
  type DockerContainerCreateOptions,
  type DockerContainerExecOptions,
  type DockerContainerInspect,
  type DockerContainerListOptions,
  type DockerContainerLogsOptions,
  type DockerContainerRemoveOptions,
  type DockerContainerStopOptions,
  type DockerContainerSummary,
  type DockerContainerWaitResponse,
  type DockerExecInspection,
  type DockerExecOutput,
  type DockerInfo,
  type DockerLongRequestOptions,
  type DockerVersion,
} from './client.js';
export { defaultEngineConfig, parseListenTarget, type EngineConfig, type ListenTarget } from './daemon/config.js';
export { type ContainerdConfig } from './containers/containerd-snapshotter.js';
export {
  ENGINE_API_VERSION,
  MIN_ENGINE_API_VERSION,
  ApiVersionError,
  assertSupportedApiVersion,
  compareApiVersions,
  isSupportedApiVersion,
  parseApiVersion,
  type EngineApiVersion,
  type ParsedApiVersion,
} from './engine/api-version.js';
export { isDockerApiError } from './error-catalog.js';
export type { EngineTlsConfig } from './daemon/config.js';
export { isApiVersionError } from './error-definitions.js';
