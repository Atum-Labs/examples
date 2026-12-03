// A stand-in for Coinbase's CDP API in tests: fresh API and wallet keys, and a check of each request's
// bearer and X-Wallet-Auth JWTs against their public keys, the way CDP checks them.
import { generateKeyPairSync, verify, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { sortKeys } from '../wallets/coinbase/cdp-auth.mjs';

/**
 * Fresh CDP credentials in the env's shape (CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET) and
 * the public keys that check them. `apiKeyType` 'ed25519' (base64, seed then public key) or 'ec' (PEM).
 */
export function fakeCdpKeys({ apiKeyType = 'ed25519' } = {}) {
  let apiSecret;
  let apiPublic;
  if (apiKeyType === 'ed25519') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const jwk = privateKey.export({ format: 'jwk' });
    apiSecret = Buffer.concat([Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url')]).toString('base64');
    apiPublic = publicKey;
  } else {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    apiSecret = privateKey.export({ format: 'pem', type: 'sec1' });
    apiPublic = publicKey;
  }
  const wallet = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    env: {
      CDP_API_KEY_ID: 'organizations/org-1/apiKeys/key-1',
      CDP_API_KEY_SECRET: apiSecret,
      CDP_WALLET_SECRET: wallet.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    apiPublic,
    walletPublic: wallet.publicKey,
  };
}

function decode(token, publicKey) {
  const [h, c, s] = token.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  const input = Buffer.from(`${h}.${c}`);
  const sig = Buffer.from(s, 'base64url');
  const ok = header.alg === 'ES256' ? verify('sha256', input, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig) : verify(null, input, publicKey, sig);
  assert.ok(ok, `the ${header.alg} JWT does not verify`);
  return { header, claims };
}

/**
 * Checks a request as CDP does: the bearer JWT names `method` and the URL, and when present the wallet
 * JWT names them too and hashes the body's sorted JSON. Returns both decoded tokens.
 */
export function checkCdpRequest(keys, method, url, init) {
  const { host, pathname } = new URL(url);
  const uri = `${method} ${host}${pathname}`;
  const bearer = decode(init.headers.authorization.replace(/^Bearer /, ''), keys.apiPublic);
  assert.equal(bearer.claims.sub, keys.env.CDP_API_KEY_ID);
  assert.equal(bearer.header.kid, keys.env.CDP_API_KEY_ID);
  assert.equal(bearer.claims.iss, 'cdp');
  assert.deepEqual(bearer.claims.uris, [uri]);
  assert.equal(bearer.claims.exp - bearer.claims.iat, 120);
  const out = { bearer };
  if (init.headers['x-wallet-auth']) {
    const wallet = decode(init.headers['x-wallet-auth'], keys.walletPublic);
    assert.deepEqual(wallet.claims.uris, [uri]);
    if (init.body) assert.equal(wallet.claims.reqHash, createHash('sha256').update(JSON.stringify(sortKeys(JSON.parse(init.body)))).digest('hex'));
    out.wallet = wallet;
  }
  return out;
}
