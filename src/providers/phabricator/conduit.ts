import { z } from 'zod';
import { missingTokenError, phabricatorTokenFor } from './config.js';

/** How long one Conduit call may take when the caller sets no deadline. */
export const CONDUIT_TIMEOUT_MS = 30_000;

const EnvelopeSchema = z.object({
  result: z.unknown(),
  error_code: z.string().nullish(),
  error_info: z.string().nullish(),
});

/** A value of Conduit's JSON `params`. An undefined property is left out, as `JSON.stringify` leaves it out. */
export type ConduitValue = string | number | boolean | null | undefined | readonly ConduitValue[] | { readonly [key: string]: ConduitValue };

export interface ConduitTarget {
  baseUrl: string;
  token: string;
}

/** The instance at `baseUrl` with its configured token; throws when there is none. */
export function conduitTarget(baseUrl: string): ConduitTarget {
  const token = phabricatorTokenFor(baseUrl);

  if (!token) throw missingTokenError(baseUrl);

  return { baseUrl, token };
}

/**
 * Calls one Conduit method the way arc does: a form post of `params` as JSON, the token inside it. Conduit answers
 * errors with HTTP 200 and an `error_code`, so the envelope decides, and its text is kept because it names what to fix
 * (a missing test plan, a policy). A body that is not an envelope is not echoed: behind a proxy it may be anything.
 */
export async function conduit<T>(
  target: ConduitTarget,
  method: string,
  params: { readonly [key: string]: ConduitValue },
  schema: z.ZodType<T>,
  signal: AbortSignal = AbortSignal.timeout(CONDUIT_TIMEOUT_MS),
): Promise<T> {
  const body = new URLSearchParams({
    params: JSON.stringify({ ...params, __conduit__: { token: target.token } }),
    output: 'json',
    __conduit__: '1',
  });

  const response = await fetch(`${target.baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    redirect: 'manual',
    signal,
  });

  if (!response.ok) throw new Error(`Phabricator answered ${method} with HTTP ${response.status}.`);
  const envelope = EnvelopeSchema.safeParse(await response.json().catch(() => undefined));

  if (!envelope.success) throw new Error(`Phabricator answered ${method} with data TeamAI cannot read.`);
  const { result, error_code: code, error_info: info } = envelope.data;

  if (code) throw new Error(`Phabricator refused ${method}: ${info?.trim() || code}`);
  const parsed = schema.safeParse(result);

  if (!parsed.success) throw new Error(`Phabricator answered ${method} with a result TeamAI cannot read.`);

  return parsed.data;
}

/**
 * Whether `baseUrl` answers as a Phabricator or Phorge instance. `conduit.getcapabilities` needs no token, so nothing
 * is sent that a host which is not one could keep.
 */
export async function answersAsPhabricator(baseUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/api/conduit.getcapabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ output: 'json' }),
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return false;
    const envelope = EnvelopeSchema.safeParse(await response.json().catch(() => undefined));

    return envelope.success && z.object({ authentication: z.array(z.string()) }).safeParse(envelope.data.result).success;
  } catch {
    return false;
  }
}
