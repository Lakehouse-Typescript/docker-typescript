export type OciPlatform = Readonly<{
  os: string;
  architecture: string;
  variant?: string;
  osVersion?: string;
  osFeatures?: readonly string[];
}>;

export type OciDescriptor = Readonly<{
  mediaType: string;
  digest: string;
  size: number;
  urls?: readonly string[];
  data?: string;
  platform?: OciPlatform;
  artifactType?: string;
  annotations?: Readonly<Record<string, string>>;
}>;

export type OciManifest = Readonly<{
  schemaVersion: number;
  mediaType?: string;
  config: OciDescriptor;
  layers: readonly OciDescriptor[];
  annotations?: Readonly<Record<string, string>>;
}>;

export type OciImageIndex = Readonly<{
  schemaVersion: number;
  mediaType?: string;
  manifests: readonly OciDescriptor[];
  annotations?: Readonly<Record<string, string>>;
}>;

export type OciImageConfiguration = Readonly<{
  created?: string;
  author?: string;
  architecture: string;
  os: string;
  variant?: string;
  osVersion?: string;
  config?: Readonly<Record<string, unknown>>;
  rootfs?: Readonly<{
    type: string;
    diff_ids: readonly string[];
  }>;
  history?: readonly Readonly<{
    created?: string;
    created_by?: string;
    author?: string;
    comment?: string;
    empty_layer?: boolean;
  }>[];
}>;

export type StoredImage = Readonly<{
  id: string;
  configDigest: string;
  manifestDigest: string;
  parentId?: string;
  indexDigest: string | null;
  attestationManifests?: readonly OciDescriptor[];
  attestationBlobs?: readonly OciDescriptor[];
  registry: string;
  repository: string;
  platform: OciPlatform;
  repoTags: readonly string[];
  repoDigests: readonly string[];
  manifest: OciManifest;
  config: OciImageConfiguration;
  size: number;
  lastTagTime: string | null;
}>;

export type ImagePullProgress = Readonly<{
  status: string;
  id?: string;
  progressDetail?: Readonly<{ current: number; total: number }>;
  error?: string;
}>;

export type RegistryAuth = Readonly<{
  username?: string;
  password?: string;
  identityToken?: string;
  registryToken?: string;
  serverAddress?: string;
}>;

export type ImageSummary = Readonly<{
  Id: string;
  ParentId: string;
  RepoTags: readonly string[];
  RepoDigests: readonly string[];
  Created: number;
  Size: number;
  SharedSize: number;
  Labels: Readonly<Record<string, string>>;
  Containers: number;
  Descriptor?: OciDescriptor;
  Manifests?: readonly Record<string, unknown>[];
}>;
