// Test fixtures shaped like production: the 402s saved from the real merchants, and a
// FulfillmentAuthorization envelope built the way the settler builds it (its eip3009MessagePrehash
// and authorization envelope), signed by a
// test key that holds nothing on any chain. Never an anvil default account: those carry EIP-7702
// code on Base mainnet.
import { readFileSync } from 'node:fs';
import { Wallet, TypedDataEncoder, getAddress, keccak256, toUtf8Bytes } from 'ethers';
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { x402Binding, x402Merchant, decode402 } from '../merchants/x402-standard-scheme/x402-merchant.mjs';
import { privyWalletAdmin } from '../wallets/privy/privy-wallet-admin.mjs';
import { createKeyFiles, readKeyFile } from '../wallets/privy/privy-auth.mjs';

/** A PRIVY_KEYS_DIR with a wallet admin's and an agent's key, made once per test file, and its agent's key. */
export const TEST_KEYS_DIR = path.join(mkdtempSync(path.join(tmpdir(), 'kit-keys-')), 'privy');
createKeyFiles(TEST_KEYS_DIR);
export const TEST_AGENT = readKeyFile(path.join(TEST_KEYS_DIR, 'agent.key'));

/** The mainnet fulfillment proxy that can authorize (the demo names it through FULFILLMENT_PROXY). */
export const FULFILLMENT_PROXY_0X1FAF = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932';

/**
 * The deposit's parties on Base and Arbitrum mainnet, as production's /v1/defaults returns them
 * (test/fixtures/defaults-eip155-*.json): the test stack's depositPins.
 */
export const PRODUCTION_DEPOSIT_PINS = Object.freeze({
  escrow: '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0',
  reserver: '0xA8062A58adBF640D4eA994da355C124F5866720C',
  releaser: '0x27050EE47befC43F4dF7807a7AA8073039e5fa89',
});

/**
 * One-field changes to the deposit typed data the Privy signer sends, each of which the agent's policy
 * must deny: privy-policy.test.mjs checks them against its stand-in, privy-live.test.mjs against Privy.
 */
export const DEPOSIT_TWEAKS = Object.freeze({
  'another spender': (td) => (td.message.spender = '0x000000000000000000000000000000000000dEaD'),
  'another token': (td) => (td.message.permitted.token = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'),
  'more than the cap': (td) => (td.message.permitted.amount = '101001'),
  'another reserver': (td) => (td.message.witness.reserver = '0x000000000000000000000000000000000000bEEF'),
  'another releaser': (td) => (td.message.witness.releaser = '0x000000000000000000000000000000000000bEEF'),
  'another chain': (td) => (td.domain.chainId = 8453),
  'another contract': (td) => (td.domain.verifyingContract = '0x1111111111111111111111111111111111111111'),
  'other types': (td) => td.types.DepositWitness.reverse(),
});

// The stack the kit's tests pay with, the one the saved fixtures were recorded on: a wallet on Arbitrum
// paying merchants on Base in USDC, at most 0.10 USDC a payment.
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const TEST_SOURCE = Object.freeze({
  network: 'eip155:42161',
  token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  symbol: 'USDC',
  decimals: 6,
  label: 'USDC on Arbitrum',
  chainName: 'Arbitrum',
  rpcSetting: 'ARBITRUM_RPC_URL',
  defaultRpc: 'https://arb1.arbitrum.io/rpc',
});
export const TEST_SOURCE_ASSET = `${TEST_SOURCE.network}/erc20:${TEST_SOURCE.token}`;
export const TEST_DESTINATION = Object.freeze({ network: 'eip155:8453', token: BASE_USDC, decimals: 6, label: 'USDC on Base', chainName: 'Base' });
export const TEST_MAX_AMOUNT = 100000n;
export const testBinding = x402Binding({ destination: TEST_DESTINATION, maxAmount: TEST_MAX_AMOUNT });

/** The wallet admin for the test stack's Privy wallet, with the demo's limits unless `over` changes them. */
export function testWalletAdmin(over = {}) {
  return privyWalletAdmin({
    ...TEST_SOURCE,
    depositPins: PRODUCTION_DEPOSIT_PINS,
    maxDeposit: testBinding.maxSourceAmount,
    typicalDeposit: 5050n,
    paymentsNeeded: 2n,
    maxBalance: 5_000_000n,
    maxGas: 1_000_000_000_000_000n,
    maxApprove: 2_000_000n,
    defaultRunsDir: path.join(tmpdir(), 'kit-test-runs'),
    ...over,
  });
}

/**
 * The purchase flow's cfg for the test stack, from settings in the environment's shape (GATEWAY_URL,
 * FULFILLMENT_PROXY, BASE_RPC_URLS, PAY_X402_RUNS), paying with `wallet`.
 */
export function testPurchaseConfig(env, { wallet, resumeCommand = 'test resume', merchant = {} } = {}) {
  return {
    gateway: env.GATEWAY_URL,
    proxy: env.FULFILLMENT_PROXY,
    sourceAsset: env.SOURCE_ASSET ?? TEST_SOURCE_ASSET,
    depositPins: PRODUCTION_DEPOSIT_PINS,
    sourceLabel: env.SOURCE_LABEL ?? TEST_SOURCE.label,
    runsDir: env.PAY_X402_RUNS ?? mkdtempSync(path.join(tmpdir(), 'kit-runs-')),
    resumeCommand,
    merchant: x402Merchant({ destination: TEST_DESTINATION, maxAmount: TEST_MAX_AMOUNT, rpcs: env.BASE_RPC_URLS ? env.BASE_RPC_URLS.split(',') : ['http://127.0.0.1:9'], ...merchant }),
    wallet,
    env,
  };
}
export const TEST_SETTLER_KEY = keccak256(toUtf8Bytes('demo test settler, holds nothing'));
export const testSettler = new Wallet(TEST_SETTLER_KEY);

const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

/** The saved 402 of a merchant, decoded the way the x402 merchant adapter decodes it. */
export function saved402(name) {
  return decode402(JSON.parse(readFileSync(new URL(`./fixtures/${name}-402.json`, import.meta.url), 'utf8')));
}

/** The exact Base USDC entry of a saved 402, as the merchant sent it. */
export function baseEntry(paymentRequired) {
  return paymentRequired.accepts.find((a) => a.network === 'eip155:8453' && a.scheme === 'exact');
}

/**
 * A fulfillment_authorization envelope for `entry`, signed by `signer`. Overrides change the
 * message or the domain before signing, so a test can build the mismatch it names.
 */
export async function authorizationFor(entry, { signer = testSettler, validBefore, message = {}, domain = {} } = {}) {
  const fullDomain = {
    name: entry.extra.name,
    version: entry.extra.version,
    chainId: 8453,
    verifyingContract: getAddress(entry.asset),
    ...domain,
  };
  const fullMessage = {
    from: signer.address,
    // The settler signs ethers.getAddress(recipient): always checksummed.
    to: getAddress(entry.payTo),
    value: BigInt(entry.amount),
    validAfter: 0n,
    validBefore: BigInt(validBefore),
    nonce: keccak256(toUtf8Bytes(`quote ${entry.payTo} ${validBefore}`)),
    ...message,
  };
  const signature = await signer.signTypedData(fullDomain, TYPES, fullMessage);
  const prehash = JSON.stringify({
    domain: fullDomain,
    types: TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: fullMessage.from,
      to: fullMessage.to,
      value: fullMessage.value.toString(),
      validAfter: fullMessage.validAfter.toString(),
      validBefore: fullMessage.validBefore.toString(),
      nonce: fullMessage.nonce,
    },
  });
  return {
    '@context': ['https://schemas.atum.xyz/contexts/fulfillment-authorization/v1', 'https://w3id.org/security/suites/secp256k1recovery-2020/v2'],
    type: 'FulfillmentAuthorization',
    version: '1.0',
    scheme: 'EIP-3009',
    authorization: {
      message: TypedDataEncoder.hash(fullDomain, TYPES, fullMessage),
      message_prehash: prehash,
      signature,
    },
    fulfillment_quote_json: '{}',
    evidence: { transaction_id: `0x${'ab'.repeat(32)}`, log_index: 0 },
    proof: { type: 'EcdsaSecp256k1RecoverySignature2020', created: '2026-11-19T12:00:00Z', verificationMethod: 'did:test', proofPurpose: 'assertionMethod', jws: 'x..y' },
  };
}

const PAYER = '0x4D1B67108f3055E5c878212B937ADE895f299A63';
const ON_CHAIN_USDC = { name: 'USD Coin', version: '2' };

// The recorded production /v1/defaults for Arbitrum, in the shape resolvedDefaults takes, so the
// real client builds the request offline.
const arbitrum = JSON.parse(readFileSync(new URL('./fixtures/defaults-eip155-42161.json', import.meta.url), 'utf8'));
export const ARBITRUM_DEFAULTS = {
  escrowContract: arbitrum.escrow_contract,
  quoteSelector: arbitrum.quote_selector,
  fulfillmentVerifierAccount: arbitrum.fulfillment_verifier.account,
  fulfillmentVerifierEndpoint: arbitrum.fulfillment_verifier.endpoint,
  fulfillmentProxy: arbitrum.fulfillment_proxy,
  depositRequestHashVersions: arbitrum.deposit_request_hash_versions,
};

/** The request the real client prepares offline for `merchant`'s entry, paid by `payer`. */
export async function preparedFor(merchant, over = {}, { payer = PAYER } = {}) {
  const params = { ...testBinding.paymentParams(baseEntry(saved402(merchant)), { payer, requestId: 'pay-x402-test', token: ON_CHAIN_USDC, proxy: FULFILLMENT_PROXY_0X1FAF, sourceAsset: TEST_SOURCE_ASSET }), ...over };
  params.resolvedDefaults = { source: ARBITRUM_DEFAULTS, ...params.resolvedDefaults };
  return new PaymentGatewayClient({ BASE: 'http://127.0.0.1:9' }).preparePaymentRequest(params);
}

/**
 * One local server that plays the merchant (the saved you.com 402 at /item), the RPCs at /rpc (Base
 * USDC's name and version, and the demo wallet on Arbitrum holding `usdc` with as much allowed to
 * Permit2), the gateway (defaults, the quote `quote` asks for, and `statuses` by payment id) and a
 * Privy at /privy/ that refuses every credential, or signs with `privyKey` when given one. A POST of
 * a payment answers what `onSubmit` returns (404 without it). The merchant waits for `hold402` (a
 * promise) before it answers. `defaultsOver` replaces fields of every chain's defaults, for a wrong
 * gateway. `submitAnswer(body)` and `resolveAnswer(requestId)` answer a POST of a payment and a
 * lookup by request id with any { status, body } (the lookup is 404 without it).
 * `requests` records what reached it: { method, path, body, headers }.
 */
export async function stubWorld({ statuses = {}, quote = 'ok', usdc = 1_000_000n, privyKey, onSubmit, hold402, defaultsOver = {}, submitAnswer, resolveAnswer } = {}) {
  const { createServer } = await import('node:http');
  const { AbiCoder } = await import('ethers');
  const saved = JSON.parse(readFileSync(new URL('./fixtures/you-402.json', import.meta.url), 'utf8'));
  const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
  const defaults = { 'eip155:42161': fixture('defaults-eip155-42161.json'), 'eip155:8453': fixture('defaults-eip155-8453.json') };
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, path: url.pathname, body, headers: req.headers });
    const send = (status, value, headers = { 'content-type': 'application/json' }) => {
      res.writeHead(status, headers);
      res.end(typeof value === 'string' ? value : JSON.stringify(value));
    };
    if (url.pathname === '/item') {
      await hold402;
      return send(402, saved.body, { 'content-type': saved.headers['content-type'], 'payment-required': saved.headers['payment-required'] });
    }
    if (url.pathname === '/rpc') {
      const reply = (result) => send(200, { jsonrpc: '2.0', id: body.id, result });
      // The demo wallet as wallet-admin reads it: no code, a little ETH, `usdc`, as much allowed to Permit2.
      if (body.method === 'eth_getCode') return reply('0x');
      if (body.method === 'eth_getBalance') return reply('0x1c6bf52634000');
      // Base's latest block, at the local clock.
      if (body.method === 'eth_getBlockByNumber') return reply({ timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` });
      const data = body.params[0].data;
      if (data.startsWith('0x70a08231') || data.startsWith('0xdd62ed3e')) return reply(AbiCoder.defaultAbiCoder().encode(['uint256'], [usdc]));
      // name() and version() of Base USDC, the only reads the purchase flow makes before signing.
      return reply(AbiCoder.defaultAbiCoder().encode(['string'], [data === '0x06fdde03' ? 'USD Coin' : '2']));
    }
    if (url.pathname === '/v1/defaults') return send(200, { ...(defaults[url.searchParams.get('chain_id')] ?? defaults['eip155:8453']), ...defaultsOver });
    if (url.pathname === '/v1/payments/quote-requests' && req.method === 'POST') {
      // quote: 'ok' (the saved quote), 'none' (no settler quoted) or 'error' (the gateway fails).
      if (quote === 'error') return send(500, { error: 'internal' });
      if (quote === 'none') return send(200, { status: 'collecting', fulfillment_amount: '5000', quotes: [], decline_summary: [{ reason: 'NO_ROUTE', count: 2 }] });
      return send(200, fixture('quote-arbitrum-usdc-5000.json').answer.body);
    }
    if (url.pathname.startsWith('/privy/')) {
      if (!privyKey) return send(401, { error: 'Invalid app ID or app secret.' });
      const { privateKeyToAccount } = await import('viem/accounts');
      const td = body.params.typed_data;
      const signature = await privateKeyToAccount(privyKey).signTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message });
      return send(200, { data: { signature } });
    }
    if (url.pathname === '/v1/payments' && req.method === 'POST' && submitAnswer) {
      const answer = await submitAnswer(body);
      return send(answer.status, answer.body);
    }
    if (url.pathname === '/v1/payments' && req.method === 'POST' && onSubmit) return send(202, await onSubmit(body));
    if (url.pathname === '/v1/payments/resolve' && resolveAnswer) {
      const answer = await resolveAnswer(url.searchParams.get('request_id'));
      return send(answer.status, answer.body);
    }
    const status = url.pathname.match(/^\/v1\/payments\/([^/]+)\/status$/);
    if (status) return statuses[status[1]] ? send(200, statuses[status[1]]) : send(404, { error_code: 'NOT_FOUND' });
    send(404, { error_code: 'NOT_FOUND', path: url.pathname });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, merchantUrl: `${url}/item`, rpcUrl: `${url}/rpc`, requests, close: () => server.close() };
}

/**
 * A local merchant where every path but /elsewhere answers a 302 to /elsewhere, which answers
 * `elsewhere` ({ status, headers, body }). `hits` records each request's path and headers.
 */
export async function redirectingMerchant(elsewhere = { status: 200, headers: {}, body: 'ok' }) {
  const { createServer } = await import('node:http');
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, headers: req.headers });
    if (req.url === '/elsewhere') return res.writeHead(elsewhere.status, elsewhere.headers).end(elsewhere.body);
    res.writeHead(302, { location: '/elsewhere' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => server.close() };
}

/** Runs `fn` with console.log and console.error captured; returns its value and every line printed. */
export async function captured(fn) {
  const lines = [];
  const { log, error } = console;
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try {
    return { value: await fn(lines), lines };
  } finally {
    Object.assign(console, { log, error });
  }
}
