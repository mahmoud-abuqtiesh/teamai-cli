import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { log } from '@teamai/shared/log';
import { endedRequest, mergedAs, type PrCreateOptions, type PullRequestRecord, type PullRequestRef } from '../types.js';
import { NON_INTERACTIVE_GIT_ENV, withoutGitRepositoryEnv } from '../../utils/git-env.js';
import { repoIdentity } from '../../utils/git.js';
import { phabricatorBaseUrlFor } from './config.js';
import { conduit, conduitTarget, type ConduitTarget } from './conduit.js';
import { gitAnswer, saidYes } from '../../workflow/worktree.js';
import { parseRepoRef, type DiffusionRepo } from './repo-url.js';

/**
 * Differential revisions for teamai's branches. A revision does not follow a branch as a pull request does: it shows
 * the diffs uploaded to it. So opening one and bringing one up to its branch are the same upsert, and a revision is
 * tied to its branch by the `branch` ref of its diff, which is what `arc diff` records too. The branch need not be on
 * origin: `teamai push` keeps it in the team clone and uploads its diff from there, and only workflow delivery pushes
 * its branch first.
 */

/** How long opening or updating a revision may take when the caller sets no deadline: git work plus a few calls. */
const SYNC_TIMEOUT_MS = 120_000;

/**
 * Search pages read before a lookup gives up instead of answering from part of the list: revisions, then the diffs of
 * those revisions, which outnumber them.
 */
const MAX_PAGES = 10;
const MAX_DIFF_PAGES = 5 * MAX_PAGES;
const PAGE = 100;
const OPEN_STATUSES = ['needs-review', 'needs-revision', 'changes-planned', 'accepted', 'draft'];
const TEST_PLAN = 'Shared agent resources proposed with `teamai push`; review the changed files.';

// ─── Conduit shapes ──────────────────────────────────────

const CursorSchema = z.object({ after: z.string().nullish() });

const RepositorySearchSchema = z.object({
  data: z.array(z.object({
    phid: z.string(),
    fields: z.object({ defaultBranch: z.string().nullish() }).optional(),
    attachments: z.object({
      uris: z.object({
        uris: z.array(z.object({
          fields: z.object({
            uri: z.object({ effective: z.string() }),
            io: z.object({ effective: z.string() }),
            display: z.object({ effective: z.string() }),
            disabled: z.boolean().optional(),
          }),
        })),
      }).optional(),
    }).optional(),
  })),
});

const RevisionSchema = z.object({
  id: z.number(),
  phid: z.string(),
  fields: z.object({
    title: z.string(),
    status: z.object({ value: z.string(), closed: z.boolean() }),
    dateCreated: z.number(),
    dateModified: z.number(),
  }),
});

type Revision = z.infer<typeof RevisionSchema>;

const RevisionSearchSchema = z.object({ data: z.array(RevisionSchema), cursor: CursorSchema });

const DiffSearchSchema = z.object({
  data: z.array(z.object({
    id: z.number(),
    phid: z.string(),
    fields: z.object({
      revisionPHID: z.string().nullish(),
      refs: z.array(z.object({ type: z.string(), name: z.string().optional() })).catch([]),
    }),
    attachments: z.object({
      commits: z.object({ commits: z.array(z.object({ identifier: z.string(), parents: z.array(z.string()).catch([]) })) }).optional(),
    }).optional(),
  })),
  cursor: CursorSchema,
});

const EditSchema = z.object({ object: z.object({ id: z.number(), phid: z.string() }) });

// ─── Repository ──────────────────────────────────────────

interface Repository {
  phid: string;
  /** Clone URIs readers may fetch from, the one Diffusion shows first. */
  cloneUris: string[];
  /** The clone URIs it serves (as {@link cloneUris} picks them), as {@link cloneIdentity} names them. */
  identities: string[];
  /** The repository and instance, for messages. */
  where: string;
  defaultBranch?: string;
}

/**
 * The repository a clone URL names, compared as Phorge's own URI index compares them: {@link repoIdentity} (scheme
 * family, lowercased host, a port other than the default, the path without `.git`), with `/diffusion/<CALLSIGN|id>/...`
 * cut to `/diffusion/<CALLSIGN|id>`, since Diffusion serves any name after the identifier. Undefined for a local path,
 * a `file://` URL, or anything else git would not reach over the network.
 */
export function cloneIdentity(url: string): string | undefined {
  const identity = repoIdentity(url);

  if (!/^(?:ssh|https?|git):\/\/[^/]+\//.test(identity)) return undefined;

  return identity.replace(/^([^:]+:\/\/[^/]+\/diffusion\/(?:[A-Z]+|\d+))\/.*$/, '$1');
}

/** A host name `ssh -G` may be given: OpenSSH expands it into `Match exec` commands of the user's ssh config. */
const PLAIN_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;

/**
 * {@link cloneIdentity} of an origin, with an ssh host and port as ssh resolves them (`HostName`, `Port` and aliases in
 * `~/.ssh/config`), so a clone through an alias names the host Diffusion lists. `ssh -G` reads config only, no network.
 * ponytail: ignores a `-F` or `-p` in GIT_SSH_COMMAND or core.sshCommand; parse those if members clone that way.
 */
async function originIdentity(url: string, signal: AbortSignal): Promise<string | undefined> {
  const identity = cloneIdentity(url);
  const ssh = identity ? /^ssh:\/\/([^/:]+)(?::(\d+))?(\/.*)$/.exec(identity) : null;
  const [, host = '', port, rest = ''] = ssh ?? [];

  if (!ssh || !PLAIN_HOST.test(host)) return identity;

  const resolved = await new Promise<string>((resolve) => {
    execFile('ssh', ['-G', ...(port ? ['-p', port] : []), '--', host], { encoding: 'utf-8', signal, windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout));
  });

  const setting = (name: string) => new RegExp(`^${name} (\\S+)$`, 'm').exec(resolved)?.[1];
  const hostname = setting('hostname')?.toLowerCase() ?? host;
  const sshPort = setting('port') ?? port ?? '22';

  return `ssh://${hostname}${sshPort === '22' ? '' : `:${sshPort}`}${rest}`;
}

/** The clone URIs a Phabricator generates: a network URL or scp form, never a local path or a `-` option. */
const CLONE_URI = /^(?:(?:https?|ssh|git):\/\/|[^@\s/-][^@\s/]*@[^:\s/]+:)/i;

function repositoryConstraint(diffusion: DiffusionRepo) {
  if (diffusion.kind === 'id') return { ids: [diffusion.value] };

  return diffusion.kind === 'callsign' ? { callsigns: [diffusion.value] } : { shortNames: [diffusion.value] };
}

async function findRepository(target: ConduitTarget, diffusion: DiffusionRepo, signal: AbortSignal): Promise<Repository> {
  const found = await conduit(target, 'diffusion.repository.search', {
    constraints: repositoryConstraint(diffusion), attachments: { uris: true }, limit: 1,
  }, RepositorySearchSchema, signal);

  const repository = found.data[0];

  if (!repository) throw new Error(`Phabricator at ${target.baseUrl} has no repository ${diffusion.value} you can see.`);

  const listed = (repository.attachments?.uris?.uris ?? []).map(({ fields }) => fields);

  const uris = listed
    .filter((fields) => !fields.disabled && (fields.io.effective === 'read' || fields.io.effective === 'readwrite') && CLONE_URI.test(fields.uri.effective))
    .sort((a, b) => Number(b.display.effective === 'always') - Number(a.display.effective === 'always'));

  return {
    phid: repository.phid,
    cloneUris: uris.map((fields) => fields.uri.effective),
    identities: uris.flatMap((fields) => cloneIdentity(fields.uri.effective) ?? []),
    where: `repository ${diffusion.value} on ${target.baseUrl}`,
    defaultBranch: repository.fields?.defaultBranch ?? undefined,
  };
}

function targetOf(repo: string) {
  const { host, diffusion } = parseRepoRef(repo);

  return { target: conduitTarget(phabricatorBaseUrlFor(host)), diffusion };
}

// ─── Revisions of a branch ───────────────────────────────

interface BranchRevision {
  revision: Revision;
  /** The commit the revision's current diff ends at, when its diff lists its commits. */
  head?: string;
}

/** `origin/master` and `master` are the same target: arc may record the remote-tracking name. */
function sameBranch(ref: string, branch: string): boolean {
  return ref === branch || ref === `origin/${branch}`;
}

/** The commit no other commit of the list has as a parent: the tip of a diff's commits. */
function headOf(commits: Array<{ identifier: string; parents: string[] }>): string | undefined {
  const parents = new Set(commits.flatMap((commit) => commit.parents));

  return commits.find((commit) => !parents.has(commit.identifier))?.identifier;
}

/**
 * Every revision in `repositoryPHID` made from `source` into `target`, newest first: one whose newest diff with a branch
 * says so. Not its current diff: landing attaches a diff of the landed commit, which names no branch. Throws, rather
 * than answering from part of the list, when the revisions or their diffs fill more pages than it reads.
 */
async function revisionsOfBranch(
  target: ConduitTarget,
  { repositoryPHID, source, into, statuses, signal }: { repositoryPHID: string; source: string; into: string; statuses?: string[]; signal: AbortSignal },
): Promise<BranchRevision[]> {
  const revisions: Revision[] = [];
  let after: string | undefined;

  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) throw new Error(`Phabricator lists more than ${MAX_PAGES * PAGE} revisions in this repository, so TeamAI cannot tell which belong to branch ${source}.`);

    const found = await conduit(target, 'differential.revision.search', {
      // Conduit reads an absent `statuses` as every status and an absent `after` as the first page.
      constraints: { repositoryPHIDs: [repositoryPHID], statuses },
      order: 'newest', limit: PAGE, after,
    }, RevisionSearchSchema, signal);

    revisions.push(...found.data);
    after = found.cursor.after ?? undefined;

    if (!after) break;
  }

  if (revisions.length === 0) return [];
  const newest = new Map<string, z.infer<typeof DiffSearchSchema>['data'][number]>();
  let pages = 0;

  for (let start = 0; start < revisions.length; start += PAGE) {
    const revisionPHIDs = revisions.slice(start, start + PAGE).map((revision) => revision.phid);

    let diffsAfter: string | undefined;

    do {
      if (++pages > MAX_DIFF_PAGES) throw new Error(`Phabricator lists more than ${MAX_DIFF_PAGES * PAGE} diffs in this repository, so TeamAI cannot tell which belong to branch ${source}.`);

      const found = await conduit(target, 'differential.diff.search', {
        constraints: { revisionPHIDs }, attachments: { commits: true }, limit: PAGE, after: diffsAfter,
      }, DiffSearchSchema, signal);

      for (const diff of found.data) {
        const revisionPHID = diff.fields.revisionPHID;

        if (!revisionPHID || !diff.fields.refs.some((ref) => ref.type === 'branch')) continue;
        const seen = newest.get(revisionPHID);

        if (!seen || diff.id > seen.id) newest.set(revisionPHID, diff);
      }

      diffsAfter = found.cursor.after ?? undefined;
    } while (diffsAfter);
  }

  return revisions.flatMap((revision) => {
    const diff = newest.get(revision.phid);

    if (!diff) return [];
    const branch = diff.fields.refs.find((ref) => ref.type === 'branch')?.name;
    const onto = diff.fields.refs.find((ref) => ref.type === 'onto')?.name;

    if (branch === undefined || !sameBranch(branch, source) || (onto !== undefined && !sameBranch(onto, into))) return [];

    return [{ revision, head: headOf(diff.attachments?.commits?.commits ?? []) }];
  });
}

/** The URL of revision `id` on the instance it was asked of, whatever host the instance calls itself. */
function revisionUrl(target: ConduitTarget, id: number): string {
  return `${target.baseUrl}/D${id}`;
}

/** The open revision of `source` into `target`, or undefined; throws when Phabricator cannot say. */
export async function phabricatorFindOpenRevision({ repo, source, target: into, timeoutMs }: PullRequestRef): Promise<string | undefined> {
  const { target, diffusion } = targetOf(repo);
  const signal = AbortSignal.timeout(timeoutMs);
  const repository = await findRepository(target, diffusion, signal);
  const [open] = await revisionsOfBranch(target, { repositoryPHID: repository.phid, source, into, statuses: OPEN_STATUSES, signal });

  return open ? revisionUrl(target, open.revision.id) : undefined;
}

const EdgeSearchSchema = z.object({ data: z.array(z.object({ destinationPHID: z.string() })) });
const CommitSearchSchema = z.object({ data: z.array(z.object({ fields: z.object({ identifier: z.string() }) })) });

/** The commit a published revision landed as, which Diffusion links to it once it imported the commit. */
async function landedCommit(target: ConduitTarget, revisionPHID: string, signal: AbortSignal): Promise<string | undefined> {
  const edges = await conduit(target, 'edge.search', { sourcePHIDs: [revisionPHID], types: ['revision.commit'] }, EdgeSearchSchema, signal);
  const phids = edges.data.map((edge) => edge.destinationPHID);

  if (phids.length === 0) return undefined;
  const commits = await conduit(target, 'diffusion.commit.search', { constraints: { phids } }, CommitSearchSchema, signal);

  return commits.data[0]?.fields.identifier;
}

const iso = (epochSeconds: number): string => new Date(epochSeconds * 1000).toISOString();

/** Every revision of `source` into `target`, newest first, with how it ended. */
export async function phabricatorRevisionHistory({ repo, source, target: into, timeoutMs }: PullRequestRef): Promise<PullRequestRecord[]> {
  const { target, diffusion } = targetOf(repo);
  const signal = AbortSignal.timeout(timeoutMs);
  const repository = await findRepository(target, diffusion, signal);
  const found = await revisionsOfBranch(target, { repositoryPHID: repository.phid, source, into, signal });

  return Promise.all(found.map(async ({ revision, head }) => {
    const { status, title, dateCreated, dateModified } = revision.fields;
    const url = revisionUrl(target, revision.id);
    // An accepted revision is closed only where `differential.close-on-accept` makes it so: `closed` says which.
    const state = !status.closed ? 'open' : status.value === 'published' ? 'merged' : 'closed';
    const commit = state === 'merged' ? await landedCommit(target, revision.phid, signal) : undefined;

    return endedRequest({ url, title, openedAt: iso(dateCreated), state, closedAt: iso(dateModified), merge: mergedAs({ head, commit }) });
  }));
}

// ─── The change a branch makes ───────────────────────────

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: string[], signal: AbortSignal): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      env: { ...withoutGitRepositoryEnv(), ...NON_INTERACTIVE_GIT_ENV },
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
      signal,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const exit = z.number().safeParse(error?.code);
      const code = error === null ? 0 : exit.success ? exit.data : -1;

      resolve({ code, stdout, stderr: stderr || (error?.message ?? '') });
    });
  });
}

/** The bytes of the blob `spec` (`<commit>:<path>`) names, which no text decoding may touch. */
function gitBlob(cwd: string, spec: string, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['cat-file', 'blob', spec], {
      cwd, env: { ...withoutGitRepositoryEnv(), ...NON_INTERACTIVE_GIT_ENV }, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, signal, windowsHide: true,
    }, (error, stdout) => (error ? reject(new Error(`Could not read ${spec}: ${error.message}`)) : resolve(stdout)));
  });
}

async function gitOutput(cwd: string, args: string[], signal: AbortSignal, what: string): Promise<string> {
  const result = await runGit(cwd, args, signal);

  if (result.code !== 0) throw new Error(`Could not ${what}: ${result.stderr.trim() || `git exited ${result.code}`}`);

  return result.stdout;
}

interface LocalCommit {
  commit: string;
  tree: string;
  parents: string[];
  time: string;
  author: string;
  authorEmail: string;
  summary: string;
  message: string;
}

interface Change {
  head: string;
  base: string;
  rawDiff: string;
  commits: LocalCommit[];
}

/**
 * A repository that holds the tips origin has for `source` and `target`: the checkout at `cwd` when it has an origin,
 * fetching what it lacks, else a temporary one fetched from the first clone URI that answers. Workflow delivery runs
 * outside any checkout, which is the second case. An `unpushed` source is the checkout's own branch, and origin is
 * asked for `target` alone.
 *
 * A checkout's origin must be a clone URI the repository serves: when the team config or a misrouted SSH host named a
 * repository on another instance, its content would otherwise be uploaded there. The URL checked is the one the reads
 * below fetch from (`insteadOf` applied, the first `url` value), not the one the config spells.
 */
async function withBranchTips<T>(
  { cwd, source, into, unpushed, repository, signal }: { cwd?: string; source: string; into: string; unpushed?: boolean; repository: Repository; signal: AbortSignal },
  read: (repo: string, tips: { head: string; target: string }) => Promise<T>,
): Promise<T> {
  const refs = [`refs/heads/${source}`, `refs/heads/${into}`];
  const onOrigin = unpushed ? refs.slice(1) : refs;
  const asked = unpushed ? into : `${source} and ${into}`;

  if (cwd && (await runGit(cwd, ['config', '--get', 'remote.origin.url'], signal)).code === 0) {
    const fetchUrl = (await gitOutput(cwd, ['ls-remote', '--get-url', 'origin'], signal, 'read the URL of origin')).trim();
    const named = await originIdentity(fetchUrl, signal);

    if (!named || !repository.identities.includes(named)) {
      throw new Error(
        `This clone's origin (${named ?? 'not a network URL'}) is not a clone URI ${repository.where} serves `
        + `(${repository.identities.join(', ') || 'none'}), so nothing was sent there. `
        + 'Make teamai.yaml\'s repo: name the repository origin fetches from. Where the SSH host is not the web host, '
        + 'PHABRICATOR_URL must be the instance that serves origin, and Diffusion must list origin\'s URL '
        + '(diffusion.ssh-host and diffusion.ssh-port, or a custom URI).',
      );
    }

    const listed = await gitOutput(cwd, ['ls-remote', 'origin', ...onOrigin], signal, `read ${asked} on origin`);

    const tips = new Map(listed.trim().split('\n').filter(Boolean).map((line) => {
      const [commit, ref] = line.split('\t');

      return [ref?.trim(), commit] as const;
    }));

    const local = unpushed ? gitAnswer(await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${refs[0]}^{commit}`], signal)) : undefined;
    const isLocal = local && saidYes(local, `whether ${cwd} has branch ${source}`);
    const head = local ? (isLocal ? local.result.stdout.trim() : undefined) : tips.get(refs[0]);
    const target = tips.get(refs[1]);

    if (!head) throw new Error(unpushed ? `The checkout at ${cwd} has no branch ${source}.` : `Origin has no branch ${source}.`);

    if (!target) throw new Error(`Origin has no branch ${into}.`);
    const missing = await Promise.all([head, target].map(async (commit) => gitAnswer(await runGit(cwd, ['cat-file', '-e', `${commit}^{commit}`], signal)).said !== 'yes'));

    if (missing.some(Boolean)) await gitOutput(cwd, ['fetch', '--no-tags', 'origin', ...onOrigin], signal, `fetch ${asked}`);

    return read(cwd, { head, target });
  }

  if (unpushed) throw new Error(`Branch ${source} is not on origin, so its revision needs the checkout that holds it: ${cwd ? `${cwd} has no origin` : 'none was given'}.`);

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-phabricator-'));

  try {
    await gitOutput(scratch, ['init', '--bare', '--quiet'], signal, 'create a scratch repository');
    const failures: string[] = [];

    for (const uri of repository.cloneUris) {
      const fetched = await runGit(scratch, ['fetch', '--no-tags', '--quiet', '--', uri, `+${refs[0]}:refs/teamai/head`, `+${refs[1]}:refs/teamai/target`], signal);

      if (fetched.code === 0) {
        const head = (await gitOutput(scratch, ['rev-parse', 'refs/teamai/head'], signal, 'read the fetched branch')).trim();
        const target = (await gitOutput(scratch, ['rev-parse', 'refs/teamai/target'], signal, 'read the fetched branch')).trim();

        return await read(scratch, { head, target });
      }

      failures.push(fetched.stderr.trim());
    }

    throw new Error(`Could not fetch ${source} and ${into} from the repository's clone URIs${failures.length ? `: ${failures[failures.length - 1]}` : ''}`);
  } finally {
    // A scratch directory left behind in the temp dir must not replace the sync's own result.
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

const FIELD = '\x1f';
const RECORD = '\x1e';

/** The diff `source` makes against where it left `target`, and its commits as arc records them (`local:commits`). */
async function readChange(repo: string, { head, target }: { head: string; target: string }, signal: AbortSignal): Promise<Change> {
  const base = (await gitOutput(repo, ['merge-base', target, head], signal, 'find where the branch left its target')).trim();

  if (base === head) throw new Error('The branch has no commits its target does not have.');

  // arc's own diff options: full context, so a reviewer can expand any hunk, and a submodule as the commit it points at.
  // Binary files show as changed without content: Phabricator's raw diff parser reads only literal binary patches, and
  // git writes deltas.
  const rawDiff = await gitOutput(repo, [
    '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/',
    '-M', '-C', '-U32767', base, head, '--',
  ], signal, 'compute the diff');

  const logged = await gitOutput(repo, [
    'log', `--format=%H${FIELD}%T${FIELD}%P${FIELD}%at${FIELD}%an${FIELD}%ae${FIELD}%B${RECORD}`, `${base}..${head}`,
  ], signal, 'list the branch commits');

  const commits = logged.split(RECORD).map((record) => record.replace(/^\n/, '')).filter(Boolean).map((record): LocalCommit => {
    const [commit = '', tree = '', parents = '', time = '', author = '', authorEmail = '', message = ''] = record.split(FIELD);

    return { commit, tree, parents: parents.split(' ').filter(Boolean), time, author, authorEmail, summary: message.split('\n')[0] ?? '', message: message.trimEnd() };
  });

  return { head, base, rawDiff, commits };
}

// ─── Upload ──────────────────────────────────────────────

const RawDiffSchema = z.object({ id: z.number() });
const QueryDiffsSchema = z.record(z.string(), z.object({ changes: z.array(z.record(z.string(), z.json())) }));
const CreateDiffSchema = z.object({ diffid: z.number(), phid: z.string() });

type ParsedChange = Record<string, z.infer<ReturnType<typeof z.json>>>;

/** What a parsed change says about its binary data. PHP sends its numbers as strings, and empty metadata as `[]`. */
const BinaryChangeSchema = z.object({
  type: z.coerce.number(),
  fileType: z.coerce.number(),
  oldPath: z.string().nullish(),
  currentPath: z.string().nullish(),
  metadata: z.record(z.string(), z.json()).catch({}),
});

// ArcanistDiffChangeType: file types, and the change types that have each half of a file.
const FILE_TEXT = 1;
const FILE_BINARY = 3;
const BINARY_FILE_TYPES = new Set([2, FILE_BINARY]); // image, binary
const HAS_OLD_HALF = new Set([2, 3, 5, 6, 7]); // change, delete, copy away, move here, copy here
const HAS_NEW_HALF = new Set([1, 2, 5, 6, 7]); // add, change, copy away, move here, copy here

const HunksSchema = z.array(z.record(z.string(), z.json())).catch([]);

/** The hunks of a parsed change, each with the diff lines it holds. */
function hunksOf(record: ParsedChange) {
  return HunksSchema.parse(record.hunks).map((hunk) => ({ hunk, lines: z.string().catch('').parse(hunk.corpus).split('\n') }));
}

/** A submodule's change, which git prints as the commits it points at: there is no file to read. */
function isGitlink(record: ParsedChange): boolean {
  const changed = hunksOf(record).flatMap(({ lines }) => lines).filter(Boolean);

  return changed.length > 0 && changed.every((line) => /^[ +-]Subproject commit [0-9a-f]+(?:-dirty)?$/.test(line));
}

/**
 * `changes` with the added and removed lines of each hunk counted, as arc counts them: `querydiffs` answers them as
 * null, and `creatediff` sums them into the sizes a revision shows.
 */
function withLineCounts(changes: ParsedChange[]): ParsedChange[] {
  return changes.map((record) => ({
    ...record,
    hunks: hunksOf(record).map(({ hunk, lines }) => ({
      ...hunk,
      addLines: lines.filter((line) => line.startsWith('+')).length,
      delLines: lines.filter((line) => line.startsWith('-')).length,
    })),
  }));
}

/**
 * `changes` with the old and new content of each binary file uploaded and named in its metadata, as `arc diff` does:
 * git prints only that a binary file differs, so without them a reviewer sees nothing and `arc patch` writes nothing.
 * A file git diffed as text that is not UTF-8 is sent as binary too, as arc sends it: Phorge keeps text as UTF-8, and
 * would change its bytes.
 */
async function withBinaryData(
  target: ConduitTarget, repo: string, change: Change, changes: ParsedChange[], signal: AbortSignal,
): Promise<ParsedChange[]> {
  const sent: ParsedChange[] = [];

  // ponytail: one git process per file half, in turn; `git cat-file --batch` if diffs of hundreds of files get slow.
  for (const record of changes) {
    const parsed = BinaryChangeSchema.safeParse(record);

    if (!parsed.success || (parsed.data.fileType !== FILE_TEXT && !BINARY_FILE_TYPES.has(parsed.data.fileType)) || isGitlink(record)) {
      sent.push(record);
      continue;
    }

    const { type, fileType, oldPath, currentPath, metadata } = parsed.data;
    const halves = [];

    for (const [half, at, file] of [['old', change.base, HAS_OLD_HALF.has(type) ? oldPath : undefined], ['new', change.head, HAS_NEW_HALF.has(type) ? currentPath : undefined]] as const) {
      if (file) halves.push({ half, file, data: await gitBlob(repo, `${at}:${file}`, signal) });
    }

    if (fileType === FILE_TEXT && halves.every(({ data }) => isUtf8(data))) {
      sent.push(record);
      continue;
    }

    const uploaded = { ...metadata };

    for (const { half, file, data } of halves) {
      uploaded[`${half}:file:size`] = data.length;

      // Phabricator stores no empty file: an empty half is its size alone.
      if (data.length === 0) continue;

      // ponytail: one request per file, which Phabricator stores up to 8 MB; arc's chunked upload (file.allocate,
      // file.uploadchunk) if larger binaries matter.
      try {
        uploaded[`${half}:binary-phid`] = await conduit(target, 'file.upload', { data_base64: data.toString('base64'), name: path.posix.basename(file) }, z.string(), signal);
      } catch (error) {
        throw new Error(`Could not upload ${file} (${data.length} bytes): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }

    sent.push({ ...record, fileType: fileType === FILE_TEXT ? FILE_BINARY : fileType, hunks: [], metadata: uploaded });
  }

  return sent;
}

interface UploadedDiff {
  id: number;
  phid: string;
  change: Change;
}

/**
 * Uploads `change` as a diff of `source` into `into` with its base and branch, as `arc diff` would. Conduit has no call
 * that parses a raw diff and records a branch and base too, so the raw diff is parsed by `createrawdiff`, and its
 * parsed changes are uploaded again by `creatediff` with them; the first diff stays unattached, as an abandoned
 * `arc diff` leaves one. Its commits are recorded once it is attached (`recordCommits`).
 */
async function uploadDiff(
  target: ConduitTarget,
  { repositoryPHID, source, into, repo, change, signal }: { repositoryPHID: string; source: string; into: string; repo: string; change: Change; signal: AbortSignal },
): Promise<UploadedDiff> {
  const raw = await conduit(target, 'differential.createrawdiff', { diff: change.rawDiff, repositoryPHID }, RawDiffSchema, signal);
  const parsed = await conduit(target, 'differential.querydiffs', { ids: [raw.id] }, QueryDiffsSchema, signal);
  const parsedChanges = parsed[String(raw.id)]?.changes;

  if (!parsedChanges?.length) throw new Error('Phabricator parsed the diff into no changes.');
  const changes = withLineCounts(await withBinaryData(target, repo, change, parsedChanges, signal));

  const diff = await conduit(target, 'differential.creatediff', {
    changes,
    sourcePath: '/',
    sourceControlPath: '/',
    sourceControlSystem: 'git',
    sourceControlBaseRevision: change.base,
    branch: source,
    creationMethod: 'teamai',
    lintStatus: 'skip',
    unitStatus: 'skip',
    repositoryPHID,
  }, CreateDiffSchema, signal);

  await conduit(target, 'differential.setdiffproperty', {
    diff_id: diff.diffid, name: 'arc:onto', data: JSON.stringify([{ type: 'branch', name: into, kind: 'upstream' }]),
  }, z.unknown(), signal);

  return { id: diff.diffid, phid: diff.phid, change };
}

/**
 * Records the commits of an attached diff as arc's `local:commits`: who wrote them, which `arc patch` commits as, and
 * the head, which the next sync compares. Only once attached: attaching files the revision under the commit and tree
 * hashes its diff lists then, and Phorge closes a revision as landed when a branch it treats as permanent, every branch
 * by default, holds one of them, as the branch workflow delivery pushed before the revision already does.
 */
async function recordCommits(target: ConduitTarget, { id, change }: UploadedDiff, signal: AbortSignal): Promise<void> {
  const localCommits = Object.fromEntries(change.commits.map((commit) => [commit.commit, commit]));

  await conduit(target, 'differential.setdiffproperty', { diff_id: id, name: 'local:commits', data: JSON.stringify(localCommits) }, z.unknown(), signal);
}

const PhidListSchema = z.object({ data: z.array(z.object({ phid: z.string() })) });

/**
 * Reviewer PHIDs for `names`: a username, or `#slug` for a project. One that is not found is skipped with a warning, so
 * a stale reviewer list does not stop the revision, and so is the author, whom Phabricator refuses as a reviewer: a
 * team's list may name whoever pushes.
 */
async function reviewerPHIDs(target: ConduitTarget, names: string[], signal: AbortSignal): Promise<string[]> {
  const projects = names.flatMap((name) => (name.startsWith('#') ? [name.slice(1)] : []));
  const users = names.filter((name) => !name.startsWith('#'));
  const phids: string[] = [];

  if (users.length > 0) {
    const found = await conduit(target, 'user.search', { constraints: { usernames: users } }, PhidListSchema, signal);
    const me = await conduit(target, 'user.whoami', {}, z.object({ phid: z.string() }), signal);

    phids.push(...found.data.flatMap((user) => (user.phid === me.phid ? [] : [user.phid])));

    if (found.data.length < users.length) log.warn(`Some reviewers are not Phabricator users and were skipped: ${users.join(', ')}`);
  }

  if (projects.length > 0) {
    const found = await conduit(target, 'project.search', { constraints: { slugs: projects } }, PhidListSchema, signal);
    phids.push(...found.data.map((project) => project.phid));

    if (found.data.length < projects.length) log.warn(`Some reviewer projects were not found and were skipped: ${projects.join(', ')}`);
  }

  return phids;
}

/** The branch Diffusion names as `repo`'s default. */
export async function phabricatorDefaultBranch(repo: string): Promise<string | undefined> {
  const { target, diffusion } = targetOf(repo);

  return (await findRepository(target, diffusion, AbortSignal.timeout(SYNC_TIMEOUT_MS))).defaultBranch;
}

/**
 * Opens the revision of `opts.source` into `opts.target`, or brings the open one up to the branch's head, and returns
 * its URL. A revision already at that head gets no new diff.
 */
export async function syncPhabricatorRevision(opts: PrCreateOptions): Promise<string> {
  const { target, diffusion } = targetOf(opts.repo);
  const signal = AbortSignal.timeout(opts.spawnTimeoutMs ?? SYNC_TIMEOUT_MS);
  const repository = await findRepository(target, diffusion, signal);
  const scope = { repositoryPHID: repository.phid, source: opts.source, into: opts.target, signal };
  const [open] = await revisionsOfBranch(target, { ...scope, statuses: OPEN_STATUSES });

  const diff = await withBranchTips({ cwd: opts.cwd, source: opts.source, into: opts.target, unpushed: opts.unpushed, repository, signal }, async (repo, tips) => {
    if (open?.head === tips.head) return undefined;

    return uploadDiff(target, { ...scope, repo, change: await readChange(repo, tips, signal) });
  });

  if (open) {
    if (diff) {
      await conduit(target, 'differential.revision.edit', {
        objectIdentifier: open.revision.phid, transactions: [{ type: 'update', value: diff.phid }],
      }, EditSchema, signal);

      await recordCommits(target, diff, signal);
    }

    return revisionUrl(target, open.revision.id);
  }

  if (!diff) throw new Error(`Branch ${opts.source} has nothing to review.`);
  const reviewers = opts.reviewers?.length ? await reviewerPHIDs(target, opts.reviewers, signal) : [];
  const fields: Array<{ type: string; value: string | string[] }> = [{ type: 'update', value: diff.phid }, { type: 'title', value: opts.title }, { type: 'summary', value: opts.description ?? '' }];

  if (reviewers.length > 0) fields.push({ type: 'reviewers.add', value: reviewers });
  const create = (transactions: typeof fields) => conduit(target, 'differential.revision.edit', { transactions }, EditSchema, signal);

  let created: z.infer<typeof EditSchema>;

  // A test plan is required where the field is on, as it is by default, and refused where an administrator turned it off.
  try {
    created = await create([...fields, { type: 'testPlan', value: TEST_PLAN }]);
  } catch (error) {
    if (!(error instanceof Error && /invalid type "testPlan"/.test(error.message))) throw error;
    created = await create(fields);
  }

  await recordCommits(target, diff, signal);

  return revisionUrl(target, created.object.id);
}
