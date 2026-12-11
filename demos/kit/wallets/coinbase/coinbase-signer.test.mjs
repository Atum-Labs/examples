// Tests for the Coinbase CDP signer: what it sends, what it refuses before sending, and how it reads CDP's answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSenderSigner } from '@atumlabs/payment-gateway-client';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, toUtf8Bytes } from 'ethers';
import { coinbaseSigner } from './coinbase-signer.mjs';
import { cdpEnv } from './cdp-auth.mjs';
import { coinbaseWallet } from './coinbase-wallet.mjs';
import { preparedFor, TEST_SOURCE_ASSET } from '../../test/test-support.mjs';
import { fakeCdpKeys, checkCdpRequest } from '../../test/cdp-fake.mjs';

const ARBITRUM = 'eip155:42161';
const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const ACCOUNT_KEY = keccak256(toUtf8Bytes('demo fake coinbase account, holds nothing'));
const ACCOUNT = privateKeyToAccount(ACCOUNT_KEY).address;
const OTHER_KEY = keccak256(toUtf8Bytes('demo another wallet, holds nothing'));
const keys = fakeCdpKeys();

async function signedMessage() {
  const prepared = await preparedFor('you');
  return prepared.sender_auth.signed_messages[0];
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A fake CDP that checks each request's JWTs and signs the typed data it receives with viem.
function fakeCdp(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return answer(url, init);
  };
  return { fetch, calls };
}
function signingCdp(key = ACCOUNT_KEY) {
  const account = privateKeyToAccount(key);
  return fakeCdp(async (url, init) => {
    checkCdpRequest(keys, 'POST', url, init);
    const td = JSON.parse(init.body);
    return json(200, { signature: await account.signTypedData(td) });
  });
}

const opts = (fetch, over = {}) => ({
  payer: ACCOUNT,
  cdp: cdpEnv(keys.env),
  network: ARBITRUM,
  token: ARBITRUM_USDC,
  deadlineAt: Date.now() + 60_000,
  maxAmount: 1_000_000n,
  fetch,
  ...over,
});

test('sign POSTs the typed data to the account with both JWTs and returns what the raw signer would', async () => {
  const { fetch, calls } = signingCdp();
  const sm = await signedMessage();

  const out = await coinbaseSigner(opts(fetch)).sign(sm);

  assert.deepEqual(out, await createSenderSigner(ARBITRUM, { provider: 'raw', privateKey: ACCOUNT_KEY }).sign(sm));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.cdp.coinbase.com/platform/v2/evm/accounts/${ACCOUNT}/sign/typed-data`);
  assert.ok(calls[0].init.headers['x-wallet-auth']);
  assert.ok(calls[0].init.headers['x-idempotency-key']);
  assert.equal(calls[0].body.primaryType, 'PermitWitnessTransferFrom');
  assert.equal(calls[0].body.domain.chainId, 42161);
  assert.equal(calls[0].body.types.EIP712Domain.length, 3);
});

test('sign refuses a deposit for another chain, before calling Coinbase', async () => {
  const { fetch, calls } = signingCdp();
  await assert.rejects(coinbaseSigner(opts(fetch, { network: 'eip155:8453' })).sign(await signedMessage()), /refusing to sign: the deposit is for chain 42161/);
  assert.equal(calls.length, 0);
});

test('sign refuses a deposit above the max amount, before calling Coinbase', async () => {
  const { fetch, calls } = signingCdp();
  await assert.rejects(coinbaseSigner(opts(fetch, { maxAmount: 1n })).sign(await signedMessage()), /more than the payment's max 1/);
  assert.equal(calls.length, 0);
});

test('sign refuses without a deadline or a max amount', async () => {
  const { fetch } = signingCdp();
  await assert.rejects(coinbaseSigner(opts(fetch, { deadlineAt: undefined })).sign(await signedMessage()), /no deadline/);
  await assert.rejects(coinbaseSigner(opts(fetch, { maxAmount: undefined })).sign(await signedMessage()), /no max amount/);
});

test('forPayment binds the deadline and max amount', async () => {
  const { fetch } = signingCdp();
  const signer = coinbaseSigner(opts(fetch, { deadlineAt: undefined, maxAmount: undefined })).forPayment({ deadlineAt: Date.now() + 60_000, maxAmount: 1_000_000n });
  assert.ok((await signer.sign(await signedMessage())).signature);
});

test('a signature from another account is refused as setup', async () => {
  const { fetch } = signingCdp(OTHER_KEY);
  await assert.rejects(coinbaseSigner(opts(fetch)).sign(await signedMessage()), (err) => err.reason === 'setup' && /recovers to .* not PAYER_ADDRESS/.test(err.message));
});

const refusals = [
  [401, { errorType: 'unauthorized', errorMessage: 'Wallet authentication error.' }, 'setup', /refused the API key or the wallet secret/],
  [404, { errorType: 'not_found', errorMessage: 'EVM account with the given address not found.' }, 'setup', /no server account at PAYER_ADDRESS/],
  [403, { errorType: 'policy_violation', errorMessage: 'Request rejected by policy.' }, 'setup', /policy refused the deposit/],
  [403, { errorType: 'forbidden', errorMessage: 'Forbidden' }, 'setup', /API key's permissions/],
  [429, { errorType: 'rate_limit_exceeded', errorMessage: 'Too many requests' }, undefined, /rate limiting/],
  [500, { errorType: 'internal_server_error', errorMessage: 'oops' }, undefined, /Coinbase is failing/],
  [400, { errorType: 'invalid_request', errorMessage: 'bad' }, undefined, /Coinbase refused the request \(400 invalid_request: bad\)/],
];
for (const [status, body, reason, message] of refusals) {
  test(`a ${status} ${body.errorType} answer: ${message}`, async () => {
    const { fetch } = fakeCdp(() => json(status, body));
    const err = await coinbaseSigner(opts(fetch)).sign(await signedMessage()).catch((e) => e);
    assert.match(err.message, message);
    assert.match(err.message, /nothing was signed or submitted/);
    assert.equal(err.reason, reason);
  });
}

test('an answer that is not CDP-shaped reads as Coinbase or the network failing', async () => {
  const { fetch } = fakeCdp(() => new Response('<html>bad gateway</html>', { status: 502 }));
  await assert.rejects(coinbaseSigner(opts(fetch)).sign(await signedMessage()), /Coinbase or the network is failing \(502\)/);
});

test('a quote window that runs out says so', async () => {
  const fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await assert.rejects(coinbaseSigner(opts(fetch, { deadlineAt: Date.now() + 50 })).sign(await signedMessage()), /the quote window ran out waiting for Coinbase/);
});

test('the wallet adapter loads the account from the env and refuses a missing key as setup', () => {
  const cfg = (env) => ({ env, sourceAsset: TEST_SOURCE_ASSET });
  const loaded = coinbaseWallet.load(cfg({ ...keys.env, PAYER_ADDRESS: ACCOUNT }));
  assert.equal(loaded.address, ACCOUNT);
  assert.equal(loaded.signer.network, ARBITRUM);
  assert.equal(coinbaseWallet.address(cfg({ PAYER_ADDRESS: ACCOUNT })), ACCOUNT);
  assert.throws(() => coinbaseWallet.load(cfg({ ...keys.env, PAYER_ADDRESS: ACCOUNT, CDP_WALLET_SECRET: '' })), (err) => err.reason === 'setup' && /CDP_WALLET_SECRET is not set/.test(err.message));
  assert.throws(() => coinbaseWallet.load(cfg(keys.env)), (err) => err.reason === 'setup' && /PAYER_ADDRESS is not set/.test(err.message));
});
