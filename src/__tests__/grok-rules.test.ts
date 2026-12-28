import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadStateForScope, saveStateForScope } from '../config.js';
import { checkoutKey } from '../pull.js';
import { openLedger } from '../resources/delivered-copies.js';
import { RulesHandler } from '../resources/rules.js';
import { TeamaiConfigSchema } from '../types.js';
import type { LocalConfig } from '../types.js';

describe('Grok gets namespaced team rules flat, as it reads one level of its rules directory', () => {
  let tmp: string;
  let repoPath: string;
  let projectRoot: string;
  let localConfig: LocalConfig;
  const handler = new RulesHandler();
  const teamConfig = TeamaiConfigSchema.parse({ team: 'test', repo: 'test/repo' });

  const SCOPED = '---\npaths:\n  - "web/**"\n---\n\nNamespaced rule.\n';
  const rules = () => path.join(projectRoot, '.grok/rules');

  beforeEach(async () => {
    tmp = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-grok-flat-'));
    repoPath = path.join(tmp, 'repo');
    projectRoot = path.join(tmp, 'project');
    await fse.outputFile(path.join(repoPath, 'rules', 'fe', 'style.md'), SCOPED);
    await fse.ensureDir(path.join(projectRoot, '.grok'));
    vi.stubEnv('HOME', path.join(tmp, 'home'));
    localConfig = {
      repo: { localPath: repoPath, remote: 'test/repo' },
      username: 'test',
      scope: 'project',
      projectRoot,
      additionalRoles: [],
      enabledAgents: ['grok'],
    } as unknown as LocalConfig;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fse.remove(tmp);
  });

  it('writes the team rule as it is to fe.style.md, and removes the copy an older teamai wrote to fe/style.md', async () => {
    await fse.outputFile(path.join(rules(), 'fe', 'style.md'), SCOPED);

    await handler.pullAllRules(teamConfig, localConfig);

    expect(await fse.readFile(path.join(rules(), 'fe.style.md'), 'utf8')).toBe(SCOPED);
    expect(await fse.pathExists(path.join(rules(), 'fe', 'style.md'))).toBe(false);
  });

  it('pushes an edit of the flat file into rules/fe/style.md', async () => {
    const ledger = openLedger({});
    await handler.pullAllRules(teamConfig, localConfig, undefined, [], ledger);
    await saveStateForScope({
      ...await loadStateForScope(localConfig),
      lastPullByWorkspace: { [await checkoutKey(projectRoot)]: { rev: 'r1', targets: [], delivered: ledger.hashes } },
    }, localConfig);
    const edited = SCOPED.replace('Namespaced rule.', 'Edited rule.');
    await fse.writeFile(path.join(rules(), 'fe.style.md'), edited);

    const items = await handler.scanLocalForPush(teamConfig, localConfig);
    expect(items).toMatchObject([{ name: 'fe/style', status: 'modified', relativePath: 'rules/fe/style.md' }]);
    await handler.pushItem(items[0], teamConfig, localConfig);

    expect(await fse.readFile(path.join(repoPath, 'rules', 'fe', 'style.md'), 'utf8')).toBe(edited);
  });
});
