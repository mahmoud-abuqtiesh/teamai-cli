/**
 * `teamai push --file --path --branch` rebuilding the branch of an open request, in process: a host that refuses
 * rewrites (Phabricator, whose request lookup needs Conduit) cannot run in the real-CLI suite,
 * e2e/push-file-path-1402.test.ts, which drives GitHub through a fake gh.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushFile } from '../push-file.js';
import { LocalConfigSchema, TeamaiConfigSchema } from '../types.js';

const { autoDetectInit } = vi.hoisted(() => ({ autoDetectInit: vi.fn() }));
vi.mock('../config.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../config.js')>(), autoDetectInit }));
// The open request of the branch, which the host would answer, and the request update after the push.
vi.mock('../providers/registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providers/registry.js')>(),
  providerForRemote: () => ({ kind: 'provider', repo: 'source/team', hostname: 'example.test', pullRequests: { findOpen: async () => 'https://example.test/D1' } }),
}));
vi.mock('../push.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../push.js')>(), createPrWithFallback: async () => 'https://example.test/D1' }));

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const commitAll = (cwd: string, message: string): string => git(cwd, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '-qam', message);

let root: string;
let exitCode: typeof process.exitCode;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'push-file-unit-')));
  exitCode = process.exitCode;
  process.exitCode = undefined;
  for (const name of ['PHABRICATOR_URL', 'PHABRICATOR_TOKEN', 'TEAMAI_PHABRICATOR_HOST']) vi.stubEnv(name, '');
  vi.stubGlobal('fetch', () => Promise.reject(new Error('tests do not reach the network')));
});

afterEach(async () => {
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

describe('pushFile --branch of an open request on an origin that refuses rewrites', () => {
  it.each([
    // createPrWithFallback, which deletes the local branch once the request is updated, is replaced above.
    ['phabricator', 'rebuilds it on a branch of the clone and pushes nothing', { local: 'v2', completed: true, exitCode: undefined }],
    ['github', 'is refused: the rebuild in place of the tip is a force-push', { local: '', completed: false, exitCode: 1 }],
  ])('provider %s %s', async (provider, _, expected) => {
    const origin = path.join(root, 'team.git');
    const seed = path.join(root, 'seed');
    const clone = path.join(root, 'clone');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(origin, 'config', 'receive.denyNonFastForwards', 'true');
    git(origin, 'config', 'receive.denyDeletes', 'true');
    git(root, 'init', '-q', '-b', 'main', seed);
    await fs.mkdir(path.join(seed, 'scorers'));
    await fs.writeFile(path.join(seed, 'teamai.yaml'), 'team: test\n');
    git(seed, 'add', '-A');
    commitAll(seed, 'team');
    git(seed, 'push', '-q', origin, 'main');
    git(root, 'clone', '-q', origin, clone);
    git(clone, 'config', 'user.name', 'Member');
    git(clone, 'config', 'user.email', 'member@example.test');
    // The request's branch reaches origin after the clone was made, so the clone has none of its objects.
    git(seed, 'checkout', '-qb', 'tasks/review');
    await fs.writeFile(path.join(seed, 'scorers', 'review.md'), 'v1\n');
    git(seed, 'add', '-A');
    commitAll(seed, 'review v1');
    git(seed, 'push', '-q', origin, 'tasks/review');
    const main = git(origin, 'rev-parse', 'main');
    const tip = git(origin, 'rev-parse', 'tasks/review');
    expect(() => git(clone, 'cat-file', '-e', `${tip}^{commit}`)).toThrow();
    const remote = 'https://example.test/source/team.git';
    autoDetectInit.mockResolvedValue({
      localConfig: { ...LocalConfigSchema.parse({ repo: { localPath: clone, remote, kind: 'git' }, username: 'member', scope: 'project' }), dataHome: path.join(root, 'data') },
      teamConfig: TeamaiConfigSchema.parse({ team: 'test', repo: remote, provider }),
    });
    const file = path.join(root, 'review.md');
    await fs.writeFile(file, 'v2\n');
    const result = { completed: false };

    await pushFile({ file, path: 'scorers/review.md', branch: 'tasks/review' }, result);

    const built = git(clone, 'for-each-ref', '--format=%(objectname)', 'refs/heads/tasks/review');
    expect({
      origin: git(origin, 'rev-parse', 'tasks/review'),
      parents: built && git(clone, 'log', '-1', '--format=%P', built),
      local: built && git(clone, 'show', `${built}:scorers/review.md`),
      completed: result.completed,
      exitCode: process.exitCode,
    }).toEqual({ origin: tip, parents: built && main, ...expected });
  });
});
