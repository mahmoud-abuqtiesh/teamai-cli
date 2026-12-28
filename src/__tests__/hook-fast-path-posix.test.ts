import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { LAUNCHED_BY_ENV, LOGIN_DEFERRED_ENV, runLoginDeferredHook, startLoginBackgroundPass } from '../hook-fast-path.js';
import { channelsOf } from '../tool-registry.js';
import { TOOL_IDS } from '../tools.js';
import { mayBeRunning } from '@teamai/shared/process-group';
import { takeHandedOffHookStdin } from '../utils/hook-stdin.js';

const READ = ['hook-dispatch', 'post-tool-use', '--tool', 'claude'];
const PROMPT = ['hook-dispatch', 'prompt-submit', '--tool', 'claude'];
/** The same hook of a tool that defers the login shell of those two events only. */
const ofVariant = (argv: string[]) => argv.map((arg) => (arg === 'claude' ? 'claude-internal' : arg));

// A hook command that deferred its login shell starts teamai through ~/.teamai/bin; the login shell then runs where
// nothing waits for it. A fake `bash`, and a fake CLI for the background pass, record how they were started: argv, stdin,
// the marker and PATH.
describe('runLoginDeferredHook', () => {
  let scratch: string;
  let fakeBin: string;
  let record: string;
  let base: NodeJS.ProcessEnv;
  let entry: string;
  const LOGIN = ['-lc', 'exec teamai "$@"', 'teamai'];
  const SESSION_START = ['hook-dispatch', 'session-start', '--tool', 'claude'];
  const stdinOf = (text: string) => () => Readable.from([Buffer.from(text)]);
  const never = () => { throw new Error('stdin opened'); };

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-login-deferred-')));
    fakeBin = path.join(scratch, 'fakebin');
    record = path.join(scratch, 'record');
    fs.mkdirSync(fakeBin);
    fs.mkdirSync(record);
    fs.mkdirSync(path.join(scratch, 'home'));
    fs.writeFileSync(path.join(fakeBin, 'bash'), [
      '#!/bin/sh',
      'if [ -n "$FAKE_READ_STDIN" ]; then cat > "$RECORD/stdin"; fi',
      'printf %s "${TEAMAI_HOOK_LOGIN-unset}" > "$RECORD/marker"',
      'printf %s "$PATH" > "$RECORD/path"',
      'printf \'%s\\n\' "$@" > "$RECORD/argv.part" && mv "$RECORD/argv.part" "$RECORD/argv"',
      'exit 7',
      '',
    ].join('\n'), { mode: 0o755 });
    entry = path.join(scratch, 'entry.cjs');
    fs.writeFileSync(entry, [
      "const fs = require('node:fs');",
      'const put = (name, text) => fs.writeFileSync(`${process.env.RECORD}/${name}`, text);',
      "put('stdin', fs.readFileSync(0, 'utf8'));",
      "put('marker', process.env.TEAMAI_HOOK_LOGIN ?? 'unset');",
      "put('path', process.env.PATH);",
      "put('argv.part', process.argv.slice(2).map((arg) => `${arg}\\n`).join(''));",
      'fs.renameSync(`${process.env.RECORD}/argv.part`, `${process.env.RECORD}/argv`);',
      '',
    ].join('\n'));
    vi.stubEnv('HOME', path.join(scratch, 'home'));
    base = { HOME: path.join(scratch, 'home'), RECORD: record, PATH: `${fakeBin}:/usr/bin:/bin` };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const marked = (env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...base, [LOGIN_DEFERRED_ENV]: 'deferred', ...env });

  /** What the fake bash or CLI recorded, once it has, or null when neither ran. */
  async function started(wait: boolean): Promise<{ argv: string[]; marker: string; path: string; stdin: string | null } | null> {
    const deadline = wait ? 10_000 : 0;

    for (let waited = 0; waited < deadline && !fs.existsSync(path.join(record, 'argv')); waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));

    if (!fs.existsSync(path.join(record, 'argv'))) return null;
    const read = (name: string) => fs.readFileSync(path.join(record, name), 'utf8');

    return { argv: read('argv').split('\n').slice(0, -1), marker: read('marker'), path: read('path'), stdin: fs.existsSync(path.join(record, 'stdin')) ? read('stdin') : null };
  }

  it('leaves a command without the marker to the fast path, and one that is not a hook', async () => {
    expect(await runLoginDeferredHook(SESSION_START, { env: base, platform: 'darwin', stdin: never, entry })).toBeNull();
    expect(await runLoginDeferredHook(['pull'], { env: marked(), platform: 'darwin', stdin: never, entry })).toBeNull();
    expect(await started(false)).toBeNull();
  });

  it('skips the hook of a session teamai launched for itself, and starts no shell', async () => {
    expect(await runLoginDeferredHook(READ, { env: marked({ [LAUNCHED_BY_ENV]: 'answer' }), platform: 'darwin', stdin: never, entry })).toBe(0);
    expect(await started(false)).toBeNull();
  });

  it.each([
    { name: 'an argv the fast path never takes', argv: ofVariant([...READ, '--matcher', 'TodoWrite']), platform: 'darwin' as const },
    { name: 'any hook on Windows', argv: READ, platform: 'win32' as const },
  ])('hands $name to a login shell in the foreground, without the marker, and returns its status', async ({ argv, platform }) => {
    expect(await runLoginDeferredHook(argv, { env: marked(), platform, stdin: never, entry })).toBe(7);
    expect(await started(false)).toEqual({ argv: [...LOGIN, ...argv], marker: 'unset', path: base.PATH, stdin: null });
  });

  // The fast path cannot load the tool table, so its list of these tools is a copy of `hooks.loginDeferredEvents`.
  it.each(TOOL_IDS)('leaves what %s waits for to the full dispatch, with no login shell, exactly when TOOLS says every event defers it', async (tool) => {
    const argv = ['hook-dispatch', 'post-tool-use', '--tool', tool, '--matcher', 'TodoWrite'];

    expect(await runLoginDeferredHook(argv, { env: marked(), platform: 'darwin', stdin: never, entry })).toBe(channelsOf(tool).hooks.loginDeferredEvents === 'all' ? 'full' : 7);
  });

  it.each(['claude', 'acme-claude'])('leaves a session start of %s to the full dispatch, and starts no shell', async (tool) => {
    expect(await runLoginDeferredHook(['hook-dispatch', 'session-start', '--tool', tool], { env: marked(), platform: 'darwin', stdin: never, entry })).toBe('full');
    expect(await started(false)).toBeNull();
  });

  it('returns 127 when no bash is on PATH', async () => {
    expect(await runLoginDeferredHook(ofVariant([...READ, '--matcher', 'TodoWrite']), { env: marked({ PATH: path.join(scratch, 'empty') }), platform: 'darwin', stdin: never, entry })).toBe(127);
  });

  it('starts the background pass with the payload, marked to read the login environment, and returns at once', async () => {
    const payload = JSON.stringify({ session_id: 's-1', tool_name: 'Read' });

    expect(await runLoginDeferredHook(READ, { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(payload), entry })).toBe(0);
    expect(await started(true)).toEqual({ argv: [...READ, '--bg-only'], marker: 'background', path: base.PATH, stdin: payload });
    expect(fs.readFileSync(path.join(scratch, 'home', '.teamai', 'debug.log'), 'utf8')).toContain('[hook-dispatch] post-tool-use/claude fast path');
  });

  it('hands a payload over the pipe limit to the background pass as a file, with an empty stdin', async () => {
    const payload = JSON.stringify({ session_id: 's-1', tool_name: 'Read', tool_response: { content: 'x'.repeat(300 * 1024) } });

    expect(await runLoginDeferredHook(READ, { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(payload), entry })).toBe(0);
    const call = await started(true);
    const file = call?.argv.at(-1) ?? '';

    expect(call).toEqual({ argv: [...READ, '--bg-only', '--stdin-file', file], marker: 'background', path: base.PATH, stdin: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe(payload);
    fs.rmSync(file);
  });

  it('removes the payload file when the background pass cannot be started', async () => {
    const tmp = path.join(scratch, 'tmp');
    fs.mkdirSync(tmp);
    vi.stubEnv('TMPDIR', tmp);

    await startLoginBackgroundPass({ event: 'stop', tool: 'claude', matcher: '*' }, 'x'.repeat(300 * 1024), { entry, env: base, cwd: path.join(scratch, 'gone') });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('hands a TodoWrite call to a login shell in the foreground with the same stdin, and returns its status', async () => {
    const payload = JSON.stringify({ session_id: 's-1', tool_name: 'TodoWrite' });

    expect(await runLoginDeferredHook(ofVariant(READ), { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(payload), entry })).toBe(7);
    expect(await started(false)).toEqual({ argv: [...LOGIN, ...ofVariant(READ)], marker: 'unset', path: base.PATH, stdin: payload });
  });

  it('hands a TodoWrite call of Claude Code to the full dispatch with the same stdin, and starts no shell', async () => {
    const payload = JSON.stringify({ session_id: 's-1', tool_name: 'TodoWrite' });

    expect(await runLoginDeferredHook(READ, { env: marked(), platform: 'darwin', stdin: stdinOf(payload), entry })).toBe('full');
    expect(takeHandedOffHookStdin()).toBe(payload);
    expect(await started(false)).toBeNull();
  });

  describe('the background pass', () => {
    const BACKGROUND = [...READ, '--bg-only'];
    const enter = async (env: NodeJS.ProcessEnv, argv = BACKGROUND) => {
      expect(await runLoginDeferredHook(argv, { env, platform: 'darwin', stdin: never, entry })).toBe('full');

      return env;
    };
    const background = () => ({ ...base, [LOGIN_DEFERRED_ENV]: 'background', SSH_AUTH_SOCK: '/agent', TOOL_ONLY: '1' });
    const places = () => fs.readdirSync(path.join(scratch, 'home', '.teamai', 'login-shells')).sort();
    const profile = (...lines: string[]) => fs.writeFileSync(path.join(fakeBin, 'bash'), ['#!/bin/sh', 'echo x >> "$RECORD/shells"', ...lines, 'exec /bin/sh -c "$2" "$3" "$4"', ''].join('\n'), { mode: 0o755 });
    const shells = () => (fs.existsSync(path.join(record, 'shells')) ? fs.readFileSync(path.join(record, 'shells'), 'utf8').trim().split('\n').length : 0);

    afterEach(() => vi.useRealTimers());

    it('takes the environment a login shell leaves, whatever its profile prints or keeps running', async () => {
      profile('echo hello', 'export FROM_LOGIN="caf\u00e9"', 'unset TOOL_ONLY', 'sleep 5 &');
      const env = await enter(background());

      expect(env).toMatchObject({ FROM_LOGIN: 'caf\u00e9', SSH_AUTH_SOCK: '/agent', PATH: base.PATH });
      expect(Object.keys(env)).not.toContain('TOOL_ONLY');
      expect(Object.keys(env)).not.toContain(LOGIN_DEFERRED_ENV);
      expect(places()).toEqual([]);
    });

    // A forwarded ssh agent whose connection died never answers the `ssh-add` of a profile.
    it('leaves no more than four login shells to a dead agent, ends each, and goes on without it', async () => {
      profile('echo $$ >> "$RECORD/pids"', 'sleep 300');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const passes = Array.from({ length: 12 }, () => enter(background()));
      await vi.waitFor(() => expect(fs.readFileSync(path.join(record, 'pids'), 'utf8').trim().split('\n')).toHaveLength(4), { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(10_000);

      for (const env of await Promise.all(passes)) {
        expect(env).toMatchObject({ [LOGIN_DEFERRED_ENV]: 'deferred', TOOL_ONLY: '1' });
        expect(Object.keys(env)).not.toContain('SSH_AUTH_SOCK');
      }

      await enter(background());
      expect(shells()).toBe(4);
      expect(places()).toEqual(['0', '1', '2', '3']);
      vi.useRealTimers();

      for (const pid of fs.readFileSync(path.join(record, 'pids'), 'utf8').trim().split('\n')) await vi.waitFor(() => expect(mayBeRunning(Number(pid))).toBe(false));
    });

    it('tries a login shell again a minute after one hung', async () => {
      profile();
      const dir = path.join(scratch, 'home', '.teamai', 'login-shells');
      fs.mkdirSync(dir, { recursive: true });

      for (const place of ['0', '1', '2', '3']) fs.writeFileSync(path.join(dir, place), '');
      expect((await enter(background()))[LOGIN_DEFERRED_ENV]).toBe('deferred');
      fs.utimesSync(path.join(dir, '2'), new Date(), new Date(Date.now() - 61_000));

      expect(Object.keys(await enter(background()))).not.toContain(LOGIN_DEFERRED_ENV);
      expect(places()).toEqual(['0', '1', '3']);
    });

    it('waits for a place when the pass may pull', async () => {
      profile();
      const dir = path.join(scratch, 'home', '.teamai', 'login-shells');
      fs.mkdirSync(dir, { recursive: true });

      for (const place of ['0', '1', '2', '3']) fs.writeFileSync(path.join(dir, place), '');
      const pass = enter(background(), [...SESSION_START, '--bg-only']);
      setTimeout(() => fs.rmSync(path.join(dir, '1')), 300);

      expect(Object.keys(await pass)).not.toContain(LOGIN_DEFERRED_ENV);
    });

    it('takes the place of a shell that hung and was ended when the pass may pull, and leaves it to no tool call', async () => {
      profile();
      const dir = path.join(scratch, 'home', '.teamai', 'login-shells');
      fs.mkdirSync(dir, { recursive: true });

      for (const place of ['0', '1', '2', '3']) {
        fs.writeFileSync(path.join(dir, place), '');
        fs.utimesSync(path.join(dir, place), new Date(), new Date(Date.now() - 12_000));
      }

      expect((await enter(background()))[LOGIN_DEFERRED_ENV]).toBe('deferred');
      expect(Object.keys(await enter(background(), [...SESSION_START, '--bg-only']))).not.toContain(LOGIN_DEFERRED_ENV);
    });

    it('goes on in the environment of the tool when there is no bash', async () => {
      expect(await enter({ ...background(), PATH: path.join(scratch, 'empty') })).toMatchObject({ [LOGIN_DEFERRED_ENV]: 'deferred', TOOL_ONLY: '1' });
    });
  });

  // The foreground of this form has no login environment, so it cannot see an endpoint variable the profile or the team
  // env sets. Of a tool that waits for that environment, a prompt takes the fast path only on what a pass inside it
  // recorded for this session and cwd; Claude Code's waits for it only on a record that the machine is enrolled.
  describe('a prompt', () => {
    const PAYLOAD = JSON.stringify({ session_id: 's-1', cwd: '/work/a', prompt: 'hello' });
    const writeRecord = (cwd: string, enrolled: boolean) => {
      fs.mkdirSync(path.join(scratch, 'home', '.teamai', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(scratch, 'home', '.teamai', 'sessions', 's-1.http-enrolment.json'), JSON.stringify({ cwd, enrolled }));
    };

    it('takes the fast path when the login environment saw no enrolment for this session and cwd', async () => {
      writeRecord('/work/a', false);

      expect(await runLoginDeferredHook(PROMPT, { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(PAYLOAD), entry })).toBe(0);
      expect(await started(true)).toEqual({ argv: [...PROMPT, '--bg-only'], marker: 'background', path: base.PATH, stdin: PAYLOAD });
    });

    const BACKGROUND = { returns: 0, bash: [...PROMPT, '--bg-only'], handedOff: undefined };
    const LOGIN_SHELL = { returns: 7, bash: [...LOGIN, ...PROMPT], handedOff: undefined };
    const FULL_DISPATCH = { returns: 'full', bash: undefined, handedOff: PAYLOAD };

    describe.each([
      { name: 'with no record', setUp: () => {}, claude: BACKGROUND },
      { name: 'whose record says enrolled', setUp: () => writeRecord('/work/a', true), claude: LOGIN_SHELL },
      {
        name: 'whose record says enrolled, on a machine with a stored HTTP source',
        setUp: () => {
          writeRecord('/work/a', true);
          fs.mkdirSync(path.join(scratch, 'home', '.teamai', 'local-agent'), { recursive: true });
          fs.writeFileSync(path.join(scratch, 'home', '.teamai', 'local-agent', 'config.json'), '{}');
        },
        claude: FULL_DISPATCH,
      },
      { name: 'from another cwd than the record\'s, as after EnterWorktree', setUp: () => writeRecord('/work/b', false), claude: BACKGROUND },
      {
        name: 'with a hint waiting for it',
        claude: FULL_DISPATCH,
        setUp: () => {
          writeRecord('/work/a', false);
          fs.mkdirSync(path.join(scratch, 'home', '.teamai', 'package-hints'), { recursive: true });
          fs.writeFileSync(path.join(scratch, 'home', '.teamai', 'package-hints', 's-1.pending.json'), '{}');
        },
      },
    ])('$name', ({ setUp, claude }) => {
      beforeEach(() => setUp());

      it('goes to a login shell in the foreground with the same stdin', async () => {
        expect(await runLoginDeferredHook(ofVariant(PROMPT), { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(PAYLOAD), entry })).toBe(7);
        expect(await started(false)).toEqual({ argv: [...LOGIN, ...ofVariant(PROMPT)], marker: 'unset', path: base.PATH, stdin: PAYLOAD });
      });

      it('of Claude Code goes where nothing waits for the login shell unless it must', async () => {
        expect(await runLoginDeferredHook(PROMPT, { env: marked({ FAKE_READ_STDIN: '1' }), platform: 'darwin', stdin: stdinOf(PAYLOAD), entry })).toBe(claude.returns);
        expect((await started(claude.bash !== undefined))?.argv).toEqual(claude.bash);
        expect(takeHandedOffHookStdin()).toBe(claude.handedOff);
      });
    });
  });
});
