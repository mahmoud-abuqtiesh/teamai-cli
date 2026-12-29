/**
 * `teamai push --file <local file> --path <team path>`: propose exactly one file, byte for byte, at exactly one team
 * path, as a pull request (#1402). teamai-session-to-task's propose step runs it with the task file its draft wrote.
 *
 *   parse flags and --path         → refuse before touching any repo
 *   fetch origin/<default>         → the base the pull request is built on
 *   placementAt that base          → no symlink on the way, a benchmark task belongs to a suite; same bytes = no change
 *   blob → temp index → commit     → the base's tree with only the destination changed
 *   push <commit>:<branch>         → a new branch, or the --branch of an open pull request, force-pushed with a lease;
 *                                    any other branch origin has is refused
 *   open or update the PR          → push's pull request code; an open one of that branch is updated in place
 *
 * The commit is built with git's plumbing in a temporary index, so the clone's files, index and HEAD stay as they
 * were: a pending teamai.yaml or another edited resource in the clone never joins the pull request. In single-repo mode
 * the team root is `.teamai/` of the project repo, and the same commands act on that repo without touching the
 * checkout. No scanner, resource handler, namespace relocation or sweeper runs: the bytes land where `--path` says.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BENCHMARK_NAME } from './benchmark/terms.js';
import { autoDetectInit } from './config.js';
import { getProvider, providerForRemote } from './providers/registry.js';
import { createPrWithFallback, logDangerousChangeHint, reviewsUnpushedBranch } from './push.js';
import { isPlaceableType } from './push-namespaces.js';
import { assertNotReadOnly } from './read-only.js';
import { getDataHome, SYNC_LOCK_FILENAME, type GlobalOptions } from './types.js';
import { acquireLock, releaseLock } from './update.js';
import { createGit, generateBranchName, getConfiguredRemoteUrl, getDefaultBranch, isDedicatedRepoRoot } from './utils/git.js';
import { withoutGitRepositoryEnv } from './utils/git-env.js';
import { log, spinner } from '@teamai/shared/log';

export interface PushFileOptions {
  file?: string;
  path?: string;
  skill?: string;
  role?: string;
  project?: string;
  shared?: boolean;
  all?: boolean;
  carried?: string[];
  branch?: string;
  direct?: boolean;
  from?: string;
  message?: string;
}

/** Whether a push names one file or its destination: the route this module owns, not push's scan. */
export function isFilePush(options: PushFileOptions): boolean {
  return options.file !== undefined || options.path !== undefined;
}

/** A team path `--path` names, and for a benchmark task, the directory of its suite. */
interface Destination {
  teamPath: string;
  suiteDir?: string;
}

const NAME = BENCHMARK_NAME.source.slice(1, -1);

/** `benchmarks/<suite>/tasks/<task>.yaml` or `benchmarks/<namespace>/<suite>/tasks/<task>.yaml`; group 1 is the suite directory. */
const TASK_PATH = new RegExp(`^(benchmarks/(?:${NAME}/)?${NAME})/tasks/${NAME}\\.yaml$`);

/** `--path` as a destination, or why it names no place a team file can go. Read without any repo. */
function destinationOf(teamPath: string): Destination | { refusal: string } {
  const segments = teamPath.split('/');

  if (teamPath.includes('\\') || path.posix.isAbsolute(teamPath) || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { refusal: `${teamPath} is not a path inside the team repo. Give a relative path with "/" between its parts, such as benchmarks/frontend/tasks/pod-startup.yaml.` };
  }

  const [root] = segments;

  if (root === undefined || !isPlaceableType(root) || segments.length < 2) {
    return { refusal: `${teamPath} is not under a team resource directory. Give a path under skills/, rules/, scorers/, benchmarks/ or another directory teamai pulls.` };
  }

  if (root !== 'benchmarks') return { teamPath };
  const suiteDir = TASK_PATH.exec(teamPath)?.[1];

  if (suiteDir === undefined) {
    return { refusal: `${teamPath} is not a benchmark task path. A task goes in benchmarks/<suite>/tasks/<task>.yaml or benchmarks/<namespace>/<suite>/tasks/<task>.yaml.` };
  }

  return { teamPath, suiteDir };
}

/** A refusal: printed, with exit code 2 for a usage error and 1 otherwise. */
export function refuse(message: string, code: 1 | 2 = 1): void {
  log.error(message);
  process.exitCode = code;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** What a push of one file reached: the branch it pushed and the title of its request, and the request it updated, when one was open. */
export type Pushed = { kind: 'pushed'; branch: string; title: string; updated?: string } | { kind: 'stopped' };

/** The team clone a change is committed in, and what the command asked of its branch. */
export interface TeamClone {
  teamRoot: string; branch?: string; dryRun: boolean; username: string; localProvider?: string;
  /** The host reviews a branch that stays in the clone. */
  local: boolean;
}

/** The route `push` takes for `--file` and `--path`. `result.completed` is set once a pull request is open or updated. */
export async function pushFile(options: GlobalOptions & PushFileOptions, result?: { completed: boolean }): Promise<void> {
  if (options.file === undefined || options.path === undefined) {
    refuse('--file and --path go together: --file names the local file, --path where it goes in the team repo.', 2);

    return;
  }

  if (options.skill !== undefined || options.role !== undefined || options.project !== undefined || options.shared || options.all || options.direct || (options.carried ?? []).length > 0) {
    refuse('--path names the destination, so it cannot be combined with --skill, --role, --project, --shared, --all, --direct or --carried.', 2);

    return;
  }

  const destination = destinationOf(options.path);

  if ('refusal' in destination) {
    refuse(destination.refusal, 2);

    return;
  }

  const source = path.resolve(options.file);
  const stat = await fs.stat(source).catch(() => undefined);

  if (!stat?.isFile()) {
    refuse(`${options.file} is not a file. Give the local file to push with --file.`, 2);

    return;
  }

  await openReview(
    options, `Adds ${destination.teamPath} exactly as given, with teamai push --file --path.`,
    (clone) => proposeFile({ source, isExecutable: (stat.mode & 0o111) !== 0, destination, ...clone }), result,
  );
}

/** Runs `propose` on the team clone under its lock, then opens the pull request of the branch it pushed, or updates the open one. */
export async function openReview(
  options: GlobalOptions & PushFileOptions, description: string, propose: (clone: TeamClone) => Promise<Pushed>, result?: { completed: boolean },
): Promise<void> {
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });
  assertNotReadOnly(localConfig, 'teamai push');
  const teamRoot = localConfig.repo.localPath;

  if (localConfig.repo.kind !== 'self' && !(await isDedicatedRepoRoot(teamRoot))) {
    refuse('Cannot push: team repo path is not a dedicated git root. Run `teamai init` to re-clone the team repo before pushing.');

    return;
  }

  const lock = path.join(getDataHome(localConfig), SYNC_LOCK_FILENAME);

  if (!(await acquireLock(lock, { dryRun: options.dryRun }))) {
    refuse('Another teamai pull/push is in progress for this project. Re-run once it finishes.');

    return;
  }

  try {
    const provider = getProvider(localConfig.provider ?? teamConfig.provider);

    const pushed = await propose({
      teamRoot, branch: options.branch, dryRun: options.dryRun === true, username: localConfig.username,
      localProvider: localConfig.provider, local: reviewsUnpushedBranch(teamConfig, localConfig),
    });

    if (pushed.kind === 'stopped') return;

    // A host whose request does not follow its branch is told about the push, and creating finds the request to update.
    if (pushed.updated !== undefined && !provider.updatePullRequest) {
      log.success(`Updated pull request ${pushed.updated}`);

      if (result) result.completed = true;

      return;
    }

    const prUrl = await createPrWithFallback(
      teamConfig, localConfig, pushed.branch, pushed.title, description,
      { reuseExisting: pushed.updated !== undefined },
    );

    if (prUrl === null) process.exitCode = 1;
    else if (result) result.completed = true;
  } finally {
    await releaseLock(lock);
  }
}

/**
 * Builds and pushes the commit that changes only the destination against the team repo's default branch on its remote,
 * once `placementAt` accepts the destination in that branch's tree. A `branch` that origin already has is rebuilt only
 * when it has an open pull request, force-pushed with a lease on the tip it had, so that request shows the new file. A new
 * file is executable when the local file is.
 * With `local` the commit becomes a branch of the clone and origin is asked nothing about `branch`.
 */
async function proposeFile({ source, isExecutable, destination, teamRoot, branch: requested, dryRun, username, localProvider, local }: {
  source: string; isExecutable: boolean; destination: Destination;
} & TeamClone): Promise<Pushed> {
  const { teamPath } = destination;
  // In single-repo mode the team root is .teamai/ of the project repo, so a team path sits under that prefix in its
  // tree. Every command runs at the top level, where git reads a path as one from the root of the tree.
  const prefix = (await createGit(teamRoot).revparse(['--show-prefix'])).trim();
  const top = (await createGit(teamRoot).revparse(['--show-toplevel'])).trim();
  const git = createGit(top);
  const defaultBranch = await getDefaultBranch(teamRoot);

  if (requested === defaultBranch) {
    refuse(`--branch ${defaultBranch} is the team repo's default branch, so the file would skip review. Name the pull request's branch, or leave --branch out.`, 2);

    return { kind: 'stopped' };
  }

  const base = await fetchedBase(git, defaultBranch);

  if (base === undefined) return { kind: 'stopped' };

  const placement = await placementAt(git, { base, prefix, destination });

  if (placement.kind === 'refused') {
    refuse(placement.message, placement.code);

    return { kind: 'stopped' };
  }

  const { existing } = placement;
  // A dry run hashes without writing the object.
  const blob = (await git.raw(['hash-object', '--no-filters', ...(dryRun ? [] : ['-w']), '--', source])).trim();
  const branch = requested ?? generateBranchName(username);

  if (existing?.object === blob) {
    // The default branch holds these bytes, but an open request of the target branch may still propose others:
    // the member put the file back and expects the request to follow. Closing it is the host's, not teamai's,
    // so name the request instead of reporting that there is nothing to push.
    const open = await openRequestOf(top, { branch, target: defaultBranch });

    if (open !== undefined) {
      refuse(`The open pull request ${open} still proposes other bytes for ${teamPath}, and ${defaultBranch} already holds these. Close that request, or push the bytes you want there.`);

      return { kind: 'stopped' };
    }

    log.info(`No changes to push: ${teamPath} already holds these bytes on ${defaultBranch}.`);

    return { kind: 'stopped' };
  }

  if (dryRun) {
    log.info(`Would propose ${source} as ${teamPath}.`);
    log.info('Dry run — no changes made');

    return { kind: 'stopped' };
  }

  const title = `[teamai] ${existing ? 'Update' : 'Add'} ${teamPath} from ${username}`;

  const tree = await withTemporaryIndex(top, async (indexed) => {
    await indexed(['read-tree', base]);
    await indexed(['update-index', '--add', '--cacheinfo', `${existing?.mode ?? (isExecutable ? '100755' : '100644')},${blob},${prefix}${teamPath}`]);

    return indexed(['write-tree']);
  });

  return publishTree({ git, top, base, tree, title, subject: teamPath, branch, isNamed: requested !== undefined, defaultBranch, localProvider, local });
}

/** The commit origin's default branch is at once fetched, or undefined when the fetch failed, which is reported. */
export async function fetchedBase(git: ReturnType<typeof createGit>, defaultBranch: string): Promise<string | undefined> {
  const spin = (await spinner(`Fetching ${defaultBranch}...`)).start();

  try {
    await git.fetch(['origin', defaultBranch]);
    spin.succeed(`Up to date with origin/${defaultBranch}`);
  } catch (error) {
    spin.fail(`Could not fetch ${defaultBranch}: ${messageOf(error)}`);
    process.exitCode = 1;

    return undefined;
  }

  return (await git.revparse([`refs/remotes/origin/${defaultBranch}`])).trim();
}

/** Runs a git command on the temporary index, with `input` on its stdin. */
export type IndexedGit = (args: string[], input?: string) => Promise<string>;

/** Runs `build` with git in `cwd` on a temporary index, which starts empty. */
export async function withTemporaryIndex<T>(cwd: string, build: (indexed: IndexedGit) => Promise<T>, repository: NodeJS.ProcessEnv = {}): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-push-file-'));

  try {
    const env = { ...withoutGitRepositoryEnv(), ...repository, GIT_INDEX_FILE: path.join(directory, 'index') };

    return await build((args, input) => new Promise((resolve, reject) => {
      const child = execFile('git', args, { cwd, env }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
      child.stdin?.end(input);
    }));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Commits `tree` on `base` as `branch` and pushes it, or keeps it in the clone with `local`. `isNamed` is false for a generated branch, which no request can have. */
export async function publishTree({ git, top, base, tree, title, subject, branch, isNamed, defaultBranch, localProvider, local }: {
  git: ReturnType<typeof createGit>; top: string; base: string; tree: string; title: string; subject: string; branch: string; isNamed: boolean;
  defaultBranch: string; localProvider?: string; local: boolean;
}): Promise<Pushed> {
  // Rebuilding a branch replaces its commits, so only the branch of an open pull request is rebuilt: that request is
  // what the rebuild updates. When the host cannot say, the branch is left alone too.
  const [tip] = local ? [] : (await git.raw(['ls-remote', 'origin', `refs/heads/${branch}`])).trim().split(/\s+/);
  const updated = tip || (local && isNamed) ? await openRequestOf(top, { branch, target: defaultBranch }) : undefined;

  if (tip && updated === undefined) {
    refuse(`--branch ${branch} already exists on origin and teamai found no open pull request of it, so it is not rebuilt. Name a new branch, or the branch of your open pull request.`, 2);

    return { kind: 'stopped' };
  }

  const commit = (await git.raw(['commit-tree', tree, '-p', base, '-m', title])).trim();
  const pushSpin = (await spinner(`Pushing ${subject}...`)).start();

  try {
    const lease = tip ? [`--force-with-lease=refs/heads/${branch}:${tip}`] : [];

    if (local) await git.raw(['update-ref', `refs/heads/${branch}`, commit]);
    else await git.push([...lease, 'origin', `${commit}:refs/heads/${branch}`]);

    pushSpin.succeed(local ? `Committed on local branch ${branch}` : `Pushed branch ${branch}`);

    return { kind: 'pushed', branch, title, updated };
  } catch (error) {
    pushSpin.fail(`Push failed: ${messageOf(error)}`);
    logDangerousChangeHint(messageOf(error), localProvider);
    process.exitCode = 1;

    return { kind: 'stopped' };
  }
}

/** A tree entry, as `git ls-tree` prints it. */
interface TreeEntry {
  mode: string;
  type: string;
  object: string;
}

/** Whether the destination can take the file in the tree of `base`, and the entry it replaces, when there is one. */
type Placement = { kind: 'placeable'; existing?: TreeEntry } | { kind: 'refused'; message: string; code: 1 | 2 };

/**
 * Checks the destination against the tree of `base`, whose paths sit under `prefix`: refuses a path that goes through a
 * symlink or a file, or names no regular file, and a benchmark task whose suite has no suite.yaml. Every check that needs the team
 * repo's tree lives here; `destinationOf` holds the ones that need no repo.
 */
async function placementAt(git: ReturnType<typeof createGit>, { base, prefix, destination: { teamPath, suiteDir } }: { base: string; prefix: string; destination: Destination }): Promise<Placement> {
  const entryAt = async (at: string): Promise<TreeEntry | undefined> => {
    const [mode, type, object] = (await git.raw(['ls-tree', base, '--', `${prefix}${at}`])).trim().split(/\s+/);

    return mode !== undefined && type !== undefined && object !== undefined ? { mode, type, object } : undefined;
  };

  const segments = teamPath.split('/');

  for (let depth = 1; depth < segments.length; depth += 1) {
    const directory = segments.slice(0, depth).join('/');
    const entry = await entryAt(directory);

    if (entry?.mode === '120000') {
      return { kind: 'refused', message: `${teamPath} goes through the symlink ${directory} in the team repo, so it is not pushed. Give a path whose directories are real directories.`, code: 2 };
    }

    if (entry !== undefined && entry.type !== 'tree') {
      return { kind: 'refused', message: `${teamPath} goes through the file ${directory} in the team repo, so it is not pushed. Give a path whose directories are real directories.`, code: 2 };
    }
  }

  const existing = await entryAt(teamPath);

  if (existing !== undefined && (existing.type !== 'blob' || existing.mode === '120000')) {
    return { kind: 'refused', message: `${teamPath} is not a regular file in the team repo, so it is not pushed. Give the path of a file.`, code: 2 };
  }

  if (suiteDir !== undefined && (await entryAt(`${suiteDir}/suite.yaml`))?.type !== 'blob') {
    return { kind: 'refused', message: `${suiteDir}/suite.yaml does not exist, so ${teamPath} belongs to no suite. Pick a suite the team repo has under benchmarks/.`, code: 1 };
  }

  return existing !== undefined ? { kind: 'placeable', existing } : { kind: 'placeable' };
}

/** How long the host may take to say which pull request of a branch is open. */
const LOOKUP_TIMEOUT_MS = 30_000;

/** The open pull request of `branch` into `target` on the origin of the repo at `top`, or undefined when there is none or the host cannot say. */
async function openRequestOf(top: string, { branch, target }: { branch: string; target: string }): Promise<string | undefined> {
  const origin = providerForRemote(await getConfiguredRemoteUrl(top) ?? '');

  if (origin.kind !== 'provider') return undefined;

  return origin.pullRequests.findOpen({ repo: origin.repo, source: branch, target, timeoutMs: LOOKUP_TIMEOUT_MS }).catch(() => undefined);
}
