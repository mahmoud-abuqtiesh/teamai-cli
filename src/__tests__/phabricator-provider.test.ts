import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parsePhabricatorExistingRemote, parsePhabricatorRepoInput, parseRepoRef } from '../providers/phabricator/repo-url.js';
import { configuredPhabricatorHosts, defaultPhabricatorBaseUrl, phabricatorBaseUrlFor, phabricatorWebHostFor } from '../providers/phabricator/config.js';
import { conduit, conduitTarget } from '../providers/phabricator/conduit.js';
import { PhabricatorProvider } from '../providers/phabricator/index.js';
import { cloneIdentity } from '../providers/phabricator/revisions.js';
import { cloneTargetOf, getProviderFromUrl, providerForRemote } from '../providers/registry.js';
import type { PrCreateOptions, PullRequestRef } from '../providers/types.js';

const BASE = 'https://phab.example.test';
const TOKEN = 'test-token';
const REPO = 'phab.example.test/source/skills';
const BRANCH = 'teamai/work';
/** The origin of a checkout in these tests, as Diffusion lists it; {@link serveSsh} serves it from a local bare repository. */
const ORIGIN_URL = 'ssh://git@phab.example.test/source/skills.git';
/** The same repository name on another instance. */
const OTHER_URL = 'ssh://git@phab-b.example.test/source/skills.git';
const OPENED = 1_767_225_600;
const CLOSED = 1_767_312_000;

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv('PHABRICATOR_URL', '');
  vi.stubEnv('PHABRICATOR_TOKEN', '');
  vi.stubEnv('TEAMAI_PHABRICATOR_HOST', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fresh home holding `content` as arc's `~/.arcrc` (`%APPDATA%\.arcrc` on Windows). */
function useArcrc(content: object | string): void {
  const home = tempDir('teamai-phab-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', home);
  fs.writeFileSync(path.join(home, '.arcrc'), typeof content === 'string' ? content : JSON.stringify(content));
}

// ─── Repo URLs ──────────────────────────────────────────

describe('Phabricator repo URLs', () => {
  const skills = { kind: 'shortName', value: 'skills' };

  it.each([
    // ssh: is not a special URL scheme, so URL keeps the host's case there.
    ['ssh://git@PHAB.example.test:2222/source/skills.git', 'phab.example.test/source', 'skills', skills],
    ['git@Phab.Example.Test:source/skills.git', 'phab.example.test/source', 'skills', skills],
    ['https://phab.example.test/source/skills', 'phab.example.test/source', 'skills', skills],
    ['https://phab.example.test/diffusion/SKL/skills.git', 'phab.example.test/diffusion/SKL', 'skills', { kind: 'callsign', value: 'SKL' }],
    ['ssh://git@phab.example.test/diffusion/12/skills.git', 'phab.example.test/diffusion/12', 'skills', { kind: 'id', value: 12 }],
    ['https://phab.example.test/diffusion/SKL', 'phab.example.test/diffusion', 'SKL', { kind: 'callsign', value: 'SKL' }],
    // arc accepts an instance served over plain HTTP, and so does a self-mode origin that init recorded.
    ['http://phab.example.test/source/skills.git', 'phab.example.test/source', 'skills', skills],
  ])('names the instance and the repository of %s, and keeps the clone URL', (input, owner, repo, diffusion) => {
    const info = parsePhabricatorRepoInput(input);

    expect({ owner: info.owner, repo: info.repo, httpsUrl: info.httpsUrl }).toEqual({ owner, repo, httpsUrl: input });
    expect(parseRepoRef(`${owner}/${repo}`)).toEqual({ host: 'phab.example.test', diffusion });
  });

  it.each([
    'https://phab.example.test/group/skills.git',
    'https://phab.example.test/source/group/skills.git',
    'https://phab.example.test/diffusion/skl/skills.git',
    'https://phab.example.test/diffusion/0/skills.git',
    'https://phab.example.test/diffusion/SKL/group/skills.git',
    'http://member:secret@phab.example.test/source/skills.git',
    'https://member:secret@phab.example.test/source/skills.git',
  ])('refuses %s', (input) => {
    expect(() => parsePhabricatorRepoInput(input)).toThrow();
  });

  it('reads an existing plain HTTP origin and drops its credentials', () => {
    expect(parsePhabricatorExistingRemote('http://member:secret@phab.example.test/source/skills.git')).toMatchObject({
      owner: 'phab.example.test/source', repo: 'skills', httpsUrl: 'http://phab.example.test/source/skills.git',
    });
  });
});

// ─── Configuration ──────────────────────────────────────

describe('Phabricator configuration', () => {
  it.each([`${BASE}/api/`, `${BASE}/api`, `${BASE}/`, BASE])('finds the token arc keys as %s', (key) => {
    useArcrc({ hosts: { [key]: { token: 'arc-token' } } });

    expect(conduitTarget(phabricatorBaseUrlFor('PHAB.example.test'))).toEqual({ baseUrl: BASE, token: 'arc-token' });
  });

  it('prefers the https entry of a host, and takes the only host or arc\'s default for an operation without a repo', () => {
    useArcrc({ hosts: { 'http://phab.example.test/api/': {}, 'https://phab.example.test/api/': {}, 'https://two.example.test/api/': {} }, config: { default: 'https://two.example.test/' } });
    expect(phabricatorBaseUrlFor('phab.example.test')).toBe(BASE);
    expect(phabricatorBaseUrlFor('unlisted.example.test')).toBe('https://unlisted.example.test');
    expect(defaultPhabricatorBaseUrl()).toBe('https://two.example.test');

    useArcrc({ hosts: { 'https://phab.example.test/api/': {}, 'https://two.example.test/api/': {} } });
    expect(defaultPhabricatorBaseUrl()).toBeUndefined();

    useArcrc({ hosts: { 'https://phab.example.test/api/': {} } });
    expect(defaultPhabricatorBaseUrl()).toBe(BASE);
  });

  it('sends PHABRICATOR_TOKEN to the PHABRICATOR_URL instance alone, and refuses a PHABRICATOR_URL that is not http(s)', () => {
    useArcrc({ hosts: { 'https://phab.example.test/api/': { token: 'arc-token' }, 'https://web.example.test/api/': { token: 'web-token' } } });
    vi.stubEnv('PHABRICATOR_URL', 'https://web.example.test/api/');
    vi.stubEnv('PHABRICATOR_TOKEN', 'env-token');

    expect(conduitTarget(phabricatorBaseUrlFor('web.example.test:443'))).toEqual({ baseUrl: 'https://web.example.test', token: 'env-token' });
    expect(conduitTarget(phabricatorBaseUrlFor('phab.example.test'))).toEqual({ baseUrl: BASE, token: 'arc-token' });
    expect(() => conduitTarget(phabricatorBaseUrlFor('other.example.test'))).toThrow(/PHABRICATOR_URL=https:\/\/other\.example\.test/);

    useArcrc({});
    vi.stubEnv('PHABRICATOR_URL', '');
    expect(new PhabricatorProvider().isAuthenticated()).toBe(false);

    vi.stubEnv('PHABRICATOR_URL', 'ftp://web.example.test');
    expect(() => phabricatorBaseUrlFor('phab.example.test')).toThrow(/PHABRICATOR_URL/);
  });

  it.each([
    ['PHABRICATOR_URL', 'https://web.example.test', {}],
    ['the only ~/.arcrc host', '', { hosts: { 'https://web.example.test/api/': { token: 'arc-token' } } }],
  ])('reaches the instance of a TEAMAI_PHABRICATOR_HOST SSH host through %s, whose web host has its revisions', (_case, url, arcrc) => {
    useArcrc(arcrc);
    vi.stubEnv('PHABRICATOR_URL', url);
    vi.stubEnv('TEAMAI_PHABRICATOR_HOST', 'vcs.example.test');

    expect(phabricatorBaseUrlFor('vcs.example.test')).toBe('https://web.example.test');
    expect(phabricatorWebHostFor('vcs.example.test')).toBe('web.example.test');
  });

  it.each(['{not json', '[]', '{"hosts":"phab.example.test"}'])('ignores a malformed ~/.arcrc: %s', (content) => {
    useArcrc(content);

    expect(configuredPhabricatorHosts()).toEqual([]);
    expect(new PhabricatorProvider().isAuthenticated()).toBe(false);
    expect(() => conduitTarget(BASE)).toThrow(/arc install-certificate https:\/\/phab\.example\.test.*PHABRICATOR_TOKEN/);
  });
});

// ─── Registry ───────────────────────────────────────────

describe('Phabricator provider detection', () => {
  it('owns a Diffusion path on a host ~/.arcrc or TEAMAI_PHABRICATOR_HOST names, compared without its port, and no other', () => {
    useArcrc({ hosts: { 'https://phab.example.test/api/': { token: 'arc-token' } } });

    for (const remote of ['ssh://git@phab.example.test:2222/source/skills.git', 'git@phab.example.test:source/skills.git', 'https://phab.example.test:8443/source/skills']) {
      expect(providerForRemote(remote)).toMatchObject({ kind: 'provider', repo: REPO, hostname: 'phab.example.test' });
    }

    const provider = getProviderFromUrl('ssh://git@phab.example.test:2222/source/skills.git');
    expect(provider.name).toBe('phabricator');
    expect(cloneTargetOf(provider, provider.parseRepoInput('ssh://git@phab.example.test:2222/source/skills.git'))).toBe('ssh://git@phab.example.test:2222/source/skills.git');

    expect(getProviderFromUrl('ssh://git@vcs.example.test/source/skills.git').name).toBe('git');
    expect(providerForRemote('ssh://git@vcs.example.test/source/skills.git')).toEqual({ kind: 'transport' });
    expect(getProviderFromUrl('https://phab.example.test/group/skills.git').name).toBe('git');

    vi.stubEnv('TEAMAI_PHABRICATOR_HOST', 'other.example.test, VCS.example.test:2222');
    expect(providerForRemote('ssh://git@vcs.example.test:2222/source/skills.git')).toMatchObject({ kind: 'provider', repo: 'vcs.example.test/source/skills' });

    // The revisions of an SSH host are on the web host of the instance it reaches.
    vi.stubEnv('PHABRICATOR_URL', 'https://web.example.test');
    expect(providerForRemote('ssh://git@vcs.example.test:2222/source/skills.git')).toMatchObject({ kind: 'provider', hostname: 'web.example.test' });

    // Detection runs on every remote: a bad PHABRICATOR_URL is reported by the operation that needs it.
    vi.stubEnv('PHABRICATOR_URL', 'not a url');
    expect(getProviderFromUrl('git@phab.example.test:source/skills.git').name).toBe('phabricator');
  });
});

// ─── Conduit ────────────────────────────────────────────

describe('Conduit', () => {
  const target = { baseUrl: BASE, token: TOKEN };

  function answer(body: string, status = 200): void {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status })));
  }

  it('fails on a refusal, an HTTP error or an answer it cannot read, and never repeats a body that is not an envelope', async () => {
    answer(JSON.stringify({ result: null, error_code: 'ERR-CONDUIT-CORE', error_info: 'You must specify a test plan.' }));
    await expect(conduit(target, 'differential.revision.edit', {}, z.unknown()))
      .rejects.toThrow('Phabricator refused differential.revision.edit: You must specify a test plan.');

    answer('secret-body', 502);
    await expect(conduit(target, 'user.whoami', {}, z.unknown())).rejects.toThrow(/^(?!.*secret-body).*HTTP 502/);

    answer('<html>secret-body</html>');
    await expect(conduit(target, 'user.whoami', {}, z.unknown())).rejects.toThrow(/^(?!.*secret-body).*cannot read/);

    answer(JSON.stringify({ result: { userName: 7 }, error_code: null, error_info: null }));
    await expect(conduit(target, 'user.whoami', {}, z.object({ userName: z.string() }))).rejects.toThrow(/cannot read/);
  });
});

// ─── Revisions ──────────────────────────────────────────

function revision(id: number, status = 'needs-review', closed = false) {
  return {
    id,
    phid: `PHID-DREV-${id}`,
    fields: { title: `Revision ${id}`, uri: `${BASE}/D${id}`, status: { value: status, closed }, dateCreated: OPENED, dateModified: CLOSED },
  };
}

/** A diff of revision `revisionId` with its refs as `[type, name]`, whose commits attachment ends at `head`. */
function diff(id: number, revisionId: number, refs: Array<[string, string]>, head?: string) {
  return {
    id,
    phid: `PHID-DIFF-${id}`,
    fields: { revisionPHID: `PHID-DREV-${revisionId}`, refs: refs.map(([type, name]) => ({ type, name })) },
    attachments: { commits: { commits: head ? [{ identifier: head, parents: ['0'.repeat(40)] }] : [] } },
  };
}

interface Params {
  [key: string]: unknown;
  after?: string;
  constraints?: { [key: string]: Array<string | number> | undefined };
  ids?: number[];
  name?: string;
  data?: string;
  data_base64?: string;
  diff?: string;
  diff_id?: number;
  objectIdentifier?: string;
  transactions?: Array<{ type: string; value: unknown }>;
  sourcePHIDs?: string[];
  types?: string[];
  changes?: unknown[];
}

type Route = (params: Params) => unknown;

/** A clone URI as `diffusion.repository.search` attaches it: readable and always shown unless `fields` says otherwise. */
function uri(effective: string, fields: Record<string, unknown> = {}) {
  return { fields: { uri: { effective }, io: { effective: 'read' }, display: { effective: 'always' }, ...fields } };
}

/**
 * A small Conduit server on `fetch`: routes on `/api/<method>`, reads `params` from the form as Conduit does, and
 * refuses a call without the token. Diff `12` is what `creatediff` makes, a revision created by `revision.edit` is D50,
 * and the token is user `me`'s.
 */
function phorge({ revisions = [], diffs = [], changes = [], uris = [uri(ORIGIN_URL)], routes = {} }: {
  revisions?: Array<ReturnType<typeof revision>>;
  diffs?: Array<ReturnType<typeof diff>>;
  changes?: object[];
  uris?: object[];
  routes?: Record<string, Route>;
}) {
  const calls: Array<{ method: string; params: Params }> = [];
  const uploads: Array<[string | undefined, Buffer]> = [];
  const allows = (list: Array<string | number> | undefined, value: string | number) => !list || list.includes(value);

  const served: Record<string, Route> = {
    'diffusion.repository.search': ({ constraints }) => ({
      data: constraints?.shortNames?.[0] === 'skills' ? [{ phid: 'PHID-REPO-1', attachments: { uris: { uris } } }] : [],
    }),
    'differential.revision.search': ({ constraints }) => ({
      data: revisions.filter((found) => allows(constraints?.ids, found.id) && allows(constraints?.statuses, found.fields.status.value)),
      cursor: { after: null },
    }),
    'differential.diff.search': ({ constraints }) => ({
      data: diffs.filter((found) => constraints?.revisionPHIDs?.includes(found.fields.revisionPHID)),
      cursor: { after: null },
    }),
    'differential.createrawdiff': () => ({ id: 11 }),
    'differential.querydiffs': ({ ids }) => ({ [String(ids?.[0])]: { changes } }),
    'file.upload': ({ name, data_base64: data }) => {
      uploads.push([name, Buffer.from(data ?? '', 'base64')]);
      return `PHID-FILE-${uploads.length}`;
    },
    'differential.creatediff': () => ({ diffid: 12, phid: 'PHID-DIFF-12' }),
    'differential.setdiffproperty': () => null,
    'user.whoami': () => ({ phid: 'PHID-USER-me', userName: 'me' }),
    'user.search': ({ constraints }) => ({ data: (constraints?.usernames ?? []).map((name) => ({ phid: `PHID-USER-${name}` })) }),
    'project.search': ({ constraints }) => ({ data: (constraints?.slugs ?? []).map((slug) => ({ phid: `PHID-PROJ-${slug}` })) }),
    'differential.revision.edit': ({ objectIdentifier }) => {
      if (objectIdentifier) return { object: { id: Number(objectIdentifier.replace('PHID-DREV-', '')), phid: objectIdentifier } };
      revisions.push(revision(50));
      return { object: { id: 50, phid: 'PHID-DREV-50' } };
    },
    ...routes,
  };

  vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
    const method = new URL(String(input)).pathname.replace(/^\/api\//, '');
    const form = new URLSearchParams(String(init?.body));
    const { __conduit__: auth, ...params } = JSON.parse(form.get('params') ?? '{}') as Params & { __conduit__?: { token?: string } };
    calls.push({ method, params });
    const route = served[method];
    const wellFormed = auth?.token === TOKEN && form.get('output') === 'json' && form.get('__conduit__') === '1';
    let refusal = !route ? `no method ${method}` : wellFormed ? undefined : 'bad request';
    let result: unknown = null;

    // A route refuses a call by throwing, as Conduit answers a refusal: HTTP 200 with an error code.
    try {
      if (route && !refusal) result = route(params);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }

    return Promise.resolve(Response.json(refusal
      ? { result: null, error_code: 'ERR-CONDUIT-CORE', error_info: refusal }
      : { result, error_code: null, error_info: null }));
  }));

  return {
    calls,
    uploads,
    /** The methods called, with `setdiffproperty` named by the property it sets. */
    steps: () => calls.map((call) => (call.method === 'differential.setdiffproperty' ? call.params.name : call.method)),
    params: (step: string) => calls.find((call) => call.method === step || call.params.name === step)?.params,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFiles(repo: string, files: Record<string, string | Buffer>, message: string): string {
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), content);
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * Serve `ssh://` URLs from the bare repositories under `root/<host><path>`: a stand-in for ssh in GIT_SSH_COMMAND that
 * runs the git command it is asked for on that directory. The `ssh -G` the origin check runs is still the real one.
 */
function serveSsh(root: string): void {
  const script = path.join(root, 'fake-ssh.sh');
  fs.writeFileSync(script, [
    'host=; for arg; do last=$arg; done',
    'while [ $# -gt 1 ]; do case $1 in -o|-p|-l|-i|-F|-J) shift 2 ;; -*) shift ;; *) host=${host:-${1#*@}}; shift ;; esac; done',
    'cmd=${last%% *}; dir=$(eval "printf %s ${last#* }")',
    'exec git "${cmd#git-}" "$FAKE_SSH_ROOT/$host$dir"',
  ].join('\n'));
  vi.stubEnv('GIT_SSH_COMMAND', `sh '${script}'`);
  vi.stubEnv('GIT_SSH_VARIANT', 'ssh');
  vi.stubEnv('FAKE_SSH_ROOT', root);
}

/**
 * A bare origin and a checkout of it: `base` on main, `branch` on top of it in BRANCH, both pushed, and then main
 * moved on from another clone, so the merge base is not main's tip and the checkout lacks that tip. The checkout's
 * origin is `originUrl`, served over the fake ssh.
 */
function branchRepos(base: Record<string, string | Buffer>, branch: Record<string, string | Buffer>, originUrl = ORIGIN_URL) {
  const root = tempDir('teamai-phab-git-');
  const served = new URL(originUrl);
  const origin = path.join(root, served.hostname, served.pathname);
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  serveSsh(root);
  fs.mkdirSync(path.dirname(origin), { recursive: true });
  git(root, 'init', '--bare', '--quiet', '-b', 'main', origin);
  git(root, 'init', '--quiet', '-b', 'main', work);
  git(work, 'remote', 'add', 'origin', originUrl);
  const mergeBase = commitFiles(work, base, 'base');
  git(work, 'push', '--quiet', 'origin', 'main');
  git(work, 'checkout', '--quiet', '-b', BRANCH);
  const head = commitFiles(work, branch, 'branch');
  git(work, 'push', '--quiet', 'origin', BRANCH);
  git(root, 'clone', '--quiet', origin, other);
  commitFiles(other, { 'main-only.txt': 'landed after the branch left\n' }, 'main moves on');
  git(other, 'push', '--quiet', 'origin', 'main');

  return { root, origin, work, mergeBase, head };
}

describe('Phabricator revisions', () => {
  const provider = new PhabricatorProvider();
  const ref: PullRequestRef = { repo: REPO, source: BRANCH, target: 'main', timeoutMs: 5000 };
  const textChange = { type: '1', fileType: '1', oldPath: null, currentPath: 'review.md', metadata: [], hunks: [{ corpus: '+# Review\n' }] };

  function prOptions(cwd: string | undefined): PrCreateOptions {
    // The team's reviewers may name whoever pushes, whom Phabricator refuses as a reviewer of their own revision.
    return { repo: REPO, source: BRANCH, target: 'main', title: 'Share the review skill', description: 'Adds a skill.', reviewers: ['dev-one', 'me', '#platform'], cwd };
  }

  beforeEach(() => {
    vi.stubEnv('PHABRICATOR_URL', BASE);
    vi.stubEnv('PHABRICATOR_TOKEN', TOKEN);
  });

  it('opens a revision from the merge base, and records its commits only after the diff is attached', async () => {
    const { work, mergeBase, head } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' });
    const server = phorge({ changes: [textChange] });

    await expect(provider.createPullRequest(prOptions(work))).resolves.toBe(`${BASE}/D50`);

    expect(server.params('differential.createrawdiff')).toMatchObject({ repositoryPHID: 'PHID-REPO-1', diff: expect.stringContaining('review.md') });
    expect(server.params('differential.createrawdiff')?.diff).not.toContain('main-only.txt');
    // querydiffs answers each hunk's line counts as null, and creatediff sums them into the revision's size.
    expect(server.params('differential.creatediff')).toMatchObject({
      branch: BRANCH, sourceControlBaseRevision: mergeBase, repositoryPHID: 'PHID-REPO-1',
      changes: [{ ...textChange, hunks: [{ corpus: '+# Review\n', addLines: 1, delLines: 0 }] }],
    });

    expect(server.params('user.search')?.constraints).toEqual({ usernames: ['dev-one', 'me'] });
    expect(server.params('project.search')?.constraints).toEqual({ slugs: ['platform'] });
    const edit = server.params('differential.revision.edit');
    expect(edit?.objectIdentifier).toBeUndefined();
    expect(edit?.transactions).toEqual(expect.arrayContaining([
      { type: 'update', value: 'PHID-DIFF-12' },
      { type: 'title', value: 'Share the review skill' },
      { type: 'summary', value: 'Adds a skill.' },
      expect.objectContaining({ type: 'testPlan' }),
      { type: 'reviewers.add', value: ['PHID-USER-dev-one', 'PHID-PROJ-platform'] },
    ]));

    // Phorge files a revision under the commits of its diff once attached, and closes it as landed when a pushed
    // branch already holds one: local:commits must follow the edit.
    const steps = server.steps();
    expect(steps.indexOf('arc:onto')).toBeLessThan(steps.indexOf('differential.revision.edit'));
    expect(steps.indexOf('local:commits')).toBeGreaterThan(steps.indexOf('differential.revision.edit'));
    expect(server.params('arc:onto')).toMatchObject({ diff_id: 12 });
    expect(JSON.parse(server.params('arc:onto')?.data ?? '')).toEqual([{ type: 'branch', name: 'main', kind: 'upstream' }]);
    expect(server.params('local:commits')).toMatchObject({ diff_id: 12 });
    const commits = JSON.parse(server.params('local:commits')?.data ?? '{}') as Record<string, { parents: string[] }>;
    expect(Object.keys(commits)).toEqual([head]);
    expect(commits[head]?.parents).toEqual([mergeBase]);
  });

  it('names the default branch Diffusion records, which an empty clone over SSH cannot learn from git', async () => {
    phorge({ routes: { 'diffusion.repository.search': () => ({ data: [{ phid: 'PHID-REPO-1', fields: { defaultBranch: 'master' } }] }) } });

    await expect(provider.defaultBranch(REPO)).resolves.toBe('master');
  });

  it('names a clone URL as Phorge does: scheme family, host, port and path, and no name after a Diffusion identifier', () => {
    for (const url of [ORIGIN_URL, 'ssh://vcs@PHAB.example.test:22/source/skills/', 'git@phab.example.test:source/skills.git', 'git+ssh://git@phab.example.test/source/skills.GIT']) {
      expect(cloneIdentity(url)).toBe('ssh://phab.example.test/source/skills');
    }

    expect(cloneIdentity('https://user:secret@phab.example.test/source/skills.git')).toBe('https://phab.example.test/source/skills');
    expect(cloneIdentity('ssh://git@vcs.example.test:2222/diffusion/2/skills.git')).toBe('ssh://vcs.example.test:2222/diffusion/2');
    expect(cloneIdentity('https://phab.example.test/diffusion/SKL/renamed.git')).toBe('https://phab.example.test/diffusion/SKL');
    for (const url of ['/srv/repos/skills.git', 'file:///srv/repos/skills.git', 'origin']) expect(cloneIdentity(url)).toBeUndefined();
  });

  it('opens a revision for an origin that names the repository by its callsign alone', async () => {
    const { work } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' }, 'ssh://git@phab.example.test/diffusion/SKL');
    phorge({ changes: [textChange], uris: [uri('ssh://git@phab.example.test/diffusion/SKL/skills.git')] });

    await expect(provider.createPullRequest(prOptions(work))).resolves.toBe(`${BASE}/D50`);
  });

  describe('sends nothing when origin is not a clone URI the repository it found serves', () => {
    const uploads = new Set(['differential.createrawdiff', 'file.upload', 'differential.creatediff', 'differential.revision.edit', 'differential.setdiffproperty']);

    async function expectRefused(work: string, uris = [uri(ORIGIN_URL)]): Promise<void> {
      const server = phorge({ changes: [textChange], uris });

      await expect(provider.createPullRequest(prOptions(work))).rejects.toThrow(/^This clone's origin \(ssh:\/\/phab-b\.example\.test\/source\/skills\) is not a clone URI repository skills on https:\/\/phab\.example\.test serves \(ssh:\/\/phab\.example\.test\/source\/skills\), so nothing was sent there/);
      expect(server.calls.filter((call) => uploads.has(call.method))).toEqual([]);
    }

    function otherInstanceClone() {
      return branchRepos({ 'README.md': 'shared\n' }, { 'secret.md': 'only on the other instance\n' }, OTHER_URL).work;
    }

    it('when teamai.yaml names a same-named repository on another instance', async () => {
      await expectRefused(otherInstanceClone());
    });

    it('when insteadOf sends the URL origin spells to another instance', async () => {
      const work = otherInstanceClone();
      git(work, 'remote', 'set-url', 'origin', ORIGIN_URL);
      git(work, 'config', `url.${OTHER_URL}.insteadOf`, ORIGIN_URL);
      await expectRefused(work);
    });

    it('when origin has several urls and git reads the first, from another instance', async () => {
      const work = otherInstanceClone();
      git(work, 'config', '--add', 'remote.origin.url', ORIGIN_URL);
      git(work, 'config', 'remote.origin.pushurl', OTHER_URL);
      await expectRefused(work);
    });

    it('when the repository lists the other instance only as a URI it does not serve', async () => {
      for (const fields of [{ disabled: true }, { io: { effective: 'none' } }, { io: { effective: 'observe' } }]) {
        await expectRefused(otherInstanceClone(), [uri(ORIGIN_URL), uri(OTHER_URL, fields)]);
      }
    });
  });

  it('gives an open revision already at the branch tip no new diff', async () => {
    const { work, head } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' });
    const server = phorge({ revisions: [revision(3)], diffs: [diff(20, 3, [['branch', BRANCH]], head)], changes: [textChange] });

    await expect(provider.updatePullRequest(prOptions(work))).resolves.toBe(`${BASE}/D3`);

    expect(server.steps()).not.toContain('differential.createrawdiff');
    expect(server.steps()).not.toContain('differential.revision.edit');
  });

  it('brings an open revision at another head up to the branch tip, without retitling it', async () => {
    const { work, mergeBase } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' });
    const server = phorge({ revisions: [revision(3)], diffs: [diff(20, 3, [['branch', BRANCH]], mergeBase)], changes: [textChange] });

    await expect(provider.updatePullRequest(prOptions(work))).resolves.toBe(`${BASE}/D3`);

    expect(server.params('differential.revision.edit')).toEqual({ objectIdentifier: 'PHID-DREV-3', transactions: [{ type: 'update', value: 'PHID-DIFF-12' }] });
    expect(server.steps().indexOf('local:commits')).toBeGreaterThan(server.steps().indexOf('differential.revision.edit'));
  });

  it('reads an unpushed branch from the checkout alone: opens its revision, updates it at a new commit, and sends nothing at the same head', async () => {
    const { work, origin, mergeBase, head } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' });
    const unpushed = { ...prOptions(work), unpushed: true };
    const branchDiff = (at: string) => ({ revisions: [revision(50)], diffs: [diff(12, 50, [['branch', BRANCH], ['onto', 'main']], at)], changes: [textChange] });
    const localCommits = (server: ReturnType<typeof phorge>) => Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(server.params('local:commits')?.data ?? '{}')));
    git(origin, 'update-ref', '-d', `refs/heads/${BRANCH}`);

    const opened = phorge({ changes: [textChange] });
    await expect(provider.createPullRequest(unpushed)).resolves.toBe(`${BASE}/D50`);
    expect(opened.params('differential.createrawdiff')?.diff).toContain('review.md');
    expect(opened.params('differential.createrawdiff')?.diff).not.toContain('main-only.txt');
    expect(opened.params('differential.creatediff')).toMatchObject({ branch: BRANCH, sourceControlBaseRevision: mergeBase });
    expect(localCommits(opened)).toEqual([head]);

    const next = commitFiles(work, { 'more.md': 'more\n' }, 'more');
    const updated = phorge(branchDiff(head));
    await expect(provider.updatePullRequest(unpushed)).resolves.toBe(`${BASE}/D50`);
    expect(updated.params('differential.revision.edit')).toEqual({ objectIdentifier: 'PHID-DREV-50', transactions: [{ type: 'update', value: 'PHID-DIFF-12' }] });
    expect(updated.params('differential.creatediff')).toMatchObject({ sourceControlBaseRevision: mergeBase });
    expect(localCommits(updated)).toEqual([next, head]);

    const unchanged = phorge(branchDiff(next));
    await expect(provider.updatePullRequest(unpushed)).resolves.toBe(`${BASE}/D50`);
    expect(unchanged.steps()).not.toContain('differential.createrawdiff');

    await expect(provider.createPullRequest({ ...unpushed, source: 'teamai/absent' })).rejects.toThrow(/has no branch teamai\/absent/);
    await expect(provider.createPullRequest({ ...unpushed, cwd: undefined })).rejects.toThrow(/needs the checkout that holds it/);
    expect(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
  });

  it('opens a revision without a test plan where an administrator turned the field off', async () => {
    const { work } = branchRepos({ 'README.md': 'shared\n' }, { 'review.md': '# Review\n' });

    const server = phorge({
      changes: [textChange],
      routes: {
        'differential.revision.edit': ({ transactions }) => {
          if (transactions?.some(({ type }) => type === 'testPlan')) throw new Error('Transaction with key "3" has invalid type "testPlan".');
          return { object: { id: 50, phid: 'PHID-DREV-50' } };
        },
      },
    });

    await expect(provider.createPullRequest(prOptions(work))).resolves.toBe(`${BASE}/D50`);
    const edits = server.calls.filter((call) => call.method === 'differential.revision.edit');
    expect(edits.map((edit) => edit.params.transactions?.map(({ type }) => type))).toEqual([
      ['update', 'title', 'summary', 'reviewers.add', 'testPlan'],
      ['update', 'title', 'summary', 'reviewers.add'],
    ]);
  });

  it('uploads both halves of a binary change and sends non-UTF-8 text as binary, fetching outside any checkout', async () => {
    const oldImage = Buffer.from([0x89, 0x00, 0x01, 0x02]);
    const newImage = Buffer.from([0x89, 0x00, 0x01, 0x02, 0x03]);
    const filled = Buffer.from([0x00, 0x01]);
    const latin1 = Buffer.from('caf\xe9\n', 'latin1');
    const { root, origin } = branchRepos({ 'image.bin': oldImage, 'empty.bin': '' }, { 'image.bin': newImage, 'empty.bin': filled, 'latin1.txt': latin1 });
    // Conduit's numbers come as strings and its empty metadata as [].
    const binaryChange = { type: '2', fileType: '3', oldPath: 'image.bin', currentPath: 'image.bin', metadata: [], hunks: [] };
    const filledChange = { type: '2', fileType: '3', oldPath: 'empty.bin', currentPath: 'empty.bin', metadata: [], hunks: [] };
    const latin1Change = { type: '1', fileType: '1', oldPath: null, currentPath: 'latin1.txt', metadata: [], hunks: [{ corpus: '+caf?\n' }] };
    // A submodule's change is the commits it points at, with no file in the branch to read.
    const gitlinkCorpus = `-Subproject commit ${'a'.repeat(40)}\n+Subproject commit ${'b'.repeat(40)}\n`;
    const gitlinkChange = { type: '2', fileType: '1', oldPath: 'vendor/lib', currentPath: 'vendor/lib', metadata: [], hunks: [{ corpus: gitlinkCorpus }] };
    const pwned = path.join(root, 'PWNED');
    // A repository on this machine whose branch has nothing to review: reading it would fail the sync.
    const decoy = path.join(root, 'decoy.git');
    git(root, 'clone', '--quiet', '--bare', origin, decoy);
    git(decoy, 'update-ref', `refs/heads/${BRANCH}`, 'refs/heads/main');
    // The clone URIs Phabricator shows, which git here reaches as the local origin.
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${origin}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://phab.example.test/source/skills.git');
    vi.stubEnv('GIT_CONFIG_KEY_1', `url.file://${path.join(root, 'missing.git')}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'ssh://git@phab.example.test/source/skills.git');

    const server = phorge({
      changes: [binaryChange, filledChange, latin1Change, gitlinkChange],
      uris: [
        uri('https://phab.example.test/source/skills.git', { display: { effective: 'default' } }),
        uri('ssh://git@phab.example.test/source/skills.git'),
        // What only a hostile server answers: an option, and a path on this machine.
        uri(`--upload-pack=touch ${pwned}; false`),
        uri(decoy),
      ],
    });

    await expect(provider.createPullRequest(prOptions(undefined))).resolves.toBe(`${BASE}/D50`);

    expect(server.uploads).toEqual([['image.bin', oldImage], ['image.bin', newImage], ['empty.bin', filled], ['latin1.txt', latin1]]);
    expect(server.params('differential.creatediff')?.changes).toEqual([
      { ...binaryChange, fileType: 3, metadata: { 'old:binary-phid': 'PHID-FILE-1', 'old:file:size': 4, 'new:binary-phid': 'PHID-FILE-2', 'new:file:size': 5 } },
      // Phabricator stores no empty file.
      { ...filledChange, fileType: 3, metadata: { 'old:file:size': 0, 'new:binary-phid': 'PHID-FILE-3', 'new:file:size': 2 } },
      { ...latin1Change, fileType: 3, hunks: [], metadata: { 'new:binary-phid': 'PHID-FILE-4', 'new:file:size': 5 } },
      { ...gitlinkChange, hunks: [{ corpus: gitlinkCorpus, addLines: 1, delLines: 1 }] },
    ]);
    expect(fs.existsSync(pwned)).toBe(false);
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('teamai-phabricator-'))).toEqual([]);
  });

  it('matches revisions by their newest diff with a branch, and reports how each ended', async () => {
    const [head9, landed, head8, head5] = ['a', 'b', 'c', 'd'].map((hex) => hex.repeat(40));
    const onto = (branch: string, into: string): Array<[string, string]> => [['branch', branch], ['onto', into]];
    phorge({
      revisions: [
        revision(9, 'published', true),
        revision(8, 'abandoned', true),
        revision(7),
        revision(6),
        revision(5, 'accepted'),
        revision(4, 'published', true),
      ],
      diffs: [
        // Landing makes the commit diff, which names no branch, the revision's newest.
        diff(91, 9, [], landed),
        diff(90, 9, onto(`origin/${BRANCH}`, 'origin/main'), head9),
        diff(80, 8, onto(BRANCH, 'main'), head8),
        diff(70, 7, onto(BRANCH, 'release')),
        diff(60, 6, onto('teamai/other', 'main')),
        diff(50, 5, onto(BRANCH, 'main'), head5),
        diff(40, 4, [], landed),
      ],
      routes: {
        'edge.search': ({ sourcePHIDs, types }) => ({
          data: sourcePHIDs?.[0] === 'PHID-DREV-9' && types?.[0] === 'revision.commit' ? [{ destinationPHID: 'PHID-CMIT-1' }] : [],
        }),
        'diffusion.commit.search': ({ constraints }) => ({ data: constraints?.phids?.[0] === 'PHID-CMIT-1' ? [{ fields: { identifier: landed } }] : [] }),
      },
    });

    await expect(provider.pullRequests.findOpen(ref)).resolves.toBe(`${BASE}/D5`);
    const openedAt = '2026-01-01T00:00:00.000Z';
    const closedAt = '2026-01-02T00:00:00.000Z';
    await expect(provider.pullRequests.history(ref)).resolves.toEqual([
      { openedAt, url: `${BASE}/D9`, title: 'Revision 9', state: 'merged', closedAt, merge: { head: head9, commit: landed } },
      { openedAt, url: `${BASE}/D8`, title: 'Revision 8', state: 'closed', closedAt },
      { openedAt, url: `${BASE}/D5`, title: 'Revision 5', state: 'open' },
    ]);
  });

  it('reads every page of revisions, and fails rather than answer from part of the list', async () => {
    phorge({
      diffs: [diff(50, 5, [['branch', BRANCH]])],
      routes: {
        'differential.revision.search': ({ after }) => (after === 'p2'
          ? { data: [revision(5)], cursor: { after: null } }
          : { data: [revision(6)], cursor: { after: 'p2' } }),
      },
    });
    await expect(provider.pullRequests.findOpen(ref)).resolves.toBe(`${BASE}/D5`);

    phorge({ routes: { 'differential.revision.search': () => ({ data: [revision(5)], cursor: { after: 'more' } }) } });
    await expect(provider.pullRequests.findOpen(ref)).rejects.toThrow(/revisions/);

    phorge({
      revisions: [revision(5)],
      routes: { 'differential.diff.search': () => ({ data: [diff(50, 5, [['branch', BRANCH]])], cursor: { after: 'more' } }) },
    });
    await expect(provider.pullRequests.findOpen(ref)).rejects.toThrow(/diffs/);
  });
});
