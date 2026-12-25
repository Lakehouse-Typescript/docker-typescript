import { ImageEngineError } from '../images/errors.js';
import { canChangeOwners, hasOwnUserNamespace } from '../engine/privileges.js';
import { readRootfsFile } from './container-directories.js';

export type ContainerUser = Readonly<{ uid: number; gid: number; additionalGids: readonly number[] }>;

const MAX_ID = 2_147_483_647;

/**
 * Finds the numeric IDs for a USER value such as "name", "1000", "name:group" or ":group". The rules are
 * those of Docker: a user that is not in the image gets group 0, and a named group replaces all other groups.
 */
export async function resolveContainerUser(value: string, rootfs: string, groupAdd?: unknown): Promise<ContainerUser> {
  const [users, groups] = await Promise.all([readAccounts(rootfs, 'passwd'), readAccounts(rootfs, 'group')]);
  const separator = value.indexOf(':');
  const userName = separator < 0 ? value : value.slice(0, separator);
  const groupName = separator < 0 ? '' : value.slice(separator + 1);

  const user = userName ? findAccount(users, userName) : users.find((entry) => entry.id === 0);
  const uid = user?.id ?? (userName ? numericId(userName) : 0);
  if (uid === undefined) {
    throw new ImageEngineError(400, 'unable to find user ' + userName + ': no matching entries in passwd file');
  }
  let gid = user ? Number(user.fields[3]) || 0 : 0;
  let memberships: readonly number[] = [];
  if (groupName) {
    gid = requireGroup(groups, groupName);
  } else if (user) {
    memberships = groups.filter((entry) => (entry.fields[3] ?? '').split(',').includes(user.name)).map((entry) => entry.id);
  }
  if (uid > MAX_ID || gid > MAX_ID) {throw outOfRange();}
  if (hasOwnUserNamespace() && !canChangeOwners() && (uid !== 0 || gid !== 0)) {
    throw new ImageEngineError(400, 'unable to run as user ' + uid + ':' + gid + ': the daemon has no subordinate user IDs, so containers can only run as root');
  }
  // Only one ID is mapped without subordinate IDs, and the kernel then refuses a list of groups.
  const implied = !canChangeOwners() && uid === 0 ? [] : [gid, ...memberships];
  return { uid, gid, additionalGids: [...new Set([...implied, ...requestedGroups(groupAdd, groups)])] };
}

type Account = Readonly<{ name: string; id: number; fields: readonly string[] }>;

async function readAccounts(rootfs: string, file: string): Promise<readonly Account[]> {
  const contents = await readRootfsFile(rootfs, '/etc/' + file) ?? '';
  return contents.split('\n').flatMap((line) => {
    const fields = line.trim().split(':');
    const id = numericId(fields[2] ?? '');
    return fields[0] && id !== undefined && id <= 0xffff_ffff ? [{ name: fields[0], id, fields }] : [];
  });
}

function findAccount(accounts: readonly Account[], value: string): Account | undefined {
  const id = numericId(value);
  return accounts.find((entry) => entry.name === value || entry.id === id);
}

function numericId(value: string): number | undefined {
  return /^\d+$/.test(value) ? Number(value) : undefined;
}

function requireGroup(groups: readonly Account[], value: string): number {
  const id = findAccount(groups, value)?.id ?? numericId(value);
  if (id === undefined) {
    throw new ImageEngineError(400, 'unable to find group ' + value + ': no matching entries in group file');
  }
  return id;
}

function requestedGroups(groupAdd: unknown, groups: readonly Account[]): readonly number[] {
  if (groupAdd === undefined || groupAdd === null) {return [];}
  if (!Array.isArray(groupAdd) || !groupAdd.every((item) => typeof item === 'string')) {
    throw new ImageEngineError(400, 'HostConfig.GroupAdd must be an array of strings');
  }
  return groupAdd.map((requested) => {
    if (!requested) {throw new ImageEngineError(400, 'HostConfig.GroupAdd entries must not be empty');}
    const gid = requireGroup(groups, requested);
    if (gid > MAX_ID) {throw outOfRange();}
    return gid;
  });
}

function outOfRange(): ImageEngineError {
  return new ImageEngineError(400, 'uids and gids must be in range 0-' + MAX_ID);
}
