// Tests for the CDP request signing: the bearer and wallet JWTs as Coinbase checks them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cdpEnv, cdpHeaders, walletJwt, needsWalletAuth, apiSigningKey, walletSigningKey } from './cdp-auth.mjs';
import { fakeCdpKeys, checkCdpRequest } from '../../test/cdp-fake.mjs';

const API = 'https://api.cdp.coinbase.com/platform';
const SIGN_URL = `${API}/v2/evm/accounts/0x85A0bcaA77C855A0F48f0c589642F35062A47F85/sign/typed-data`;

for (const apiKeyType of ['ed25519', 'ec']) {
  test(`a ${apiKeyType} API key signs a bearer JWT that names the method, host and path`, () => {
    const keys = fakeCdpKeys({ apiKeyType });
    const cdp = cdpEnv(keys.env);
    const headers = cdpHeaders(cdp, 'GET', `${API}/v2/evm/accounts/0xabc`);

    const { bearer } = checkCdpRequest(keys, 'GET', `${API}/v2/evm/accounts/0xabc`, { headers });
    assert.equal(bearer.header.alg, apiKeyType === 'ed25519' ? 'EdDSA' : 'ES256');
    assert.equal(headers['x-wallet-auth'], undefined);
  });
}

test('a write to an account carries a wallet JWT whose reqHash is the sorted body', () => {
  const keys = fakeCdpKeys();
  const cdp = cdpEnv(keys.env);
  const body = { primaryType: 'X', domain: { name: 'Permit2', chainId: 42161 } };
  const headers = cdpHeaders(cdp, 'POST', SIGN_URL, body);

  const { wallet } = checkCdpRequest(keys, 'POST', SIGN_URL, { headers, body: JSON.stringify(body) });
  assert.equal(wallet.header.alg, 'ES256');
  assert.equal(wallet.claims.reqHash, createHash('sha256').update('{"domain":{"chainId":42161,"name":"Permit2"},"primaryType":"X"}').digest('hex'));
});

test('the reqHash does not depend on key order', () => {
  const key = walletSigningKey(fakeCdpKeys().env.CDP_WALLET_SECRET);
  const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  const a = claims(walletJwt(key, 'POST', SIGN_URL, { b: 1, a: { d: 2, c: 3 } }));
  const b = claims(walletJwt(key, 'POST', SIGN_URL, { a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(a.reqHash, b.reqHash);
  assert.equal(claims(walletJwt(key, 'PUT', SIGN_URL, {})).reqHash, undefined);
});

test('needsWalletAuth: account writes only, as the SDK decides', () => {
  assert.equal(needsWalletAuth('POST', '/platform/v2/evm/accounts/0xabc/sign/typed-data'), true);
  assert.equal(needsWalletAuth('PUT', '/platform/v2/evm/accounts/0xabc'), true);
  assert.equal(needsWalletAuth('GET', '/platform/v2/evm/accounts/0xabc'), false);
  assert.equal(needsWalletAuth('POST', '/platform/v2/policy-engine/policies'), false);
});

// The env lands in an agent's or a shell's transcript when it is wrong: never echo a secret.
test('cdpEnv names a missing or malformed key without echoing it', () => {
  const { env } = fakeCdpKeys();
  for (const name of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET']) {
    assert.throws(() => cdpEnv({ ...env, [name]: '' }), new RegExp(`${name} is not set`));
  }
  const secret = 'c2VjcmV0LW5vdC1hLWtleQ==';
  assert.throws(() => cdpEnv({ ...env, CDP_API_KEY_SECRET: secret }), (err) => !err.message.includes(secret) && /CDP_API_KEY_SECRET must be/.test(err.message));
  assert.throws(() => cdpEnv({ ...env, CDP_WALLET_SECRET: secret }), (err) => !err.message.includes(secret) && /CDP_WALLET_SECRET is not/.test(err.message));
  assert.throws(() => apiSigningKey('-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----'), /not an EC private key in PEM/);
});

for (const apiUrl of ['http://localhost.evil.com', 'http://127.0.0.1@evil.com', 'http://api.cdp.coinbase.com/platform']) {
  test(`cdpEnv refuses CDP_API_URL ${apiUrl}`, () => {
    assert.throws(() => cdpEnv({ ...fakeCdpKeys().env, CDP_API_URL: apiUrl }), /CDP_API_URL must be https/);
  });
}

test('cdpEnv defaults to Coinbase and takes loopback http for a fake', () => {
  const { env } = fakeCdpKeys();
  assert.equal(cdpEnv(env).apiUrl, API);
  assert.equal(cdpEnv({ ...env, CDP_API_URL: 'http://127.0.0.1:4010/platform/' }).apiUrl, 'http://127.0.0.1:4010/platform');
});
