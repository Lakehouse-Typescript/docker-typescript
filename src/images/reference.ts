import { getHashes } from 'node:crypto';
import { InvalidImageReferenceError } from '../error-definitions.js';


const tagPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const digestPattern = /^([A-Za-z][A-Za-z0-9_+.-]*):([A-Fa-f0-9]+)$/;
const repositoryPattern = /^[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*)*$/;

export type ParsedImageReference = Readonly<{
  registry: string;
  registryHost: string;
  repository: string;
  familiarName: string;
  tag: string | undefined;
  digest: string | undefined;
}>;

export { InvalidImageReferenceError } from '../error-definitions.js';

export function parseImageReference(value: string, tagOverride?: string): ParsedImageReference {
  const reference = value.trim();
  if (!reference || /\s/.test(reference)) {
    throw new InvalidImageReferenceError(value, 'a non-empty reference without whitespace is required');
  }

  const at = reference.lastIndexOf('@');
  const nameAndTag = at >= 0 ? reference.slice(0, at) : reference;
  const digestValue = at >= 0 ? reference.slice(at + 1) : undefined;
  let digest = digestValue === undefined ? undefined : normalizeDigest(digestValue, value);
  const slash = nameAndTag.indexOf('/');
  const firstComponent = slash < 0 ? '' : nameAndTag.slice(0, slash);
  const hasRegistry = slash >= 0 && (
    firstComponent.includes('.')
    || firstComponent.includes(':')
    || firstComponent === 'localhost'
    || firstComponent.startsWith('[')
    || firstComponent !== firstComponent.toLowerCase()
  );

  let registry = hasRegistry ? firstComponent : 'docker.io';
  let repositoryAndTag = hasRegistry ? nameAndTag.slice(slash + 1) : nameAndTag;
  if (registry === 'index.docker.io') {
    registry = 'docker.io';
  }
  registry = registry.toLowerCase();

  const lastSlash = repositoryAndTag.lastIndexOf('/');
  const colon = repositoryAndTag.lastIndexOf(':');
  let tag = colon > lastSlash ? repositoryAndTag.slice(colon + 1) : undefined;
  let repository = colon > lastSlash ? repositoryAndTag.slice(0, colon) : repositoryAndTag;

  if (digest === undefined && tagOverride !== undefined && tagOverride !== '') {
    if (digestPattern.test(tagOverride)) {
      digest = normalizeDigest(tagOverride, value);
      tag = undefined;
    } else {
      tag = tagOverride;
    }
  }

  if (!repository || !repositoryPattern.test(repository)) {
    throw new InvalidImageReferenceError(value, 'repository name is malformed');
  }
  if (tag !== undefined && !tagPattern.test(tag)) {
    throw new InvalidImageReferenceError(value, 'tag must contain 1 to 128 valid characters');
  }

  if (registry === 'docker.io' && !repository.includes('/')) {
    repository = 'library/' + repository;
  }

  const registryHost = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
  const familiarName = registry === 'docker.io'
    ? repository.startsWith('library/') ? repository.slice('library/'.length) : repository
    : registry + '/' + repository;

  return { registry, registryHost, repository, familiarName, tag, digest };
}

/** Says in Docker's words what is wrong with the name of an image. Returns nothing for a valid one. */
export function imageNameProblem(name: string): string | undefined {
  if (/^[a-f0-9]{64}$/.test(name)) {return 'invalid repository name (' + name + '), cannot specify 64-byte hexadecimal strings';}
  try {
    parseImageReference(name);
    return undefined;
  } catch (error) {
    if (!(error instanceof InvalidImageReferenceError)) {throw error;}
    const [first = '', ...rest] = name.split('/');
    const domain = rest.length > 0 && (/[.:]/.test(first) || first === 'localhost' || first !== first.toLowerCase());
    const path = domain ? rest.join('/') : rest.length ? name : 'library/' + name;
    const repository = path.split(':', 1)[0]!;
    return 'invalid reference format' + (repository === repository.toLowerCase() ? '' : ': repository name (' + repository + ') must be lowercase');
  }
}

export function normalizeDigest(value: string, reference = value): string {
  const match = digestPattern.exec(value);
  if (!match) {
    throw new InvalidImageReferenceError(reference, 'digest must use algorithm:hex format');
  }

  const algorithm = match[1]?.toLowerCase() ?? '';
  const encoded = match[2]?.toLowerCase() ?? '';
  if (!getHashes().includes(algorithm)) {
    throw new InvalidImageReferenceError(reference, 'digest algorithm is not supported by this runtime');
  }
  if (algorithm === 'sha256' && encoded.length !== 64) {
    throw new InvalidImageReferenceError(reference, 'sha256 digest must contain 64 hexadecimal characters');
  }
  return algorithm + ':' + encoded;
}

export function imageReferenceTag(reference: ParsedImageReference, tag = reference.tag ?? 'latest'): string {
  return reference.familiarName + ':' + tag;
}

export function imageReferenceDigest(reference: ParsedImageReference, digest: string): string {
  return reference.familiarName + '@' + digest;
}

export function getRegistryOrigin(reference: ParsedImageReference, insecureRegistries: readonly string[]): string {
  const insecure = insecureRegistries.some((entry) => normalizeRegistry(entry) === normalizeRegistry(reference.registry));
  return (insecure ? 'http://' : 'https://') + reference.registryHost;
}

function normalizeRegistry(value: string): string {
  const withoutScheme = value.replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (withoutScheme === 'index.docker.io' || withoutScheme === 'index.docker.io/v1'
    || withoutScheme === 'registry-1.docker.io') {
    return 'docker.io';
  }
  return withoutScheme;
}
