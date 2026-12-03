import path from 'node:path';
import { z } from 'zod';
import { getUserHome } from '@teamai/shared/home';
import { readRegularFileSync } from '@teamai/shared/regular-file';

/**
 * Where a Phabricator (or Phorge) instance's Conduit API is and which token it takes.
 *
 * Members of a Phabricator team already ran `arc install-certificate`, which writes `~/.arcrc`, so that file is the
 * default for both: the instance is the `.arcrc` host whose name matches the repo's, and its token is the one `arc`
 * uses. `PHABRICATOR_URL` and `PHABRICATOR_TOKEN` name one instance and its token, for CI: they apply to that instance's
 * host and to the SSH hosts `TEAMAI_PHABRICATOR_HOST` lists, never to another, so the token goes nowhere else.
 * Everything here is synchronous, because `isAuthenticated()` and provider detection are.
 */

const ArcrcSchema = z.object({
  hosts: z.record(z.string(), z.object({ token: z.string().optional() }).passthrough()).optional(),
  config: z.object({ default: z.string().optional() }).passthrough().optional(),
  default: z.string().optional(),
}).passthrough();

type Arcrc = z.infer<typeof ArcrcSchema>;

/** `~/.arcrc`, as arcanist names it: `%APPDATA%\.arcrc` on Windows. */
function arcrcPath(): string {
  const appData = process.env.APPDATA?.trim();

  return process.platform === 'win32' && appData ? path.join(appData, '.arcrc') : path.join(getUserHome(), '.arcrc');
}

/** The parsed `~/.arcrc`, or an empty one when it is missing or unreadable: arc's own config is never an error here. */
function readArcrc(): Arcrc {
  try {
    const parsed = ArcrcSchema.safeParse(JSON.parse(readRegularFileSync(arcrcPath(), 'utf-8')));

    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** A base URL without a trailing slash, or undefined for anything that is not an http(s) URL. */
function normalizeBaseUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());

    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;

    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}`;
  } catch {
    return undefined;
  }
}

function hostnameOf(baseUrl: string): string {
  return new URL(baseUrl).hostname.toLowerCase();
}

/** `PHABRICATOR_URL`, validated; throws on a value that is set but is not an http(s) URL. */
function envBaseUrl(): string | undefined {
  const raw = process.env.PHABRICATOR_URL?.trim();

  if (!raw) return undefined;
  const base = normalizeBaseUrl(raw);

  if (!base) throw new Error(`Invalid PHABRICATOR_URL: "${raw}". Expected the instance's base URL, e.g. https://phabricator.example.com`);

  return base;
}

/** The instances `~/.arcrc` holds a host entry for, as base URLs. */
function arcrcBaseUrls(arcrc: Arcrc = readArcrc()): string[] {
  return Object.keys(arcrc.hosts ?? {}).flatMap((key) => normalizeBaseUrl(key) ?? []);
}

/** A host name as the lookups here compare it: lower case, without a port. */
function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '');
}

/** `TEAMAI_PHABRICATOR_HOST`: comma separated SSH hosts of the default instance whose web host is another. */
function sshHosts(): string[] {
  return (process.env.TEAMAI_PHABRICATOR_HOST ?? '').split(',').map(bareHost).filter(Boolean);
}

/**
 * The host names that are Phabricator: `PHABRICATOR_URL`'s, `TEAMAI_PHABRICATOR_HOST`'s, and every `~/.arcrc` host.
 * Never throws: provider detection asks this of every remote.
 */
export function configuredPhabricatorHosts(): string[] {
  const hosts = new Set(sshHosts());

  try {
    const env = envBaseUrl();

    if (env) hosts.add(hostnameOf(env));
  } catch {
    // An invalid PHABRICATOR_URL is reported by the operation that needs it.
  }

  for (const base of arcrcBaseUrls()) hosts.add(hostnameOf(base));

  return [...hosts];
}

/**
 * The base URL of the instance that serves repos on `host`: `PHABRICATOR_URL` for its own host, the `~/.arcrc` host of
 * that name (https first), the default instance for a `TEAMAI_PHABRICATOR_HOST` host, else `https://<host>`.
 */
export function phabricatorBaseUrlFor(host: string): string {
  const wanted = bareHost(host);
  const env = envBaseUrl();

  if (env && hostnameOf(env) === wanted) return env;
  const matches = arcrcBaseUrls().filter((base) => hostnameOf(base) === wanted);
  const named = matches.find((base) => base.startsWith('https:')) ?? matches[0];

  if (named) return named;
  const fallback = sshHosts().includes(wanted) ? defaultPhabricatorBaseUrl() : undefined;

  return fallback ?? `https://${wanted}`;
}

/** The host of the web UI of the instance that serves repos on `host`, where its revisions are. */
export function phabricatorWebHostFor(host: string): string {
  return hostnameOf(phabricatorBaseUrlFor(host));
}

/**
 * The instance an operation without a repo talks to (`authenticate`, `doctor`): `PHABRICATOR_URL`, else the only
 * `~/.arcrc` host, else arc's own default URI. Undefined when none or several are configured.
 */
export function defaultPhabricatorBaseUrl(): string | undefined {
  const env = envBaseUrl();

  if (env) return env;
  const arcrc = readArcrc();
  const bases = arcrcBaseUrls(arcrc);

  if (bases.length === 1) return bases[0];
  const configured = arcrc.config?.default ?? arcrc.default;
  const fallback = configured ? normalizeBaseUrl(configured) : undefined;

  return fallback && bases.includes(fallback) ? fallback : undefined;
}

/**
 * The Conduit token for `baseUrl`: `PHABRICATOR_TOKEN` for the `PHABRICATOR_URL` instance, else the token arc stores
 * for that instance. arc keys `.arcrc` hosts by the exact string `<base>/api/`, so the lookup normalizes both sides the
 * same way.
 */
export function phabricatorTokenFor(baseUrl: string): string | undefined {
  const env = process.env.PHABRICATOR_TOKEN?.trim();

  if (env && baseUrl === envBaseUrl()) return env;

  for (const [key, entry] of Object.entries(readArcrc().hosts ?? {})) {
    const token = entry.token?.trim();

    if (token && normalizeBaseUrl(key) === baseUrl) return token;
  }

  return undefined;
}

/** Whether any Conduit token is configured, without a network call. `PHABRICATOR_TOKEN` counts with its instance only. */
export function hasPhabricatorToken(): boolean {
  if (process.env.PHABRICATOR_TOKEN?.trim() && process.env.PHABRICATOR_URL?.trim()) return true;

  return Object.values(readArcrc().hosts ?? {}).some((entry) => Boolean(entry.token?.trim()));
}

export function missingTokenError(baseUrl: string): Error {
  return new Error(
    `No Conduit API token for ${baseUrl}. Run \`arc install-certificate ${baseUrl}\`, `
    + `or set PHABRICATOR_URL=${baseUrl} and PHABRICATOR_TOKEN to a token from Settings > Conduit API Tokens.`,
  );
}
