// Privy authorization keys and the signatures a wallet's owner or signer puts on a request
// (privy-authorization-signature): the request as a JSON payload, written out per RFC 8785, signed with
// ECDSA P-256 over SHA-256, DER-encoded and base64. Keys are Privy's formats: the private key as
// "wallet-auth:" and base64 PKCS8 DER, the public key as base64 SPKI DER.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const PREFIX = 'wallet-auth:';
// The wallet admin's key owns the wallet; the agent's signs deposits only.
export const KEY_FILES = { admin: 'admin.key', agent: 'agent.key' };
// Only these headers are signed; the credential, content-type and the rest are not.
const SIGNED_HEADERS = ['privy-app-id', 'privy-idempotency-key', 'privy-request-expiry'];

/** `value` as RFC 8785 JSON: object keys sorted by UTF-16 code units, numbers and strings as JSON.stringify writes them. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`can't write ${value} as JSON`);
  return JSON.stringify(value);
}

/** A P-256 private key from Privy's "wallet-auth:<base64 PKCS8>" (the prefix optional); refuses any other key. */
export function authorizationKey(text) {
  let key;
  try {
    key = createPrivateKey({ key: Buffer.from(String(text).trim().replace(PREFIX, ''), 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    throw new Error('the authorization key is not a base64 PKCS8 private key');
  }
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('the authorization key is not a P-256 key');
  return key;
}

/** The public key Privy registers for `key` (a KeyObject from authorizationKey): base64 SPKI DER. */
export function publicKeyOf(key) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
}

/** A new authorization key pair: { privateKey: "wallet-auth:...", publicKey }. */
export function newAuthorizationKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKey: `${PREFIX}${privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

/** Where the key files are: PRIVY_KEYS_DIR, or ~/.atum-demo/privy. */
export function keysDir(env) {
  return env.PRIVY_KEYS_DIR || path.join(homedir(), '.atum-demo', 'privy');
}

/**
 * Makes a new admin and agent key in `dir`, each readable by its owner only, and returns
 * { admin, agent }, each { file, publicKey }. Refuses, writing nothing, when either file is there.
 */
export function createKeyFiles(dir) {
  const files = Object.fromEntries(Object.entries(KEY_FILES).map(([role, name]) => [role, path.join(dir, name)]));
  const there = Object.values(files).filter((file) => existsSync(file));
  if (there.length) throw new Error(`refusing to replace ${there.join(' and ')}: a key Privy already knows can't be made again; to start over, move it aside first`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return Object.fromEntries(Object.entries(files).map(([role, file]) => {
    const pair = newAuthorizationKey();
    writeFileSync(file, `${pair.privateKey}\n`, { flag: 'wx', mode: 0o600 });
    return [role, { file, publicKey: pair.publicKey }];
  }));
}

/**
 * The payload Privy verifies for a request: `url` in full, with no trailing slash; `headers` as sent; no
 * body, or an empty one, signed as "".
 */
export function signaturePayload({ method, url, body, headers }) {
  const signed = Object.fromEntries(SIGNED_HEADERS.filter((h) => headers[h] !== undefined).map((h) => [h, String(headers[h])]));
  if (!signed['privy-app-id']) throw new Error('a signed Privy request needs its privy-app-id header');
  const empty = body === undefined || (body !== null && typeof body === 'object' && Object.keys(body).length === 0);
  return canonicalJson({ version: 1, method, url: url.replace(/\/+$/, ''), body: empty ? '' : body, headers: signed });
}

/** The privy-authorization-signature for the request, signed with `key` (a KeyObject from authorizationKey). */
export function authorizationSignature(key, request) {
  return sign('sha256', Buffer.from(signaturePayload(request)), key).toString('base64');
}
