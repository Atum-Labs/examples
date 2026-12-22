// Tests for privyFetch's authorization signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { privyFetch } from './privy-api.mjs';
import { authorizationKey, newAuthorizationKey, signaturePayload } from './privy-auth.mjs';

const pair = newAuthorizationKey();
const publicKey = createPublicKey({ key: Buffer.from(pair.publicKey, 'base64'), format: 'der', type: 'spki' });

function recorder() {
  const calls = [];
  const fetch = async (url, init) => (calls.push({ url, ...init }), new Response('{}', { status: 200 }));
  return { calls, privy: { apiUrl: 'https://privy.test', appId: 'app-1', authorization: 'Basic secret', fetch } };
}

// Checks the signature against the request exactly as it went out: its url, its body and its headers.
const verifiesAsSent = (call) => verify('sha256', Buffer.from(signaturePayload({
  method: call.method, url: call.url, body: call.body === undefined ? undefined : JSON.parse(call.body), headers: call.headers,
})), publicKey, Buffer.from(call.headers['privy-authorization-signature'], 'base64'));

test('a request with signWith carries a signature over the request as sent, idempotency key included', async () => {
  const { calls, privy } = recorder();
  await privyFetch(privy, {
    method: 'POST', path: '/v1/wallets/w1/rpc', body: { method: 'eth_sendTransaction', params: { b: 1, a: 2 } },
    headers: { 'privy-idempotency-key': 'k1' }, what: 'approve', signWith: authorizationKey(pair.privateKey),
  });
  assert.equal(calls[0].url, 'https://privy.test/v1/wallets/w1/rpc');
  assert.equal(verifiesAsSent(calls[0]), true);
  assert.equal(verifiesAsSent({ ...calls[0], headers: { ...calls[0].headers, 'privy-idempotency-key': 'k2' } }), false);
  assert.equal(verifiesAsSent({ ...calls[0], url: 'https://privy.test/v1/wallets/w2/rpc' }), false);
});

test('a signed request with no body is signed as Privy expects one', async () => {
  const { calls, privy } = recorder();
  await privyFetch(privy, { method: 'DELETE', path: '/v1/policies/p1', what: 'policy delete', signWith: authorizationKey(pair.privateKey) });
  assert.equal(calls[0].body, undefined);
  assert.equal(verifiesAsSent(calls[0]), true);
});

test('a request without signWith carries no signature', async () => {
  const { calls, privy } = recorder();
  await privyFetch(privy, { path: '/v1/wallets/w1', what: 'wallet read' });
  assert.equal('privy-authorization-signature' in calls[0].headers, false);
});
