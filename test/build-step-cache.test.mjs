import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, readFile, stat, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { buildContainers } from './fixtures/build-containers.mjs';
import { buildProject } from './fixtures/build-project.mjs';

/** Runs builds one after another. Each RUN writes its command into a file, and the steps that ran are returned. */
async function project(t) {
  const { build, ...rest } = await buildProject(t);
  const run = async (dockerfile, options = {}, command = async ({ body, rootfs }) => writeFile(join(rootfs, body.Cmd.at(-1)), String(Math.random()))) => {
    const containers = buildContainers(command);
    const image = await build(dockerfile, { ...options, containers });
    return { image, ran: containers.requests.map(({ Cmd }) => Cmd.at(-1)), requests: containers.requests };
  };
  return { ...rest, run };
}

for (const [change, first, second] of [
  ['a label', 'LABEL a=1', 'LABEL a=2'],
  ['a new label', '', 'LABEL a=2'],
  ['the default command', 'CMD ["a"]\nENTRYPOINT ["a"]', 'CMD ["b"]'],
  ['ports, volumes and signals', 'EXPOSE 1\nVOLUME /a\nSTOPSIGNAL 9', 'EXPOSE 2\nVOLUME /b\nSTOPSIGNAL 15'],
  ['a trigger', 'ONBUILD RUN a', 'ONBUILD RUN b'],
]) {
  test('BuildKit runs nothing again after a change of ' + change, async (t) => {
    const { run } = await project(t);
    const dockerfile = (line) => 'FROM scratch\n' + line + '\nRUN one\nCOPY f /f\nRUN two\n';
    const files = { f: '1' };
    assert.deepEqual((await run(dockerfile(first), { files })).ran, ['one', 'two']);
    const again = await run(dockerfile(second), { files });
    assert.deepEqual(again.ran, []);
    const { config } = again.image.config;
    assert.deepEqual([config.Labels?.a, config.Cmd?.[0], Object.keys(config.ExposedPorts ?? {}), config.OnBuild?.[0]], [
      second.startsWith('LABEL') ? '2' : undefined, second.startsWith('CMD') ? 'b' : undefined,
      second.startsWith('EXPOSE') ? ['2/tcp'] : [], second.startsWith('ONBUILD') ? 'RUN b' : undefined], 'the image has the new settings');
    const uncached = await run(dockerfile(first), { files, buildkit: false, tags: [] });
    assert.deepEqual(uncached.ran, ['one', 'two']);
    assert.deepEqual((await run(dockerfile(second), { files, buildkit: false })).ran, ['one', 'two'], 'the classic builder starts from another image');
  });
}

test('A build argument matters from its ARG on', async (t) => {
  const { run } = await project(t);
  const dockerfile = 'ARG GLOBAL=1\nFROM scratch\nRUN one\nARG LATE\nCOPY f /f\nRUN two\n';
  for (const buildkit of [true, false]) {
    const build = (LATE, GLOBAL = '1') => run(dockerfile, { files: { f: '1' }, buildkit, buildArgs: { LATE, GLOBAL } });
    assert.deepEqual((await build('1')).ran, ['one', 'two']);
    assert.deepEqual((await build('2')).ran, ['two']);
    assert.deepEqual((await build('2', '5')).ran, []);
  }
});

test('Steps run again when something that they use changes', async (t) => {
  const { run } = await project(t);
  let previous = 0;
  for (const [line, expected] of [
    ['ENV a=1', 2], ['ENV a=2', 2], ['ENV a=2\nUSER 5', 2], ['ENV a=2\nUSER 5\nWORKDIR /w', 2], ['ENV a=2\nUSER 5\nWORKDIR /w', 0],
    ['ENV a=2\nUSER 5\nWORKDIR /w\nSHELL ["/bin/ash", "-c"]', 2], ['ENV a=1', 0],
  ]) {
    const { ran, image } = await run('FROM scratch\n' + line + '\nRUN one\nRUN two\nLABEL n=' + (previous += 1) + '\n');
    assert.equal(ran.length, expected, line);
    assert.equal(image.config.config.WorkingDir, line.includes('WORKDIR') ? '/w' : '/');
  }
});

test('COPY --from uses the cache when a stage that was built again has the same files', async (t) => {
  const { run, unpack } = await project(t);
  const dockerfile = (name) => 'FROM scratch AS ' + name + '\nARG VERSION\nRUN make\nFROM scratch\nCOPY --from=' + name + ' --exclude=skipped /out /out\nRUN after\n';
  const make = (content, mode = 0o644) => async ({ body, rootfs }) => {
    if (body.Cmd.at(-1) !== 'make') {return;}
    await mkdir(join(rootfs, 'out'));
    await writeFile(join(rootfs, 'out', 'file'), content);
    await chmod(join(rootfs, 'out', 'file'), mode);
    await writeFile(join(rootfs, 'out', 'skipped'), String(Math.random()));
  };
  const build = (VERSION, command, options = {}) => run(dockerfile(options.name ?? 'stage'), { buildArgs: { VERSION }, ...options }, command);
  for (const buildkit of [true, false]) {
    assert.deepEqual((await build('1', make('one'), { buildkit })).ran, ['make', 'after']);
    assert.deepEqual((await build('2', make('one'), { buildkit })).ran, ['make'], 'the copied files are the same');
    assert.deepEqual((await build('2', make('one'), { buildkit, name: 'other' })).ran, [], 'the name of a stage does not matter');
    const { ran, image } = await build('3', make('two'), { buildkit });
    assert.deepEqual(ran, ['make', 'after']);
    assert.equal(await readFile(join(await unpack(image), 'out', 'file'), 'utf8'), 'two');
    assert.deepEqual((await build('4', make('two', 0o755), { buildkit })).ran, ['make', 'after'], 'the mode changed');
  }
});

test('Only files that a step uses count', async (t) => {
  const { run } = await project(t);
  const copy = (files) => run('FROM scratch\nCOPY --exclude=*.md src /src\nRUN after\n', { files });
  assert.deepEqual((await copy({ 'src/a': '1', 'src/b.md': '1' })).ran, ['after']);
  assert.deepEqual((await copy({ 'src/a': '1', 'src/b.md': '2', other: '1' })).ran, []);
  assert.deepEqual((await copy({ 'src/a': '2', 'src/b.md': '2' })).ran, ['after']);
  const mount = (files, source) => run('FROM scratch\nRUN --mount=type=bind,source=' + source + ',target=/m one\n', { files });
  for (const source of ['app/[id]', 'app/a*b', 'app']) {
    const file = (source === 'app' ? 'app/x' : source) + '/file';
    assert.equal((await mount({ [file]: '1' }, source)).ran.length, 1, source);
    assert.equal((await mount({ [file]: '1', other: '2' }, source)).ran.length, 0, source);
    assert.equal((await mount({ [file]: '2' }, source)).ran.length, 1, source + ' is a name and no pattern');
  }
});

test('A step with a secret is cached, whatever the secret is', async (t) => {
  const { run } = await project(t);
  const seen = [];
  const build = (secret, id = 'token') => run('FROM scratch\nRUN --mount=type=secret,id=' + id + ',env=TOKEN one\nRUN two\n',
    { buildSession: { getSecret: async () => Buffer.from(secret) } }, async ({ body, rootfs }) => {
      seen.push(...body.Env.filter((entry) => entry.startsWith('TOKEN=')));
      await writeFile(join(rootfs, body.Cmd.at(-1)), String(Math.random()));
    });
  assert.deepEqual((await build('one')).ran, ['one', 'two']);
  assert.deepEqual((await build('two')).ran, []);
  assert.equal((await build('two', 'other')).ran.length, 2);
  assert.deepEqual(seen, ['TOKEN=one', 'TOKEN=two']);
});

test('ADD downloads a file on each build and uses the cache when it is the same', async (t) => {
  const { run, images } = await project(t);
  let content = 'one';
  let requests = 0;
  const server = createServer((_request, response) => {requests += 1; response.end(content);}).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/file';
  for (const buildkit of [true, false]) {
    content = 'one';
    requests = 0;
    const build = () => run('FROM scratch\nADD ' + url + ' /in/\nRUN after\n', { buildkit });
    assert.deepEqual((await build()).ran, ['after']);
    assert.deepEqual((await build()).ran, []);
    content = 'two';
    assert.deepEqual((await build()).ran, ['after']);
    assert.equal(requests, 3);
  }
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-add-')), []);
  await assert.rejects(run('FROM scratch\nADD --checksum=sha256:' + '0'.repeat(64) + ' ' + url + ' /in/\n'), /checksum mismatch/);
  await assert.rejects(run('FROM scratch\nADD --checksum=sha256:' + '0'.repeat(64) + ' f /in/\n', { files: { f: '1' } }), /checksum requires HTTP/);
  assert.deepEqual((await readdir(images.dataRoot)).filter((name) => name.startsWith('.build-add-')), []);
});

test('A downloaded file is for root only and has the name that its URL gives', async (t) => {
  const { run, unpack } = await project(t);
  const server = createServer((request, response) => {
    if (request.url === '/attached/') {response.setHeader('Content-Disposition', 'attachment; filename="dir/result.bin"');}
    response.end('content');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const names = async (path, buildkit, target = '/in/') => {
    const { image } = await run('FROM scratch\nADD ' + url + path + ' ' + target + '\n', { buildkit });
    const directory = join(await unpack(image), 'in');
    const [name] = await readdir(directory);
    assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
    return name;
  };
  for (const buildkit of [true, false]) {
    assert.equal(await names('/file.txt?x=1', buildkit), 'file.txt');
    assert.equal(await names('/a%20b', buildkit), 'a b');
    assert.equal(await names('/', buildkit, '/in/other'), 'other');
  }
  assert.equal(await names('/', true), '__unnamed__');
  assert.equal(await names('/attached/', true), 'attached');
  assert.equal(await names('/attached/', false), 'result.bin');
  await assert.rejects(names('/', false), { message: 'ADD failed: cannot determine filename for source ' + url + '/' });
});

test('RUN gets the proxy settings of the client, which are not part of the image', async (t) => {
  const { run } = await project(t);
  const dockerfile = 'FROM scratch\nENV HTTP_PROXY=image\nRUN one\n';
  const environment = ({ requests }) => requests[0].Env.filter((entry) => /proxy/i.test(entry)).sort();
  const first = await run(dockerfile, { buildArgs: { HTTP_PROXY: 'http://proxy:1', no_proxy: 'local', ftp_proxy: '' } });
  assert.deepEqual(environment(first), ['HTTP_PROXY=http://proxy:1', 'NO_PROXY=local', 'http_proxy=http://proxy:1', 'no_proxy=local']);
  assert.ok(first.image.config.config.Env.includes('HTTP_PROXY=image'));
  assert.doesNotMatch(JSON.stringify(first.image.config), /proxy:1/);
  assert.deepEqual((await run(dockerfile, { buildArgs: { HTTP_PROXY: 'http://proxy:2' } })).ran, [], 'another proxy runs nothing again');
  const classic = await run(dockerfile, { buildkit: false, buildArgs: { HTTPS_PROXY: 'http://proxy:1' } });
  assert.deepEqual(environment(classic), ['HTTPS_PROXY=http://proxy:1', 'HTTP_PROXY=image']);
});
