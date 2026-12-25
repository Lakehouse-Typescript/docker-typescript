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

export function asOciLayerDescriptor(layer: OciDescriptor): OciDescriptor {
  const mediaTypes: Readonly<Record<string, string>> = {
    'application/vnd.docker.image.rootfs.diff.tar': 'application/vnd.oci.image.layer.v1.tar',
    'application/vnd.docker.image.rootfs.diff.tar.gzip': 'application/vnd.oci.image.layer.v1.tar+gzip',
    'application/vnd.docker.image.rootfs.diff.tar.zstd': 'application/vnd.oci.image.layer.v1.tar+zstd',
    'application/vnd.docker.image.rootfs.foreign.diff.tar': 'application/vnd.oci.image.layer.nondistributable.v1.tar',
    'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip': 'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip',
    'application/vnd.docker.image.rootfs.foreign.diff.tar.zstd': 'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd',
  };
  return { ...layer, mediaType: mediaTypes[layer.mediaType] ?? layer.mediaType };
}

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
  indexBlobs?: readonly OciDescriptor[];
  tagImages?: Readonly<Record<string, StoredImage>>;
  attestationManifests?: readonly OciDescriptor[];
  attestationBlobs?: readonly OciDescriptor[];
  registry: string;
  repository: string;
  platform: OciPlatform;
  repoTags: readonly string[];
  repoDigests: readonly string[];
  manifest: OciManifest;
  config: OciImageConfiguration;
  /** The size of the image as it is stored and sent, with its configuration and manifest. */
  size: number;
  /** The size of each layer without compression. */
  layerSizes?: readonly number[];
  lastTagTime: string | null;
}>;

export type StoredImageIndex = Readonly<{
  digest: string;
  members: readonly string[];
  tags: readonly string[];
  repoDigests: readonly string[];
  blobs: readonly OciDescriptor[];
  images?: readonly StoredImage[];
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
