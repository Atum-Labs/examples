// The one way the kit calls Privy's API: the app id and credential headers, never a redirect (it would
// carry the credential elsewhere), a timeout, an authorization signature when asked, and one reading of
// what Privy answers.
import { authorizationSignature } from './privy-auth.mjs';

export const PRIVY_TIMEOUT_MS = 30_000;

/**
 * Sends one request to Privy and returns { res, body } (body undefined when the answer isn't JSON).
 * `privy`: { apiUrl, appId, authorization, fetch?, timeoutMs? }. `signWith`: an authorization key (a
 * KeyObject from authorizationKey) that signs the request as sent, for a wallet or policy with an owner
 * or signer. When no answer comes, throws an error naming `what`, tagged `kind` 'timeout', 'redirect' or
 * 'unreachable', with the fetch error as `cause`.
 */
export async function privyFetch(privy, { method = 'GET', path, body, headers = {}, what, timeoutMs, signWith }) {
  const { apiUrl, appId, authorization, fetch = globalThis.fetch } = privy;
  const ms = timeoutMs ?? privy.timeoutMs ?? PRIVY_TIMEOUT_MS;
  const url = `${apiUrl}${path}`;
  const sent = { authorization, 'privy-app-id': appId, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
  if (signWith) sent['privy-authorization-signature'] = authorizationSignature(signWith, { method, url, body, headers: sent });
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: sent,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(ms),
    });
  } catch (err) {
    const fail = (kind, message) => Object.assign(new Error(message), { kind, cause: err });
    if (err.name === 'TimeoutError') throw fail('timeout', `no answer from Privy for the ${what} within ${ms / 1000} s`);
    if (/redirect/i.test(err.cause?.message ?? '')) throw fail('redirect', `Privy answered the ${what} with a redirect, not followed with the credential`);
    throw fail('unreachable', `could not reach Privy for the ${what} (${err.message}${err.cause ? `: ${err.cause.message}` : ''})`);
  }
  return { res, body: await res.json().catch(() => undefined) };
}

/**
 * A failed answer, read one way. `said` is "<status> <code>: <error>" for Privy's own { error, code? }
 * body, or just the status. `kind`: 'policy' for a 4xx naming a policy (Privy's answer for a request its
 * policy denies is undocumented), 'refused' for any other Privy 4xx, 'failing' for a 5xx, and 'other'
 * for a 4xx whose body isn't Privy's (something in front of Privy answered).
 */
export function privyAnswer(status, body) {
  if (typeof body?.error !== 'string') return { kind: status >= 500 ? 'failing' : 'other', said: String(status), privy: false };
  const text = body.error;
  const said = `${status}${body.code ? ` ${body.code}` : ''}: ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
  if (status >= 500) return { kind: 'failing', said, privy: true };
  if (/polic/i.test(`${text} ${body.code ?? ''}`)) return { kind: 'policy', said, privy: true };
  return { kind: 'refused', said, privy: true };
}
