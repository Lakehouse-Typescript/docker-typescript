import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRemoteBuildContext } from '../dist/images/build.js';

async function consume(context) {
  try {
    const chunks = [];
    for await (const chunk of context.source) {chunks.push(Buffer.from(chunk));}
    await context.finished;
    return Buffer.concat(chunks);
  } finally {await context.cleanup();}
}

test('Remote HTTP build contexts accept archives and Dockerfiles and clean up failures', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-remote-'));
  const input = join(root, 'input');
  await mkdir(input);
  await writeFile(join(input, 'Dockerfile'), 'FROM scratch\nLABEL source=archive\n');
  const archive = execFileSync('tar', ['-cf', '-', '-C', input, '.']);
  const server = createServer((request, response) => {
    if (request.url === '/context.tar') {response.writeHead(200, { 'content-type': 'application/x-tar' }).end(archive);}
    else if (request.url === '/mime') {response.writeHead(200, { 'content-type': 'application/x-tar' }).end(archive);}
    else if (request.url === '/Dockerfile') {response.writeHead(200).end('FROM scratch\nLABEL source=text\n');}
    else if (request.url === '/large') {response.writeHead(200).end(Buffer.alloc(16 * 1024 * 1024 + 1));}
    else {response.writeHead(404).end();}
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true });});
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/context.tar', '/mime']) {
    const context = await openRemoteBuildContext(root, base + path);
    assert.equal(context.dockerfile, undefined);
    assert.deepEqual(await consume(context), archive);
  }
  const dockerfile = await openRemoteBuildContext(root, base + '/Dockerfile');
  assert.equal(dockerfile.dockerfile, 'Dockerfile');
  const text = await consume(dockerfile);
  assert.match(execFileSync('tar', ['-xOf', '-', './Dockerfile'], { input: text }).toString(), /source=text/);
  await assert.rejects(openRemoteBuildContext(root, base + '/missing'), { statusCode: 404 });
  await assert.rejects(openRemoteBuildContext(root, base + '/large'), { statusCode: 413 });
  await assert.rejects(openRemoteBuildContext(root, 'ftp://example.invalid/context'), { statusCode: 400 });
  await assert.rejects(openRemoteBuildContext(root, '#empty'), { statusCode: 400 });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(openRemoteBuildContext(root, base + '/Dockerfile', controller.signal), { name: 'AbortError' });
  assert.deepEqual((await readdir(root)).filter((entry) => entry.startsWith('.remote-build-')), []);
});

test('Remote Git contexts select branches and revisions and package subdirectories', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-remote-git-'));
  const previousPath = process.env.PATH;
  const previousLog = process.env.REMOTE_GIT_LOG;
  process.env.PATH = root;
  process.env.REMOTE_GIT_LOG = join(root, 'commands');
  t.after(async () => {
    if (previousPath === undefined) {delete process.env.PATH;} else {process.env.PATH = previousPath;}
    if (previousLog === undefined) {delete process.env.REMOTE_GIT_LOG;} else {process.env.REMOTE_GIT_LOG = previousLog;}
    await rm(root, { recursive: true, force: true });
  });
  const git = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$REMOTE_GIT_LOG"\n'
    + 'if [ "$1" = clone ]; then\n  for last do :; done\n'
    + '  /bin/mkdir -p "$last/sub" "$last/.git"\n  printf "FROM scratch\\n" > "$last/sub/Dockerfile"\nfi\nexit 0\n';
  await writeFile(join(root, 'git'), git);
  await chmod(join(root, 'git'), 0o700);
  await symlink('/usr/bin/tar', join(root, 'tar'));
  for (const ref of ['main', 'abcdef1234567']) {
    const context = await openRemoteBuildContext(root, 'https://example.invalid/project.git#' + ref + ':sub');
    const bytes = await consume(context);
    assert.equal(execFileSync('/usr/bin/tar', ['-xOf', '-', './Dockerfile'], { input: bytes }).toString(), 'FROM scratch\n');
  }
  await assert.rejects(openRemoteBuildContext(root, 'https://example.invalid/project.git#main:../outside'), { statusCode: 400 });
  const failedGit = '#!/bin/sh\necho git failed >&2\nexit 1\n';
  await writeFile(join(root, 'git'), failedGit);
  await chmod(join(root, 'git'), 0o700);
  await assert.rejects(openRemoteBuildContext(root, 'https://example.invalid/project.git'), /git failed/);
  await writeFile(join(root, 'git'), git);
  await chmod(join(root, 'git'), 0o700);
  const commands = await import('node:fs/promises').then(({ readFile }) => readFile(join(root, 'commands'), 'utf8'));
  assert.match(commands, /clone --depth=1 --branch main/);
  assert.match(commands, /checkout abcdef1234567/);
  await assert.rejects(openRemoteBuildContext(root, 'https://example.invalid/project.git#main:missing'), { statusCode: 400 });
  await rm(join(root, 'tar'));
  await writeFile(join(root, 'tar'), '#!/bin/sh\necho tar failed >&2\nexit 1\n');
  await chmod(join(root, 'tar'), 0o700);
  const failedPackage = await openRemoteBuildContext(root, 'https://example.invalid/project.git#main:sub');
  await assert.rejects(failedPackage.finished, /Could not package remote Git context/);
  await failedPackage.cleanup();
  assert.deepEqual((await readdir(root)).filter((entry) => entry.startsWith('.remote-build-')), []);
});

test('Remote Git contexts read an older pinned commit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-q');
  for (const value of ['first', 'second']) {
    await writeFile(join(repo, 'value'), value);
    git('add', 'value');
    git('commit', '-qm', value);
  }
  const url = 'https://example.invalid/build.git';
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file://' + repo + '.insteadOf', GIT_CONFIG_VALUE_0: url };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {if (previous === undefined) {delete process.env[key];} else {process.env[key] = previous;}});
    process.env[key] = value;
  }
  const context = await openRemoteBuildContext(root, url + '#' + git('rev-parse', 'HEAD^'));
  const bytes = await consume(context);
  assert.equal(execFileSync('tar', ['-xOf', '-', './value'], { input: bytes }).toString(), 'first');
});
