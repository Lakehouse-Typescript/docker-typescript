import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, lstat, mkdtemp, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultEngineConfig, startEngine } from '../dist/index.js';
import { ImageStore } from '../dist/images/store.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { getImageAttestations } from '../dist/images/attestations.js';

const run = promisify(execFile);

test('Docker Buildx loads, inspects and pushes a multi-stage image', {
  skip: process.env.DOCKER_TYPESCRIPT_BUILDX_INTEGRATION !== '1',
  timeout: 240000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dts-buildx-'));
  const uploads = [];
  const registryBlobs = new Map();
  const registryManifests = new Map();
  let remoteArchive;
  const registry = createServer((req, res) => {
    const url = new URL(req.url, 'http://registry');
    const blob = /\/blobs\/(sha256:[a-f0-9]{64})$/.exec(decodeURIComponent(url.pathname));
    const manifest = /\/manifests\/([^/]+)$/.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && blob && registryBlobs.has(blob[1])) {
      const bytes = registryBlobs.get(blob[1]);
      res.writeHead(200, { 'content-length': bytes.length, 'docker-content-digest': blob[1] }).end(req.method === 'GET' ? bytes : undefined);
      return;
    }
    if (req.method === 'GET' && manifest && registryManifests.has(url.pathname)) {
      const item = registryManifests.get(url.pathname);
      res.writeHead(200, { 'content-type': item.type, 'docker-content-digest': item.digest }).end(item.bytes);
      return;
    }
    if (req.method === 'GET' && req.url === '/context.tar') {res.writeHead(200).end(remoteArchive); return;}
    if (req.method === 'GET' && req.url === '/Dockerfile') {res.writeHead(200).end('FROM scratch\nLABEL remote=plain\n'); return;}
    if (req.method === 'HEAD') {res.writeHead(404).end(); return;}
    if (req.method === 'POST') {res.writeHead(202, { location: '/v2/example/blobs/uploads/one' }).end(); return;}
    if (req.method === 'PUT') {
      void (async () => {
        const chunks = [];
        for await (const chunk of req) {chunks.push(chunk);}
        const bytes = Buffer.concat(chunks);
        const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
        if (url.searchParams.has('digest')) {registryBlobs.set(digest, bytes);}
        else if (manifest) {registryManifests.set(url.pathname, { bytes, digest, type: req.headers['content-type'] });}
        uploads.push({ path: req.url, digest });
        res.writeHead(201, { 'docker-content-digest': digest }).end();
      })().catch(() => res.destroy());
      return;
    }
    res.writeHead(404).end();
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const registryHost = '127.0.0.1:' + registry.address().port;
  const socket = join(root, 'engine.sock');
  const context = join(root, 'context');
  let engine;
  let gitDaemon;
  try {
    await mkdir(context);
    await writeFile(join(context, 'Dockerfile'), 'FROM scratch AS base\nCOPY hello.txt /hello.txt\nFROM base AS final\nARG GREETING\nLABEL greeting=$GREETING\nCOPY . /app/\n');
    await writeFile(join(context, 'hello.txt'), 'hello buildx\n');
    await symlink('hello.txt', join(context, 'hello-link'));
    engine = await startEngine({ ...defaultEngineConfig(), host: 'unix://' + socket, dataRoot: join(root, 'data'),
      insecureRegistries: [registryHost] });
    const docker = (...args) => run('docker', ['--host', 'unix://' + socket, ...args], { timeout: 45000, maxBuffer: 5 * 1024 * 1024 });
    const targets = await docker('buildx', 'build', '--call=targets', context);
    assert.match(targets.stdout, /final \(default\)/);
    const discovery = await docker('buildx', 'build', '--call=subrequests.describe,format=json', context);
    assert.deepEqual(JSON.parse(discovery.stdout).map(({ name }) => name),
      ['frontend.outline', 'frontend.targets', 'frontend.subrequests.describe']);
    const outline = await docker('buildx', 'build', '--call=outline', '--build-arg', 'GREETING=hello', context);
    assert.match(outline.stdout, /GREETING/);
    assert.match(outline.stdout, /hello/);
    await docker('buildx', 'build', '--check', '--build-arg', 'GREETING=hello', context);
    const lintFile = join(root, 'Lint.Dockerfile');
    await writeFile(lintFile, 'FROM scratch\nARG API_KEY\nWORKDIR app\nCMD echo hi\n');
    const lint = await docker('buildx', 'build', '--check', '-f', lintFile, context).catch((error) => error);
    assert.match(lint.stdout + lint.stderr, /SecretsUsedInArgOrEnv/);
    const build = ['buildx', 'build', '--load', '--build-arg', 'GREETING=hello', '-t', 'buildx-check', context];
    await docker(...build);
    const image = await new ImageStore(join(root, 'data')).find('buildx-check');
    assert.equal(image.config.config.Labels.greeting, 'hello');
    assert.equal(image.manifest.layers.length, 2);
    assert.equal(image.config.rootfs.diff_ids.length, 2);
    assert.equal(image.config.history.filter((entry) => !entry.empty_layer).length, 2);
    await docker('buildx', 'build', '--provenance=false', '--output',
      'type=image,name=buildx-converted,compression=estargz,force-compression=true', context);
    const converted = await new ImageStore(join(root, 'data')).find('buildx-converted');
    assert.ok(converted.manifest.layers.every((layer) => layer.annotations?.['containerd.io/snapshot/stargz/toc.digest']));
    await docker('buildx', 'build', '--provenance=false', '--output',
      'type=registry,name=' + registryHost + '/converted:latest,compression=estargz,force-compression=true', context);
    const pushed = JSON.parse(registryManifests.get('/v2/converted/manifests/latest').bytes);
    assert.ok(pushed.layers.every((layer) => layer.annotations?.['containerd.io/snapshot/stargz/toc.digest']));
    const rootfs = join(root, 'rootfs');
    await prepareContainerRootfs(new ImageStore(join(root, 'data')), image, rootfs);
    assert.deepEqual(await readdir(join(rootfs, 'app')), ['Dockerfile', 'hello-link', 'hello.txt']);
    assert.equal(await readFile(join(rootfs, 'app/hello.txt'), 'utf8'), 'hello buildx\n');
    const modeFile = join(context, 'Mode.Dockerfile');
    await writeFile(modeFile, 'FROM scratch\nCOPY --chmod=+x hello.txt /executable\nCOPY --chmod=u=rwX,go=rX hello.txt /regular\n');
    await docker('buildx', 'build', '--load', '-f', modeFile, '-t', 'buildx-modes', context);
    const modeImage = await new ImageStore(join(root, 'data')).find('buildx-modes');
    const modeRoot = join(root, 'mode-rootfs');
    await prepareContainerRootfs(new ImageStore(join(root, 'data')), modeImage, modeRoot);
    const sourceMode = (await lstat(join(context, 'hello.txt'))).mode & 0o777;
    assert.equal((await lstat(join(modeRoot, 'executable'))).mode & 0o777, sourceMode | 0o111);
    assert.equal((await lstat(join(modeRoot, 'regular'))).mode & 0o777, 0o644);
    await rm(modeFile);
    const contextTar = join(root, 'context.tar');
    await run('tar', ['-cf', contextTar, '-C', context, '.']);
    const contextBytes = await readFile(contextTar);
    remoteArchive = contextBytes;
    const dockerStdin = (input, ...args) => new Promise((resolve, reject) => {
      const child = execFile('docker', ['--host', 'unix://' + socket, 'buildx', 'build', ...args, '-'], { timeout: 45000 },
        (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
    assert.match(await dockerStdin(contextBytes, '--call=targets'), /final \(default\)/);
    await dockerStdin(contextBytes, '--load', '--build-arg', 'GREETING=stdin', '-t', 'buildx-stdin-check');
    const stdinImage = await new ImageStore(join(root, 'data')).find('buildx-stdin-check');
    assert.equal(stdinImage.config.config.Labels.greeting, 'stdin');
    const stdinRoot = join(root, 'stdin-root');
    await prepareContainerRootfs(new ImageStore(join(root, 'data')), stdinImage, stdinRoot);
    assert.equal(await readFile(join(stdinRoot, 'app/hello.txt'), 'utf8'), 'hello buildx\n');
    await dockerStdin('FROM scratch\nLABEL stdin=plain\n', '--load', '-t', 'buildx-plain-check');
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-plain-check')).config.config.Labels.stdin, 'plain');
    await docker('buildx', 'build', '--load', '--build-arg', 'GREETING=remote', '-t', 'buildx-remote-check',
      'http://' + registryHost + '/context.tar');
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-remote-check')).config.config.Labels.greeting, 'remote');
    await docker('buildx', 'build', '--load', '-t', 'buildx-remote-plain-check', 'http://' + registryHost + '/Dockerfile');
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-remote-plain-check')).config.config.Labels.remote, 'plain');
    const repository = join(root, 'git-context');
    await run('cp', ['-a', context, repository]);
    await run('cp', ['-a', context, join(repository, 'subdir')]);
    await run('git', ['init', '--quiet', '--initial-branch=main', repository]);
    await run('git', ['-C', repository, 'add', '.']);
    await run('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'initial']);
    const portServer = createSocketServer();
    portServer.listen(0, '127.0.0.1');
    await once(portServer, 'listening');
    const gitPort = portServer.address().port;
    await new Promise((resolve) => portServer.close(resolve));
    gitDaemon = spawn('git', ['daemon', '--verbose', '--reuseaddr', '--listen=127.0.0.1', '--port=' + gitPort,
      '--base-path=' + root, '--export-all', root], { stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise((resolve, reject) => {
      gitDaemon.once('error', reject);
      gitDaemon.once('exit', (code) => reject(new Error('Git daemon exited: ' + code)));
      gitDaemon.stderr.on('data', (data) => {if (data.toString().includes('Ready to rumble')) {resolve();}});
    });
    await docker('buildx', 'build', '--load', '--build-arg', 'GREETING=git', '-t', 'buildx-git-check',
      'git://127.0.0.1:' + gitPort + '/git-context#main');
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-git-check')).config.config.Labels.greeting, 'git');
    const commit = (await run('git', ['-C', repository, 'rev-parse', 'HEAD'])).stdout.trim();
    await docker('buildx', 'build', '--load', '--build-arg', 'GREETING=query', '-t', 'buildx-git-query-check',
      'git://127.0.0.1:' + gitPort + '/git-context?branch=main&subdir=subdir&checksum=' + commit);
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-git-query-check')).config.config.Labels.greeting, 'query');
    const namedMain = join(root, 'named-main');
    const namedShared = join(root, 'named-shared');
    const namedFiles = join(root, 'named-files');
    await Promise.all([mkdir(namedMain), mkdir(namedShared), mkdir(namedFiles)]);
    await writeFile(join(namedMain, 'Dockerfile'), 'FROM scratch AS shared\nCOPY --from=missing /missing /missing\nFROM shared AS final\nCOPY --from=files / /files/\n');
    await writeFile(join(namedShared, 'shared.txt'), 'shared');
    await writeFile(join(namedFiles, 'file.txt'), 'first');
    await writeFile(join(namedFiles, 'hidden.txt'), 'hidden');
    await writeFile(join(namedFiles, '.dockerignore'), 'hidden.txt\n');
    const namedBuild = () => docker('buildx', 'build', '--load', '-t', 'buildx-named-check',
      '--build-context', 'shared=' + namedShared, '--build-context', 'files=' + namedFiles,
      '--build-context', 'unused=http://' + registryHost + '/missing', namedMain);
    await namedBuild();
    const namedStore = new ImageStore(join(root, 'data'));
    const namedRoot = join(root, 'named-root');
    await prepareContainerRootfs(namedStore, await namedStore.find('buildx-named-check'), namedRoot);
    assert.equal(await readFile(join(namedRoot, 'shared.txt'), 'utf8'), 'shared');
    assert.equal(await readFile(join(namedRoot, 'files/file.txt'), 'utf8'), 'first');
    await assert.rejects(readFile(join(namedRoot, 'files/hidden.txt')), { code: 'ENOENT' });
    await writeFile(join(namedFiles, 'file.txt'), 'second');
    await namedBuild();
    const updatedRoot = join(root, 'named-updated');
    await prepareContainerRootfs(namedStore, await namedStore.find('buildx-named-check'), updatedRoot);
    assert.equal(await readFile(join(updatedRoot, 'files/file.txt'), 'utf8'), 'second');
    await writeFile(join(namedMain, 'Dockerfile'), 'FROM base:latest\nCOPY --from=remote /context /remote\nCOPY --from=gitctx:latest /hello.txt /git.txt\n');
    await docker('buildx', 'build', '--load', '-t', 'buildx-named-sources',
      '--build-context', 'base=docker-image://buildx-check',
      '--build-context', 'remote=http://' + registryHost + '/Dockerfile',
      '--build-context', 'gitctx=git://127.0.0.1:' + gitPort + '/git-context#main', namedMain);
    const sourcesRoot = join(root, 'named-sources');
    const sourcesImage = await namedStore.find('buildx-named-sources');
    await prepareContainerRootfs(namedStore, sourcesImage, sourcesRoot);
    assert.equal(sourcesImage.config.config.Labels.greeting, 'hello');
    assert.equal(await readFile(join(sourcesRoot, 'git.txt'), 'utf8'), 'hello buildx\n');
    assert.match(await readFile(join(sourcesRoot, 'remote'), 'utf8'), /remote=plain/);
    await docker('buildx', 'build', '--push', '-t', registryHost + '/example:latest', '--build-arg', 'GREETING=hello', context);
    assert.ok(uploads.some((entry) => entry.path === '/v2/example/manifests/latest'));
    const output = join(root, 'output');
    await docker('buildx', 'build', '--output', 'type=local,dest=' + output, '--build-arg', 'GREETING=hello', context);
    assert.equal(await readFile(join(output, 'app/hello.txt'), 'utf8'), 'hello buildx\n');
    assert.equal(await readlink(join(output, 'app/hello-link')), 'hello.txt');
    const archive = join(root, 'output.tar');
    await docker('buildx', 'build', '--output', 'type=tar,dest=' + archive, '--build-arg', 'GREETING=hello', context);
    assert.equal((await run('tar', ['-xOf', archive, './app/hello.txt'])).stdout, 'hello buildx\n');
    const combinedOutput = join(root, 'combined-output');
    const combinedArchive = join(root, 'combined.tar');
    await docker('buildx', 'build', '--output', 'type=local,dest=' + combinedOutput,
      '--output', 'type=tar,dest=' + combinedArchive, '--output', 'type=image,name=buildx-combined-check',
      '--build-arg', 'GREETING=hello', context);
    assert.equal(await readFile(join(combinedOutput, 'app/hello.txt'), 'utf8'), 'hello buildx\n');
    assert.equal((await run('tar', ['-xOf', combinedArchive, './app/hello.txt'])).stdout, 'hello buildx\n');
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-combined-check')).config.config.Labels.greeting, 'hello');
    const architecture = process.arch === 'arm64' ? 'amd64' : 'arm64';
    await docker('buildx', 'build', '--load', '--platform', 'linux/' + architecture, '-t', 'buildx-platform-check', context);
    assert.equal((await new ImageStore(join(root, 'data')).find('buildx-platform-check')).platform.architecture, architecture);
    const stages = join(root, 'stages');
    await mkdir(stages);
    await writeFile(join(stages, 'Dockerfile'), 'FROM scratch AS unused\nCOPY missing /missing\n' +
      'FROM scratch AS base\nCOPY value /value\nFROM scratch\nCOPY --from=base /value /result\n');
    await writeFile(join(stages, 'value'), 'reachable');
    await docker('buildx', 'build', '--load', '-t', 'buildx-stages-check', stages);
    const stageImages = new ImageStore(join(root, 'data'));
    const stageRoot = join(root, 'stage-root');
    await prepareContainerRootfs(stageImages, await stageImages.find('buildx-stages-check'), stageRoot);
    assert.equal(await readFile(join(stageRoot, 'result'), 'utf8'), 'reachable');
    const multi = join(root, 'multi');
    await mkdir(multi);
    await writeFile(join(multi, 'Dockerfile'), 'FROM scratch\nARG TARGETARCH\nLABEL architecture=$TARGETARCH\nCOPY value /value\n');
    await writeFile(join(multi, 'value'), 'multi');
    const provenanceOutput = join(root, 'provenance-output');
    await docker('buildx', 'build', '--provenance=mode=min,version=v0.2', '--output', 'type=local,dest=' + provenanceOutput, multi);
    const provenance = JSON.parse(await readFile(join(provenanceOutput, 'provenance.json'), 'utf8'));
    assert.equal(provenance.predicateType, 'https://slsa.dev/provenance/v0.2');
    assert.equal(provenance.subject.find((entry) => entry.name === 'value').digest.sha256, createHash('sha256').update('multi').digest('hex'));
    const noProvenanceArchive = join(root, 'without-provenance.tar');
    await docker('buildx', 'build', '--provenance=false', '--output', 'type=oci,dest=' + noProvenanceArchive, multi);
    const noProvenanceRoot = JSON.parse((await run('tar', ['-xOf', noProvenanceArchive, 'index.json'])).stdout);
    assert.equal(noProvenanceRoot.manifests.length, 1);
    assert.equal(noProvenanceRoot.manifests[0].mediaType, 'application/vnd.oci.image.manifest.v1+json');
    await docker('buildx', 'build', '--output', 'type=image,name=buildx-multi-check', '--platform', 'linux/amd64,linux/arm64', multi);
    const amd64 = await stageImages.find('buildx-multi-check', 'linux/amd64');
    const arm64 = await stageImages.find('buildx-multi-check', 'linux/arm64');
    assert.ok(amd64.indexDigest);
    assert.equal(amd64.indexDigest, arm64.indexDigest);
    assert.equal(amd64.config.config.Labels.architecture, 'amd64');
    assert.equal(arm64.config.config.Labels.architecture, 'arm64');
    const epochArchive = join(root, 'epoch.oci.tar');
    await docker('buildx', 'build', '--provenance=false', '--build-arg', 'SOURCE_DATE_EPOCH=1000',
      '--output', 'type=oci,rewrite-timestamp=true,dest=' + epochArchive, multi);
    const epochRoot = JSON.parse((await run('tar', ['-xOf', epochArchive, 'index.json'])).stdout);
    const epochManifest = JSON.parse((await run('tar', ['-xOf', epochArchive,
      'blobs/sha256/' + epochRoot.manifests[0].digest.slice(7)])).stdout);
    const epochConfig = JSON.parse((await run('tar', ['-xOf', epochArchive,
      'blobs/sha256/' + epochManifest.config.digest.slice(7)])).stdout);
    assert.equal(Date.parse(epochConfig.created), 1000 * 1000);
    const ociDirectory = join(root, 'multi-oci-directory');
    await docker('buildx', 'build', '--provenance=false', '--output', 'type=oci,tar=false,dest=' + ociDirectory,
      '--platform', 'linux/amd64,linux/arm64', '-t', 'example:directory', multi);
    const directoryIndex = JSON.parse(await readFile(join(ociDirectory, 'index.json'), 'utf8'));
    assert.ok(directoryIndex.manifests[0].digest.startsWith('sha256:'));
    const ociArchive = join(root, 'multi.oci.tar');
    await docker('buildx', 'build', '--output', 'type=oci,dest=' + ociArchive, '--platform', 'linux/amd64,linux/arm64', '-t', 'example:multi', multi);
    const ociIndex = JSON.parse((await run('tar', ['-xOf', ociArchive, 'index.json'])).stdout);
    assert.equal(ociIndex.manifests[0].annotations['org.opencontainers.image.ref.name'], 'multi');
    assert.equal(ociIndex.manifests[0].annotations['io.containerd.image.name'], 'docker.io/library/example:multi');
    const indexDigest = ociIndex.manifests[0].digest.slice('sha256:'.length);
    const platformIndex = JSON.parse((await run('tar', ['-xOf', ociArchive, 'blobs/sha256/' + indexDigest])).stdout);
    const imageManifests = platformIndex.manifests.filter((entry) => entry.platform.architecture !== 'unknown');
    const attestations = platformIndex.manifests.filter((entry) => entry.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest');
    assert.deepEqual(imageManifests.map((entry) => entry.platform.architecture).sort(), ['amd64', 'arm64']);
    assert.deepEqual(attestations.map((entry) => entry.annotations['vnd.docker.reference.digest']).sort(),
      imageManifests.map((entry) => entry.digest).sort());
    const secondSocket = 'unix://' + join(root, 'second.sock');
    const secondRoot = join(root, 'second-data');
    const secondEngine = await startEngine({ ...defaultEngineConfig(), host: secondSocket, dataRoot: secondRoot, insecureRegistries: [registryHost] });
    const secondDocker = (...args) => run('docker', ['--host', secondSocket, ...args], { timeout: 45000 });
    try {
      const inlineContext = join(root, 'cache-inline');
      await mkdir(inlineContext);
      await writeFile(join(inlineContext, 'Dockerfile'), 'FROM scratch\nCOPY value /value\nCOPY other /other\n');
      await writeFile(join(inlineContext, 'value'), 'inline value');
      await writeFile(join(inlineContext, 'other'), 'inline other');
      const inlineRef = registryHost + '/inline:latest';
      await docker('buildx', 'build', '--provenance=false', '--cache-to', 'type=inline', '--push', '-t', inlineRef, inlineContext);
      const inlineManifest = JSON.parse(registryManifests.get('/v2/inline/manifests/latest').bytes);
      const inlineConfig = JSON.parse(registryBlobs.get(inlineManifest.config.digest));
      assert.ok(JSON.parse(Buffer.from(inlineConfig['moby.buildkit.cache.v0'], 'base64')).some((record) => record.layers?.length));
      const inlineBuild = await secondDocker('buildx', 'build', '--progress=plain', '--provenance=false', '--cache-from',
        'type=registry,ref=' + inlineRef, '--load', '-t', 'inline-destination', inlineContext);
      assert.match(inlineBuild.stdout + inlineBuild.stderr, / CACHED\n/);
      const inlineRoot = join(root, 'inline-cache-root');
      await prepareContainerRootfs(new ImageStore(secondRoot), await new ImageStore(secondRoot).find('inline-destination'), inlineRoot);
      assert.equal(await readFile(join(inlineRoot, 'value'), 'utf8'), 'inline value');
      assert.equal(await readFile(join(inlineRoot, 'other'), 'utf8'), 'inline other');
      const inlineArgRef = registryHost + '/inline:arg';
      await docker('buildx', 'build', '--provenance=false', '--build-arg', 'BUILDKIT_INLINE_CACHE=1',
        '--push', '-t', inlineArgRef, inlineContext);
      const inlineArgManifest = JSON.parse(registryManifests.get('/v2/inline/manifests/arg').bytes);
      assert.ok(JSON.parse(registryBlobs.get(inlineArgManifest.config.digest))['moby.buildkit.cache.v0']);
      const cacheRef = registryHost + '/cache:latest';
      await docker('buildx', 'build', '--provenance=false', '--cache-to', 'type=registry,ref=' + cacheRef, '--load', '-t', 'cache-source', multi);
      await secondDocker('buildx', 'build', '--provenance=false', '--cache-from', 'type=registry,ref=' + cacheRef,
        '--load', '-t', 'cache-destination', multi);
      assert.equal((await new ImageStore(secondRoot).find('cache-destination')).configDigest,
        (await stageImages.find('cache-source')).configDigest);
      assert.ok(registryManifests.has('/v2/cache/manifests/latest'));
      for (const [suffix, options, mediaType] of [
        ['oci-index', 'image-manifest=false', 'application/vnd.oci.image.index.v1+json'],
        ['docker-list', 'oci-mediatypes=false', 'application/vnd.docker.distribution.manifest.list.v2+json'],
      ]) {
        const formatContext = join(root, 'cache-' + suffix);
        await mkdir(formatContext);
        await writeFile(join(formatContext, 'Dockerfile'), 'FROM scratch\nCOPY value /value\n');
        await writeFile(join(formatContext, 'value'), suffix);
        const ref = registryHost + '/cache:' + suffix;
        await docker('buildx', 'build', '--provenance=false', '--cache-to', 'type=registry,ref=' + ref + ',' + options,
          '--load', '-t', 'source-' + suffix, formatContext);
        const document = registryManifests.get('/v2/cache/manifests/' + suffix);
        assert.equal(document.type, mediaType);
        const descriptors = JSON.parse(document.bytes).manifests;
        assert.equal(descriptors.at(-1).mediaType, 'application/vnd.buildkit.cacheconfig.v0');
        if (suffix === 'docker-list') {assert.equal(descriptors[0].mediaType, 'application/vnd.docker.image.rootfs.diff.tar.gzip');}
        await secondDocker('buildx', 'build', '--provenance=false', '--cache-from', 'type=registry,ref=' + ref,
          '--load', '-t', 'destination-' + suffix, formatContext);
        assert.equal((await new ImageStore(secondRoot).find('destination-' + suffix)).configDigest,
          (await new ImageStore(join(root, 'data')).find('source-' + suffix)).configDigest);
      }
      const localContext = join(root, 'cache-local-context');
      const localCache = join(root, 'cache-local-store');
      await mkdir(localContext);
      await writeFile(join(localContext, 'Dockerfile'), 'FROM scratch\nCOPY value /value\n');
      await writeFile(join(localContext, 'value'), 'local cache');
      await docker('buildx', 'build', '--provenance=false', '--cache-to', 'type=local,dest=' + localCache + ',mode=max',
        '--load', '-t', 'local-cache-source', localContext);
      const localIndex = JSON.parse(await readFile(join(localCache, 'index.json'), 'utf8'));
      assert.equal(localIndex.manifests[0].mediaType, 'application/vnd.oci.image.manifest.v1+json');
      await secondDocker('buildx', 'build', '--provenance=false', '--cache-from', 'type=local,src=' + localCache,
        '--load', '-t', 'local-cache-destination', localContext);
      assert.equal((await new ImageStore(secondRoot).find('local-cache-destination')).configDigest,
        (await new ImageStore(join(root, 'data')).find('local-cache-source')).configDigest);
      const seekableCache = join(root, 'cache-seekable-store');
      await docker('buildx', 'build', '--provenance=false', '--cache-to',
        'type=local,dest=' + seekableCache + ',compression=estargz,force-compression=true',
        '--load', '-t', 'seekable-cache-source', localContext);
      const seekableIndex = JSON.parse(await readFile(join(seekableCache, 'index.json'), 'utf8'));
      const seekableManifest = JSON.parse(await readFile(join(seekableCache, 'blobs', 'sha256',
        seekableIndex.manifests[0].digest.slice(7)), 'utf8'));
      assert.ok(seekableManifest.layers.some((layer) => layer.annotations?.['containerd.io/snapshot/stargz/toc.digest']));
      const seekableBuild = await secondDocker('buildx', 'build', '--progress=plain', '--provenance=false',
        '--cache-from', 'type=local,src=' + seekableCache, '--load', '-t', 'seekable-cache-destination', localContext);
      assert.match(seekableBuild.stdout + seekableBuild.stderr, / CACHED\n/);
      const seekableRoot = join(root, 'seekable-cache-root');
      await prepareContainerRootfs(new ImageStore(secondRoot), await new ImageStore(secondRoot).find('seekable-cache-destination'), seekableRoot);
      assert.equal(await readFile(join(seekableRoot, 'value'), 'utf8'), 'local cache');
      const maxContext = join(root, 'cache-max');
      await mkdir(maxContext);
      await writeFile(join(maxContext, 'value'), 'cached content');
      await writeFile(join(maxContext, 'Dockerfile'), 'FROM scratch\nCOPY value /value\nLABEL revision=one\n');
      const maxRef = registryHost + '/cache:max';
      await docker('buildx', 'build', '--provenance=false', '--cache-to', 'type=registry,ref=' + maxRef + ',mode=max',
        '--load', '-t', 'cache-max-source', maxContext);
      await writeFile(join(maxContext, 'Dockerfile'), 'FROM scratch\nCOPY value /value\nLABEL revision=two\n');
      const maxBuild = await secondDocker('buildx', 'build', '--progress=plain', '--provenance=false',
        '--cache-from', 'type=registry,ref=' + maxRef, '--load', '-t', 'cache-max-destination', maxContext);
      assert.match(maxBuild.stdout + maxBuild.stderr, / CACHED\n/);
      const maxImage = await new ImageStore(secondRoot).find('cache-max-destination');
      assert.equal(maxImage.config.config.Labels.revision, 'two');
      const forwardContext = join(root, 'cache-forward');
      await mkdir(forwardContext);
      await writeFile(join(forwardContext, 'value'), 'forward');
      await writeFile(join(forwardContext, 'Dockerfile'), 'FROM scratch AS final\nCOPY --from=2 /value /result\n' +
        'FROM scratch AS unused\nCOPY missing /missing\nFROM scratch AS data\nCOPY value /value\n');
      const forwardRef = registryHost + '/cache:forward';
      await docker('buildx', 'build', '--target', 'final', '--provenance=false', '--cache-to',
        'type=registry,ref=' + forwardRef, '--load', '-t', 'cache-forward-source', forwardContext);
      await secondDocker('buildx', 'build', '--target', 'final', '--provenance=false', '--cache-from',
        'type=registry,ref=' + forwardRef, '--load', '-t', 'cache-forward-destination', forwardContext);
      assert.equal((await new ImageStore(secondRoot).find('cache-forward-destination')).configDigest,
        (await stageImages.find('cache-forward-source')).configDigest);
      const partial = await secondDocker('load', '--platform', 'linux/arm64', '--input', ociArchive);
      assert.equal((partial.stdout + partial.stderr).trim(), 'Loaded image: example:multi');
      const loadedStore = new ImageStore(secondRoot);
      assert.equal((await loadedStore.find('example:multi', 'linux/arm64')).platform.architecture, 'arm64');
      await assert.rejects(loadedStore.find('example:multi', 'linux/amd64'), /not available/);
      const full = await secondDocker('load', '--input', ociArchive);
      assert.equal((full.stdout + full.stderr).trim(), 'Loaded image: example:multi');
      const loadedAmd64 = await loadedStore.find('example:multi', 'linux/amd64');
      const loadedArm64 = await loadedStore.find('example:multi', 'linux/arm64');
      assert.equal(loadedAmd64.indexDigest, 'sha256:' + indexDigest);
      assert.equal(loadedArm64.indexDigest, loadedAmd64.indexDigest);
      const inspectedArm64 = await secondDocker('image', 'inspect', '--platform', 'linux/arm64', '--format', '{{.Architecture}}', 'example:multi');
      assert.equal(inspectedArm64.stdout.trim(), 'arm64');
    } finally {await secondEngine.close();}
    const dockerArchive = join(root, 'single.docker.tar');
    await docker('buildx', 'build', '--output', 'type=docker,dest=' + dockerArchive, '-t', 'example:single', multi);
    const dockerManifest = JSON.parse((await run('tar', ['-xOf', dockerArchive, 'manifest.json'])).stdout);
    assert.deepEqual(dockerManifest[0].RepoTags, ['example:single']);
    const multiOutput = join(root, 'multi-output');
    await docker('buildx', 'build', '--output', 'type=local,dest=' + multiOutput, '--platform', 'linux/amd64,linux/arm64', multi);
    assert.equal(await readFile(join(multiOutput, 'linux_amd64/value'), 'utf8'), 'multi');
    assert.equal(await readFile(join(multiOutput, 'linux_arm64/value'), 'utf8'), 'multi');
    await assert.rejects(docker('buildx', 'build', '--output', 'type=local,platform-split=false,dest=' + join(root, 'merged-output'),
      '--platform', 'linux/amd64,linux/arm64', multi), /Cannot overwrite/);
    await docker('buildx', 'build', '--push', '--platform', 'linux/amd64,linux/arm64', '-t', registryHost + '/example:multi', multi);
    if (process.env.DOCKER_TYPESCRIPT_ROOTLESS_TEST === '1') {
      const scanner = join(root, 'scanner');
      await mkdir(scanner);
      await copyFile(process.env.BUSYBOX_PATH ?? '/usr/bin/busybox', join(scanner, 'busybox'));
      await writeFile(join(scanner, 'scan'), 'test -f /run/src/core/sbom/value || exit 1\nprintf \'%s\' \'{"_type":"https://in-toto.io/Statement/v1","predicateType":"https://spdx.dev/Document","predicate":{"spdxVersion":"SPDX-2.3","packages":[]}}\' > "$BUILDKIT_SCAN_DESTINATION/sbom.spdx.json"\n');
      await writeFile(join(scanner, 'Dockerfile'), 'FROM scratch\nCOPY busybox /busybox\nCOPY scan /scan\nENTRYPOINT ["/busybox","sh","/scan"]\n');
      await docker('buildx', 'build', '--load', '--provenance=false', '-t', 'local-scanner', scanner);
      await docker('buildx', 'build', '--sbom=generator=local-scanner:latest', '--output', 'type=image,name=sbom-check', multi);
      const sboms = await getImageAttestations(stageImages, 'sbom-check', { types: ['https://spdx.dev/Document'], includeStatement: true });
      assert.equal(sboms[0].Statement.predicate.spdxVersion, 'SPDX-2.3');
    }
    assert.ok(uploads.some((entry) => entry.path.endsWith('/manifests/multi') && entry.digest.startsWith('sha256:')));
  } finally {
    if (gitDaemon && gitDaemon.exitCode === null) {gitDaemon.kill(); await once(gitDaemon, 'exit');}
    await engine?.close();
    await new Promise((resolve) => registry.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
