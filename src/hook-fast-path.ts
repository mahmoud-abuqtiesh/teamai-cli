/**
 * The hook fast path (#1788): a hook whose handlers all run in the detached
 * background child needs nothing of the CLI bundle in the process the agent
 * waits on. That process reads the payload, starts the same `--bg-only` child
 * the full dispatch would, and exits before `cli.js` loads.
 *
 * It runs in `index.js` (bin.ts), before the compile cache is on and outside
 * the CLI bundle, so it imports nothing but Node and dependency-free helpers
 * (lint rule `teamai/uncached-entry`). The facts it shares with the bundle are
 * copies, which hook-fast-path.test.ts checks against the code they mirror.
 *
 * Anything the fast path cannot answer for falls through to the full dispatch
 * in the same process, which reads no stdin again: the fast path hands over
 * what it read (utils/hook-stdin.ts).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeToFile } from '@teamai/shared/debug-log';
import { handOffHookStdin, readStdin } from './utils/hook-stdin.js';
import { getUserHome } from '@teamai/shared/home';

/** launch-context.ts `LAUNCHED_BY_ENV`. */
// oxlint-disable-next-line teamai/launch-env -- a copy: launch-context.ts loads zod, which this module runs before; hook-fast-path.test.ts keeps it equal
export const LAUNCHED_BY_ENV = 'TEAMAI_LAUNCHED_BY';

/** launch-context.ts `ATTEMPT_ENV`: a step's hooks use its clone's install home. */
// oxlint-disable-next-line teamai/launch-env -- a copy, as LAUNCHED_BY_ENV is
export const ATTEMPT_ENV = 'TEAMAI_WORKFLOW_ATTEMPT';

/**
 * The payload keys only the foreground dispatcher may set (launch-context.ts
 * `SESSION_RUN_PAYLOAD_KEY` and `LAUNCH_PAYLOAD_KEY`). The fast path forwards
 * neither, so the background child reads both from the environment it
 * inherited from the session (#1176).
 */
export const FOREGROUND_PAYLOAD_KEYS = ['teamai_run', 'teamai_launch'] as const;

/** The variables local-agent.ts `loadLocalAgentConfig` takes an HTTP endpoint from when nothing is stored. */
export const HTTP_ENDPOINT_ENVS = ['TEAMAI_HTTP_ENDPOINT', 'TEAMAI_ENDPOINT', 'TEAMAI_API_BASE_URL'] as const;

/**
 * Set to `deferred` by a hook command that starts teamai through `~/.teamai/bin` instead of a login shell
 * (builtin-hooks.ts `ensureTeamaiWrapper`). The background pass, which nothing waits for, is started with
 * `background` and reads the login environment itself (`enterLoginEnvironment`). Unless the tool defers the login
 * shell for every event, one also runs around the full dispatch when the fast path cannot take the hook.
 */
export const LOGIN_DEFERRED_ENV = 'TEAMAI_HOOK_LOGIN';

/** `teamai <args>` as a login bash finds it: the command teamai installed before the login shell was deferred. */
const LOGIN_SHELL_ARGS = ['-lc', 'exec teamai "$@"', 'teamai'] as const;

/** A login shell still running after this hangs: `ssh-add` in a profile never returns on a dead forwarded agent. */
const LOGIN_SHELL_TIMEOUT_MS = 10_000;

/** How many background passes of this machine may wait for a login shell at once. */
const LOGIN_SHELL_PLACES = 4;

/**
 * How long a login shell that hung keeps its place, so that tool calls do not all wait for the same dead agent. A pass
 * that may pull takes the place once the shell has been ended, or the first sessions after the agent is back do not sync.
 */
const HUNG_LOGIN_SHELL_MS = 60_000;

/**
 * A payload over this goes to the background pass as a file. A pipe holds the writer once its buffer is full
 * (16 KB to 64 KB) until the reader reads, which the background pass does after a login shell.
 */
const PIPED_PAYLOAD_MAX_BYTES = 16 * 1024;

/**
 * Tools whose hook the fast path never takes: those whose `hooks.needsBundle`
 * is true in TOOLS (src/tools.ts), which hook-fast-path.test.ts checks this
 * copy against, and git, which runs its handlers inline.
 */
const FULL_DISPATCH_TOOLS = new Set(['copilot', 'agy', 'git']);

/**
 * Tools whose foreground dispatch runs without the login shell their hooks defer: those whose
 * `hooks.loginDeferredEvents` is `all` in TOOLS, which hook-fast-path-posix.test.ts checks this copy against.
 */
// oxlint-disable-next-line teamai/tool-facts -- the fast path loads only node: modules (teamai/uncached-entry), so it cannot read the descriptor; the test above checks this copy
const LOGIN_FREE_FOREGROUND_TOOLS = new Set(['claude', 'codex', 'cursor']);

/** The payload fields a session id may come in; without one, the full dispatch derives one the child must share. */
const SESSION_ID_FIELDS = ['session_id', 'sessionId', 'conversation_id'] as const;

/** The events the fast path may take: a tool call, and a prompt (#1788). */
const FAST_EVENTS = ['post-tool-use', 'prompt-submit'] as const;

/** A hook the fast path may take, as its argv names it. */
export interface FastHook {
  event: typeof FAST_EVENTS[number];
  tool: string;
  matcher: string;
}

/** What argv and the environment alone decide: skip the hook, run the full dispatch, or read the payload to decide. */
export type ArgvVerdict = { kind: 'skip' } | { kind: 'full' } | { kind: 'payload'; hook: FastHook };

/**
 * The verdict for `teamai <argv>` before any stdin is read. Only the exact
 * commands teamai installs, `hook-dispatch post-tool-use --tool <t> [--matcher
 * <m>]` and `hook-dispatch prompt-submit --tool <t>`, may take the fast path;
 * any other flag (`--team-hooks`, `--bg-only`, `--stdin-file`,
 * `--copilot-global`) is the full dispatch's.
 */
export function argvVerdict(argv: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): ArgvVerdict {
  // A Windows child needs the WMI escape, which lives in the bundle.
  if (platform === 'win32') return { kind: 'full' };
  const [command, event, toolFlag, tool, matcherFlag, matcher, ...rest] = argv;

  const fastEvent = FAST_EVENTS.find((candidate) => candidate === event);

  if (command !== 'hook-dispatch' || !fastEvent || toolFlag !== '--tool' || !tool || rest.length > 0) return { kind: 'full' };

  if (matcherFlag !== undefined && (fastEvent !== 'post-tool-use' || matcherFlag !== '--matcher' || !matcher)) return { kind: 'full' };
  const launcher = env[LAUNCHED_BY_ENV];

  // A session teamai launched for itself runs no hooks (hookDispatchCli's first check).
  if (launcher && launcher !== 'workflow') return { kind: 'skip' };

  // `--matcher TodoWrite` is the entry an earlier release installed, until the next pull removes it.
  if (env[ATTEMPT_ENV] || FULL_DISPATCH_TOOLS.has(tool) || matcher === 'TodoWrite') return { kind: 'full' };

  // A Claude-format hook may belong to Cursor, Copilot, or Grok, which the full dispatch tells apart (claude-hook-host.ts).
  // Grok also runs Cursor's entries when that feature is on, so those leave the fast path too.
  if (tool === 'claude' && (env.CURSOR_VERSION?.trim() || env.COPILOT_PROJECT_DIR?.trim() || env.GROK_HOOK_EVENT?.trim())) return { kind: 'full' };

  if (tool === 'cursor' && env.GROK_HOOK_EVENT?.trim()) return { kind: 'full' };

  return { kind: 'payload', hook: { event: fastEvent, tool, matcher: matcher ?? '*' } };
}

/**
 * The payload to hand the background child, and the session it names, or null
 * when the full dispatch must take it: a payload that is not a JSON object;
 * one with no session id, for which the foreground derives an id from its own
 * pid that the child could not reproduce; or a TodoWrite call, which the hint
 * answers in the foreground (hook-handlers.ts `todowrite-hint`). Keys only the
 * foreground may set are dropped.
 */
export function childPayload(raw: string): { payload: string; sessionId: string } | null {
  const fields = jsonObjectFields(raw);
  // The first field that holds an id, as utils/session-id.ts `deriveSessionId` reads them.
  const sessionId = fields && SESSION_ID_FIELDS.map((field) => fields.get(field)).find(isNonEmptyString);

  if (!fields || !sessionId || fields.get('tool_name') === 'TodoWrite') return null;

  if (!FOREGROUND_PAYLOAD_KEYS.some((key) => fields.has(key))) return { payload: raw, sessionId };

  for (const key of FOREGROUND_PAYLOAD_KEYS) fields.delete(key);

  return { payload: JSON.stringify(Object.fromEntries(fields)), sessionId };
}

/** The fields of the JSON object `raw` holds, or null for anything else. Parsed by hand: zod loads with the bundle. */
function jsonObjectFields(raw: string): Map<string, unknown> | null {
  let payload: unknown;

  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }

  return payload instanceof Object && !Array.isArray(payload) ? new Map(Object.entries(payload)) : null;
}

function isNonEmptyString(value: unknown): value is string {
  // oxlint-disable-next-line teamai/no-runtime-typeof -- the payload boundary itself, which this module parses by hand (jsonObjectFields)
  return typeof value === 'string' && value !== '';
}

/**
 * Whether this machine syncs with an HTTP source, so the local agent's handler
 * runs even where no teamai scope applies. A superset of local-agent.ts
 * `loadLocalAgentConfig` returning a config, read without loading it:
 * `local-agent/config.json` unless it says `"disabled": true` (a removed
 * source, which nothing reconnects), a member config with an HTTP repo
 * (a v0.17 enrolment), or an endpoint variable. hook-fast-path.test.ts checks
 * it against the loader.
 */
export function isHttpEnrolled(env: NodeJS.ProcessEnv): boolean {
  const teamaiHome = path.join(getUserHome(), '.teamai');
  const stored = readTextFile(path.join(teamaiHome, 'local-agent', 'config.json'));

  if (stored !== null) return jsonObjectFields(stored)?.get('disabled') !== true;
  const memberConfig = readTextFile(path.join(teamaiHome, 'config.yaml')) ?? '';

  return /\bkind:\s*['"]?http\b/.test(memberConfig) || HTTP_ENDPOINT_ENVS.some((name) => !!env[name]);
}

/**
 * Whether a prompt of `sessionId` has something only its foreground prints:
 * a package hint the detached pull left (pkg-hint.ts), an MR hint the
 * session start's detached pass found (mr-hint.ts), a contribute hint a
 * Stop could not print (contribute-check.ts `pendingHint`), or, on a machine
 * that syncs over HTTP, the local agent's notices. The hint files are named as
 * both modules name them. The contribute hint is looked for on every tool,
 * not only on those whose Stop output is ignored, which is the only place one
 * is written: one small read, and no copy of the tool table.
 */
export function promptAnswersInForeground(sessionId: string, env: NodeJS.ProcessEnv): boolean {
  const teamaiHome = path.join(getUserHome(), '.teamai');
  const file = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');

  return fs.existsSync(path.join(teamaiHome, 'package-hints', `${file}.pending.json`))
    || fs.existsSync(path.join(sessionStateDir(), `${file}.mr-hint.pending.json`))
    || (readTextFile(path.join(sessionStateDir(), `${file}.json`)) ?? '').includes('"pendingHint"')
    || isHttpEnrolled(env);
}

/** `~/.teamai/sessions`, the same directory as getSessionStateDir. Copied: this file imports nothing outside UNCACHED. */
function sessionStateDir(): string {
  return path.join(getUserHome(), '.teamai', 'sessions');
}

/**
 * A regular file's text, or null when it cannot be read or is anything else. A copy of @teamai/shared/regular-file's
 * check, which the fast path cannot load: opened without blocking, so a FIFO a step left here does not hold the hook.
 */
function readTextFile(file: string): string | null {
  let fd: number;

  try {
    // oxlint-disable-next-line teamai/regular-file-reads -- the fast path's own nonblocking open, since it loads only node: modules (teamai/uncached-entry)
    fd = fs.openSync(file, process.platform === 'win32' ? fs.constants.O_RDONLY : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }

  try {
    // oxlint-disable-next-line teamai/regular-file-reads -- reads the descriptor just checked as a regular file, not a path
    return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, 'utf8') : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** What the caller does next: exit (the hook is done or skipped), or load the CLI for the full dispatch. */
export type FastPathOutcome = 'done' | 'full';

/**
 * Take the fast path for `teamai <argv>` when it can, or say the full dispatch
 * must run. `entry` is the CLI script the background child runs; `stdin` is
 * only opened for a hook, so no other command touches it.
 */
export async function runHookFastPath(
  argv: readonly string[],
  options: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; stdin: () => Readable; entry: string },
): Promise<FastPathOutcome> {
  const verdict = argvVerdict(argv, options.env, options.platform);

  if (verdict.kind !== 'payload') return verdict.kind === 'skip' ? 'done' : 'full';
  const raw = await readStdin(options.stdin());
  const { event, tool, matcher } = verdict.hook;
  const child = childPayload(raw);

  if (child === null || (event === 'prompt-submit' && promptAnswersInForeground(child.sessionId, options.env))) {
    handOffHookStdin(raw);

    return 'full';
  }

  await spawnBackgroundChild(process.execPath, [options.entry, 'hook-dispatch', event, '--tool', tool, '--bg-only', ...(matcher === '*' ? [] : ['--matcher', matcher])], child.payload);
  writeToFile('DEBUG', `[hook-dispatch] ${event}/${tool} fast path`);

  return 'done';
}

/**
 * The hook `teamai <argv>` whose command deferred the login shell, as the status it exits with; `full` when the
 * full dispatch takes it in this process; or null when the command did not (then `runHookFastPath` decides). The
 * same verdicts as the fast path, with the login shell moved behind them: a hook the fast path takes starts its
 * background pass, which reads the login environment, and returns, and any other hook runs through the login shell
 * here, as the command installed before did, or, for a tool in LOGIN_FREE_FOREGROUND_TOOLS, is `full`. Every process it
 * starts gets the environment the tool gave the hook. That background pass itself is `full`, in the login environment.
 */
export async function runLoginDeferredHook(
  argv: readonly string[],
  options: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; stdin: () => Readable; entry: string },
): Promise<number | 'full' | null> {
  if (argv[0] !== 'hook-dispatch') return null;

  if (options.env[LOGIN_DEFERRED_ENV] === 'background') {
    await enterLoginEnvironment(options.env, { tryForMs: FAST_EVENTS.some((event) => event === argv[1]) ? 0 : LOGIN_SHELL_TIMEOUT_MS });

    return 'full';
  }

  if (options.env[LOGIN_DEFERRED_ENV] !== 'deferred') return null;
  const env = hostEnvironment(options.env);
  const verdict = argvVerdict(argv, env, options.platform);

  if (verdict.kind === 'skip') return 0;
  // An event the fast path never takes is deferred only for these tools, so it stands for an instance's own name too.
  const loginFree = options.platform !== 'win32' && (LOGIN_FREE_FOREGROUND_TOOLS.has(argv[3] ?? '') || !FAST_EVENTS.some((event) => event === argv[1]));

  if (verdict.kind === 'full') return loginFree ? 'full' : runThroughLoginShell({ argv, env, stdin: null });
  const raw = await readStdin(options.stdin());
  const { event, tool, matcher } = verdict.hook;
  const child = childPayload(raw);
  const inForeground = child === null || (event === 'prompt-submit' && promptAnswersInForeground(child.sessionId, env));
  const enrolled = child !== null && event === 'prompt-submit' ? loginSawEnrolment(child.sessionId, raw) : false;

  // An HTTP endpoint only the login environment sets is the one thing such a tool's foreground cannot do without.
  if (loginFree ? enrolled === true && !isHttpEnrolled(env) : inForeground || enrolled !== false) return runThroughLoginShell({ argv, env, stdin: raw });

  if (inForeground) {
    handOffHookStdin(raw);

    return 'full';
  }

  await startLoginBackgroundPass({ event, tool, matcher }, child.payload, { env, entry: options.entry });
  writeToFile('DEBUG', `[hook-dispatch] ${event}/${tool} fast path`);

  return 0;
}

/** Start the background pass of a hook that deferred its login shell: `entry` in `cwd`, which reads the login environment first. */
export async function startLoginBackgroundPass(
  { event, tool, matcher }: { event: string; tool: string; matcher: string },
  payload: string,
  { entry, env = process.env, cwd }: { entry: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<void> {
  const payloadFile = Buffer.byteLength(payload) > PIPED_PAYLOAD_MAX_BYTES ? writePayloadFile(payload) : null;

  const started = await spawnBackgroundChild(
    process.execPath,
    [entry, 'hook-dispatch', event, '--tool', tool, '--bg-only', ...(matcher === '*' ? [] : ['--matcher', matcher]), ...(payloadFile === null ? [] : ['--stdin-file', payloadFile])],
    payloadFile === null ? payload : '',
    { env: { ...env, [LOGIN_DEFERRED_ENV]: 'background' }, cwd },
  );

  // The background pass removes the file it reads; one that never started cannot.
  if (!started && payloadFile !== null) fs.rmSync(payloadFile, { force: true });
}

/**
 * Make `env`, this background pass's own, what a login bash leaves. Without a place to wait in, or when that shell
 * hangs, the pass runs in the environment the tool gave the hook and stays `deferred`, so it records nothing about the
 * login environment. It then drops the ssh agent, which is what a login shell hangs on: git would wait for it for ever.
 * A pass that may pull tries for a place for `tryForMs`; one per tool call must not, or a dead agent piles them up.
 */
async function enterLoginEnvironment(env: NodeJS.ProcessEnv, { tryForMs }: { tryForMs: number }): Promise<void> {
  delete env[LOGIN_DEFERRED_ENV];
  const until = Date.now() + tryForMs;
  const hungForMs = tryForMs > 0 ? LOGIN_SHELL_TIMEOUT_MS : HUNG_LOGIN_SHELL_MS;
  let place = takeLoginShellPlace(hungForMs);

  while (place === null && Date.now() < until) {
    await sleep(100);
    place = takeLoginShellPlace(hungForMs);
  }

  const login = place === null ? null : await readLoginEnvironment(env);

  if (login === null) {
    env[LOGIN_DEFERRED_ENV] = 'deferred';
    delete env.SSH_AUTH_SOCK;

    return;
  }

  // A login shell that hung keeps its place (HUNG_LOGIN_SHELL_MS).
  if (place !== null) fs.rmSync(place, { force: true });

  for (const name of Object.keys(env)) if (!login.has(name)) delete env[name];
  Object.assign(env, Object.fromEntries(login));
}

/** A file that stands for one login shell being waited for, or null while LOGIN_SHELL_PLACES of them are taken. One older than `hungForMs` is free. */
function takeLoginShellPlace(hungForMs: number): string | null {
  const dir = path.join(getUserHome(), '.teamai', 'login-shells');

  for (let place = 0; place < LOGIN_SHELL_PLACES; place++) {
    const file = path.join(dir, String(place));

    try {
      fs.mkdirSync(dir, { recursive: true });
      const taken = fs.statSync(file, { throwIfNoEntry: false });

      if (taken && Date.now() - taken.mtimeMs > hungForMs) fs.rmSync(file, { force: true });
      fs.writeFileSync(file, '', { flag: 'wx' });

      return file;
    } catch {
      // Taken: try the next one.
    }
  }

  return null;
}

/** The environment a login bash started in `env` leaves, or null when it fails or outlasts LOGIN_SHELL_TIMEOUT_MS, which ends it and what it waits for. */
function readLoginEnvironment(env: NodeJS.ProcessEnv): Promise<Map<string, unknown> | null> {
  return new Promise((resolve) => {
    // On a pipe of its own, since a profile may print. It ends with a NUL, since a process a profile leaves running holds the pipe open.
    const child = spawn('bash', ['-lc', 'exec "$0" -e "$1" >&3', process.execPath, 'process.stdout.write(JSON.stringify(process.env) + "\\0")'], {
      detached: true, env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });

    const pipe = child.stdio[3] instanceof Readable ? child.stdio[3] : null;
    let text = '';

    const settle = (login: Map<string, unknown> | null): void => {
      clearTimeout(timer);
      pipe?.destroy();
      child.unref();
      resolve(login);
    };

    const timer = setTimeout(() => {
      try {
        // oxlint-disable-next-line teamai/signal-owner -- the fast path cannot load process-group.ts (teamai/uncached-entry); the pid is a group this process just started
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // It ended just now.
      }

      settle(null);
    }, LOGIN_SHELL_TIMEOUT_MS);

    child.on('error', () => settle(null));
    pipe?.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk;

      if (text.endsWith('\0')) settle(jsonObjectFields(text.slice(0, -1)));
    });
    pipe?.on('close', () => settle(null));
  });
}

/** What a pass inside the login environment last saw of this session's HTTP enrolment (recordLoginEnrolment). */
function loginEnrolmentFile(sessionId: string): string {
  return path.join(sessionStateDir(), `${sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.http-enrolment.json`);
}

/**
 * Record whether the machine is HTTP-enrolled as `env` shows it, for the session and cwd the hook payload `raw` names.
 * Called by a dispatch pass inside the login environment, so a prompt whose command deferred the login shell, and
 * which cannot see a variable the profile or the team env sets, can tell whether it may take the fast path. Written
 * only when it changes. Nothing for a payload the full dispatch handed its own background pass: its cwd may be the
 * scope's, not the one the login shell ran in.
 */
export function recordLoginEnrolment(raw: string, env: NodeJS.ProcessEnv): void {
  const fields = jsonObjectFields(raw);
  const sessionId = fields && SESSION_ID_FIELDS.map((field) => fields.get(field)).find(isNonEmptyString);
  const cwd = fields?.get('cwd');

  if (!fields || !sessionId || !isNonEmptyString(cwd) || FOREGROUND_PAYLOAD_KEYS.some((key) => fields.has(key))) return;
  const file = loginEnrolmentFile(sessionId);
  const text = JSON.stringify({ cwd, enrolled: isHttpEnrolled(env) });

  if (readTextFile(file) === text) return;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const partial = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(partial, text);
    fs.renameSync(partial, file);
  } catch {
    // With no record a prompt goes through the login shell, or, of a tool in LOGIN_FREE_FOREGROUND_TOOLS, takes the
    // fast path.
  }
}

/** Whether a pass inside the login environment saw an HTTP enrolment for this session from the cwd `raw` names, or null when none looked. */
function loginSawEnrolment(sessionId: string, raw: string): boolean | null {
  const recorded = jsonObjectFields(readTextFile(loginEnrolmentFile(sessionId)) ?? '');

  return recorded !== null && recorded.get('cwd') === jsonObjectFields(raw)?.get('cwd') ? recorded.get('enrolled') !== false : null;
}

/** `env` as the tool gave it to the hook: without the marker. */
function hostEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [LOGIN_DEFERRED_ENV]: _marker, ...host } = env;

  return host;
}

/** `teamai <argv>` through a login bash, in the foreground: its output is the hook's, and its status is the answer. */
function runThroughLoginShell({ argv, env, stdin }: { argv: readonly string[]; env: NodeJS.ProcessEnv; stdin: string | null }): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('bash', [...LOGIN_SHELL_ARGS, ...argv], { env, stdio: [stdin === null ? 'inherit' : 'pipe', 'inherit', 'inherit'] });

    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin ?? '');
  });
}

/** The payload in a file the background pass reads and removes (`--stdin-file`), or null when it cannot be written. */
function writePayloadFile(payload: string): string | null {
  const file = path.join(os.tmpdir(), `teamai-hook-${process.pid}-${Date.now()}.json`);

  try {
    fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600 });

    return file;
  } catch {
    return null;
  }
}

/**
 * The detached child, in its own process group, once its stdin is flushed: the hook then exits without waiting for
 * it. False when it could not be started.
 */
async function spawnBackgroundChild(command: string, args: string[], stdin: string, options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<boolean> {
  try {
    const child = spawn(command, args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'], ...options });

    const started = new Promise<boolean>((resolve) => {
      child.once('spawn', () => resolve(true));
      child.on('error', () => resolve(false));
    });

    await new Promise<void>((resolve) => {
      child.stdin.on('error', () => resolve());
      child.stdin.end(stdin, () => resolve());
    });
    child.unref();

    return await started;
  } catch {
    // Background work is best-effort, as for the full dispatch's spawn.
    return false;
  }
}
