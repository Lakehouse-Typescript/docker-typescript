import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveContainerUser } from '../dist/containers/user.js';

test('Container users and groups resolve as in Docker', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dts-user-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'etc'));
  await writeFile(join(root, 'etc', 'passwd'), 'root:x:0:0:root:/root:/bin/sh\napp:x:35:36::/:/bin/sh\nbroken\n');
  await writeFile(join(root, 'etc', 'group'), 'root:x:0:root\nwheel:x:10:root,app\naudio:x:18:\nusers:x:100:games,app\n');
  t.mock.method(process, 'getuid', () => 0);
  for (const [user, groupAdd, expected] of [
    ['', undefined, [0, 0, [0, 10]]],
    ['0', null, [0, 0, [0, 10]]],
    ['app', undefined, [35, 36, [36, 10, 100]]],
    ['35', ['audio', '555', '10'], [35, 36, [36, 10, 100, 18, 555]]],
    // A user that the image does not know belongs to group 0 alone.
    ['1000', undefined, [1000, 0, [0]]],
    ['1000:2000', undefined, [1000, 2000, [2000]]],
    ['app:audio', undefined, [35, 18, [18]]],
    [':99', undefined, [0, 99, [99]]],
  ]) {
    const { uid, gid, additionalGids } = await resolveContainerUser(user, root, groupAdd);
    assert.deepEqual([uid, gid, additionalGids], expected, user);
  }
  for (const [user, groupAdd, message] of [
    ['missing', undefined, 'unable to find user missing: no matching entries in passwd file'],
    ['1000:missing', undefined, 'unable to find group missing: no matching entries in group file'],
    ['app', ['missing'], 'unable to find group missing: no matching entries in group file'],
    ['4294967296', undefined, 'uids and gids must be in range 0-2147483647'],
  ]) {await assert.rejects(resolveContainerUser(user, root, groupAdd), { statusCode: 400, message });}
});

test('A daemon with a single user ID requests no groups that the kernel would refuse', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  assert.deepEqual(await resolveContainerUser('', '/nonexistent'), { uid: 0, gid: 0, additionalGids: [] });
  assert.deepEqual(await resolveContainerUser('', '/nonexistent', ['5']), { uid: 0, gid: 0, additionalGids: [5] });
});
