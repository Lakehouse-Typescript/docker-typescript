import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startEngine } from '../dist/daemon/server.js';

test('pull, inspect, tag, list, and remove an OCI image through the Engine API', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-typescript-test-'));
  const socketPath = join(root, 'engine.sock');
  const fakeRunc = join(root, 'fake-runc');
  await writeFile(fakeRunc, fakeRuncScript, { mode: 0o700 });
  await chmod(fakeRunc, 0o700);
  const layerRoot = join(root, 'layer-input');
  await mkdir(join(layerRoot, 'app'), { recursive: true });
  await writeFile(join(layerRoot, 'app', 'message.txt'), 'hello from image\n');
  const layerBytes = execFileSync('tar', ['-cf', '-', '-C', layerRoot, '.']);
  const configBytes = Buffer.from(JSON.stringify({
    architecture: 'amd64',
    os: 'linux',
    created: '2025-01-01T00:00:00Z',
    config: { Env: ['PATH=/usr/bin'], Labels: { app: 'widget' }, Volumes: { '/cache': {} } },
    rootfs: { type: 'layers', diff_ids: [digest(layerBytes)] },
    history: [],
  }));
  const configDigest = digest(configBytes);
  const layerDigest = digest(layerBytes);
  const manifestBytes = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: configDigest,
      size: configBytes.length,
    },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layerDigest, size: layerBytes.length }],
  }));
  const manifestDigest = digest(manifestBytes);
  const blobs = new Map([[configDigest, configBytes], [layerDigest, layerBytes]]);
  const repositoryBlobs = new Map([['acme/widget', new Set([configDigest, layerDigest])]]);
  let remoteDockerfile = '';
  const registry = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://registry.local');
    if (requestUrl.pathname === '/remote/Dockerfile') {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(remoteDockerfile);
      return;
    }
    if (requestUrl.pathname === '/remote/payload.txt') {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('added from a remote URL\n');
      return;
    }
    if (requestUrl.pathname === '/v2/acme/widget/manifests/latest') {
      response.writeHead(200, {
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
        'Docker-Content-Digest': manifestDigest,
      });
      response.end(manifestBytes);
      return;
    }
    const uploadStart = /^\/v2\/(.+)\/blobs\/uploads\/$/.exec(requestUrl.pathname);
    if (request.method === 'POST' && uploadStart?.[1]) {
      response.writeHead(202, { Location: '/v2/' + uploadStart[1] + '/blobs/uploads/' + randomUUID() });
      response.end();
      return;
    }
    const upload = /^\/v2\/(.+)\/blobs\/uploads\/[^/]+$/.exec(requestUrl.pathname);
    if (request.method === 'PUT' && upload?.[1]) {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) {chunks.push(Buffer.from(chunk));}
        const content = Buffer.concat(chunks);
        const blobDigest = requestUrl.searchParams.get('digest');
        assert.equal(blobDigest, digest(content));
        blobs.set(blobDigest, content);
        if (!repositoryBlobs.has(upload[1])) {repositoryBlobs.set(upload[1], new Set());}
        repositoryBlobs.get(upload[1]).add(blobDigest);
        response.writeHead(201, { 'Docker-Content-Digest': blobDigest });
        response.end();
      })().catch((error) => {
        response.writeHead(500);
        response.end(String(error));
      });
      return;
    }
    const manifestUpload = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(requestUrl.pathname);
    if (request.method === 'PUT' && manifestUpload?.[1]) {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) {chunks.push(Buffer.from(chunk));}
        const content = Buffer.concat(chunks);
        const manifestHash = digest(content);
        blobs.set(manifestHash, content);
        response.writeHead(201, { 'Docker-Content-Digest': manifestHash });
        response.end();
      })();
      return;
    }
    const match = /^\/v2\/(.+)\/blobs\/(.+)$/.exec(requestUrl.pathname);
    if (match?.[1]) {
      const blobDigest = decodeURIComponent(match[2]);
      if (request.method === 'HEAD') {
        response.writeHead(repositoryBlobs.get(match[1])?.has(blobDigest) ? 200 : 404);
        response.end();
        return;
      }
      const blobContent = blobs.get(blobDigest);
      if (blobContent) {
        response.writeHead(200, { 'Content-Length': blobContent.length });
        response.end(blobContent);
      } else {
        response.writeHead(404);
        response.end(JSON.stringify({ errors: [{ message: 'blob not found' }] }));
      }
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ errors: [{ message: 'not found' }] }));
  });

  let engine;
  let loadEngine;
  try {
    registry.listen(0, '127.0.0.1');
    await once(registry, 'listening');
    const address = registry.address();
    assert.ok(address && typeof address === 'object');
    const registryAddress = '127.0.0.1:' + address.port;
    remoteDockerfile = [
      'FROM ' + registryAddress + '/acme/widget:latest',
      'ADD http://' + registryAddress + '/remote/payload.txt /remote.txt',
      'LABEL org.example.remote=yes',
      '',
    ].join('\n');
    engine = await startEngine({
      host: 'unix://' + socketPath,
      dataRoot: join(root, 'data'),
      insecureRegistries: [registryAddress],
      runcBinary: fakeRunc,
      serverVersion: '0.1.0',
      buildTime: 'test',
      gitCommit: 'test',
    });

    const ping = await engineRequest(socketPath, 'GET', '/_ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.body, 'OK');

    const pull = await engineRequest(socketPath, 'POST', '/v1.57/images/create?fromImage=' + encodeURIComponent(registryAddress + '/acme/widget') + '&tag=latest');
    assert.equal(pull.status, 200);
    assert.match(pull.body, /Pulling from/);
    assert.match(pull.body, /Downloaded newer image/);

    const listed = await engineRequest(socketPath, 'GET', '/v1.57/images/json');
    const images = JSON.parse(listed.body);
    assert.equal(images.length, 1);
    assert.equal(images[0].Id, configDigest);
    assert.deepEqual(images[0].RepoTags, [registryAddress + '/acme/widget:latest']);

    const inspect = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(configDigest) + '/json');
    assert.equal(inspect.status, 200);
    assert.equal(JSON.parse(inspect.body).Id, configDigest);

    const buildContext = join(root, 'build-context');
    await mkdir(buildContext, { recursive: true });
    await writeFile(join(buildContext, 'Dockerfile'), [
      'ARG BASE_IMAGE',
      'FROM $BASE_IMAGE AS base',
      'WORKDIR /opt/app',
      'RUN echo BUILD_RUN_MARKER > run-output.txt',
      'COPY payload.txt ./message.txt',
      'FROM $BASE_IMAGE AS final',
      'ARG BUILD_VERSION=default',
      'ENV APP_VERSION=$BUILD_VERSION APP_MODE=fixture',
      'WORKDIR /opt/app',
      'COPY --from=base /opt/app/message.txt ./message.txt',
      'COPY --from=base /opt/app/run-output.txt ./run-output.txt',
      'LABEL org.example.build=ready',
      'EXPOSE 8080/tcp',
      'EXPOSE 8081-8082/udp',
      'HEALTHCHECK --interval=5s --timeout=2s --retries=4 CMD ["check", "ready now"]',
      'CMD ["cat", "/opt/app/message.txt"]',
      '',
    ].join('\n'));
    await writeFile(join(buildContext, 'payload.txt'), 'built from a Dockerfile\n');
    const buildTar = execFileSync('tar', ['-cf', '-', '-C', buildContext, '.']);
    const builtTag = registryAddress + '/acme/built-widget:latest';
    const build = await engineBinaryRequest(
      socketPath,
      'POST',
      '/v1.57/build?t=' + encodeURIComponent(builtTag) + '&networkmode=host&buildargs=' + encodeURIComponent(JSON.stringify({
        BASE_IMAGE: registryAddress + '/acme/widget:latest',
        BUILD_VERSION: '2',
      })),
      buildTar,
      'application/x-tar',
    );
    assert.equal(build.status, 200);
    const buildOutput = build.body.toString('utf8');
    assert.match(buildOutput, /Successfully built/);
    const buildEvents = buildOutput.trim().split('\n').map((line) => JSON.parse(line));
    const builtId = buildEvents.find((event) => event.aux?.ID)?.aux.ID;
    assert.ok(builtId);
    const builtInspectResponse = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(builtTag) + '/json');
    assert.equal(builtInspectResponse.status, 200);
    const builtInspect = JSON.parse(builtInspectResponse.body);
    assert.equal(builtInspect.Id, builtId);
    assert.equal(builtInspect.Config.WorkingDir, '/opt/app');
    assert.deepEqual(builtInspect.Config.Cmd, ['cat', '/opt/app/message.txt']);
    assert.ok(builtInspect.Config.Env.includes('APP_VERSION=2'));
    assert.equal(builtInspect.Config.Labels['org.example.build'], 'ready');
    assert.deepEqual(Object.keys(builtInspect.Config.ExposedPorts), ['8080/tcp', '8081/udp', '8082/udp']);
    assert.deepEqual(builtInspect.Config.Healthcheck, {
      Interval: 5_000_000_000, Timeout: 2_000_000_000, Retries: 4, Test: ['CMD', 'check', 'ready now'],
    });

    const targetTag = registryAddress + '/acme/builder-stage:latest';
    const targetedBuild = await engineBinaryRequest(socketPath, 'POST', '/v1.57/build?target=base&networkmode=host&t='
      + encodeURIComponent(targetTag) + '&buildargs=' + encodeURIComponent(JSON.stringify({ BASE_IMAGE: registryAddress + '/acme/widget:latest' })), buildTar, 'application/x-tar');
    assert.equal(targetedBuild.status, 200);
    const targetInspectResponse = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(targetTag) + '/json');
    const targetInspect = JSON.parse(targetInspectResponse.body);
    assert.equal(targetInspect.Config.WorkingDir, '/opt/app');
    assert.equal(targetInspect.Config.Labels['org.example.build'], undefined);

    const remoteTag = registryAddress + '/acme/remote-widget:latest';
    const remoteBuild = await engineBinaryRequest(socketPath, 'POST', '/v1.57/build?remote='
      + encodeURIComponent('http://' + registryAddress + '/remote/Dockerfile') + '&t=' + encodeURIComponent(remoteTag));
    assert.equal(remoteBuild.status, 200);
    assert.match(remoteBuild.body.toString('utf8'), /Successfully built/);
    const remoteCreated = await engineRequest(socketPath, 'POST', '/v1.57/containers/create', {
      Image: remoteTag,
      Cmd: ['/bin/sh', '-c', 'true'],
      HostConfig: { NetworkMode: 'host' },
    });
    assert.equal(remoteCreated.status, 201);
    const remoteContainerId = JSON.parse(remoteCreated.body).Id;
    const remoteFile = await readFile(join(root, 'data', 'containers', 'rootfs', remoteContainerId, 'remote.txt'), 'utf8');
    assert.equal(remoteFile, 'added from a remote URL\n');
    await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + remoteContainerId + '?v=1');

    const textTag = registryAddress + '/acme/text-build:latest';
    const textBuild = await engineBinaryRequest(socketPath, 'POST', '/v1.57/build?t=' + encodeURIComponent(textTag),
      'FROM ' + registryAddress + '/acme/widget:latest\nLABEL org.example.input=text\n', 'text/plain');
    assert.equal(textBuild.status, 200, textBuild.body.toString());
    assert.match(textBuild.body.toString('utf8'), /Successfully built/);
    const textInspect = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(textTag) + '/json');
    assert.equal(JSON.parse(textInspect.body).Config.Labels['org.example.input'], 'text');

    const runCreated = await engineRequest(socketPath, 'POST', '/v1.57/containers/create', {
      Image: builtTag,
      Cmd: ['/bin/sh', '-c', 'true'],
      HostConfig: { NetworkMode: 'host' },
    });
    const runContainerId = JSON.parse(runCreated.body).Id;
    const runFile = await readFile(join(root, 'data', 'containers', 'rootfs', runContainerId, 'opt', 'app', 'run-output.txt'), 'utf8');
    assert.equal(runFile, 'BUILD_RUN_MARKER\n');
    await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + runContainerId + '?v=1');

    const volumeCreate = await engineRequest(socketPath, 'POST', '/v1.57/volumes/create', { Name: 'fixture-volume' });
    assert.equal(volumeCreate.status, 201);
    assert.equal(JSON.parse(volumeCreate.body).Name, 'fixture-volume');

    const networkCreate = await engineRequest(socketPath, 'POST', '/v1.57/networks/create', {
      Name: 'fixture-network',
      Driver: 'bridge',
      IPAM: { Config: [{ Subnet: '172.25.0.0/24', Gateway: '172.25.0.1' }] },
      Labels: { purpose: 'integration' },
    });
    assert.equal(networkCreate.status, 201, networkCreate.body);
    const networkId = JSON.parse(networkCreate.body).Id;
    const networkList = await engineRequest(socketPath, 'GET', '/v1.57/networks?filters=' + encodeURIComponent(JSON.stringify({ name: ['fixture-network'] })));
    assert.equal(JSON.parse(networkList.body).length, 1);
    const networkInspect = await engineRequest(socketPath, 'GET', '/v1.57/networks/' + networkId);
    assert.equal(JSON.parse(networkInspect.body).IPAM.Config[0].Subnet, '172.25.0.0/24');
    assert.equal(JSON.parse(networkInspect.body).Labels.purpose, 'integration');
    const networkDelete = await engineRequest(socketPath, 'DELETE', '/v1.57/networks/' + networkId);
    assert.equal(networkDelete.status, 204);

    const created = await engineRequest(socketPath, 'POST', '/v1.57/containers/create?name=image-fixture', {
      Image: registryAddress + '/acme/widget:latest',
      Labels: { 'com.docker.compose.project': 'fixture', 'com.docker.compose.service': 'web' },
      Cmd: ['/bin/sh', '-c', 'cat /app/message.txt'],
      HostConfig: { NetworkMode: 'host', Mounts: [{ Type: 'volume', Source: 'fixture-volume', Target: '/data' }] },
    });
    assert.equal(created.status, 201);
    const containerId = JSON.parse(created.body).Id;
    const containerInspect = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + containerId + '/json');
    assert.equal(containerInspect.status, 200);
    assert.equal(JSON.parse(containerInspect.body).State.Status, 'created');
    assert.equal(JSON.parse(containerInspect.body).Config.Image, registryAddress + '/acme/widget:latest');
    assert.equal(JSON.parse(containerInspect.body).Mounts.length, 2);
    const containerPathStat = await engineHeadRequest(socketPath, '/v1.57/containers/' + containerId + '/archive?path=%2Fapp%2Fmessage.txt');
    assert.equal(containerPathStat.status, 200);
    const pathStat = JSON.parse(Buffer.from(containerPathStat.headers['x-docker-container-path-stat'], 'base64').toString('utf8'));
    assert.equal(pathStat.name, 'message.txt');
    const containerArchive = await engineBinaryRequest(socketPath, 'GET', '/v1.57/containers/' + containerId + '/archive?path=%2Fapp%2Fmessage.txt');
    assert.equal(containerArchive.status, 200);
    assert.equal(execFileSync('tar', ['-xOf', '-', 'message.txt'], { input: containerArchive.body }).toString(), 'hello from image\n');
    const uploadRoot = join(root, 'container-upload');
    await mkdir(uploadRoot, { recursive: true });
    await writeFile(join(uploadRoot, 'uploaded.txt'), 'archive upload\n');
    const uploadArchive = execFileSync('tar', ['-cf', '-', '-C', uploadRoot, '.']);
    const extracted = await engineBinaryRequest(socketPath, 'PUT', '/v1.57/containers/' + containerId + '/archive?path=%2Fapp', uploadArchive, 'application/x-tar');
    assert.equal(extracted.status, 200);
    assert.equal(await readFile(join(root, 'data', 'containers', 'rootfs', containerId, 'app', 'uploaded.txt'), 'utf8'), 'archive upload\n');
    const exportedContainer = await engineBinaryRequest(socketPath, 'GET', '/v1.57/containers/' + containerId + '/export');
    assert.equal(exportedContainer.status, 200);
    assert.match(execFileSync('tar', ['-tf', '-'], { input: exportedContainer.body }).toString(), /app\/message.txt/);
    const changes = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + containerId + '/changes');
    assert.equal(JSON.parse(changes.body).find((change) => change.Path === '/app/uploaded.txt').Kind, 1);
    const imageInUse = await engineRequest(socketPath, 'DELETE', '/v1.57/images/' + encodeURIComponent(configDigest));
    assert.equal(imageInUse.status, 409);
    const containerList = await engineRequest(socketPath, 'GET', '/v1.57/containers/json?all=1');
    assert.equal(JSON.parse(containerList.body).length, 1);
    for (const [service, count] of [['web', 1], ['client', 0]]) {
      const filters = encodeURIComponent(JSON.stringify({ label: ['com.docker.compose.project=fixture', 'com.docker.compose.service=' + service] }));
      const filtered = await engineRequest(socketPath, 'GET', '/v1.57/containers/json?all=1&filters=' + filters);
      assert.equal(filtered.status, 200);
      assert.equal(JSON.parse(filtered.body).length, count);
    }
    const diskUsage = await engineRequest(socketPath, 'GET', '/v1.57/system/df?verbose=1');
    assert.equal(diskUsage.status, 200);
    assert.equal(JSON.parse(diskUsage.body).ContainerUsage.TotalCount, 1);
    assert.equal(JSON.parse(diskUsage.body).VolumeUsage.TotalCount, 2);
    assert.ok(JSON.parse(diskUsage.body).ImageUsage.TotalCount > 0);
    const eventFilters = encodeURIComponent(JSON.stringify({ type: ['container', 'image'], event: ['create', 'pull'] }));
    const eventUntil = encodeURIComponent(new Date(Date.now() + 100).toISOString());
    const events = await engineRequest(socketPath, 'GET', '/v1.57/events?since=0&until=' + eventUntil + '&filters=' + eventFilters);
    assert.equal(events.status, 200);
    assert.match(events.body, /"Type":"container"/);
    assert.match(events.body, /"Action":"create"/);
    assert.match(events.body, /"Action":"pull"/);
    const labelFilter = encodeURIComponent(JSON.stringify({ type: ['container'], label: ['com.docker.compose.project=fixture'] }));
    const labelledEvents = await engineRequest(socketPath, 'GET', '/v1.57/events?since=0&until=' + eventUntil + '&filters=' + labelFilter);
    const labelled = JSON.parse(labelledEvents.body.trim().split('\n')[0]);
    assert.equal(labelled.Actor.Attributes['com.docker.compose.project'], 'fixture');
    assert.equal(labelled.id, containerId);
    assert.equal(labelled.status, 'create');
    assert.equal(labelled.from, registryAddress + '/acme/widget:latest');
    const containerDelete = await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + containerId + '?v=1');
    assert.equal(containerDelete.status, 204);
    const volumeList = await engineRequest(socketPath, 'GET', '/v1.57/volumes');
    assert.equal(JSON.parse(volumeList.body).Volumes.length, 1);

    const invalidLog = await engineRequest(socketPath, 'POST', '/v1.57/containers/create', {
      Image: builtTag, Cmd: ['/bin/sh'], HostConfig: { NetworkMode: 'host', LogConfig: { Type: 'json-file', Config: { 'max-size': '0' } } },
    });
    assert.equal(invalidLog.status, 400);
    const noLogCreate = await engineRequest(socketPath, 'POST', '/v1.57/containers/create', {
      Image: builtTag, Cmd: ['/bin/sh'], HostConfig: { NetworkMode: 'host', LogConfig: { Type: 'none' } },
    });
    assert.equal(noLogCreate.status, 201);
    const noLogId = JSON.parse(noLogCreate.body).Id;
    const noLogInspect = JSON.parse((await engineRequest(socketPath, 'GET', '/v1.57/containers/' + noLogId + '/json')).body);
    assert.equal(noLogInspect.HostConfig.LogConfig.Type, 'none');
    assert.equal(noLogInspect.LogPath, '');
    for (const follow of ['0', '1']) {
      const unavailable = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + noLogId + '/logs?stdout=1&follow=' + follow);
      assert.equal(unavailable.status, 501);
    }
    await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + noLogId);

    const localLogCreate = await engineRequest(socketPath, 'POST', '/v1.57/containers/create', {
      Image: builtTag, Cmd: ['/bin/sh'], HostConfig: { NetworkMode: 'host', LogConfig: { Type: 'local', Config: { 'max-size': '1k' } } },
    });
    assert.equal(localLogCreate.status, 201);
    const localLogId = JSON.parse(localLogCreate.body).Id;
    assert.equal((await engineRequest(socketPath, 'POST', '/v1.57/containers/' + localLogId + '/start')).status, 204);
    let localLogs = '';
    for (let attempt = 0; attempt < 50 && !localLogs.includes('runtime-fixture-output'); attempt++) {
      localLogs = (await engineRequest(socketPath, 'GET', '/v1.57/containers/' + localLogId + '/logs?stdout=1')).body;
      if (!localLogs.includes('runtime-fixture-output')) {await new Promise((resolve) => setTimeout(resolve, 20));}
    }
    assert.match(localLogs, /runtime-fixture-output/);
    await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + localLogId + '?force=1');

    const restartedCreate = await engineRequest(socketPath, 'POST', '/v1.57/containers/create?name=runtime-fixture', {
      Image: registryAddress + '/acme/widget:latest',
      Cmd: ['/bin/sh', '-c', 'echo ignored by fixture runtime'],
      HostConfig: { NetworkMode: 'host' },
    });
    const runtimeId = JSON.parse(restartedCreate.body).Id;
    const stoppedStats = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/stats?stream=false');
    assert.equal(stoppedStats.status, 200);
    assert.deepEqual(JSON.parse(stoppedStats.body), { id: runtimeId, name: '/runtime-fixture', os_type: 'linux' });
    const start = await engineRequest(socketPath, 'POST', '/v1.57/containers/' + runtimeId + '/start');
    assert.equal(start.status, 204);
    const runningInspect = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/json');
    assert.equal(JSON.parse(runningInspect.body).State.Status, 'running');
    const stats = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/stats?stream=false&one-shot=true');
    assert.equal(stats.status, 200);
    assert.equal(JSON.parse(stats.body).id, runtimeId);
    assert.equal(JSON.parse(stats.body).os_type, 'linux');
    assert.ok(JSON.parse(stats.body).cpu_stats);
    assert.ok(JSON.parse(stats.body).memory_stats);
    assert.equal(JSON.parse(stats.body).networks, undefined);
    assert.equal(JSON.parse(stats.body).preread, undefined);
    const sampled = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/stats?stream=false');
    const sample = JSON.parse(sampled.body);
    assert.equal(sampled.status, 200);
    assert.ok(Date.parse(sample.preread) < Date.parse(sample.read));
    assert.ok(sample.precpu_stats.system_cpu_usage < sample.cpu_stats.system_cpu_usage);
    const samples = await readStatsSamples(socketPath, runtimeId, 2);
    assert.equal(samples[0].preread, undefined);
    assert.equal(samples[1].preread, samples[0].read);
    assert.deepEqual(samples[1].precpu_stats, samples[0].cpu_stats);
    const top = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/top?ps_args=-o%20pid%2Ccomm');
    assert.equal(top.status, 200, top.body);
    assert.ok(JSON.parse(top.body).Titles.includes('PID'));
    const commitTag = registryAddress + '/acme/commit-fixture';
    const committed = await engineRequest(socketPath, 'POST', '/v1.57/commit?container=' + runtimeId + '&pause=0&repo='
      + encodeURIComponent(commitTag) + '&tag=snapshot&author=Fixture&comment=Snapshot&changes='
      + encodeURIComponent('ENV SNAPSHOT=ready') + '&changes=' + encodeURIComponent('LABEL org.example.snapshot=yes'), {});
    assert.equal(committed.status, 201, committed.body);
    const committedImageId = JSON.parse(committed.body).Id;
    const committedInspect = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(commitTag + ':snapshot') + '/json');
    assert.equal(committedInspect.status, 200);
    assert.ok(JSON.parse(committedInspect.body).Config.Env.includes('SNAPSHOT=ready'));
    assert.equal(JSON.parse(committedInspect.body).Config.Labels['org.example.snapshot'], 'yes');
    assert.equal(JSON.parse(committedInspect.body).Author, 'Fixture');
    const execCreate = await engineRequest(socketPath, 'POST', '/v1.57/containers/' + runtimeId + '/exec', {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['/bin/sh', '-c', 'echo exec fixture'],
      Tty: false,
    });
    assert.equal(execCreate.status, 201);
    const execId = JSON.parse(execCreate.body).Id;
    const execStart = await engineRequest(socketPath, 'POST', '/v1.57/exec/' + execId + '/start', { Detach: false, Tty: false });
    assert.equal(execStart.status, 200);
    assert.match(execStart.body, /exec-fixture-output/);
    assert.match(execStart.body, /exec-fixture-error/);
    const execInspect = await engineRequest(socketPath, 'GET', '/v1.57/exec/' + execId + '/json');
    assert.equal(JSON.parse(execInspect.body).Running, false);
    assert.equal(JSON.parse(execInspect.body).ExitCode, 0);
    const interactiveExec = await engineRequest(socketPath, 'POST', '/v1.57/containers/' + runtimeId + '/exec', {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['/bin/sh', '-c', 'cat'],
      Tty: false,
    });
    const interactiveExecId = JSON.parse(interactiveExec.body).Id;
    const upgradedStart = await upgradedExecRequest(socketPath, '/v1.57/exec/' + interactiveExecId + '/start', { Detach: false, Tty: false }, 'exec-stdin');
    assert.match(upgradedStart.toString('latin1'), /^HTTP\/1\.1 101 UPGRADED\r\n/);
    assert.match(upgradedStart.toString('latin1'), /exec-fixture-output/);
    assert.match(upgradedStart.toString('latin1'), /exec-stdin:exec-stdin/);
    const stop = await engineRequest(socketPath, 'POST', '/v1.57/containers/' + runtimeId + '/stop?t=5');
    assert.equal(stop.status, 204);
    const stoppedInspect = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/json');
    assert.equal(JSON.parse(stoppedInspect.body).State.Status, 'exited');
    const logs = await engineRequest(socketPath, 'GET', '/v1.57/containers/' + runtimeId + '/logs?stdout=1&stderr=0');
    assert.match(logs.body, /runtime-fixture-output/);
    await engineRequest(socketPath, 'DELETE', '/v1.57/containers/' + runtimeId);

    const volumeDelete = await engineRequest(socketPath, 'DELETE', '/v1.57/volumes/fixture-volume');
    assert.equal(volumeDelete.status, 204);

    const tag = await engineRequest(socketPath, 'POST', '/v1.57/images/' + encodeURIComponent(configDigest) + '/tag?repo=' + encodeURIComponent(registryAddress + '/acme/widget-copy') + '&tag=stable');
    assert.equal(tag.status, 201);

    const push = await engineRequest(socketPath, 'POST', '/v1.57/images/' + encodeURIComponent(registryAddress + '/acme/widget-copy') + '/push?tag=stable');
    assert.equal(push.status, 200);
    assert.match(push.body, /Pushed/);
    assert.ok(repositoryBlobs.get('acme/widget-copy')?.has(configDigest));
    assert.ok(repositoryBlobs.get('acme/widget-copy')?.has(layerDigest));

    const savedArchive = await engineBinaryRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(registryAddress + '/acme/widget-copy:stable') + '/get');
    assert.equal(savedArchive.status, 200);
    assert.ok(savedArchive.body.length > 0);
    const loadSocket = join(root, 'load-engine.sock');
    loadEngine = await startEngine({
      host: 'unix://' + loadSocket,
      dataRoot: join(root, 'load-data'),
      insecureRegistries: [registryAddress],
      runcBinary: fakeRunc,
      serverVersion: '0.1.0',
      buildTime: 'test',
      gitCommit: 'test',
    });
    const loadedArchive = await engineBinaryRequest(loadSocket, 'POST', '/v1.57/images/load?quiet=1', savedArchive.body, 'application/x-tar');
    assert.equal(loadedArchive.status, 200);
    const loadedImages = await engineRequest(loadSocket, 'GET', '/v1.57/images/json');
    assert.equal(JSON.parse(loadedImages.body)[0].RepoTags[0], registryAddress + '/acme/widget-copy:stable');

    const remove = await engineRequest(socketPath, 'DELETE', '/v1.57/images/' + encodeURIComponent(registryAddress + '/acme/widget-copy:stable'));
    assert.equal(remove.status, 200);
    assert.deepEqual(JSON.parse(remove.body), [{ Untagged: registryAddress + '/acme/widget-copy:stable' }]);

    const scratchContext = join(root, 'scratch-context');
    await mkdir(scratchContext, { recursive: true });
    await writeFile(join(scratchContext, 'Dockerfile'), 'FROM scratch\n');
    const scratchTar = execFileSync('tar', ['-cf', '-', '-C', scratchContext, '.']);
    const scratchBuild = await engineBinaryRequest(socketPath, 'POST', '/v1.57/build', scratchTar, 'application/x-tar');
    const scratchId = JSON.parse(scratchBuild.body.toString('utf8').trim().split('\n').at(-1)).aux.ID;
    for (const byDigest of [false, true]) {
      const repository = registryAddress + '/acme/build-output-' + byDigest;
      const outputs = JSON.stringify([{ Type: 'moby', Attrs: { name: repository + ':stable', push: 'true',
        'push-by-digest': String(byDigest), 'name-canonical': 'true', 'registry.insecure': 'true' } }]);
      const outputBuild = await engineBinaryRequest(socketPath, 'POST', '/v1.57/build?'
        + new URLSearchParams({ version: '2', outputs, q: '1' }), scratchTar, 'application/x-tar');
      assert.equal(outputBuild.status, 200, outputBuild.body.toString());
      assert.doesNotMatch(outputBuild.body.toString(), /"error"/);
      assert.ok(repositoryBlobs.get('acme/build-output-' + byDigest)?.size);
      const result = await engineRequest(socketPath, 'GET', '/v1.57/images/' + encodeURIComponent(repository + ':stable') + '/json');
      assert.ok(JSON.parse(result.body).RepoDigests.some((value) => value.startsWith(repository + '@sha256:')));
    }
    const importQuery = new URLSearchParams({ fromSrc: '-', repo: 'import-fixture', tag: 'stable',
      message: 'fixture import', platform: 'linux/amd64' });
    importQuery.append('changes', 'ENV MODE=imported');
    importQuery.append('changes', 'LABEL example=imported');
    const imported = await engineBinaryRequest(socketPath, 'POST', '/v1.57/images/create?' + importQuery, scratchTar, 'application/x-tar');
    assert.equal(imported.status, 200, imported.body.toString());
    const importedInfo = await engineRequest(socketPath, 'GET', '/v1.57/images/import-fixture:stable/json');
    const importedConfig = JSON.parse(importedInfo.body).Config;
    assert.ok(importedConfig.Env.includes('MODE=imported'));
    assert.equal(importedConfig.Labels.example, 'imported');
    assert.equal((await engineRequest(socketPath, 'POST', '/v1.57/images/create?fromSrc=-&fromImage=example')).status, 400);
    assert.equal((await engineRequest(socketPath, 'POST', '/v1.57/images/create')).status, 400);
    const defaultPrune = await engineRequest(socketPath, 'POST', '/v1.57/images/prune');
    assert.equal(defaultPrune.status, 200);
    assert.ok(!JSON.parse(defaultPrune.body).ImagesDeleted.some((image) => image.Deleted === scratchId));
    const pruneFilters = encodeURIComponent(JSON.stringify({ dangling: ['false'] }));
    const imagePrune = await engineRequest(socketPath, 'POST', '/v1.57/images/prune?filters=' + pruneFilters);
    assert.equal(imagePrune.status, 200);
    assert.ok(JSON.parse(imagePrune.body).ImagesDeleted.some((image) => image.Deleted === scratchId));
    assert.ok(JSON.parse(imagePrune.body).SpaceReclaimed > 0);
  } finally {
    if (engine) {await engine.close();}
    if (loadEngine) {await loadEngine.close();}
    registry.close();
    await once(registry, 'close');
    await rm(root, { recursive: true, force: true });
  }
});

function digest(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

const fakeRuncScript = `#!/usr/bin/env node
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const args = process.argv.slice(2);
const root = args[args.indexOf('--root') + 1];
const commands = new Set(['run', 'exec', 'state', 'kill', 'delete', 'pause', 'resume']);
const commandIndex = args.findIndex((value) => commands.has(value));
const command = args[commandIndex];
const tail = args.slice(commandIndex + 1);
const id = command === 'kill' ? tail[0] : tail.at(-1);
const statePath = join(root, id + '.json');
if (command === 'state') {
  process.stdout.write(await readFile(statePath, 'utf8'));
} else if (command === 'delete') {
  await rm(statePath, { force: true });
} else if (command === 'kill') {
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  process.kill(state.pid, tail[1]);
} else if (command === 'run') {
  const pidPath = tail[tail.indexOf('--pid-file') + 1];
  const bundlePath = tail[tail.indexOf('--bundle') + 1];
  await mkdir(root, { recursive: true });
  await writeFile(pidPath, String(process.pid));
  const writeState = async (status, pid) => writeFile(statePath, JSON.stringify({ id, status, pid }));
  const spec = JSON.parse(await readFile(join(bundlePath, 'config.json'), 'utf8'));
  const buildRun = spec.process.args.join(' ');
  const output = /echo BUILD_RUN_MARKER > ([^\s]+)/.exec(buildRun);
  if (output?.[1]) {
    const workdir = String(spec.process.cwd ?? '/').split('/').filter(Boolean).join('/');
    const outputDirectory = join(spec.root.path, workdir);
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(join(outputDirectory, output[1]), 'BUILD_RUN_MARKER\\n');
    await writeState('stopped', 0);
    process.exit(0);
  }
  await writeState('running', process.pid);
  process.stdout.write('runtime-fixture-output\\n');
  process.on('SIGTERM', async () => {
    await writeState('stopped', 0);
    process.exit(143);
  });
  setInterval(() => undefined, 1000);
} else if (command === 'exec') {
  const pidPath = tail[tail.indexOf('--pid-file') + 1];
  const processPath = tail[tail.indexOf('--process') + 1];
  const processSpec = JSON.parse(await readFile(processPath, 'utf8'));
  await mkdir(root, { recursive: true });
  await writeFile(pidPath, String(process.pid));
  process.stdout.write('exec-fixture-output\\n');
  process.stderr.write('exec-fixture-error\\n');
  if (processSpec.args.includes('cat')) {
    let input = '';
    for await (const chunk of process.stdin) {input += chunk.toString();}
    process.stdout.write('exec-stdin:' + input + '\\n');
  }
}
`;

function engineRequest(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const content = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = httpRequest({
      socketPath,
      method,
      path,
      ...(content ? { headers: { 'Content-Type': 'application/json', 'Content-Length': content.length } } : {}),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.end(content);
  });
}

function readStatsSamples(socketPath, id, count) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path: '/v1.57/containers/' + id + '/stats?stream=true' }, (response) => {
      let pending = '';
      const samples = [];
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        pending += chunk;
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          samples.push(JSON.parse(pending.slice(0, newline)));
          pending = pending.slice(newline + 1);
          if (samples.length === count) {clearTimeout(timer); resolve(samples); response.destroy(); request.destroy(); return;}
        }
      });
    });
    const timer = setTimeout(() => {request.destroy(); reject(new Error('Stats stream timed out'));}, 8000);
    request.once('error', (error) => {clearTimeout(timer); reject(error);});
    request.end();
  });
}

function engineBinaryRequest(socketPath, method, path, body, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const content = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const request = httpRequest({
      socketPath,
      method,
      path,
      ...(content ? { headers: { 'Content-Type': contentType, 'Content-Length': content.length } } : {}),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    });
    request.once('error', reject);
    request.end(content);
  });
}

function engineHeadRequest(socketPath, path) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, method: 'HEAD', path }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }));
    });
    request.once('error', reject);
    request.end();
  });
}

function upgradedExecRequest(socketPath, path, body, input) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(socketPath);
    const bodyBytes = Buffer.from(JSON.stringify(body));
    const chunks = [];
    socket.once('connect', () => {
      socket.end(Buffer.concat([
        Buffer.from('POST ' + path + ' HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: '
          + bodyBytes.length + '\r\n\r\n'),
        bodyBytes,
        Buffer.from(input),
      ]));
    });
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.once('error', reject);
    socket.once('end', () => resolve(Buffer.concat(chunks)));
  });
}
