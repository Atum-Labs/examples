// Privy authorization keys and the signatures a wallet's owner or signer puts on a request
// (privy-authorization-signature): the request as a JSON payload, written out per RFC 8785, signed with
// ECDSA P-256 over SHA-256, DER-encoded and base64. Keys are Privy's formats: the private key as
// "wallet-auth:" and base64 PKCS8 DER, the public key as base64 SPKI DER.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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

/** A P-256 public key as publicKeyOf and `keys` print it (base64 SPKI DER), in that form; refuses any other key. */
export function authorizationPublicKey(text) {
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(String(text).trim(), 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new Error('it is not a base64 SPKI public key, as wallet-admin keys prints it');
  }
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('it is not a P-256 key');
  return key.export({ format: 'der', type: 'spki' }).toString('base64');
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
 * Makes a new key in `dir` for each of `roles` (admin and agent by default), each readable by its owner
 * only, and returns them by role, each { file, publicKey }. Refuses, writing nothing, when any of their
 * files is there.
 */
export function createKeyFiles(dir, roles = Object.keys(KEY_FILES)) {
  const files = Object.fromEntries(roles.map((role) => [role, path.join(dir, KEY_FILES[role])]));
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
 * The key in `file`, as createKeyFiles writes it: { file, key, publicKey }. Refuses a file others can
 * read, as ssh does.
 */
export function readKeyFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`there is no ${file}: run wallet-admin keys first`);
    throw err;
  }
  if (statSync(file).mode & 0o077) throw new Error(`${file} can be read by others: chmod 600 ${file}`);
  let key;
  try {
    key = authorizationKey(text);
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
  return { file, key, publicKey: publicKeyOf(key) };
}

/**
 * The key for `role` in `dir`, as readKeyFile reads it, plus `made`: it is made first, as createKeyFiles
 * makes it, only when there is none. Never replaces a key.
 */
export function ensureKeyFile(dir, role) {
  const file = path.join(dir, KEY_FILES[role]);
  const made = !existsSync(file);
  if (made) createKeyFiles(dir, [role]);
  return { ...readKeyFile(file), made };
}

/** The wallet admin's and the agent's keys in `dir`: { admin, agent }, each as readKeyFile reads it. */
export function readKeyFiles(dir) {
  return Object.fromEntries(Object.entries(KEY_FILES).map(([role, name]) => [role, readKeyFile(path.join(dir, name))]));
}

/**
 * The payload Privy verifies for a request: `url` in full, with no trailing slash; `headers` as sent; no
 * body, or an empty one, signed as "".
 */
export function signaturePayload({ method, url, body, headers }) {
  const signed = Object.fromEntries(SIGNED_HEADERS.filter((h) => headers[h] !== undefined).map((h) => [h, String(headers[h])]));
  if (!signed['privy-app-id']) throw new Error('a signed Privy request needs its privy-app-id header');
  const empty = body === undefined || (body !== null && typeof body === 'object' && Object.keys(body).length === 0);
  return canonicalJson({ version: 1, method, url: withoutTrailingSlashes(url), body: empty ? '' : body, headers: signed });
}

// A loop, not /\/+$/: that regex takes time quadratic in a run of slashes that isn't at the end.
function withoutTrailingSlashes(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/** The privy-authorization-signature for the request, signed with `key` (a KeyObject from authorizationKey). */
export function authorizationSignature(key, request) {
  return sign('sha256', Buffer.from(signaturePayload(request)), key).toString('base64');
}
