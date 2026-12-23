// Tests for Privy authorization keys and request signatures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { authorizationKey, authorizationSignature, canonicalJson, ensureKeyFile, newAuthorizationKey, publicKeyOf, signaturePayload } from './privy-auth.mjs';

// RFC 8785 section 3.2.2's example.
test('canonicalJson writes numbers, strings and literals as RFC 8785 does', () => {
  const input = {
    numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 0.000000000000000000000000001],
    string: '\u20ac$\u000F\u000aA\'\u0042\u0022\u005c\\"/',
    literals: [null, true, false],
  };
  assert.equal(canonicalJson(input), String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`);
});

// RFC 8785 section 3.2.3's example: keys sort by UTF-16 code units, so the emoji's surrogates come before U+FB33.
test('canonicalJson sorts keys by UTF-16 code units, as RFC 8785 does', () => {
  const input = { '\u20ac': 'Euro Sign', '\r': 'Carriage Return', '\ufb33': 'Hebrew Letter Dalet With Dagesh', 1: 'One', '\ud83d\ude00': 'Emoji: Grinning Face', '\u0080': 'Control', '\u00f6': 'Latin Small Letter O With Diaeresis' };
  const order = [...canonicalJson(input).matchAll(/:"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['Carriage Return', 'One', 'Control', 'Latin Small Letter O With Diaeresis', 'Euro Sign', 'Emoji: Grinning Face', 'Hebrew Letter Dalet With Dagesh']);
});

test('the payload holds only the privy- headers Privy signs, the url without a trailing slash, and sorted keys', () => {
  const payload = signaturePayload({
    method: 'POST',
    url: 'https://api.privy.io/v1/wallets/w1/rpc/',
    body: { method: 'eth_signTypedData_v4', params: { b: 1, a: 2 } },
    headers: { authorization: 'Basic secret', 'content-type': 'application/json', 'privy-app-id': 'app-1', 'privy-request-expiry': 1773679531000, 'x-trace': 't' },
  });
  assert.equal(payload, '{"body":{"method":"eth_signTypedData_v4","params":{"a":2,"b":1}},"headers":{"privy-app-id":"app-1","privy-request-expiry":"1773679531000"},"method":"POST","url":"https://api.privy.io/v1/wallets/w1/rpc","version":1}');
});

// Privy's SDK (@privy-io/node) signs a request with no body, or an empty one, as "".
test('no body, or an empty one, is signed as ""', () => {
  const request = { method: 'DELETE', url: 'https://api.privy.io/v1/policies/p1', headers: { 'privy-app-id': 'app-1' } };
  const expected = '{"body":"","headers":{"privy-app-id":"app-1"},"method":"DELETE","url":"https://api.privy.io/v1/policies/p1","version":1}';
  assert.equal(signaturePayload(request), expected);
  assert.equal(signaturePayload({ ...request, body: {} }), expected);
  assert.match(signaturePayload({ ...request, body: { a: 1 } }), /"body":\{"a":1\}/);
});

test('every trailing slash is dropped from the url, and a long run of slashes elsewhere is kept, quickly', () => {
  const urlOf = (url) => JSON.parse(signaturePayload({ method: 'GET', url, headers: { 'privy-app-id': 'app-1' } })).url;
  assert.equal(urlOf('https://api.privy.io/v1/wallets/w1///'), 'https://api.privy.io/v1/wallets/w1');
  assert.equal(urlOf('https://api.privy.io/v1//wallets/w1'), 'https://api.privy.io/v1//wallets/w1');
  const slashes = `https://api.privy.io${'/'.repeat(200_000)}x`;
  const started = performance.now();
  assert.equal(urlOf(slashes), slashes);
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

test('a payload without privy-app-id is refused', () => {
  assert.throws(() => signaturePayload({ method: 'PATCH', url: 'https://api.privy.io/v1/wallets/w1', body: {}, headers: {} }), /needs its privy-app-id/);
});

test('the signature verifies against the public key Privy registers, and not for another body', () => {
  const pair = newAuthorizationKey();
  const request = { method: 'PATCH', url: 'https://api.privy.io/v1/wallets/w1', body: { policy_ids: ['p1'] }, headers: { 'privy-app-id': 'app-1' } };
  const signature = Buffer.from(authorizationSignature(authorizationKey(pair.privateKey), request), 'base64');
  const publicKey = createPublicKey({ key: Buffer.from(pair.publicKey, 'base64'), format: 'der', type: 'spki' });
  assert.equal(verify('sha256', Buffer.from(signaturePayload(request)), publicKey, signature), true);
  assert.equal(verify('sha256', Buffer.from(signaturePayload({ ...request, body: { policy_ids: ['p2'] } })), publicKey, signature), false);
});

// Privy's docs show P-256 public keys as base64 SPKI DER, which always starts with this prefix.
test('a new key pair is in Privy\'s formats, and the private key reads back with or without its prefix', () => {
  const pair = newAuthorizationKey();
  assert.match(pair.privateKey, /^wallet-auth:[A-Za-z0-9+/]+=*$/);
  assert.match(pair.publicKey, /^MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE/);
  assert.equal(publicKeyOf(authorizationKey(pair.privateKey)), pair.publicKey);
  assert.equal(publicKeyOf(authorizationKey(pair.privateKey.replace('wallet-auth:', ''))), pair.publicKey);
});

test('a key that is not P-256, or not a key, is refused', () => {
  const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  assert.throws(() => authorizationKey(`wallet-auth:${k1}`), /not a P-256 key/);
  assert.throws(() => authorizationKey('wallet-auth:not-a-key'), /not a base64 PKCS8 private key/);
});

test('ensureKeyFile makes only the one key, readable by its owner only, and afterwards reads it back without replacing it', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'privy-auth-')), 'keys');
  const made = ensureKeyFile(dir, 'agent');
  assert.equal(made.made, true);
  assert.deepEqual(readdirSync(dir), ['agent.key']);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(made.file).mode & 0o777, 0o600);
  const text = readFileSync(made.file, 'utf8');
  assert.equal(made.publicKey, publicKeyOf(authorizationKey(text)));

  const kept = ensureKeyFile(dir, 'agent');
  assert.equal(kept.made, false);
  assert.equal(kept.publicKey, made.publicKey);
  assert.equal(readFileSync(made.file, 'utf8'), text);
});
