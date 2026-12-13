import { z } from 'zod';
import type { GitProvider, PrCreateOptions, PullRequestLookup, RepoInfo } from '../types.js';
import { RepoCreatePermissionError, RepoNotFoundError } from '../types.js';
import { GenericGitProvider } from '../git/index.js';
import { defaultPhabricatorBaseUrl, hasPhabricatorToken, phabricatorBaseUrlFor } from './config.js';
import { conduit, conduitTarget } from './conduit.js';
import { parsePhabricatorExistingRemote, parsePhabricatorRepoInput, parseRepoRef } from './repo-url.js';
import { phabricatorDefaultBranch, phabricatorFindOpenRevision, phabricatorRevisionHistory, syncPhabricatorRevision } from './revisions.js';

const WhoamiSchema = z.object({ userName: z.string() });

/** What Phabricator's SSH server, and git for its HTTP 404, say for a repository that does not exist. */
const MISSING_REPOSITORY = /No repository "[^"]*" exists|fatal: repository '[^']*' not found/;

/**
 * Phabricator and Phorge: Diffusion hosts the repository, Differential reviews it.
 *
 * Git does the transport with the member's own SSH key or credential helper, as the generic provider does; Conduit,
 * with the token `arc` uses, opens and updates revisions.
 */
export class PhabricatorProvider implements GitProvider {
  readonly name = 'phabricator';
  readonly pullRequests: PullRequestLookup = { findOpen: phabricatorFindOpenRevision, history: phabricatorRevisionHistory };
  /** Differential reviews the diff uploaded to it, as `arc diff` uploads one from a branch origin never gets. */
  readonly reviewsUnpushedBranch = true;
  readonly reviewName = 'Differential';
  private readonly transport = new GenericGitProvider();

  parseRepoInput(input: string): RepoInfo {
    return parsePhabricatorRepoInput(input);
  }

  isAuthenticated(): boolean {
    return hasPhabricatorToken();
  }

  /** The user of the token for `repoUrl`'s instance, or without one, for the only instance configured. */
  async authenticate(repoUrl?: string): Promise<string> {
    if (repoUrl) return phabricatorUserFor(repoUrl);
    const baseUrl = defaultPhabricatorBaseUrl();

    if (!baseUrl) {
      throw new Error(
        'TeamAI cannot tell which Phabricator to use. Run `arc install-certificate <url>` for it, '
        + 'or set PHABRICATOR_URL (and PHABRICATOR_TOKEN) when ~/.arcrc lists several.',
      );
    }

    const me = await conduit(conduitTarget(baseUrl), 'user.whoami', {}, WhoamiSchema);

    return me.userName;
  }

  async ensureInstalled(): Promise<void> {
    await this.transport.ensureInstalled();
  }

  cloneRepo(repo: string, localPath: string): void {
    try {
      this.transport.cloneRepo(repo, localPath);
    } catch (e) {
      if (e instanceof Error && MISSING_REPOSITORY.test(e.message)) throw new RepoNotFoundError(repo);

      throw e;
    }
  }

  /** Conduit can create a repository only for an administrator, and a new one needs its daemons first: send them to the form. */
  async createRepo(owner: string, repo: string): Promise<void> {
    const { host } = parseRepoRef(`${owner}/${repo}`);

    throw new RepoCreatePermissionError(`${owner}/${repo}`, `${phabricatorBaseUrlFor(host)}/diffusion/edit/form/default/?vcs=git`);
  }

  async createPullRequest(opts: PrCreateOptions): Promise<string> {
    return syncPhabricatorRevision(opts);
  }

  async updatePullRequest(opts: PrCreateOptions): Promise<string> {
    return syncPhabricatorRevision(opts);
  }

  defaultBranch(repo: string): Promise<string | undefined> {
    return phabricatorDefaultBranch(repo);
  }

  getDefaultEmailDomain(): string | null {
    return null;
  }
}

/**
 * The user the Conduit token for the Phabricator hosting `remoteUrl` belongs to; throws when there is none or it is
 * refused. Parsed as an existing origin, which self mode may have over plain HTTP.
 */
export async function phabricatorUserFor(remoteUrl: string): Promise<string> {
  const { owner, repo } = parsePhabricatorExistingRemote(remoteUrl);
  const me = await conduit(conduitTarget(phabricatorBaseUrlFor(parseRepoRef(`${owner}/${repo}`).host)), 'user.whoami', {}, WhoamiSchema);

  return me.userName;
}

export { configuredPhabricatorHosts, phabricatorWebHostFor } from './config.js';

export { answersAsPhabricator } from './conduit.js';
