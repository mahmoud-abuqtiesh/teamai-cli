import type { RepoInfo } from '../types.js';
import { parseGenericGitExistingRemote, parseGenericGitRepoInput } from '../git/repo-url.js';

/**
 * A Diffusion repository as its clone URLs name it: `/source/<shortName>`, `/diffusion/<CALLSIGN>[/<name>]` or
 * `/diffusion/<id>[/<name>]`, each with an optional `.git`.
 */
export type DiffusionRepo =
  | { kind: 'shortName'; value: string }
  | { kind: 'callsign'; value: string }
  | { kind: 'id'; value: number };

const CLONE_URL_EXAMPLES = 'expected a Diffusion clone URL such as ssh://git@phabricator.example.com/source/<name>.git, '
  + '.../diffusion/<CALLSIGN>/<name>.git or .../diffusion/<id>/<name>.git';

/** The repository the path segments after the host name, or undefined when they are not a Diffusion path. */
function diffusionRepoOf(segments: string[]): DiffusionRepo | undefined {
  const [first, second, third, ...rest] = segments;

  if (rest.length > 0 || !second) return undefined;

  if (first === 'source' && third === undefined) return { kind: 'shortName', value: second };

  if (first !== 'diffusion') return undefined;

  if (/^[1-9]\d*$/.test(second)) return { kind: 'id', value: Number(second) };

  return /^[A-Z]+$/.test(second) ? { kind: 'callsign', value: second } : undefined;
}

function hostOfRemote(remoteUrl: string): string {
  const scp = /^[^@\s/]+@([^:\s/]+):/.exec(remoteUrl);

  return (scp ? scp[1] : new URL(remoteUrl).hostname).toLowerCase();
}

/**
 * The provider's repo identity: owner `<host>/source` or `<host>/diffusion/<X>`, so `owner/repo` names the instance
 * as well as the repository, and every later call (create, lookup) can find both from it alone.
 */
function toRepoInfo(generic: RepoInfo): RepoInfo {
  const host = hostOfRemote(generic.httpsUrl);
  const segments = [...generic.owner.split('/'), generic.repo];
  const diffusion = diffusionRepoOf(segments);

  if (!diffusion) throw new Error(`Invalid Phabricator repo URL: ${CLONE_URL_EXAMPLES}.`);
  const owner = segments.length === 2 && segments[0] === 'diffusion' ? `${host}/diffusion` : `${host}/${segments.slice(0, -1).join('/')}`;
  const repo = segments[segments.length - 1];

  return { owner, repo, httpsUrl: generic.httpsUrl, projectId: encodeURIComponent(`${owner}/${repo}`) };
}

/**
 * Parse a Diffusion clone URL (https, http, ssh:// or scp form). Credentials are refused as for any Git host; plain HTTP
 * is not, as arc accepts it for an instance its administrator serves so.
 */
export function parsePhabricatorRepoInput(input: string): RepoInfo {
  const http = /^http:\/\/([^/]*)/i.exec(input.trim());

  if (http?.[1]?.includes('@')) {
    throw new Error('Invalid Git repo URL. Do not embed credentials in the URL; configure a Git credential helper or SSH key instead.');
  }

  return toRepoInfo(http ? parseGenericGitExistingRemote(input) : parseGenericGitRepoInput(input));
}

/** Parse the existing `origin` of a self-mode install, which may be plain HTTP or carry credentials it then drops. */
export function parsePhabricatorExistingRemote(input: string): RepoInfo {
  return toRepoInfo(parseGenericGitExistingRemote(input));
}

/** The host and repository an `owner/repo` string from {@link parsePhabricatorRepoInput} names. */
export function parseRepoRef(repo: string) {
  const [host, ...segments] = repo.split('/');
  const diffusion = host ? diffusionRepoOf(segments) : undefined;

  if (!host || !diffusion) throw new Error(`Not a Phabricator repository: "${repo}".`);

  return { host: host.toLowerCase(), diffusion };
}
