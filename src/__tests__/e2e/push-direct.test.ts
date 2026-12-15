/**
 * `teamai push --direct`: a member teamai.yaml lists in `directPushers` commits
 * straight to the default branch, opening no review. Run through the built CLI
 * against a local bare team repo; what landed is read from the remote.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const cli = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));
let fixtureRoot: string;
let template: string;
let sandbox: string;
let project: string;
let origin: string;
let clone: string;
let env: NodeJS.ProcessEnv;

function git(args: string[], cwd = sandbox): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function run(args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf8', timeout: 60_000 });
  if (result.error) throw result.error;
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function teamYaml(directPushers: string[]): string {
  return YAML.stringify({ team: 'push-direct', repo: origin, provider: 'git', usageReport: false, directPushers });
}

/** Replace the team's teamai.yaml on the remote's default branch, as a teammate would. */
function commitTeamYaml(directPushers: string[]): void {
  const teammate = fs.mkdtempSync(path.join(sandbox, 'teammate-'));
  git(['clone', '-q', origin, teammate]);
  writeFile(path.join(teammate, 'teamai.yaml'), teamYaml(directPushers));
  git(['commit', '-qam', 'teammate: directPushers'], teammate);
  git(['push', '-q', 'origin', 'main'], teammate);
}

const reviewBranches = () => git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/teamai/'], origin);
const originMain = () => git(['rev-parse', 'main'], origin);
const newRule = () => writeFile(path.join(project, '.claude', 'rules', 'direct-rule.md'), '# Direct rule\n');

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-push-direct-'));
  sandbox = path.join(fixtureRoot, 'sandbox');
  template = path.join(fixtureRoot, 'template');
  const home = path.join(sandbox, 'home');
  const seed = path.join(sandbox, 'seed');
  project = path.join(sandbox, 'project');
  origin = path.join(sandbox, 'origin.git');
  clone = path.join(project, '.teamai', 'team-repo');
  fs.mkdirSync(path.join(home, '.teamai'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  env = {
    ...process.env,
    HOME: home, USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
    HERMES_HOME: path.join(home, '.hermes'), XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'member', GIT_AUTHOR_EMAIL: 'member@example.invalid',
    GIT_COMMITTER_NAME: 'member', GIT_COMMITTER_EMAIL: 'member@example.invalid',
    GIT_TERMINAL_PROMPT: '0', FORCE_COLOR: '0', TEAMAI_NONINTERACTIVE: '1',
  };
  // Listed in another case than the username, which the match ignores.
  writeFile(path.join(seed, 'teamai.yaml'), teamYaml(['Member']));
  // A project namespace, so a new root rule is placed under rules/svc-a/ and
  // the push must leave a placement record for the next scan.
  writeFile(path.join(seed, 'manifest', 'projects.yaml'), YAML.stringify({
    version: 1, projects: [{ id: 'svc-a', resources: { skills: ['svc-a'], knowledge: ['svc-a'] } }],
  }));
  writeFile(path.join(seed, 'rules', 'svc-a', 'seed.md'), '# seed\n');
  git(['init', '-q', '-b', 'main'], seed);
  git(['add', '.'], seed);
  git(['commit', '-qm', 'fixture'], seed);
  git(['clone', '-q', '--bare', seed, origin]);
  git(['clone', '-q', origin, clone]);
  writeFile(path.join(project, '.teamai', 'config.yaml'), YAML.stringify({
    repo: { localPath: clone, remote: origin, kind: 'git' },
    username: 'member', scope: 'project', projectRoot: project,
    updatePolicy: 'skip', additionalRoles: [], projects: ['svc-a'], enabledAgents: ['claude'],
  }));
  const pulled = run(['pull']);
  expect(pulled.code, pulled.output).toBe(0);
  git(['reset', '--hard', 'HEAD'], clone);
  fs.renameSync(sandbox, template);
});

beforeEach(() => {
  fs.cpSync(template, sandbox, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
});

afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

afterAll(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

describe('push --direct', () => {
  it('lands a listed member\'s change on the default branch with no review, and records the placement', () => {
    newRule();
    const before = originMain();
    const pushed = run(['push', '--all', '--direct']);
    expect(pushed.code, pushed.output).toBe(0);
    expect(pushed.output).toContain('directly, without review');
    expect(git(['show', 'main:rules/svc-a/direct-rule.md'], origin)).toContain('Direct rule');
    expect(git(['rev-parse', 'main^'], origin)).toBe(before);
    expect(reviewBranches()).toBe('');
    expect(git(['rev-parse', 'HEAD'], clone)).toBe(originMain());

    const again = run(['push', '--all']);
    expect(again.code, again.output).toBe(0);
    expect(again.output).toContain('No new or modified resources');
    expect(reviewBranches()).toBe('');
  }, 120000);

  it('leaves the reviewed push unchanged without the flag', () => {
    newRule();
    const before = originMain();
    // Provider git opens no request for a filesystem remote, so the run exits 1
    // after pushing the review branch, as it always has.
    const pushed = run(['push', '--all']);
    expect(pushed.output).toContain('has been pushed');
    expect(originMain()).toBe(before);
    expect(reviewBranches()).toMatch(/^teamai\/push\//);
  }, 120000);

  it('refuses a member the default branch does not list', () => {
    commitTeamYaml(['someone-else']);
    newRule();
    const before = originMain();
    const pushed = run(['push', '--all', '--direct']);
    expect(pushed.code, pushed.output).toBe(1);
    expect(pushed.output).toContain('member is not in directPushers');
    expect(originMain()).toBe(before);
    expect(reviewBranches()).toBe('');
  }, 120000);

  it('does not let an unpushed teamai.yaml edit list its own author', () => {
    commitTeamYaml([]);
    run(['pull']);
    writeFile(path.join(clone, 'teamai.yaml'), teamYaml(['member']));
    const before = originMain();
    const pushed = run(['push', '--all', '--direct']);
    expect(pushed.code, pushed.output).toBe(1);
    expect(pushed.output).toContain('not in directPushers');
    expect(originMain()).toBe(before);
  }, 120000);

  it('refuses --direct with --branch', () => {
    newRule();
    const pushed = run(['push', '--all', '--direct', '--branch', 'teamai/push/member/x']);
    expect(pushed.code, pushed.output).toBe(2);
    expect(pushed.output).toContain('cannot be combined with --branch');
  }, 120000);

  it('rolls the local commit back when the remote refuses the push, so a retry pushes it again', () => {
    const hook = path.join(origin, 'hooks', 'pre-receive');
    writeFile(hook, '#!/bin/sh\necho "direct pushes are closed" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    newRule();
    const before = originMain();
    const refused = run(['push', '--all', '--direct']);
    expect(refused.code, refused.output).not.toBe(0);
    expect(originMain()).toBe(before);
    expect(git(['rev-parse', 'HEAD'], clone)).toBe(before);

    fs.rmSync(hook);
    const retried = run(['push', '--all', '--direct']);
    expect(retried.code, retried.output).toBe(0);
    expect(git(['show', 'main:rules/svc-a/direct-rule.md'], origin)).toContain('Direct rule');
  }, 120000);

  it('refuses a resource whose review is still open', () => {
    newRule();
    run(['push', '--all']);
    const branch = reviewBranches();
    expect(branch).toMatch(/^teamai\/push\//);
    fs.appendFileSync(path.join(project, '.claude', 'rules', 'direct-rule.md'), '\nMore.\n');
    const before = originMain();
    const pushed = run(['push', '--all', '--direct']);
    expect(pushed.code, pushed.output).toBe(1);
    expect(pushed.output).toContain(`under open review in ${branch}`);
    expect(originMain()).toBe(before);
  }, 120000);

  it('pushes a teamai.yaml-only edit directly', () => {
    writeFile(path.join(clone, 'teamai.yaml'), teamYaml(['Member', 'lead']));
    const pushed = run(['push', '--all', '--direct']);
    expect(pushed.code, pushed.output).toBe(0);
    expect(YAML.parse(git(['show', 'main:teamai.yaml'], origin)).directPushers).toEqual(['Member', 'lead']);
    expect(reviewBranches()).toBe('');
  }, 120000);
});
