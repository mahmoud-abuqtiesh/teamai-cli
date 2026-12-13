export interface RepoInfo {
  owner: string;
  repo: string;
  /** Canonical clone URL. The legacy name is retained; generic Git may return an SSH URL. */
  httpsUrl: string;
  /** URL-encoded owner/repo for API calls. */
  projectId: string;
}

export interface PrCreateOptions {
  repo: string;
  source: string;
  target: string;
  title: string;
  description?: string;
  reviewers?: string[];
  cwd?: string;
  spawnTimeoutMs?: number;
  /** `source` is a branch of the checkout at `cwd` that origin does not have: its head is read there, never from origin. */
  unpushed?: boolean;
}

export interface PullRequestRef {
  repo: string;
  source: string;
  target: string;
  timeoutMs: number;
}

export interface CommitRef {
  repo: string;
  commit: string;
  timeoutMs: number;
}

export type CiStatus = 'passed' | 'failed' | 'pending' | 'none';

export interface PullRequestLookup {
  findOpen(ref: PullRequestRef): Promise<string | undefined>;
  history(ref: PullRequestRef): Promise<PullRequestRecord[]>;
  checks?(ref: CommitRef): Promise<CiStatus>;
}

export type PullRequestRecord = { url: string; title: string; openedAt: string } & (
  | { state: 'open' }
  | { state: 'closed'; closedAt: string }
  | { state: 'merged'; closedAt: string; merge?: MergedAs }
);

export type MergedAs = { head: string; commit: string };

export function endedRequest({ url, title, openedAt, state, closedAt, merge }: { url: string; title: string; openedAt: string; state: string; closedAt: string | null | undefined; merge?: MergedAs }): PullRequestRecord {
  if (state === 'opened' || state === 'reopened' || state === 'open') return { url, title, openedAt, state: 'open' };

  if (state !== 'merged') return { url, title, openedAt, state: 'closed', closedAt: closedAt ?? openedAt };

  return { url, title, openedAt, state: 'merged', closedAt: closedAt ?? openedAt, merge: merge || undefined };
}

export function mergedAs({ head, commit }: { head: string | null | undefined; commit: string | null | undefined }): MergedAs | undefined {
  return head && commit ? { head, commit } : undefined;
}

export interface OrgRepoInfo {
  url: string;
  fullName: string;
  name: string;
  description?: string;
  primaryLanguage?: string;
  archived?: boolean;
  stars?: number;
  pushedAt?: string;
}

/** The source-control provider contract. The merge-request payload stays app-defined until its import slice moves. */
export interface Provider<TMergeRequest = unknown> {
  readonly name: string;
  parseRepoInput(input: string): RepoInfo;
  isAuthenticated(): boolean;
  /** The signed-in user's name. `repoUrl`, when given, is the repository it is for, on a provider with several instances. */
  authenticate(repoUrl?: string): Promise<string>;
  ensureInstalled(): Promise<void>;
  cloneRepo(repo: string, localPath: string): void;
  createRepo(owner: string, repo: string): Promise<void>;
  createPullRequest(opts: PrCreateOptions): Promise<string>;
  /**
   * Present on a host whose review requests do not follow their branch (Phabricator's Differential): brings the open
   * request of `opts.source` into `opts.target` up to the branch's head, opening one when none is open, and returns its
   * URL. A caller that finds an open request after pushing the branch calls it where another host needs nothing.
   */
  updatePullRequest?(opts: PrCreateOptions): Promise<string>;
  /**
   * True on a host that reviews a diff uploaded to it and needs no branch on origin (Phabricator's Differential, as
   * `arc diff`): teamai commits a change on a local branch of the team clone, never pushes it, and asks for the
   * request with `unpushed`.
   */
  readonly reviewsUnpushedBranch?: boolean;
  /** What the host calls a review request in messages, such as `Differential`; `Pull Request` when absent. */
  readonly reviewName?: string;
  /**
   * Present on a host that knows a repository's default branch when git cannot learn it from an empty clone
   * (Phabricator's Diffusion over SSH advertises no HEAD): the branch named by `repo`, an `owner/repo` of
   * {@link parseRepoInput}, or undefined when the host names none.
   */
  defaultBranch?(repo: string): Promise<string | undefined>;
  readonly pullRequests: PullRequestLookup | null;
  fetchMergeRequest?(url: string): Promise<TMergeRequest>;
  listOrgRepos?(org: string, opts?: { maxRepos?: number }): Promise<OrgRepoInfo[]>;
  organizationExists?(org: string): boolean;
  getOrganizationCreateUrl?(): string | null;
  getDefaultEmailDomain(): string | null;
}

export class RepoNotFoundError extends Error {
  constructor(repo: string) {
    super(`Repo "${repo}" not found.`);
    this.name = 'RepoNotFoundError';
  }
}

export class OrganizationNotFoundError extends Error {
  readonly org: string;
  readonly createUrl?: string;

  constructor(org: string, createUrl?: string) {
    super(`Organization "${org}" not found.`);
    this.name = 'OrganizationNotFoundError';
    this.org = org;
    this.createUrl = createUrl;
  }
}

export class RepoCreatePermissionError extends Error {
  readonly repo: string;
  readonly createUrl?: string;

  constructor(repo: string, createUrl?: string) {
    super(`No permission to create repo "${repo}".`);
    this.name = 'RepoCreatePermissionError';
    this.repo = repo;
    this.createUrl = createUrl;
  }
}
