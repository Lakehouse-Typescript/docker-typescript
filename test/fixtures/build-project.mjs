import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareContainerRootfs } from '../../dist/containers/rootfs.js';
import { buildImage } from '../../dist/images/build.js';
import { saveFilesystemImage } from '../../dist/images/create.js';
import { ImageStore } from '../../dist/images/store.js';
import { defaultEngineConfig } from '../../dist/index.js';
import { buildContainers } from './build-containers.mjs';

/** Builds Dockerfiles without a daemon. All builds of a project share one image store and its build cache. */
export async function buildProject(t) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-build-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  let count = 0;
  const directory = (name) => join(root, name + '-' + (count += 1));

  /** `files` maps names in the build context to their content. `prepare` can add what is not a file. */
  const build = async (dockerfile, { files = {}, prepare, containers = buildContainers(), ...options } = {}) => {
    const context = directory('context');
    await mkdir(context);
    if (dockerfile !== undefined) {await writeFile(join(context, 'Dockerfile'), dockerfile);}
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(context, name)), { recursive: true });
      await writeFile(join(context, name), content);
    }
    await prepare?.(context);
    const archive = context + '.tar';
    execFileSync('tar', ['-cf', archive, '-C', context, '.']);
    return buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), { dockerfile: 'Dockerfile', tags: [], quiet: false,
      buildArgs: {}, labels: {}, pull: false, buildkit: true, pruneStages: options.buildkit !== false, onProgress() {}, ...options });
  };
  const unpack = async (image) => {
    const target = directory('unpacked');
    await prepareContainerRootfs(images, image, target);
    return target;
  };
  const files = async (image) => execFileSync('find', [await unpack(image), '-mindepth', '1', '-printf', '%P\n'], { encoding: 'utf8' })
    .trim().split('\n').sort();
  const saveImage = async (tag, prepare, config = {}) => {
    const rootfsPath = directory('image');
    await mkdir(rootfsPath);
    await prepare(rootfsPath);
    await saveFilesystemImage(images, { rootfsPath, platform: { os: 'linux', architecture: 'amd64' }, config, tags: [tag], history: [], createdBy: 'base' });
  };
  return { root, images, build, unpack, files, saveImage };
}
