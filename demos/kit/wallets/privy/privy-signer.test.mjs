import { test } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { privySigner, privyEnv } from './privy-signer.mjs';
import { preparedFor, ARBITRUM_DEFAULTS, FULFILLMENT_PROXY_0X1FAF, PRODUCTION_DEPOSIT_PINS, TEST_AGENT, TEST_KEYS_DIR, testWalletAdmin } from '../../test/test-support.mjs';
import { createSenderSigner } from '@atumlabs/payment-gateway-client';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, toUtf8Bytes } from 'ethers';
import { createPublicKey, verify } from 'node:crypto';
import { readKeyFiles, signaturePayload } from './privy-auth.mjs';
import { fakePrivyApi } from '../../test/fake-privy.mjs';

const ARBITRUM = 'eip155:42161';
const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

// The signed message the SDK hands a SenderSigner for a prepared Arbitrum request.
async function signedMessage() {
  const prepared = await preparedFor('you');
  return prepared.sender_auth.signed_messages[0];
}

// A fake fetch that records each call and answers with `answer(url, init)`.
function fakeFetch(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return answer(url, init);
  };
  return { fetch, calls };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A key that holds nothing, standing in for the Privy wallet's.
const WALLET_KEY = keccak256(toUtf8Bytes('demo fake privy wallet, holds nothing'));

// A fake Privy that signs the typed data it receives with viem, which (unlike ethers) honors an
// explicit EIP712Domain, and reads the primary type only from primary_type.
function viemPrivy(key = WALLET_KEY) {
  const account = privateKeyToAccount(key);
  return fakeFetch(async (url, init) => {
    const td = JSON.parse(init.body).params.typed_data;
    if (!td.primary_type) return json(400, { error: 'primary_type is required' });
    const signature = await account.signTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message });
    return json(200, { data: { signature, encoding: 'hex' } });
  });
}

const WALLET_ADDRESS = privateKeyToAccount(WALLET_KEY).address;
const OTHER_KEY = keccak256(toUtf8Bytes('demo another wallet, holds nothing'));

const opts = (fetch, over = {}) => ({
  payer: WALLET_ADDRESS,
  apiUrl: 'https://api.privy.io',
  appId: 'app-1',
  walletId: 'wallet-1',
  authorization: 'hsurr:surrogate-value',
  agent: TEST_AGENT,
  network: ARBITRUM,
  token: ARBITRUM_USDC,
  pins: PRODUCTION_DEPOSIT_PINS,
  deadlineAt: Date.now() + 60_000,
  maxAmount: 1_000_000n,
  fetch,
  ...over,
});

test('sign POSTs eth_signTypedData_v4 to the wallet rpc with the credential as is, and returns the signature', async () => {
  const { fetch, calls } = viemPrivy();
  const signer = privySigner(opts(fetch));
  const sm = await signedMessage();

  const out = await signer.sign(sm);

  assert.deepEqual(out, await createSenderSigner(ARBITRUM, { provider: 'raw', privateKey: WALLET_KEY }).sign(sm));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.privy.io/v1/wallets/wallet-1/rpc');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'hsurr:surrogate-value');
  assert.equal(calls[0].init.headers['privy-app-id'], 'app-1');
  assert.equal(calls[0].body.method, 'eth_signTypedData_v4');
  assert.equal(signer.network, ARBITRUM);
});

// The typed data the real Privy API has signed: primary_type in snake case, a
// number chainId and an explicit EIP712Domain in this order. The SDK's prehash has a hex chainId
// and no EIP712Domain, so the adapter normalizes to this shape.
test('sign sends the typed data in the shape Privy has signed before', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await signedMessage();
  const prehash = JSON.parse(sm.message_prehash);

  await privySigner(opts(fetch)).sign(sm);

  const { typed_data: td } = calls[0].body.params;
  assert.equal(td.primary_type, 'PermitWitnessTransferFrom');
  assert.equal(td.primaryType, undefined);
  assert.equal(td.domain.chainId, 42161);
  assert.equal(td.domain.name, 'Permit2');
  assert.equal(td.domain.verifyingContract, prehash.domain.verifyingContract);
  assert.deepEqual(td.types.EIP712Domain, [
    { name: 'name', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ]);
  for (const name of Object.keys(prehash.types)) assert.deepEqual(td.types[name], prehash.types[name]);
  assert.deepEqual(td.message, prehash.message);
});

test('what Privy signs is what the SDK raw signer signs for the same deposit', async () => {
  const sm = await signedMessage();
  const { fetch } = viemPrivy();

  const viaPrivy = await privySigner(opts(fetch)).sign(sm);
  const viaRaw = await createSenderSigner(ARBITRUM, { provider: 'raw', privateKey: WALLET_KEY }).sign(sm);

  assert.equal(viaPrivy.signature, viaRaw.signature);
});

// The SDK only compares a signer's network with the request's for Stellar (assertRequestSignable,
// SDK 7.0.0), so the adapter checks the chain and the Permit2 contract itself.
test('sign refuses a deposit for another chain than the signer is bound to, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const signer = privySigner(opts(fetch, { network: 'eip155:8453' }));

  await assert.rejects(signer.sign(await signedMessage()), /refusing to sign: the deposit is for chain 42161, this signer pays from eip155:8453/);
  assert.equal(calls.length, 0);
});

test('sign refuses typed data for another contract than Permit2, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await signedMessage();
  const prehash = JSON.parse(sm.message_prehash);
  prehash.domain.verifyingContract = '0x1111111111111111111111111111111111111111';

  await assert.rejects(privySigner(opts(fetch)).sign({ ...sm, message_prehash: JSON.stringify(prehash) }), /refusing to sign: .* not Permit2/);
  assert.equal(calls.length, 0);
});

// The SDK takes the spender from the gateway's /v1/defaults, so a wrong or intercepted gateway
// would otherwise get a Permit2 transfer to its own address signed.
test('sign refuses a deposit to another spender than the pinned settlement vault, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const prepared = await preparedFor('you', { resolvedDefaults: { source: { ...ARBITRUM_DEFAULTS, escrowContract: '0x000000000000000000000000000000000000dEaD' }, destination: { fulfillmentProxy: FULFILLMENT_PROXY_0X1FAF } } });

  await assert.rejects(privySigner(opts(fetch)).sign(prepared.sender_auth.signed_messages[0]), /refusing to sign: the deposit pays 0x000000000000000000000000000000000000dEaD, not the settlement vault 0x815d450F443466d52D3c1fB7a57D74D463D1E6F0/);
  assert.equal(calls.length, 0);
});

// The reserver names the settler the escrow pays and the releaser signs the release, so a gateway that
// picked both could route the deposit to itself even with the spender pinned.
const preparedWith = (source) => preparedFor('you', { resolvedDefaults: { source: { ...ARBITRUM_DEFAULTS, ...source }, destination: { fulfillmentProxy: FULFILLMENT_PROXY_0X1FAF } } });

test('sign refuses a deposit whose reserver is not the pinned one, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const prepared = await preparedWith({ quoteSelector: '0x000000000000000000000000000000000000bEEF' });

  await assert.rejects(privySigner(opts(fetch)).sign(prepared.sender_auth.signed_messages[0]), /refusing to sign: the deposit's reserver is 0x000000000000000000000000000000000000bEEF, not 0xA8062A58adBF640D4eA994da355C124F5866720C/);
  assert.equal(calls.length, 0);
});

test('sign refuses a deposit whose releaser is not the pinned one, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const prepared = await preparedWith({ fulfillmentVerifierAccount: '0x000000000000000000000000000000000000bEEF' });

  await assert.rejects(privySigner(opts(fetch)).sign(prepared.sender_auth.signed_messages[0]), /refusing to sign: the deposit's releaser is 0x000000000000000000000000000000000000bEEF, not 0x27050EE47befC43F4dF7807a7AA8073039e5fa89/);
  assert.equal(calls.length, 0);
});

// Arbitrum Sepolia, the job's default chain: a stack that names no parties for its chain can't sign.
test('sign refuses a deposit when the stack pins no parties for its chain, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await withPrehash((p) => (p.domain.chainId = '0x66eee'));

  await assert.rejects(privySigner(opts(fetch, { network: 'eip155:421614', pins: undefined })).sign(sm), /refusing to sign: the stack pins no settlement vault, reserver and releaser for eip155:421614/);
  assert.equal(calls.length, 0);
});

// The deposit's fields are checked against the signer's own settings, so each refusal names the
// field, not the digest check that would catch the change afterwards.
async function withPrehash(change) {
  const sm = await signedMessage();
  const prehash = JSON.parse(sm.message_prehash);
  change(prehash);
  return { ...sm, message_prehash: JSON.stringify(prehash) };
}

test('sign refuses typed data that is not a PermitWitnessTransferFrom, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await withPrehash((p) => (p.primaryType = 'PermitTransferFrom'));

  await assert.rejects(privySigner(opts(fetch)).sign(sm), /refusing to sign: PermitTransferFrom is not a Permit2 deposit/);
  assert.equal(calls.length, 0);
});

test('sign refuses a deposit of another token than the source asset, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await withPrehash((p) => (p.message.permitted.token = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'));

  await assert.rejects(privySigner(opts(fetch)).sign(sm), /refusing to sign: the deposit moves 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9, not 0xaf88d065e77c8cC2239327C5EDb3A432268e5831/);
  assert.equal(calls.length, 0);
});

// signedMessage() deposits 5050 units (the 1% bound on a 5000-unit price).
test('sign refuses a deposit of more than the payment\'s max source amount, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();

  await assert.rejects(privySigner(opts(fetch, { maxAmount: 5049n })).sign(await signedMessage()), /refusing to sign: the deposit takes 5050, more than the payment's max 5049/);
  assert.equal(calls.length, 0);
});

// Privy's policy matches typed data only when its types are exactly the ones signed, so the signer sends
// only the pinned deposit types, the ones the policy is built from.
test('sign refuses typed data whose types are not the pinned deposit types, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await withPrehash((p) => p.types.DepositWitness.reverse());

  await assert.rejects(privySigner(opts(fetch)).sign(sm), /refusing to sign: the typed data's types are not the Permit2 deposit's/);
  assert.equal(calls.length, 0);
});

test('sign refuses a signed message without its prehash, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const { message_prehash: _, ...sm } = await signedMessage();

  await assert.rejects(privySigner(opts(fetch)).sign(sm), /refusing to sign: the signed message has no message_prehash/);
  assert.equal(calls.length, 0);
});

// The digest is checked on the typed data as sent to Privy, so a normalization bug can't pass it.
test('sign refuses typed data that does not hash to the deposit digest, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await signedMessage();

  await assert.rejects(privySigner(opts(fetch)).sign({ ...sm, message: `0x${'00'.repeat(32)}` }), /refusing to sign: the typed data hashes to 0x[0-9a-f]{64}, not the deposit digest 0x0{64}/);
  assert.equal(calls.length, 0);
});

// pay-x402's verify after signing says only "does not sign for the depositor"; the adapter names
// the address Privy's signature recovers to, so a wrong wallet id is told apart from a wrong address.
test('sign refuses a signature that does not recover to PAYER_ADDRESS, naming the address it recovers to', async () => {
  const { fetch } = viemPrivy(OTHER_KEY);
  const other = privateKeyToAccount(OTHER_KEY).address;

  await assert.rejects(
    privySigner(opts(fetch)).sign(await signedMessage()),
    (err) => err.message.includes(`Privy's signature recovers to ${other}, not PAYER_ADDRESS ${WALLET_ADDRESS}`) && /PRIVY_WALLET_ID/.test(err.message),
  );
});

// Privy's error body is { error, code? } (seen live: a 401 "Invalid app ID or app secret.", a 400
// with code missing_or_invalid_privy_app_id). No message ever carries the credential.
// In the agent a 401 means a stale or missing surrogate: the message says to fetch a fresh one, and never
// tells the agent to put the real Basic value in its environment.
test('a Privy 401 is a setup problem that says to fetch a fresh credential, never its value', async () => {
  const { fetch } = fakeFetch(() => json(401, { error: 'Invalid app ID or app secret.' }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), (err) => {
    assert.equal(err.reason, 'setup');
    assert.match(err.message, /Privy refused the credential \(401: Invalid app ID or app secret\.\)/);
    assert.match(err.message, /fetch a fresh surrogate for the Privy credential into PRIVY_AUTHORIZATION/);
    assert.doesNotMatch(err.message, /Basic/);
    assert.match(err.message, /nothing was signed or submitted/);
    assert.doesNotMatch(err.message, /surrogate-value/);
    return true;
  });
});

test('a Privy missing_or_invalid_privy_app_id names PRIVY_APP_ID', async () => {
  const { fetch } = fakeFetch(() => json(400, { error: 'Privy app ID must be attached to the request header privy-app-id', code: 'missing_or_invalid_privy_app_id' }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), /Privy did not accept the app id: check PRIVY_APP_ID .*nothing was signed or submitted/);
});

test('any other Privy error is shown with its code, capped at 300 characters', async () => {
  const { fetch } = fakeFetch(() => json(400, { error: `bad typed data ${'x'.repeat(1000)}`, code: 'invalid_data' }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), (err) => {
    assert.match(err.message, /^Privy refused the request \(400 invalid_data: bad typed data x+\.\.\.\); nothing was signed or submitted$/);
    assert.ok(err.message.length < 400, `message is ${err.message.length} chars`);
    return true;
  });
});

// In a sandboxed agent runtime every request can go through an egress proxy that may hold it for approval. An answer that
// isn't Privy's { error } shape came from the proxy, not Privy, so it must not blame the credential.
test('an answer that is not Privy-shaped is reported as the network gate, not the credential', async () => {
  const { fetch } = fakeFetch(() => new Response('<html>Forbidden by egress policy</html>', { status: 403, headers: { 'content-type': 'text/html' } }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), (err) => {
    assert.match(err.message, /^the network gate answered instead of Privy \(403\): approve the request to api\.privy\.io and re-run; nothing was signed or submitted$/);
    return true;
  });
});

test('a Privy 5xx says re-run', async () => {
  const { fetch } = fakeFetch(() => json(503, { error: 'Service unavailable' }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), /Privy is failing \(503: Service unavailable\): re-run; nothing was signed or submitted$/);
});

test('a network error says re-run', async () => {
  const fetch = async () => {
    throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.privy.io') });
  };

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), /could not reach Privy \(fetch failed: getaddrinfo ENOTFOUND api\.privy\.io\): re-run; nothing was signed or submitted$/);
});

// A sandboxed agent runtime's rule: never follow a redirect with the credential. Real fetch, local server.
test('a redirect is not followed with the credential, and says so', async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const signer = privySigner(opts(globalThis.fetch, { apiUrl: `http://127.0.0.1:${server.address().port}` }));
    await assert.rejects(signer.sign(await signedMessage()), /Privy answered with a redirect, not followed with the credential; nothing was signed or submitted/);
    assert.equal(hits, 1);
  } finally {
    server.close();
  }
});

// The payment's quote window (20 s from prepare) bounds the sign: an agent runtime's approval prompt can hold
// the request, and a signature that comes back after the window is refused at submit anyway.
test('forPayment sends the deadline as privy-request-expiry and aborts the call at it', { timeout: 5000 }, async () => {
  const calls = [];
  const fetch = (url, init) =>
    new Promise((resolve, reject) => {
      calls.push(init);
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  const deadlineAt = Date.now() + 100;
  const signer = privySigner(opts(fetch)).forPayment({ deadlineAt, maxAmount: 1_000_000n });

  await assert.rejects(signer.sign(await signedMessage()), /the quote window ran out waiting for Privy \(an approval prompt\?\); nothing was submitted, re-run and approve sooner/);
  assert.equal(calls[0].headers['privy-request-expiry'], String(deadlineAt));
  assert.equal(signer.network, ARBITRUM);
});

test('a signer with no deadline refuses to sign', async () => {
  const { fetch, calls } = viemPrivy();

  await assert.rejects(privySigner(opts(fetch, { deadlineAt: undefined })).sign(await signedMessage()), /refusing to sign: no deadline/);
  assert.equal(calls.length, 0);
});

test('a signer with no max amount refuses to sign', async () => {
  const { fetch, calls } = viemPrivy();

  await assert.rejects(privySigner(opts(fetch, { maxAmount: undefined })).sign(await signedMessage()), /refusing to sign: no max amount \(use forPayment\)/);
  assert.equal(calls.length, 0);
});

test('forPayment binds the max amount the deposit may take', async () => {
  const { fetch, calls } = viemPrivy();
  const signer = privySigner(opts(fetch, { maxAmount: undefined })).forPayment({ deadlineAt: Date.now() + 60_000, maxAmount: 5049n });

  await assert.rejects(signer.sign(await signedMessage()), /more than the payment's max 5049/);
  assert.equal(calls.length, 0);
});

// Answers recorded from the real Privy on 2026-11-20.
const PRIVY_EXPIRED = { error: 'The request has expired. The `privy-request-expiry` header is invalid or older than the current time.' };
const PRIVY_UNKNOWN_WALLET = { error: 'Invalid wallet ID', code: 'invalid_data' };

test('a request Privy calls expired (a 401 with no code) is the quote window, not the credential', async () => {
  const { fetch } = fakeFetch(() => json(401, PRIVY_EXPIRED));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), (err) => {
    assert.match(err.message, /the quote window ran out before Privy signed; nothing was submitted, re-run and approve sooner/);
    assert.doesNotMatch(err.message, /PRIVY_AUTHORIZATION/);
    return true;
  });
});

// Privy doesn't document how it answers a request its policy denies; any 4xx naming a policy is read
// as one, so it isn't mistaken for a bad credential.
test('a Privy answer naming a policy says the agent\'s policy refused it, not the credential', async () => {
  const { fetch } = fakeFetch(async () => json(403, { error: 'Request denied by policy', code: 'policy_violation' }));

  const err = await privySigner(opts(fetch)).sign(await signedMessage()).catch((e) => e);

  assert.match(err.message, /^Privy's policy refused the deposit \(403 policy_violation: Request denied by policy\): the wallet admin checks the agent's policy with status; nothing was signed or submitted$/);
});

test('an invalid wallet id names PRIVY_WALLET_ID', async () => {
  const { fetch } = fakeFetch(() => json(400, PRIVY_UNKNOWN_WALLET));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), /Privy does not know the wallet: check PRIVY_WALLET_ID \(400 invalid_data: Invalid wallet ID\); nothing was signed or submitted/);
});

test('a 200 without a signature says so, not a TypeError', async () => {
  const { fetch } = fakeFetch(() => new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), /Privy answered without a signature \(200\); nothing was signed or submitted, re-run/);
});

// An edge error page (not Privy's JSON) on a 5xx is an outage, not an approval prompt.
test('a 5xx that is not Privy-shaped says re-run, not approve the request', async () => {
  const { fetch } = fakeFetch(() => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));

  await assert.rejects(privySigner(opts(fetch)).sign(await signedMessage()), (err) => {
    assert.match(err.message, /Privy or the network is failing \(502\): re-run; nothing was signed or submitted/);
    assert.doesNotMatch(err.message, /approve the request/);
    return true;
  });
});

// A prehash that brings its own (reordered) EIP712Domain would replace the one the signer sends; the
// types pin refuses it before the digest check (whose viem half would catch it too).
test('sign refuses a prehash that brings its own reordered EIP712Domain, before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await signedMessage();
  const prehash = JSON.parse(sm.message_prehash);
  prehash.types = { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'name', type: 'string' }, { name: 'verifyingContract', type: 'address' }], ...prehash.types };

  await assert.rejects(privySigner(opts(fetch)).sign({ ...sm, message_prehash: JSON.stringify(prehash) }), /refusing to sign: the typed data's types are not the Permit2 deposit's/);
  assert.equal(calls.length, 0);
});

// The ethers half of the digest check derives the domain type from the domain's fields.

test('the digest check refuses a domain with a field its type leaves out (ethers catches it)', async () => {
  const { fetch, calls } = viemPrivy();
  const sm = await signedMessage();
  const prehash = JSON.parse(sm.message_prehash);
  prehash.domain.version = '1';

  await assert.rejects(privySigner(opts(fetch)).sign({ ...sm, message_prehash: JSON.stringify(prehash) }), /refusing to sign: the typed data hashes to/);
  assert.equal(calls.length, 0);
});

// PRIVY_API_URL gets the credential, so plain http is allowed only on loopback. The near misses share
// the allowed prefix: a lookalike host, userinfo before @, a port that isn't a number.
const PRIVY_CREDS = { PRIVY_APP_ID: 'app-1', PRIVY_WALLET_ID: 'wallet-1', PRIVY_AUTHORIZATION: 'Basic secret' };
for (const apiUrl of ['http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://127.0.0.1@evil.com', 'http://localhost:abc', '']) {
  test(`privyEnv refuses PRIVY_API_URL ${JSON.stringify(apiUrl)}`, () => {
    assert.throws(() => privyEnv({ ...PRIVY_CREDS, PRIVY_API_URL: apiUrl }), /PRIVY_API_URL must be https \(or http on 127\.0\.0\.1 \/ localhost\)/);
  });
}

test('privyEnv takes plain http on loopback with a port and path', () => {
  assert.equal(privyEnv({ ...PRIVY_CREDS, PRIVY_API_URL: 'http://localhost:8545/x' }).apiUrl, 'http://localhost:8545/x');
});

// A stale PRIVY_AUTHORIZATION left in the shell would win over the app secret just exported, and Privy would answer 401.
test('privyEnv refuses PRIVY_AUTHORIZATION and PRIVY_APP_SECRET set together, naming the one to unset', () => {
  assert.throws(() => privyEnv({ ...PRIVY_CREDS, PRIVY_APP_SECRET: 'secret' }), /both set: unset PRIVY_AUTHORIZATION/);
  const { PRIVY_AUTHORIZATION, ...withSecret } = PRIVY_CREDS;
  assert.doesNotThrow(() => privyEnv({ ...withSecret, PRIVY_APP_SECRET: 'secret' }));
});

// The agent is told "fix the setup" for these and "buy again" for the rest, so the reason is the contract.
test('setup refusals carry reason setup; a Privy outage does not', async () => {
  const reasonOf = async (fetch) => privySigner(opts(fetch)).sign(await signedMessage()).then(() => assert.fail('signed'), (err) => err.reason);
  assert.equal(await reasonOf(fakeFetch(() => json(400, { error: 'Privy app ID must be attached', code: 'missing_or_invalid_privy_app_id' })).fetch), 'setup');
  assert.equal(await reasonOf(fakeFetch(() => json(400, PRIVY_UNKNOWN_WALLET)).fetch), 'setup');
  assert.equal(await reasonOf(fakeFetch(() => json(403, { error: 'Forbidden' })).fetch), 'setup');
  assert.equal(await reasonOf(viemPrivy(OTHER_KEY).fetch), 'setup');
  assert.equal(await reasonOf(fakeFetch(() => json(403, { error: 'Request denied by policy', code: 'policy_violation' })).fetch), 'setup');
  assert.equal(await reasonOf(fakeFetch(() => json(503, { error: 'Service unavailable' })).fetch), undefined);
  assert.equal(await reasonOf(fakeFetch(() => json(401, PRIVY_EXPIRED)).fetch), undefined);
});

// The agent's key: the wallet's additional signer, which Privy holds to the deposit-only policy.
test('sign signs its request with the agent\'s key, over the request as sent, the quote deadline included', async () => {
  const { fetch, calls } = viemPrivy();
  await privySigner(opts(fetch)).sign(await signedMessage());
  const { url, init } = calls[0];
  const payload = signaturePayload({ method: init.method, url, body: JSON.parse(init.body), headers: init.headers });
  assert.match(payload, /"privy-request-expiry":"\d+"/);
  const publicKey = createPublicKey({ key: Buffer.from(TEST_AGENT.publicKey, 'base64'), format: 'der', type: 'spki' });
  assert.equal(verify('sha256', Buffer.from(payload), publicKey, Buffer.from(init.headers['privy-authorization-signature'], 'base64')), true);
});

test('sign refuses without the agent\'s key, after its checks and before calling Privy', async () => {
  const { fetch, calls } = viemPrivy();
  await assert.rejects(privySigner(opts(fetch, { agent: undefined })).sign(await signedMessage()), /refusing to sign: no agent's key to sign the request with/);
  assert.equal(calls.length, 0);
});

test('a Privy refusal of the signature is a setup problem that names the agent\'s key', async () => {
  const { fetch } = fakeFetch(async () => json(401, { error: 'Invalid authorization signature', code: 'unauthorized' }));
  const err = await privySigner(opts(fetch)).sign(await signedMessage()).catch((e) => e);
  assert.equal(err.reason, 'setup');
  assert.match(err.message, /^Privy refused the agent's signature \(401 unauthorized: Invalid authorization signature\): the wallet's signer must be the agent's key \(.*agent\.key\); the wallet admin checks it with status; nothing was signed or submitted$/);
});

test('on a wallet setup made, the deposit is signed by the agent\'s key quorum, not the owner\'s', async () => {
  const account = privateKeyToAccount(WALLET_KEY);
  const api = fakePrivyApi({
    wallet: { id: 'wallet-1', address: WALLET_ADDRESS, owner_id: null, additional_signers: [], policy_ids: [] },
    signTypedData: (td) => account.signTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message }),
  });
  const keys = readKeyFiles(TEST_KEYS_DIR);
  await testWalletAdmin().setUpWallet({ privy: { apiUrl: 'https://api.privy.io', appId: 'app-1', walletId: 'wallet-1', authorization: 'hsurr:surrogate-value', fetch: api.fetch }, payer: WALLET_ADDRESS, keys });

  const { signature } = await privySigner(opts(api.fetch)).sign(await signedMessage());
  assert.match(signature, /^0x[0-9a-f]{130}$/);
  const wallet = api.state.wallets['wallet-1'];
  assert.deepEqual(api.rpcs.map((c) => c.signer), [wallet.additional_signers[0].signer_id]);
  assert.notEqual(wallet.additional_signers[0].signer_id, wallet.owner_id);
});
