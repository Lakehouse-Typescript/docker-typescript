import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultEngineConfig } from '../dist/index.js';
import { nativeBuildArchitecture } from '../dist/containers/build-platform.js';
import { ContainerEngine } from '../dist/containers/engine.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { ContainerStore } from '../dist/containers/store.js';
import { llbDefinitionCodec, llbOpCodec } from '../dist/daemon/buildkit-codec.js';
import { solveLlbDefinition } from '../dist/daemon/buildkit-llb.js';
import { buildImage } from '../dist/images/build.js';
import { ImageStore } from '../dist/images/store.js';

const run = promisify(execFile);

test('foreign Linux builds execute through an installed BuildKit emulator', {
  skip: process.env.DOCKER_TYPESCRIPT_CROSS_PLATFORM_TEST !== '1', timeout: 180000,
}, async () => {
  assert.notEqual(process.getuid?.(), 0, 'Run this test as an unprivileged user');
  assert.ok(process.env.DOCKER_TYPESCRIPT_TEST_QEMU, 'Set DOCKER_TYPESCRIPT_TEST_QEMU to a static QEMU executable');
  const architecture = nativeBuildArchitecture() === 'arm64' ? 'amd64' : 'arm64';
  const qemuName = architecture === 'arm64' ? 'aarch64' : 'x86_64';
  const platform = { os: 'linux', architecture };
  const root = await mkdtemp(join(tmpdir(), 'build-platform-integration-'));
  const originalPath = process.env.PATH;
  let containers;
  try {
    const bin = join(root, 'bin');
    const context = join(root, 'context');
    await mkdir(bin);
    await mkdir(context);
    await symlink(resolve(process.env.DOCKER_TYPESCRIPT_TEST_QEMU), join(bin, 'buildkit-qemu-' + qemuName));
    process.env.PATH = bin + delimiter + (originalPath ?? '');
    const source = join(root, 'program.go');
    await writeFile(source, `package main
import "os"
import "os/exec"
import "runtime"
func main() {
  if len(os.Args) == 1 {
    child := exec.Command("/program", "child")
    child.Stdout, child.Stderr = os.Stdout, os.Stderr
    if err := child.Run(); err != nil { panic(err) }
    return
  }
  if err := os.WriteFile("/result", []byte(runtime.GOARCH), 0644); err != nil { panic(err) }
}
`);
    const program = join(context, 'program');
    await run('go', ['build', '-o', program, source], { timeout: 120000,
      env: { ...process.env, GOOS: 'linux', GOARCH: architecture, CGO_ENABLED: '0', GOWORK: 'off' } });
    await chmod(program, 0o755);
    await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY program /program\nRUN ["/program"]\n');
    const archive = join(root, 'context.tar');
    await run('tar', ['-cf', archive, '-C', context, '.']);
    const images = new ImageStore(join(root, 'data'));
    await images.initialize();
    containers = new ContainerEngine(images, new ContainerStore(images.dataRoot));
    await containers.initialize();
    const image = await buildImage(images, containers, defaultEngineConfig(), createReadStream(archive), {
      dockerfile: 'Dockerfile', platform: 'linux/' + architecture, networkMode: 'none', tags: [], quiet: true,
      buildArgs: {}, labels: {}, pull: false, pruneStages: true, onProgress() {},
    });
    const output = join(root, 'dockerfile-output');
    await prepareContainerRootfs(images, image, output);
    assert.equal(await readFile(join(output, 'result'), 'utf8'), architecture);
    await assert.rejects(lstat(join(output, 'dev/.buildkit_qemu_emulator')), { code: 'ENOENT' });

    const entries = [];
    const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    entries.push(llbOpCodec.requestSerialize({ source: { identifier: 'local://context' } }));
    entries.push(llbOpCodec.requestSerialize({ platform, inputs: [{ digest: digest(entries[0]) }],
      exec: { network: 2, meta: { args: ['/program'] }, mounts: [{ input: 0, dest: '/', output: 0 }] } }));
    entries.push(llbOpCodec.requestSerialize({ inputs: [{ digest: digest(entries[1]) }] }));
    const solved = await solveLlbDefinition({ images, containers, config: defaultEngineConfig(), session: 'test',
      signal: new AbortController().signal, sessions: { async receiveFiles(_session, _name, destination) {
        await mkdir(destination); await copyFile(program, join(destination, 'program')); await chmod(join(destination, 'program'), 0o755);
      } } }, llbDefinitionCodec.requestSerialize({ def: entries }));
    const llbOutput = join(root, 'llb-output');
    await prepareContainerRootfs(images, solved, llbOutput);
    assert.equal(await readFile(join(llbOutput, 'result'), 'utf8'), architecture);
    await assert.rejects(lstat(join(llbOutput, 'dev/.buildkit_qemu_emulator')), { code: 'ENOENT' });
  } finally {
    if (containers) {await containers.shutdown();}
    if (originalPath === undefined) {delete process.env.PATH;} else {process.env.PATH = originalPath;}
    await rm(root, { recursive: true, force: true });
  }
});
