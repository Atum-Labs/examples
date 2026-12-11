// Requests to Coinbase's CDP API for a server wallet, signed as Coinbase's SDK (@coinbase/cdp-sdk 1.62.0)
// signs them, without it: the SDK pins a newer @x402/core than the kit's. Every request carries a
// bearer JWT signed with the API key secret; a write to an account (sign, send, update) also carries an
// X-Wallet-Auth JWT signed with the wallet secret, bound to that exact method, URL and body. Both are
// fresh per request, which is why this wallet can't run where a credential is a fixed header (Muse).
import { createPrivateKey, randomBytes, sign, createHash } from 'node:crypto';

const b64url = (data) => Buffer.from(data).toString('base64url');

/** Object keys sorted at every level, as the wallet JWT's body hash takes them. */
export function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  return value;
}

function jwt(header, claims, key, alg) {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = alg === 'ES256' ? sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }) : sign(null, Buffer.from(input), key);
  return `${input}.${b64url(signature)}`;
}

/**
 * The API key secret as a signing key: a PEM EC key (ES256) or a base64 Ed25519 key of 64 bytes, seed
 * then public key (EdDSA). A key that is neither gets a fixed message, never the parser's, which can
 * echo the key.
 */
export function apiSigningKey(secret) {
  const text = String(secret).trim();
  if (text.includes('-----BEGIN')) {
    try {
      const key = createPrivateKey(text.replace(/\\n/g, '\n'));
      if (key.asymmetricKeyType === 'ec') return { key, alg: 'ES256' };
    } catch {}
    throw new Error('CDP_API_KEY_SECRET is not an EC private key in PEM');
  }
  const raw = Buffer.from(text, 'base64');
  if (raw.length !== 64) throw new Error('CDP_API_KEY_SECRET must be a PEM EC key or a base64 Ed25519 key');
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: b64url(raw.subarray(0, 32)), x: b64url(raw.subarray(32)) }, format: 'jwk' });
  return { key, alg: 'EdDSA' };
}

/** The wallet secret (base64 DER PKCS#8 of a P-256 key) as a signing key, with a fixed message if it isn't one. */
export function walletSigningKey(secret) {
  try {
    const key = createPrivateKey({ key: Buffer.from(String(secret).trim(), 'base64'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType === 'ec') return key;
  } catch {}
  throw new Error('CDP_WALLET_SECRET is not a Coinbase wallet secret (base64 PKCS#8 EC key)');
}

/** The bearer JWT for `method` on `url` (`${host}${path}` goes in its uris claim), valid for 120 s. */
export function bearerJwt({ apiKeyId, apiKey }, method, url, now = Math.floor(Date.now() / 1000)) {
  const { host, pathname } = new URL(url);
  const header = { alg: apiKey.alg, kid: apiKeyId, typ: 'JWT', nonce: randomBytes(16).toString('hex') };
  const claims = { sub: apiKeyId, iss: 'cdp', uris: [`${method} ${host}${pathname}`], iat: now, nbf: now, exp: now + 120 };
  return jwt(header, claims, apiKey.key, apiKey.alg);
}

/** The X-Wallet-Auth JWT for `method` on `url` with `body`, whose sorted JSON it hashes. */
export function walletJwt(walletKey, method, url, body, now = Math.floor(Date.now() / 1000)) {
  const { host, pathname } = new URL(url);
  const claims = { uris: [`${method} ${host}${pathname}`] };
  if (body && typeof body === 'object' && Object.values(body).some((v) => v !== undefined)) {
    claims.reqHash = createHash('sha256').update(JSON.stringify(sortKeys(body))).digest('hex');
  }
  return jwt({ alg: 'ES256', typ: 'JWT' }, { ...claims, iat: now, nbf: now, jti: randomBytes(16).toString('hex') }, walletKey, 'ES256');
}

/** Whether Coinbase wants the wallet JWT: a write to an EVM or Solana account. */
export const needsWalletAuth = (method, path) => /\/(evm|solana)\/accounts/.test(path) && ['POST', 'PUT', 'DELETE'].includes(method);

/**
 * The headers for `method` on `url` with `body`. `cdp`: { apiKeyId, apiKey, walletKey } from cdpEnv.
 */
export function cdpHeaders(cdp, method, url, body) {
  const headers = { authorization: `Bearer ${bearerJwt(cdp, method, url)}`, 'content-type': 'application/json' };
  if (needsWalletAuth(method, new URL(url).pathname)) headers['x-wallet-auth'] = walletJwt(cdp.walletKey, method, url, body);
  return headers;
}

/**
 * The CDP settings from the env: CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET (the names
 * Coinbase's SDK reads), and CDP_API_URL, which gets the signed requests, so only https, or plain http
 * on loopback for a fake.
 */
export function cdpEnv(env) {
  for (const name of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET']) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  const apiUrl = (env.CDP_API_URL ?? 'https://api.cdp.coinbase.com/platform').replace(/\/$/, '');
  if (!/^https:\/\//.test(apiUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(apiUrl)) {
    throw new Error('CDP_API_URL must be https (or http on 127.0.0.1 / localhost)');
  }
  return { apiUrl, apiKeyId: env.CDP_API_KEY_ID, apiKey: apiSigningKey(env.CDP_API_KEY_SECRET), walletKey: walletSigningKey(env.CDP_WALLET_SECRET) };
}

/** What a CDP error answer says, cut short: `{ errorType, errorMessage }`. */
export function cdpSaid(status, body) {
  const text = String(body?.errorMessage ?? '');
  return `${status}${body?.errorType ? ` ${body.errorType}` : ''}: ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
}
