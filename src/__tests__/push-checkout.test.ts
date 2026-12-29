/**
 * `teamai push --from <checkout>`, in process: the commit it builds is read from the team clone, where a host that
 * reviews an unpushed branch (Phabricator) takes it from, and the request itself is replaced.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushCheckout } from '../push-checkout.js';
import { LocalConfigSchema, TeamaiConfigSchema } from '../types.js';

const { autoDetectInit, request, findOpen } = vi.hoisted(() => ({ autoDetectInit: vi.fn(), request: vi.fn(), findOpen: vi.fn() }));
vi.mock('../config.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../config.js')>(), autoDetectInit }));
vi.mock('../providers/registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providers/registry.js')>(),
  providerForRemote: () => ({ kind: 'provider', repo: 'source/team', hostname: 'example.test', pullRequests: { findOpen } }),
}));
vi.mock('../push.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../push.js')>(), createPrWithFallback: request }));

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const commitAll = (cwd: string, message: string): string => git(cwd, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.test', 'commit', '-qam', message);
const refs = (cwd: string): string => git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');

let root: string;
let origin: string;
let clone: string;
let checkout: string;
let exitCode: typeof process.exitCode;

async function write(directory: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), text);
  }
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'push-checkout-unit-')));
  exitCode = process.exitCode;
  process.exitCode = undefined;
  for (const name of ['PHABRICATOR_URL', 'PHABRICATOR_TOKEN', 'TEAMAI_PHABRICATOR_HOST']) vi.stubEnv(name, '');
  vi.stubGlobal('fetch', () => Promise.reject(new Error('tests do not reach the network')));
  request.mockReset().mockResolvedValue('https://example.test/D1');
  findOpen.mockReset().mockResolvedValue(undefined);

  origin = path.join(root, 'team.git');
  clone = path.join(root, 'clone');
  checkout = path.join(root, 'checkout');
  const seed = path.join(root, 'seed');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', seed);
  await write(seed, { 'teamai.yaml': 'team: test\n', 'README.md': 'old\n', 'manifest/projects.yaml': 'projects: []\n', 'rules/infra/ansible.md': 'ansible\n', 'rules/infra/gone.md': 'gone\n', '.gitignore': '*.log\n' });
  git(seed, 'add', '-A');
  commitAll(seed, 'team');
  git(seed, 'push', '-q', origin, 'main');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'config', 'user.name', 'Member');
  git(clone, 'config', 'user.email', 'member@example.test');
  git(root, 'clone', '-q', origin, checkout);
  git(checkout, 'switch', '-qc', 'overhaul');

  const remote = 'https://example.test/source/team.git';
  autoDetectInit.mockResolvedValue({
    localConfig: { ...LocalConfigSchema.parse({ repo: { localPath: clone, remote, kind: 'git' }, username: 'member', scope: 'project' }), dataHome: path.join(root, 'data') },
    teamConfig: TeamaiConfigSchema.parse({ team: 'test', repo: remote, provider: 'phabricator' }),
  });
});

afterEach(async () => {
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

async function edit(): Promise<void> {
  await write(checkout, { 'README.md': 'new\n', 'manifest/projects.yaml': 'projects: [ansible]\n', 'rules/ansible/ansible.md': 'ansible\n', 'scripts/check.sh': '#!/bin/sh\n', 'debug.log': 'private\n' });
  await fs.chmod(path.join(checkout, 'scripts/check.sh'), 0o755);
  await fs.rm(path.join(checkout, 'rules/infra/ansible.md'));
  git(checkout, 'rm', '-q', 'rules/infra/gone.md');
}

describe('push --from', () => {
  it('proposes the files as they are on disk, and touches neither the checkout nor the files of the clone', async () => {
    await edit();
    const before = git(checkout, 'status', '--porcelain');
    const result = { completed: false };

    await pushCheckout({ from: path.join(checkout, 'rules'), message: 'Give ansible its own project\n\nMoves the rule.' }, result);

    const branch = 'teamai/push/member/overhaul';
    expect(git(clone, 'diff', '--no-renames', '--name-status', 'origin/main', branch).split('\n')).toEqual([
      'M\tREADME.md', 'M\tmanifest/projects.yaml', 'A\trules/ansible/ansible.md', 'D\trules/infra/ansible.md', 'D\trules/infra/gone.md', 'A\tscripts/check.sh',
    ]);
    expect(git(clone, 'ls-tree', branch, 'scripts/check.sh')).toMatch(/^100755 /);
    expect(git(clone, 'rev-parse', `${branch}^`)).toBe(git(origin, 'rev-parse', 'main'));
    expect(request.mock.calls[0]?.slice(2, 5)).toEqual([branch, 'Give ansible its own project', 'Moves the rule.']);
    expect(git(checkout, 'status', '--porcelain')).toBe(before);
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect({ ...result, origin: refs(origin), exitCode: process.exitCode }).toEqual({ completed: true, origin: 'main', exitCode: undefined });
  });

  it('updates the open request when the same branch is pushed again', async () => {
    await edit();
    findOpen.mockResolvedValue('https://example.test/D1');

    await pushCheckout({ from: checkout });

    expect(findOpen).toHaveBeenCalledWith(expect.objectContaining({ source: 'teamai/push/member/overhaul' }));
    expect(request.mock.calls[0]?.[3]).toBe('[teamai] Push 6 file(s) from member');
    expect(request.mock.calls[0]?.[5]).toEqual({ reuseExisting: true });
  });

  it('refuses a checkout without the latest default branch, whose older files would undo a teammate', async () => {
    await edit();
    await write(path.join(root, 'seed'), { 'README.md': 'a teammate was here\n' });
    commitAll(path.join(root, 'seed'), 'teammate');
    git(path.join(root, 'seed'), 'push', '-q', origin, 'main');

    await pushCheckout({ from: checkout });

    expect(request).not.toHaveBeenCalled();
    expect({ refs: refs(clone), exitCode: process.exitCode }).toEqual({ refs: 'main', exitCode: 1 });
  });

  it.each([
    ['a dry run', { dryRun: true }, undefined],
    ['a flag that names a destination', { role: 'infra' }, 2],
  ])('sends nothing on %s', async (_, options, code) => {
    await edit();

    await pushCheckout({ from: checkout, ...options });

    expect(request).not.toHaveBeenCalled();
    expect({ refs: refs(clone), exitCode: process.exitCode }).toEqual({ refs: 'main', exitCode: code });
  });

  it('refuses a directory that is no checkout, and a repository inside one', async () => {
    await pushCheckout({ from: root });
    expect(process.exitCode).toBe(2);

    git(checkout, 'init', '-q', 'inner');
    await write(checkout, { 'inner/file.md': 'x\n' });
    git(path.join(checkout, 'inner'), 'add', '-A');
    commitAll(path.join(checkout, 'inner'), 'inner');
    await pushCheckout({ from: checkout });

    expect(request).not.toHaveBeenCalled();
    expect({ refs: refs(clone), exitCode: process.exitCode }).toEqual({ refs: 'main', exitCode: 1 });
  });
});
