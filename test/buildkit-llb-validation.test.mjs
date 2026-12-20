import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { llbDefinitionCodec, llbOpCodec } from '../dist/daemon/buildkit-codec.js';
import { LlbError, solveLlbDefinition } from '../dist/daemon/buildkit-llb.js';
import { defaultEngineConfig } from '../dist/daemon/config.js';
import { prepareContainerRootfs } from '../dist/containers/rootfs.js';
import { readOwnership, rootlessOwnership } from '../dist/images/root-ownership.js';
import { ImageStore } from '../dist/images/store.js';

const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const op = (value) => llbOpCodec.requestSerialize(value);
const def = (...operations) => llbDefinitionCodec.requestSerialize({ def: operations });
const terminal = (bytes, index = 0) => op({ inputs: [{ digest: digest(bytes), index }] });

test('BuildKit reports invalid graph and file operations with useful status codes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-llb-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const context = { images, config: defaultEngineConfig(), session: 'session', signal: new AbortController().signal,
    sessions: { async receiveFiles() {throw new Error('unexpected file transfer');} } };
  const source = op({ source: { identifier: 'local://context' } });
  const file = op({ file: { actions: [{ input: -1, output: 0, mkfile: { path: '/file' } }] } });
  const missing = op({ inputs: [{ digest: 'sha256:' + '0'.repeat(64) }] });
  const cases = [
    [def(), /definition size/],
    [def(source, source, terminal(source)), /Duplicate BuildKit operation/],
    [def(source), /no terminal operation/],
    [def(missing), /operation was not found/],
    [def(file, terminal(file, 4)), /output was not found/],
    [def(file, terminal(file, -1)), /Invalid BuildKit operation output index/],
  ];
  const operations = [
    [{ source: { identifier: 'local://context', attrs: { 'local.includepattern': '{' } } }, /local source patterns/],
    [{ source: { identifier: 'local://context', attrs: { 'local.excludepatterns': '[1]' } } }, /local source patterns/],
    [{ source: { identifier: 'local://context', attrs: { 'local.session': 'other' } } }, /different session/],
    [{ file: { actions: [] } }, /Invalid BuildKit file operation/],
    [{ file: { actions: [{ input: 3, output: 0, mkfile: { path: '/file' } }] } }, /file input was not found/],
    [{ file: { actions: [{ input: -1, secondaryInput: -1, output: 0, copy: { src: '/x', dest: '/y' } }] } }, /copy requires a source/],
    [{ file: { actions: [{ input: -1, output: 0, rm: { path: '/missing' } }] } }, /removal path was not found/],
    [{ file: { actions: [{ input: -1, output: 0, mkfile: { path: '/first', mode: 0o644 } },
      { input: 0, output: 0, mkfile: { path: '/second', mode: 0o644 } }] } }, /duplicate BuildKit file output/],
    [{ file: { actions: [{ input: -1, output: -1, mkfile: { path: '/file' } }] } }, /no output/],
  ];
  for (const [value, message] of operations) {
    const bytes = op(value);
    cases.push([def(bytes, terminal(bytes)), message]);
  }
  for (const [bytes, message] of cases) {
    await assert.rejects(solveLlbDefinition(context, bytes), (error) => error instanceof LlbError
      && error.status === 3 && message.test(error.message), String(message));
  }
});

test('BuildKit resolves missing ownership records and reports invalid ownership files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-llb-owners-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  const context = { images, config: defaultEngineConfig(), session: 'session', signal: new AbortController().signal, sessions: {} };
  const ownerOp = (base, input) => op({ inputs: [{ digest: digest(base) }], file: { actions: [
    { input: 0, output: 0, mkfile: { path: '/owned', mode: 0o644, data: Buffer.from('data'),
      owner: { user: { byName: { name: 'example', input } } } } },
  ] } });
  const baseWith = (action) => op({ file: { actions: [
    { input: -1, output: -1, mkdir: { path: '/etc', mode: 0o755 } },
    { input: 0, output: 0, ...(action.mkfile ? { mkfile: { mode: 0o644, ...action.mkfile } } : action) },
  ] } });
  const solve = (base, input = 0) => {
    const next = ownerOp(base, input);
    return solveLlbDefinition(context, def(base, next, terminal(next)));
  };
  const missing = baseWith({ mkfile: { path: '/etc/other', data: Buffer.from('other') } });
  const unknown = baseWith({ mkfile: { path: '/etc/passwd', data: Buffer.from('other:x:12:34::/:/bin/sh\n') } });
  for (const [index, base] of [missing, unknown].entries()) {
    const image = await solve(base);
    const output = join(root, 'output-' + index);
    await prepareContainerRootfs(images, image, output);
    const info = await lstat(join(output, 'owned'));
    if (rootlessOwnership()) {assert.equal((await readOwnership(output)).has('owned'), false);}
    else {assert.deepEqual([info.uid, info.gid], [0, 0]);}
  }
  const directory = baseWith({ mkdir: { path: '/etc/passwd', mode: 0o755 } });
  const invalidId = baseWith({ mkfile: { path: '/etc/passwd', data: Buffer.from('example:x:bad:34::/:/bin/sh\n') } });
  for (const [base, input, message] of [[directory, 0, /ownership file/], [invalidId, 0, /ownership ID/],
    [missing, -1, /requires an input/]]) {
    await assert.rejects(solve(base, input), (error) => error instanceof LlbError && error.status === 3 && message.test(error.message));
  }
});

test('BuildKit rejects aborted graphs and invalid merge and file inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-llb-graph-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const signal = new AbortController();
  const context = { images, config: defaultEngineConfig(), session: 'session', signal: signal.signal,
    sessions: { async receiveFiles() {} } };
  const source = op({ source: { identifier: 'unsupported://source' } });
  await assert.rejects(solveLlbDefinition(context, def(source, terminal(source))), /Unsupported BuildKit source/);

  const file = op({ file: { actions: [{ input: -2, output: 0, mkfile: { path: '/file' } }] } });
  await assert.rejects(solveLlbDefinition(context, def(file, terminal(file))), /Invalid BuildKit file input/);

  const base = op({ file: { actions: [{ input: -1, output: 0, mkfile: { path: '/base', data: Buffer.from('base') } }] } });
  const invalidMerge = op({ inputs: [{ digest: digest(base) }], merge: { inputs: [{ input: -2 }, { input: 0 }] } });
  await assert.rejects(solveLlbDefinition(context, def(base, invalidMerge, terminal(invalidMerge))),
    /BuildKit snapshot input was not found/);

  signal.abort();
  await assert.rejects(solveLlbDefinition(context, def(base, terminal(base))), { name: 'AbortError' });
});

test('BuildKit directory actions create parents and reject file collisions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-llb-directory-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(root);
  await images.initialize();
  const context = { images, config: defaultEngineConfig(), session: 'session', signal: new AbortController().signal,
    sessions: {} };
  const image = await solveLlbDefinition(context, def(op({ file: { actions: [
    { input: -1, output: -1, mkdir: { path: '/existing', mode: 0o755, makeParents: true } },
    { input: 0, output: -1, mkdir: { path: '/existing', mode: 0o755 } },
    { input: 1, output: 0, mkdir: { path: '/nested/child', mode: 0o750, makeParents: true } },
  ] } }), terminal(op({ file: { actions: [
    { input: -1, output: -1, mkdir: { path: '/existing', mode: 0o755, makeParents: true } },
    { input: 0, output: -1, mkdir: { path: '/existing', mode: 0o755 } },
    { input: 1, output: 0, mkdir: { path: '/nested/child', mode: 0o750, makeParents: true } },
  ] } }))));
  const output = join(root, 'output');
  await prepareContainerRootfs(images, image, output);
  assert.equal((await lstat(join(output, 'existing'))).isDirectory(), true);
  assert.equal((await lstat(join(output, 'nested/child'))).isDirectory(), true);

  const bad = op({ file: { actions: [
    { input: -1, output: -1, mkfile: { path: '/occupied', data: Buffer.from('file'), mode: 0o644 } },
    { input: 0, output: 0, mkdir: { path: '/occupied', mode: 0o755, makeParents: true } },
  ] } });
  await assert.rejects(solveLlbDefinition(context, def(bad, terminal(bad))), /directory path is not a directory/);
});

test('BuildKit file copies validate source and destination paths and preserve empty merge inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-llb-copy-edges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const images = new ImageStore(join(root, 'data'));
  await images.initialize();
  let received;
  const context = { images, config: defaultEngineConfig(), session: 'session', signal: new AbortController().signal,
    sessions: { async receiveFiles(_session, _name, destination) {
      received = destination;
      await mkdir(destination, { recursive: true });
      await writeFile(join(destination, 'hello.txt'), 'hello');
    } } };
  const source = op({ source: { identifier: 'local://context', attrs: { 'local.followpaths': '["/app"]' } } });
  await solveLlbDefinition(context, def(source, terminal(source)));
  assert.ok(received);

  const copy = (src, dest, extra = {}) => op({ inputs: [{ digest: digest(source) }], file: { actions: [
    { input: -1, secondaryInput: 0, output: 0, copy: { src, dest, mode: -1, timestamp: -1, ...extra } },
  ] } });
  const traversal = copy('../outside', '/outside', { allowWildcard: true });
  await assert.rejects(solveLlbDefinition(context, def(source, traversal, terminal(traversal))), /Invalid BuildKit copy source/);
  const invalidPattern = copy('/hello.txt', '/outside', { includePatterns: ['../outside'] });
  await assert.rejects(solveLlbDefinition(context, def(source, invalidPattern, terminal(invalidPattern))), /Invalid BuildKit copy pattern/);
  const nonDirectory = copy('/hello.txt/child', '/outside', { allowWildcard: true });
  await assert.rejects(solveLlbDefinition(context, def(source, nonDirectory, terminal(nonDirectory))), /path traverses a non-directory/);
  const emptyWildcard = copy('/hello.txt/*', '/empty', { allowWildcard: true, allowEmptyWildcard: true });
  assert.ok(await solveLlbDefinition(context, def(source, emptyWildcard, terminal(emptyWildcard))));
  const base = op({ file: { actions: [{ input: -1, output: 0,
    mkfile: { path: '/base', data: Buffer.from('base'), mode: 0o644 } }] } });
  const merge = op({ inputs: [{ digest: digest(base) }], merge: { inputs: [{ input: -1 }, { input: 0 }] } });
  const image = await solveLlbDefinition(context, def(base, merge, terminal(merge)));
  const output = join(root, 'merged-output');
  await prepareContainerRootfs(images, image, output);
  assert.equal((await lstat(join(output, 'base'))).isFile(), true);
});
