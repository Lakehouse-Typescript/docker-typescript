import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { buildContainers } from './fixtures/build-containers.mjs';
import { buildProject } from './fixtures/build-project.mjs';

test('The name of a here-document cannot lead out of its file', async (t) => {
  const { build, files, root, unpack } = await buildProject(t);
  for (const buildkit of [true, false]) {
    const image = await build('FROM scratch\nCOPY <<../../../escaped /dir/\ntext\n../../../escaped\n', { buildkit });
    assert.deepEqual(await files(image), ['dir', 'dir/escaped']);
    assert.equal(await readFile(join(await unpack(image), 'dir/escaped'), 'utf8'), 'text\n');
    await assert.rejects(lstat(join(root, 'escaped')), { code: 'ENOENT' });
    await assert.rejects(build('FROM scratch\nCOPY <<a/b /dir/\ntext\na/b\n', { buildkit }), /open \/a\/b: no such file or directory/);
  }
});

test('A Dockerfile or an ignore file that is a link stays inside the build context', async (t) => {
  const { build, root, files } = await buildProject(t);
  await writeFile(join(root, 'host-file'), 'FROM scratch\nLABEL host=secret\n');
  for (const name of ['Dockerfile', '.dockerignore']) {
    const dockerfile = name === 'Dockerfile' ? undefined : 'FROM scratch\nCOPY . /\n';
    const linked = (target) => build(dockerfile, { files: { kept: '1' }, prepare: (context) => symlink(target, join(context, name)) });
    for (const target of [join(root, 'host-file'), '../host-file']) {
      const result = await linked(target).then(files, (error) => error.message);
      if (name === 'Dockerfile') {assert.match(result, /missing Dockerfile/);}
      else {assert.ok(result.includes('kept'), 'the ignore file counts as missing');}
    }
    await assert.rejects(build(dockerfile, { prepare: (context) => {execFileSync('mkfifo', [join(context, name)]);} }), /not a regular file/);
  }
  const inside = await build(undefined, { files: { 'docker/Dockerfile': 'FROM scratch\nLABEL a=1\n' },
    prepare: (context) => symlink('docker/Dockerfile', join(context, 'Dockerfile')) });
  assert.equal(inside.config.config.Labels.a, '1');
});

test('Names of users come from the image, also through an absolute link', async (t) => {
  const { build, images, saveImage } = await buildProject(t);
  await saveImage('linked:latest', async (rootfs) => {
    await mkdir(join(rootfs, 'etc'));
    await mkdir(join(rootfs, 'store'));
    await writeFile(join(rootfs, 'store', 'passwd'), 'app:x:123:45::/:\n');
    await symlink('/store/passwd', join(rootfs, 'etc', 'passwd'));
  });
  t.mock.method(process, 'getuid', () => 1000);
  const image = await build('FROM linked\nUSER app\nWORKDIR /srv\n');
  const layer = execFileSync('tar', ['--numeric-owner', '-tvf', images.blobPath(image.manifest.layers.at(-1).digest)], { encoding: 'utf8' });
  assert.match(layer, /123\/45 .* \.\/srv\//);
});

test('Arithmetic and here-strings are no here-documents', async (t) => {
  const { build } = await buildProject(t);
  for (const command of ['echo $((1<<10))', 'cat <<<hello', 'cat <<< "hello"', 'test 1 -eq $((1<<2)) || true']) {
    const containers = buildContainers();
    await build('FROM scratch\nRUN ' + command + '\nCMD ["x"]\n', { containers });
    assert.equal(containers.requests[0].Cmd.at(-1), command);
  }
});

test('Labels of the command line do not stay in the build cache', async (t) => {
  const { build } = await buildProject(t);
  for (const buildkit of [true, false]) {
    const labels = async (options) => (await build('FROM scratch\nLABEL a=1\nCOPY f /f\n', { files: { f: '1' }, buildkit, ...options })).config.config.Labels;
    assert.deepEqual(await labels({ labels: { extra: 'x' } }), { a: '1', extra: 'x' });
    assert.deepEqual(await labels({}), { a: '1' });
  }
});

test('Ignore patterns can end with a slash, and names of arguments can be those of object members', async (t) => {
  const { build, files } = await buildProject(t);
  const image = await build('FROM scratch\nARG constructor\nLABEL v=[$constructor]\nCOPY src /\n', {
    files: { '.dockerignore': 'src/node_modules/\n', 'src/node_modules/x': '1', 'src/kept': '1' } });
  assert.deepEqual(await files(image), ['kept']);
  assert.equal(image.config.config.Labels.v, '[]');
});

test('Two locked cache mounts with one ID do not wait for each other', { timeout: 20000 }, async (t) => {
  const { build } = await buildProject(t);
  const mount = (target) => '--mount=type=cache,id=x,sharing=locked,target=' + target;
  await build('FROM scratch\nRUN ' + mount('/a') + ' ' + mount('/b') + ' true\n');
});

test('A cache image that cannot be pulled is skipped', async (t) => {
  const { build } = await buildProject(t);
  const warning = t.mock.method(console, 'error', () => undefined);
  const image = await build('FROM scratch\nCOPY f /f\n', { files: { f: '1' }, cacheFrom: ['127.0.0.1:1/never/pushed:latest'], pruneStages: false });
  assert.equal(image.config.rootfs.diff_ids.length, 1);
  assert.match(String(warning.mock.calls[0]?.arguments[0] ?? ''), /never\/pushed/);
});

test('The files of an ONBUILD trigger are read again for each build', async (t) => {
  const { build, unpack } = await buildProject(t);
  await build('FROM scratch\nONBUILD COPY f /f\n', { tags: ['trigger:latest'] });
  for (const buildkit of [true, false]) {
    for (const content of ['one', 'two']) {
      const image = await build('FROM trigger\n', { files: { f: content }, buildkit });
      assert.equal(await readFile(join(await unpack(image), 'f'), 'utf8'), content);
    }
  }
});

test('Set-user-ID bits of a copied program stay', async (t) => {
  const { build, unpack } = await buildProject(t);
  const image = await build('FROM scratch AS a\nCOPY f /f\nFROM scratch\nCOPY --chmod=4755 --from=a /f /g\n', { files: { f: '1' },
    prepare: (context) => chmod(join(context, 'f'), 0o755) });
  assert.equal((await lstat(join(await unpack(image), 'g'))).mode & 0o7777, 0o4755);
});
