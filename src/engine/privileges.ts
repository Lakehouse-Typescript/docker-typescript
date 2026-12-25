import { readFileSync } from 'node:fs';

/** Set by the command line when it restarts the daemon inside its own user namespace. */
export const USER_NAMESPACE_VARIABLE = 'DOCKER_TYPESCRIPT_USER_NAMESPACE';

let namespaceOwner: number | undefined;
let severalUsers: boolean | undefined;

/** Reads the host UID that UID 0 stands for, from the text of /proc/self/uid_map. */
export function mappedRootUid(uidMap: string): number | undefined {
  for (const line of uidMap.split('\n')) {
    const [inside, outside, size] = line.trim().split(/\s+/).map(Number);
    if (inside === 0 && outside !== undefined && Number.isSafeInteger(outside) && size !== undefined && size > 0) {return outside;}
  }
  return undefined;
}

/**
 * The user that runs the daemon, as the host sees it. Inside the user namespace of a rootless daemon,
 * process.getuid() is 0 while the host still sees an unprivileged user.
 */
export function daemonHostUid(): number {
  const uid = process.getuid?.() ?? 0;
  if (uid !== 0 || !process.env[USER_NAMESPACE_VARIABLE]) {return uid;}
  if (namespaceOwner === undefined) {
    try {namespaceOwner = mappedRootUid(readFileSync('/proc/self/uid_map', 'utf8')) ?? uid;}
    catch {namespaceOwner = uid;}
  }
  return namespaceOwner;
}

/**
 * Whether the daemon runs without root privileges on the host. It then cannot change host interfaces, firewall
 * rules, or system services. File ownership is a separate question: UID 0 inside a user namespace can change it.
 */
export function isRootless(): boolean {
  return daemonHostUid() !== 0;
}

/** Whether a rootless daemon runs inside the user namespace that the command line created for it. */
export function hasOwnUserNamespace(): boolean {
  return isRootless() && process.getuid?.() === 0;
}

/** Counts the users of a user namespace, from the text of /proc/self/uid_map. */
export function mappedUserCount(uidMap: string): number {
  return uidMap.split('\n').reduce((count, line) => count + (Number(line.trim().split(/\s+/)[2]) || 0), 0);
}

/** Whether files can be given to other users. UID 0 of a user namespace with a single user cannot do that. */
export function canChangeOwners(): boolean {
  if ((process.getuid?.() ?? 0) !== 0) {return false;}
  if (severalUsers === undefined) {
    try {severalUsers = mappedUserCount(readFileSync('/proc/self/uid_map', 'utf8')) !== 1;}
    catch {severalUsers = true;}
  }
  return severalUsers;
}

/** Whether a rootless daemon maps subordinate IDs, so that containers can use more than one user. */
export function hasSubordinateIds(): boolean {
  return hasOwnUserNamespace() && canChangeOwners();
}
