import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureGitUser } from '../utils/git.js';

// Real git: what matters is which identity git resolves once teamai has written the clone's config.
// (git.test.ts mocks simple-git globally, so these live in their own file.)

let home: string;
let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

/** The identity git resolves in the clone, and what its own .git/config holds. */
function identity() {
  const local = (key: string) => { try { return git('config', '--local', '--get', key); } catch { return undefined; } };

  return { name: git('config', 'user.name'), email: git('config', 'user.email'), localName: local('user.name'), localEmail: local('user.email') };
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-gituser-')));
  repo = path.join(home, '.teamai', 'team-repo');
  fs.mkdirSync(repo, { recursive: true });
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, '.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  fs.writeFileSync(path.join(home, '.gitconfig'), '');
  git('init', '-q');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

/** A provisioned box: the member's identity reaches the clone only through an includeIf for teamai's directory. */
function provisionIdentity() {
  const included = path.join(home, '.gitconfig.teamai');
  fs.writeFileSync(included, '[user]\n\tname = Alice Example\n\temail = alice@example.test\n');
  fs.writeFileSync(path.join(home, '.gitconfig'), `[includeIf "gitdir:${home}/.teamai/"]\n\tpath = ${included}\n`);
}

describe('configureGitUser', () => {
  it('writes the login and the domain email when git resolves no identity', async () => {
    await configureGitUser(repo, 'alice', undefined, undefined, 'tencent.com');

    expect(identity()).toEqual({ name: 'alice', email: 'alice@tencent.com', localName: 'alice', localEmail: 'alice@tencent.com' });
  });

  it('leaves an identity the member configured outside the clone, and removes its own earlier login', async () => {
    provisionIdentity();
    git('config', 'user.name', 'alice');

    await configureGitUser(repo, 'alice', undefined, undefined, 'tencent.com');

    expect(identity()).toEqual({ name: 'Alice Example', email: 'alice@example.test', localName: undefined, localEmail: undefined });
  });

  it('keeps a clone value it did not write, and fills only the key git cannot resolve', async () => {
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Alice Example\n');
    git('config', 'user.name', 'Someone Else');

    await configureGitUser(repo, 'alice', undefined, undefined, 'tencent.com');

    expect(identity()).toEqual({ name: 'Someone Else', email: 'alice@tencent.com', localName: 'Someone Else', localEmail: 'alice@tencent.com' });
  });
});
