/**
 * `teamai push --from <checkout>`: propose everything a checkout of the team repo changes, as one pull request. It is
 * the way for what no resource scan sends: the README, the manifests, moved and deleted files.
 *
 *   fetch origin/<default>           → the base the pull request is built on
 *   the checkout must contain it     → older files would undo what the team changed since
 *   its files → temp index → commit  → tracked and new files as they are on disk, ignored ones left out
 *   branch → open or update the PR   → as `push --file` does; the checkout's branch names it, so a later push updates it
 *
 * The commit is built in the team clone's repository with the checkout as its work tree, so neither the checkout's
 * index nor the clone's files change.
 */
import path from 'node:path';
import { log } from '@teamai/shared/log';
import { fetchedBase, openReview, publishTree, refuse, withTemporaryIndex, type Pushed, type PushFileOptions, type TeamClone } from './push-file.js';
import type { GlobalOptions } from './types.js';
import { createGit, generateBranchName, getDefaultBranch, PUSH_BRANCH_PREFIX } from './utils/git.js';

/** Whether a push sends a checkout: the route this module owns, not push's scan. */
export function isCheckoutPush(options: PushFileOptions): boolean {
  return options.from !== undefined || options.message !== undefined;
}

/** The route `push` takes for `--from`. `result.completed` is set once a pull request is open or updated. */
export async function pushCheckout(options: GlobalOptions & PushFileOptions, result?: { completed: boolean }): Promise<void> {
  const { from } = options;

  if (from === undefined) {
    refuse('--message is the title of a --from pull request. Name the checkout with --from.', 2);

    return;
  }

  if (options.file !== undefined || options.path !== undefined || options.skill !== undefined || options.role !== undefined || options.project !== undefined || options.shared || options.all || options.direct || (options.carried ?? []).length > 0) {
    refuse('--from sends the whole checkout, so it can be combined with --branch and --message only.', 2);

    return;
  }

  const [title = '', ...body] = (options.message ?? '').trim().split('\n');

  await openReview(
    options, body.join('\n').trim() || 'Every change of a checkout of the team repo, sent with teamai push --from.',
    (clone) => proposeCheckout({ from: path.resolve(from), title, ...clone }), result,
  );
}

/** Builds and pushes the commit that gives the team repo the files of the checkout at `from`. */
async function proposeCheckout({ from, title, teamRoot, branch: requested, dryRun, username, localProvider, local }: { from: string; title: string } & TeamClone): Promise<Pushed> {
  const git = createGit(teamRoot);

  if ((await git.revparse(['--show-prefix'])).trim() !== '') {
    refuse('--from is not available in self mode: the team repo is your project repo there, so propose the change as any other.', 2);

    return { kind: 'stopped' };
  }

  // Inside an async function, so that createGit's throw for a missing directory lands in the same place as git's refusal.
  const checkout = await (async () => createGit(from).revparse(['--show-toplevel']))().then((root) => root.trim(), () => undefined);

  if (!checkout) {
    refuse(`${from} is not a checkout of the team repo. Give the directory of a clone or worktree with --from.`, 2);

    return { kind: 'stopped' };
  }

  const defaultBranch = await getDefaultBranch(teamRoot);
  const base = await fetchedBase(git, defaultBranch);

  if (base === undefined) return { kind: 'stopped' };

  const source = createGit(checkout);
  const shared = await source.raw(['merge-base', base, 'HEAD']).then((commit) => commit.trim(), () => undefined);

  if (shared !== base) {
    refuse(`${checkout} does not contain the latest ${defaultBranch} (${base.slice(0, 7)}), so its older files would undo what the team changed since. Bring it up to date first, then push again.`);

    return { kind: 'stopped' };
  }

  const listed = async (...args: string[]): Promise<string[]> => (await source.raw(args)).split('\0').filter(Boolean);
  const added = await listed('ls-files', '-z', '--others', '--exclude-standard');
  const nested = added.find((file) => file.endsWith('/'));

  if (nested !== undefined) {
    refuse(`${nested} in ${checkout} is a repository of its own. Move it out or ignore it, then push again.`);

    return { kind: 'stopped' };
  }

  const changed = [...await listed('diff', '-z', '--name-only', '--no-renames', base), ...added];

  if (changed.length === 0) {
    log.info(`No changes to push: ${checkout} holds the files of ${defaultBranch}.`);

    return { kind: 'stopped' };
  }

  if (dryRun) {
    log.info(`Would propose ${changed.length} file(s) of ${checkout}:`);

    for (const file of changed) log.info(`  ${file}`);
    log.info('Dry run — no changes made');

    return { kind: 'stopped' };
  }

  const files = [...await listed('ls-files', '-z', '--cached'), ...added];

  const tree = await withTemporaryIndex(checkout, async (indexed) => {
    // --remove passes over a tracked file that is gone from disk.
    await indexed(['update-index', '--add', '--remove', '-z', '--stdin'], files.join('\0'));

    return indexed(['write-tree']);
  }, { GIT_DIR: (await git.revparse(['--absolute-git-dir'])).trim(), GIT_WORK_TREE: checkout });

  const own = (await source.raw(['branch', '--show-current'])).trim();
  const stable = own !== '' && own !== defaultBranch ? `${PUSH_BRANCH_PREFIX}${username}/${own}` : undefined;
  const branch = requested ?? stable;

  return publishTree({
    git, top: teamRoot, base, tree, title: title || `[teamai] Push ${changed.length} file(s) from ${username}`, subject: `${changed.length} file(s)`,
    branch: branch ?? generateBranchName(username), isNamed: branch !== undefined, defaultBranch, localProvider, local,
  });
}
