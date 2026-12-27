import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContainerEngine } from '../containers/engine.js';
import type { StoredContainer } from '../containers/types.js';
import { compareApiVersions } from '../engine/api-version.js';
import { mergePlatforms } from './image-responses.js';
import { buildCacheUsage } from '../images/build.js';
import { ImageEngineError } from '../images/errors.js';
import type { ImageStore } from '../images/store.js';

const TYPES: readonly string[] = ['container', 'image', 'volume', 'build-cache'];

type Item = Readonly<Record<string, unknown>>;
type Usage = Readonly<{ ActiveCount: number; TotalCount: number; Reclaimable: number; TotalSize: number; Items: readonly Item[] }>;

/** What `GET /system/df` returns: a summary since API 1.52, and the plain lists that older clients add up themselves. */
export async function systemDiskUsage(images: ImageStore, containers: ContainerEngine, query: URLSearchParams,
  apiVersion: string): Promise<Record<string, unknown>> {
  // Clients before API 1.42 cannot choose.
  const requested = compareApiVersions(apiVersion, '1.42') < 0 ? [] : query.getAll('type');
  const unknown = requested.find((type) => !TYPES.includes(type));
  if (unknown !== undefined) {throw new ImageEngineError(400, 'unknown object type: ' + unknown);}
  const selected = (type: string): boolean => !requested.length || requested.includes(type);
  const stored = selected('image') || selected('volume')
    ? (await containers.containers.list({ shared: true })).filter((container) => !container.hidden) : [];
  const [imageUsage, containerUsage, volumeUsage, cacheUsage] = await Promise.all([
    selected('image') ? measureImages(images, stored) : undefined,
    selected('container') ? measureContainers(containers) : undefined,
    selected('volume') ? measureVolumes(containers, stored) : undefined,
    selected('build-cache') ? buildCacheUsage(images.dataRoot) : undefined,
  ]);
  const verbose = /^(?:1|t|true)$/i.test(query.get('verbose') ?? '');
  const summarized = compareApiVersions(apiVersion, '1.52') >= 0;
  // Clients that ask for details know the new fields and do not need the lists twice.
  const listed = !summarized || !verbose;
  // Docker leaves out what is zero or empty.
  const summary = (usage: Usage): Record<string, unknown> =>
    Object.fromEntries(Object.entries(usage).filter(([, value]) => Array.isArray(value) ? value.length : value));
  return {
    ...(listed && imageUsage ? { LayersSize: imageUsage.TotalSize, Images: imageUsage.Items } : {}),
    ...(listed && containerUsage ? { Containers: containerUsage.Items } : {}),
    ...(listed && volumeUsage ? { Volumes: volumeUsage.Items } : {}),
    ...(listed && cacheUsage ? { BuildCache: cacheUsage.Items } : {}),
    ...(summarized && imageUsage ? { ImageUsage: summary(imageUsage) } : {}),
    ...(summarized && containerUsage ? { ContainerUsage: summary(containerUsage) } : {}),
    ...(summarized && volumeUsage ? { VolumeUsage: summary(volumeUsage) } : {}),
    ...(summarized && cacheUsage ? { BuildCacheUsage: summary(cacheUsage) } : {}),
  };
}

async function measureImages(images: ImageStore, containers: readonly StoredContainer[]): Promise<Usage> {
  const counts = countBy(containers.map((container) => container.imageId));
  const metadata = await images.listMetadata({ sharedSize: true });
  const total = metadata.layersSize;
  const items = mergePlatforms(metadata.summaries.map((image) => ({ ...image, Containers: counts.get(image.Id) ?? 0 })), metadata);
  const active = items.filter((image) => image.Containers > 0);
  // A layer that several images share stays when one of them is removed.
  const used = active.reduce((sum, image) => sum + image.Size - image.SharedSize, 0);
  return { ActiveCount: active.length, TotalCount: items.length, Reclaimable: total - used, TotalSize: total, Items: items };
}

async function measureContainers(containers: ContainerEngine): Promise<Usage> {
  const items = await containers.list(new URLSearchParams('all=1&size=1')) as readonly Item[];
  const size = (list: readonly Item[]): number => list.reduce((sum, item) => sum + (typeof item.SizeRw === 'number' ? item.SizeRw : 0), 0);
  const active = items.filter((item) => ['running', 'paused', 'restarting'].includes(String(item.State)));
  const total = size(items);
  return { ActiveCount: active.length, TotalCount: items.length, Reclaimable: total - size(active), TotalSize: total, Items: items };
}

async function measureVolumes(containers: ContainerEngine, stored: readonly StoredContainer[]): Promise<Usage> {
  const counts = new Map<string, number>();
  for (const { mounts } of stored) {
    const names = new Set<string>();
    for (const mount of mounts) {if (mount.type === 'volume') {names.add(mount.name);}}
    for (const name of names) {counts.set(name, (counts.get(name) ?? 0) + 1);}
  }
  const volumes = (await containers.listVolumes()).Volumes as readonly Item[] | null ?? [];
  const items = await Promise.all(volumes.map(async (volume) => ({ ...volume, UsageData: {
    // The size -1 means that it is not known.
    Size: (!volume.Driver || volume.Driver === 'local') && typeof volume.Mountpoint === 'string' ? await directorySize(volume.Mountpoint) : -1,
    RefCount: counts.get(String(volume.Name)) ?? 0,
  } })));
  const size = (list: typeof items): number => list.reduce((sum, { UsageData }) => sum + Math.max(UsageData.Size, 0), 0);
  const active = items.filter(({ UsageData }) => UsageData.RefCount > 0);
  const total = size(items);
  return { ActiveCount: active.length, TotalCount: items.length, Reclaimable: total - size(active), TotalSize: total, Items: items };
}

function countBy(names: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {counts.set(name, (counts.get(name) ?? 0) + 1);}
  return counts;
}

async function directorySize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isFile()) {return info.size;}
    if (!info.isDirectory()) {return 0;}
    let size = 0;
    for (const name of await readdir(path)) {size += Math.max(await directorySize(join(path, name)), 0);}
    return size;
  } catch {return -1;}
}
