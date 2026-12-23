// Tests for wallet-admin: the demo wallet's state, checks, and the one-time Permit2 approve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRIVY_TIMEOUT_MS, PERMIT2 } from './privy-wallet-admin.mjs';
import { testWalletAdmin, TEST_SOURCE } from '../../test/test-support.mjs';
import { fakePrivyApi } from '../../test/fake-privy.mjs';

const { walletReport, readWallet, approve, adminConfig, main, setUpWallet, jsonRpc } = testWalletAdmin();
const ARBITRUM_USDC = TEST_SOURCE.token;
import { chmodSync, mkdtempSync, readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { authorizationKey, createKeyFiles, newAuthorizationKey, publicKeyOf, readKeyFiles } from './privy-auth.mjs';
import { tmpdir } from 'node:os';
import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { Interface } from 'ethers';
import { createServer } from 'node:http';

// A healthy demo wallet: 1 USDC, 1 USDC allowed to Permit2, a little ETH, no code.
const healthy = { code: '0x', eth: 500_000_000_000_000n, usdc: 1_000_000n, allowance: 1_000_000n };

test('a healthy wallet reports its balances, how many payments it covers, and no problems', () => {
  const { lines, problems } = walletReport(healthy);

  assert.deepEqual(problems, []);
  assert.ok(lines.includes('USDC 1.0, Permit2 allowance 1.0, ETH 0.0005'), lines.join('\n'));
  // A you.com payment takes at most 5050 (fulfillment 5000 plus 1%): 1_000_000 / 5050 = 198.
  assert.ok(lines.includes('covers 198 payments at the demo price'), lines.join('\n'));
});

// Each check, at its bound and one unit past it.
const cases = [
  ['code on the wallet', { code: '0xef0100' + '11'.repeat(20) }, /has contract code/],
  ['2 payments covered is enough', { usdc: 10_100n, allowance: 10_100n }, null],
  ['under 2 payments by balance', { usdc: 10_099n }, /covers 1 payments, the demo needs 2/],
  ['under 2 payments by allowance', { allowance: 10_099n }, /covers 1 payments, the demo needs 2/],
  ['5 USDC is the most it should hold', { usdc: 5_000_000n }, null],
  ['over 5 USDC', { usdc: 5_000_001n }, /holds more than 5 USDC/],
  ['0.001 ETH is the most it should hold', { eth: 1_000_000_000_000_000n }, null],
  ['over 0.001 ETH', { eth: 1_000_000_000_000_001n }, /holds more than 0.001 ETH/],
  ['an allowance of 2 USDC is the most approve grants', { allowance: 2_000_000n }, null],
  ['an allowance above 2 USDC', { allowance: 2_000_001n }, /Permit2 allowance is above 2 USDC/],
];
for (const [name, over, problem] of cases) {
  test(`walletReport: ${name}`, () => {
    const { problems } = walletReport({ ...healthy, ...over });
    if (problem) {
      assert.equal(problems.length, 1, problems.join('; '));
      assert.match(problems[0], problem);
    } else {
      assert.deepEqual(problems, []);
    }
  });
}

const WALLET = '0x85A0bcaA77C855A0F48f0c589642F35062A47F85';
const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;

// A fake JSON-RPC answering the four reads readWallet makes, by method and calldata.
function fakeRpc({ code = '0x', eth = 1n, usdc = 2n, allowance = 3n } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'eth_getCode') return code;
    if (method === 'eth_getBalance') return `0x${eth.toString(16)}`;
    const { to, data } = params[0];
    assert.equal(to, ARBITRUM_USDC);
    if (data.startsWith('0x70a08231')) return word(usdc);
    if (data.startsWith('0xdd62ed3e')) return word(allowance);
    throw new Error(`unexpected call ${method} ${data}`);
  };
  return { rpc, calls };
}

test('readWallet reads the code, ETH, USDC and the Permit2 allowance of the address', async () => {
  const { rpc, calls } = fakeRpc({ code: '0x', eth: 7n, usdc: 1_000_000n, allowance: 990_000n });

  assert.deepEqual(await readWallet(rpc, WALLET), { code: '0x', eth: 7n, usdc: 1_000_000n, allowance: 990_000n });
  const allowanceCall = calls.find((c) => c.params[0]?.data?.startsWith('0xdd62ed3e'));
  assert.equal(allowanceCall.params[0].data, `0xdd62ed3e${WALLET.slice(2).toLowerCase().padStart(64, '0')}${PERMIT2.slice(2).toLowerCase().padStart(64, '0')}`);
  assert.ok(calls.every((c) => c.params.at(-1) === 'latest'));
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TX_HASH = `0x${'aa'.repeat(32)}`;

// The wallet admin's key, as readKeyFile reads it.
const ADMIN = (() => {
  const pair = newAuthorizationKey();
  return { file: '/keys/admin.key', key: authorizationKey(pair.privateKey), publicKey: pair.publicKey };
})();

// A fake Privy: GET /v1/wallets/<id> answers the wallet, owned as setup leaves it, POST .../rpc a sent transaction.
function fakePrivy({ address = WALLET } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith('/rpc')) return json(200, { method: 'eth_sendTransaction', data: { hash: TX_HASH, caip2: 'eip155:42161' } });
    return json(200, { id: 'wallet-1', address, chain_type: 'ethereum', owner_id: 'quorum-admin' });
  };
  return { fetch, calls, sends: () => calls.filter((c) => c.url.endsWith('/rpc')) };
}

const privyOpts = (fetch) => ({ apiUrl: 'https://api.privy.io', appId: 'app-1', walletId: 'wallet-1', authorization: 'Basic secret', fetch });

test('approve sends one USDC approve(Permit2, amount) from the Privy wallet on Arbitrum when the allowance is short', async () => {
  const privy = fakePrivy();
  const { rpc } = fakeRpc({ allowance: 0n });

  const out = await approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n });

  assert.deepEqual(out, { sent: true, hash: TX_HASH });
  const [send] = privy.sends();
  assert.equal(send.url, 'https://api.privy.io/v1/wallets/wallet-1/rpc');
  assert.equal(send.body.method, 'eth_sendTransaction');
  assert.equal(send.body.caip2, 'eip155:42161');
  assert.equal(send.body.params.transaction.to, ARBITRUM_USDC);
  const [spender, amount] = new Interface(['function approve(address,uint256)']).decodeFunctionData('approve', send.body.params.transaction.data);
  assert.equal(spender, PERMIT2);
  assert.equal(amount, 1_000_000n);
  assert.equal(send.init.headers.authorization, 'Basic secret');
  assert.equal(send.init.headers['privy-app-id'], 'app-1');
  assert.match(send.init.headers['privy-idempotency-key'], /^atum-demo-approve-[0-9a-f-]{36}$/);
  assert.ok(send.init.headers['privy-authorization-signature']);
});

// Without an owner, the app secret alone could change the allowance: approve belongs to the wallet admin's key.
test('approve refuses a Privy wallet with no owner, before reading or sending', async () => {
  const { rpc, calls } = fakeRpc({ allowance: 0n });
  const fetch = async () => json(200, { id: 'wallet-1', address: WALLET, owner_id: null });
  await assert.rejects(approve({ rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /the Privy wallet has no owner, so the app secret alone could change its allowance: run wallet-admin setup first; nothing was sent/);
  assert.equal(calls.length, 0);
});

// The agent's key is a signer too: Privy refuses its approve by the agent's policy (privy-policy.test.mjs).
test('on a wallet setup made, approve is signed by the wallet\'s owner, and refused when signed with a key the wallet doesn\'t know', async () => {
  const api = fakePrivyApi({ wallet: { ...PRIVY_WALLET, id: 'wallet-1' }, policies: { [OLD_POLICY.id]: OLD_POLICY } });
  const keys = setupKeys();
  await setUpWallet({ privy: privyOpts(api.fetch), payer: WALLET, keys });

  assert.equal((await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(api.fetch), payer: WALLET, admin: keys.admin, amount: 1_000_000n })).sent, true);
  assert.deepEqual(api.rpcs.map((c) => c.signer), [api.state.wallets['wallet-1'].owner_id]);

  const err = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(api.fetch), payer: WALLET, admin: { ...ADMIN, file: keys.admin.file }, amount: 1_000_000n }).catch((e) => e);
  assert.match(err.message, /^Privy refused the approve's signature \(401 unauthorized: Invalid authorization signature\): the wallet's owner must be the wallet admin's key \(.*admin\.key\); check it with status$/);
  assert.equal(api.rpcs.length, 1);
});

test('approve sends nothing when the allowance is already the amount', async () => {
  const privy = fakePrivy();
  const { rpc } = fakeRpc({ allowance: 1_000_000n });

  assert.deepEqual(await approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), { sent: false, reason: 'the Permit2 allowance is already 1.0 USDC' });
  assert.equal(privy.sends().length, 0);
});

// The allowance it checks must be the one it sends from: the Privy wallet's address is PAYER_ADDRESS.
test('approve refuses when the Privy wallet is not at PAYER_ADDRESS, before reading or sending', async () => {
  const other = '0x1111111111111111111111111111111111111111';
  const privy = fakePrivy({ address: other });
  const { rpc, calls } = fakeRpc({ allowance: 5_000_000n });

  await assert.rejects(approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), new RegExp(`PRIVY_WALLET_ID wallet-1 is ${other}, not PAYER_ADDRESS ${WALLET}`));
  assert.equal(privy.sends().length, 0);
  assert.equal(calls.length, 0);
  assert.equal(privy.calls[0].url, 'https://api.privy.io/v1/wallets/wallet-1');
});

// The cap bounds the total that Permit2 signatures from this wallet can pull, whatever amount each names;
// the balance limit in walletReport is what bounds a leaked credential.
test('approve takes up to 2 USDC', async () => {
  const privy = fakePrivy();
  assert.equal((await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 2_000_000n })).sent, true);
});

test('approve refuses more than 2 USDC, before calling anything', async () => {
  const privy = fakePrivy();
  const { rpc, calls } = fakeRpc({ allowance: 0n });

  await assert.rejects(approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 2_000_001n }), /refusing to approve more than 2 USDC: the wallet's policy allows no more/);
  assert.equal(privy.calls.length + calls.length, 0);
});

// No answer means the transaction may be out: the retry reuses the key, so Privy replays the first
// send instead of sending a second (Privy caches an idempotency key for 24 h).
test('approve retries a send that got no answer with the same idempotency key', async () => {
  const privy = fakePrivy();
  let failed = false;
  const fetch = async (url, init) => {
    if (url.endsWith('/rpc') && !failed) {
      failed = true;
      privy.calls.push({ url, init, body: JSON.parse(init.body) });
      throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    }
    return privy.fetch(url, init);
  };

  const out = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n });

  assert.deepEqual(out, { sent: true, hash: TX_HASH });
  const keys = privy.sends().map((c) => c.init.headers['privy-idempotency-key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

// The retry inherits the first send's doubt: a refusal seen only on the retry (say, the first request still in
// flight) does not mean nothing went out.
test('approve says the first send may be out when only the retry is refused', async () => {
  let sends = 0;
  const fetch = async (url, init) => {
    if (!url.endsWith('/rpc')) return fakePrivy().fetch(url, init);
    sends += 1;
    if (sends === 1) throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    return json(409, { error: 'request in progress', code: 'conflict' });
  };

  const err = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }).catch((e) => e);

  assert.match(err.message, /^Privy refused the retry \(409 conflict: request in progress\): the first send may be out, run status before sending again$/);
  assert.equal(sends, 2);
});

test('approve says the wallet\'s policy refused it when Privy\'s refusal names a policy', async () => {
  const fetch = async (url, init) => (url.endsWith('/rpc') ? json(403, { error: 'Request denied by policy', code: 'policy_violation' }) : fakePrivy().fetch(url, init));

  const err = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }).catch((e) => e);

  assert.match(err.message, /^Privy's policy refused the approve \(403 policy_violation: Request denied by policy\): the wallet's policy allows only approve\(Permit2\) of at most 2 USDC; check it with status$/);
});

// A seen answer is final: Privy caches errors under the key too, so a retry would only replay it.
test('approve reports a Privy error answer without retrying', async () => {
  const privy = fakePrivy();
  const fetch = async (url, init) => (url.endsWith('/rpc') ? (privy.calls.push({ url, init }), json(400, { error: 'insufficient funds for gas', code: 'invalid_data' })) : privy.fetch(url, init));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /Privy refused the approve \(400 invalid_data: insufficient funds for gas\): check the ETH balance with status/);
  assert.equal(privy.sends().length, 1);
});

test('adminConfig takes the address, RPC, gateway, runs dir and Privy settings from the env', () => {
  const cfg = adminConfig({
    PAYER_ADDRESS: WALLET,
    ARBITRUM_RPC_URL: 'https://arb.example/rpc',
    GATEWAY_URL: 'https://gw.example',
    PAY_X402_RUNS: '/tmp/runs',
    PRIVY_APP_ID: 'app-env',
    PRIVY_WALLET_ID: 'wallet-env',
    PRIVY_AUTHORIZATION: 'Basic env',
    PRIVY_API_URL: 'http://127.0.0.1:9',
  });

  assert.equal(cfg.payer, WALLET);
  assert.equal(cfg.rpcUrl, 'https://arb.example/rpc');
  assert.equal(cfg.gateway, 'https://gw.example');
  assert.equal(cfg.runsDir, '/tmp/runs');
  assert.deepEqual(cfg.privy(), { apiUrl: 'http://127.0.0.1:9', appId: 'app-env', walletId: 'wallet-env', authorization: 'Basic env' });
});

test('adminConfig needs only PAYER_ADDRESS for balance, and the Privy settings only when asked for', () => {
  const cfg = adminConfig({ PAYER_ADDRESS: WALLET });

  assert.equal(cfg.rpcUrl, 'https://arb1.arbitrum.io/rpc');
  assert.throws(() => cfg.privy(), /PRIVY_APP_ID is not set/);
  assert.throws(() => adminConfig({}), /PAYER_ADDRESS is not set/);
});

// As created and read live on 2026-11-20, then given the earlier demo policy: ownerless, no signers.
const PRIVY_WALLET = { id: 'k1xub75teave2ignq0ze84hx', address: WALLET, chain_type: 'ethereum', owner_id: null, additional_signers: [], policy_ids: ['tb54eps4z44ed0jepousxi4n'] };
const OLD_POLICY = { id: PRIVY_WALLET.policy_ids[0], owner_id: null, version: '1.0', name: 'Atum demo wallet: Permit2 deposits and the approve', chain_type: 'ethereum', rules: [] };

test('approve reports a refused wallet read as such, and sends nothing', async () => {
  const sends = [];
  const fetch = async (url, init) => (url.endsWith('/rpc') ? (sends.push(url), json(200, {})) : json(401, { error: 'Invalid app ID or app secret.' }));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /Privy refused the wallet read \(401: Invalid app ID or app secret\.\)/);
  assert.equal(sends.length, 0);
});

test('approve says the transaction may be out when both sends get no answer', async () => {
  const privy = fakePrivy();
  const fetch = async (url, init) => {
    if (url.endsWith('/rpc')) throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    return privy.fetch(url, init);
  };

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /no answer from Privy for the approve \(fetch failed: socket hang up\): it may be out, run status before sending again/);
});

// Never follow a redirect with the credential. Real fetch against local servers.
test('approve does not follow a redirect from the wallet read', async () => {
  let elsewhereHits = 0;
  const elsewhere = createServer((req, res) => {
    elsewhereHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ address: WALLET }));
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  const redirecting = createServer((req, res) => res.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}${req.url}` }).end());
  await new Promise((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  try {
    const privy = { ...privyOpts(globalThis.fetch), apiUrl: `http://127.0.0.1:${redirecting.address().port}` };
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy, payer: WALLET, admin: ADMIN, amount: 1_000_000n }));
    assert.equal(elsewhereHits, 0);
  } finally {
    redirecting.close();
    elsewhere.close();
  }
});

// A Privy call that never answers: it rejects only when its signal aborts, as real fetch does.
const hangs = (url, init) => new Promise((resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)));

test('approve gives up on a hung send after its timeout, retries once with the same key, then says it may be out', { timeout: 5000 }, async () => {
  const privy = fakePrivy();
  const keys = [];
  const fetch = (url, init) => (url.endsWith('/rpc') ? (keys.push(init.headers['privy-idempotency-key']), hangs(url, init)) : privy.fetch(url, init));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: { ...privyOpts(fetch), timeoutMs: 50 }, payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /no answer from Privy for the approve .*it may be out, run status before sending again/);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('a hung wallet read times out', { timeout: 5000 }, async () => {
  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: { ...privyOpts(hangs), timeoutMs: 50 }, payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /no answer from Privy for the wallet read within 0.05 s: re-run/);
});

test('Privy calls in wallet-admin time out after 30 s by default', () => {
  assert.equal(PRIVY_TIMEOUT_MS, 30_000);
});

// status says to approve less when the allowance is above the cap: approve must be able to lower it.
test('approve lowers an allowance that is above the cap', async () => {
  const privy = fakePrivy();
  const out = await approve({ rpc: fakeRpc({ allowance: 3_000_000n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n });
  assert.equal(out.sent, true);
  assert.equal(privy.sends().length, 1);
});

// --amount is the allowance to set, not a minimum: lower, higher and 0 (a revoke) are all sent as given.
const approvedAmount = (send) => new Interface(['function approve(address,uint256)']).decodeFunctionData('approve', send.body.params.transaction.data)[1];
for (const [name, allowance, amount] of [
  ['lowers an allowance within the cap to the amount', 2_000_000n, 1_000_000n],
  ['revokes the allowance with --amount 0', 1_000_000n, 0n],
  ['raises an allowance to the amount', 1_000_000n, 2_000_000n],
]) {
  test(`approve ${name}`, async () => {
    const privy = fakePrivy();
    assert.equal((await approve({ rpc: fakeRpc({ allowance }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount })).sent, true);
    assert.deepEqual(privy.sends().map(approvedAmount), [amount]);
  });
}

test('approve sends nothing when the allowance is already 0 and --amount is 0', async () => {
  const privy = fakePrivy();
  assert.deepEqual(await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, admin: ADMIN, amount: 0n }), { sent: false, reason: 'the Permit2 allowance is already 0.0 USDC' });
  assert.equal(privy.sends().length, 0);
});

// An answer that doesn't confirm the send (an edge error page, no hash) may still mean it went out.
for (const [name, answer] of [
  ['a 502 page', () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
  ['a JSON 503', () => json(503, { error: 'Service unavailable' })],
  ['a 200 without a hash', () => json(200, { data: {} })],
]) {
  test(`approve on ${name} says the approve may be out`, async () => {
    const privy = fakePrivy();
    const fetch = async (url, init) => (url.endsWith('/rpc') ? answer() : privy.fetch(url, init));
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, admin: ADMIN, amount: 1_000_000n }), /Privy did not confirm the approve \(\d+\): it may be out, run status before sending again/);
  });
}

test('approve does not follow a redirect from the send', async () => {
  let elsewhereHits = 0;
  const elsewhere = createServer((req, res) => {
    elsewhereHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { hash: TX_HASH } }));
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  const privyServer = createServer((req, res) => {
    if (req.url.endsWith('/rpc')) return res.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}/rpc` }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ address: WALLET }));
  });
  await new Promise((resolve) => privyServer.listen(0, '127.0.0.1', resolve));
  try {
    const privy = { ...privyOpts(globalThis.fetch), apiUrl: `http://127.0.0.1:${privyServer.address().port}` };
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy, payer: WALLET, admin: ADMIN, amount: 1_000_000n }));
    assert.equal(elsewhereHits, 0);
  } finally {
    privyServer.close();
    elsewhere.close();
  }
});

const erc20 = new Interface(['function allowance(address owner, address spender) view returns (uint256)']);

// The shell of wallet-admin, through a local stub that plays the Arbitrum RPC and the gateway, and with
// `privy: true` the Privy API under /privy: the wallet, key quorums and policies (fake-privy.mjs), and
// the wallet's rpc. `rpcUp: false` makes every RPC call fail. The RPC answers `receipt` for any
// transaction, a mined success by default; null is one not mined yet.
async function statusStub({ rpcUp = true, statuses = {}, usdc = 1_000_000n, allowance = 1_000_000n, privy = false, receipt = { blockNumber: '0x10', status: '0x1' } } = {}) {
  const api = fakePrivyApi({ wallet: { ...PRIVY_WALLET, id: 'wallet-1' }, policies: { [OLD_POLICY.id]: OLD_POLICY } });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const answer = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const status = req.url.match(/^\/v1\/payments\/([^/]+)\/status$/);
    if (req.method === 'GET' && status) {
      const body = statuses[status[1]];
      return answer(body ? 200 : 404, body ?? { error: 'Payment not found' });
    }
    if (privy && req.url.startsWith('/privy/v1/')) {
      const got = await api.fetch(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, ...(raw ? { body: raw } : {}) });
      return answer(got.status, await got.json());
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      if (!rpcUp) {
        res.writeHead(503);
        return res.end('down');
      }
      const { id, method, params } = JSON.parse(raw);
      const call = method === 'eth_call' && params[0].data.slice(0, 10);
      const result =
        method === 'eth_getCode' ? '0x'
        : method === 'eth_getBalance' ? '0x1c6bf52634000'
        : method === 'eth_getTransactionReceipt' ? receipt
        : call === erc20.getFunction('allowance').selector ? word(allowance)
        : word(usdc);
      return answer(200, { jsonrpc: '2.0', id, result });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, privySends: api.rpcs, api, close: () => server.close() };
}

/** Runs wallet-admin's main with `env`, returning its exit code and what it printed. */
async function runMain(argv, env, receiptWait) {
  const printed = [];
  const log = console.log;
  console.log = (line) => printed.push(String(line));
  try {
    return { code: await main(argv, env, receiptWait), printed };
  } finally {
    console.log = log;
  }
}

// The wallet admin's lookup of a payment made in the agent needs only the gateway: no Privy setting on the
// laptop must not stop it from saving the refund.
test('status --payment saves a waiting refund even when the Privy settings are missing', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
    });
    const file = path.join(runsDir, 'refund-available-0xcc.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), waiting);
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: payment 0xcc is refund_available/.test(line)), printed.join('\n'));
    assert.ok(printed.some((line) => /problem: .*PRIVY_APP_ID is not set/.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

test('status --payment saves a waiting refund when Privy refuses the wallet read', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
      PRIVY_APP_ID: 'app',
      PRIVY_WALLET_ID: 'wallet',
      PRIVY_AUTHORIZATION: 'Basic bad',
      // The stub answers 404 on Privy's path, as a refused read.
      PRIVY_API_URL: stub.url,
    });
    assert.ok(existsSync(path.join(runsDir, 'refund-available-0xcc.json')));
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: the Privy wallet was not checked: something other than Privy answered the wallet read \(404\): check PRIVY_API_URL/.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

test('status --payment saves a waiting refund when the Arbitrum RPC is down', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ rpcUp: false, statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
    });
    assert.ok(existsSync(path.join(runsDir, 'refund-available-0xcc.json')));
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: the wallet on Arbitrum was not read: the Arbitrum RPC at 127\.0\.0\.1:\d+ answered \w+ with HTTP 503: /.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

// An RPC that answers with an error page names the chain, the host and the HTTP status, never the URL's
// path, where a provider's API key often sits.
for (const [name, status, type, body, problem] of [
  ['a 503 text page', 503, 'text/plain', 'down', /^the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_getBalance with HTTP 503: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$/],
  ['a 502 HTML page', 502, 'text/html', '<html>502 Bad Gateway</html>', /^the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_getBalance with HTTP 502: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$/],
  ['a 200 HTML page', 200, 'text/html', '<html>sign in</html>', /^the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_getBalance with something other than JSON-RPC: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$/],
  ['a 200 JSON null', 200, 'application/json', 'null', /^the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_getBalance with something other than JSON-RPC: /],
]) {
  test(`jsonRpc on ${name} names the chain, the host and what it answered, not the URL's path`, async () => {
    const server = createServer((req, res) => res.writeHead(status, { 'content-type': type }).end(body));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const err = await jsonRpc(`http://127.0.0.1:${server.address().port}/v2/secret-api-key`, 'eth_getBalance', []).catch((e) => e);
      assert.match(err.message, problem);
      assert.doesNotMatch(err.message, /secret-api-key/);
    } finally {
      server.close();
    }
  });
}

// A run as the purchase flow leaves it: merchant.json first, then its events, the last one `tail`.
const writeRun = (runsDir, name, events, tail = '') => {
  const dir = path.join(runsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'merchant.json'), JSON.stringify({ url: 'https://merchant.example/data' }));
  writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join('') + tail);
  return dir;
};

test('status saves the refund waiting for a run in the runs dir next to that run', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ statuses: { '0xaa': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  const dir = writeRun(runsDir, 'run-1', [{ event: 'start' }, { event: 'payment', paymentId: '0xaa' }]);
  try {
    const { code, printed } = await runMain(['status'], { PAYER_ADDRESS: WALLET, ARBITRUM_RPC_URL: `${stub.url}/rpc`, GATEWAY_URL: stub.url, PAY_X402_RUNS: runsDir });
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'refund-available.json'), 'utf8')), waiting);
    assert.ok(printed.includes(`refunds waiting: 1 (1 runs in ${runsDir}, 0 payments given)`), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

// A record cut off mid-line by a crash may hide a purchase still live: status names it for a person.
test('status refuses a run record cut off mid-line, naming its run dir', async () => {
  const stub = await statusStub();
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  writeRun(runsDir, 'run-1', [{ event: 'start' }, { event: 'payment', paymentId: '0xaa' }]);
  const cut = writeRun(runsDir, 'run-2', [{ event: 'start' }], '{"event":"payment","paym');
  try {
    const err = await runMain(['status'], { PAYER_ADDRESS: WALLET, ARBITRUM_RPC_URL: `${stub.url}/rpc`, GATEWAY_URL: stub.url, PAY_X402_RUNS: runsDir }).catch((e) => e);
    assert.equal(err.reason, 'wallet-admin');
    assert.match(err.message, new RegExp(`^the run record in ${cut} can't be read \\(.*\\); nothing more was done$`));
  } finally {
    stub.close();
  }
});

// The env for main against the stub: Arbitrum RPC and Privy both on loopback.
const stubEnv = (stub, over = {}) => ({
  PAYER_ADDRESS: WALLET,
  ARBITRUM_RPC_URL: `${stub.url}/rpc`,
  PRIVY_APP_ID: 'app-1',
  PRIVY_WALLET_ID: 'wallet-1',
  PRIVY_AUTHORIZATION: 'Basic secret',
  PRIVY_API_URL: `${stub.url}/privy`,
  PAY_X402_RUNS: mkdtempSync(path.join(tmpdir(), 'wallet-admin-')),
  PRIVY_KEYS_DIR: path.join(mkdtempSync(path.join(tmpdir(), 'wallet-admin-keys-')), 'privy'),
  ...over,
});

// Nothing lifts the 2 USDC cap: the wallet's policy would refuse more anyway.
test('approve --force is not an option, and sends nothing', async () => {
  const stub = await statusStub({ privy: true });
  try {
    await assert.rejects(runMain(['approve', '--amount', '2000001', '--force'], stubEnv(stub)), /Unknown option '--force'/);
    assert.equal(stub.privySends.length, 0);
  } finally {
    stub.close();
  }
});

// parseArgs refuses `--amount -1` and a bare `--amount` itself; `--amount=-1` reaches the check.
for (const argv of [['--amount', ''], ['--amount', '1.5'], ['--amount=-1'], ['--amount', '1e400'], ['--amount', '0x10'], []]) {
  test(`approve ${argv.join(' ') || 'without --amount'} is a usage error and sends nothing`, async () => {
    const stub = await statusStub({ privy: true });
    try {
      await assert.rejects(runMain(['approve', ...argv], stubEnv(stub)), /approve needs --amount <USDC atomic units>/);
      assert.equal(stub.privySends.length, 0);
    } finally {
      stub.close();
    }
  });
}

test('--payment with balance is refused', async () => {
  const stub = await statusStub();
  try {
    await assert.rejects(runMain(['balance', '--payment', '0xcc'], stubEnv(stub)), /--payment goes with status only/);
  } finally {
    stub.close();
  }
});

test('balance exits 0 and prints ok for a healthy wallet', async () => {
  const stub = await statusStub();
  try {
    const { code, printed } = await runMain(['balance'], stubEnv(stub));
    assert.equal(printed.at(-1), 'ok');
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

test('balance exits 1 and prints the problem for an allowance above 2 USDC', async () => {
  const stub = await statusStub({ usdc: 3_000_000n, allowance: 3_000_000n });
  try {
    const { code, printed } = await runMain(['balance'], stubEnv(stub));
    assert.ok(printed.some((line) => /problem: its Permit2 allowance is above 2 USDC/.test(line)), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('status without GATEWAY_URL exits 1 although the wallet is healthy', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { code, printed } = await runMain(['status'], stubEnv(stub));
    assert.ok(printed.some((line) => line === 'problem: set GATEWAY_URL: refunds waiting were not checked'), printed.join('\n'));
    assert.ok(!printed.includes('ok'), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

// setup and status, through the shell, against the fake Privy: keys, then setup, then status.
async function setUpThroughMain(stub, over = {}) {
  const env = stubEnv(stub, { GATEWAY_URL: stub.url, ...over });
  await runMain(['keys'], env);
  return { env, ...(await runMain(['setup'], env)) };
}

test('setup sets the wallet up, and status then finds it set up and ok', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env, code, printed } = await setUpThroughMain(stub);
    assert.equal(code, 0);
    assert.match(printed[0], /^the Privy wallet is set up: owned by the wallet admin's key \(key quorum quorum\d+\), the agent's key \(key quorum quorum\d+\) its one signer, held to the deposit-only policy policy\d+, the approve-only policy policy\d+ on the wallet$/);

    const status = await runMain(['status'], env);
    assert.ok(status.printed.some((line) => /^Privy wallet wallet-1: at PAYER_ADDRESS, owned by the wallet admin's key/.test(line)), status.printed.join('\n'));
    assert.equal(status.printed.at(-1), 'ok');
    assert.equal(status.code, 0);
  } finally {
    stub.close();
  }
});

test('setup on a wallet already set up says so and changes nothing', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env } = await setUpThroughMain(stub);
    const writes = stub.api.writes().length;
    const { code, printed } = await runMain(['setup'], env);
    assert.match(printed[0], /^the Privy wallet was already set up, nothing changed: owned by the wallet admin's key/);
    assert.equal(stub.api.writes().length, writes);
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

test('status exits 1 for the ownerless wallet the earlier demo set up', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const env = stubEnv(stub, { GATEWAY_URL: stub.url });
    await runMain(['keys'], env);
    const { code, printed } = await runMain(['status'], env);
    assert.ok(printed.includes('problem: the Privy wallet has no owner, so the app secret alone can change it: run wallet-admin setup'), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('status without the key files says to make them', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const env = stubEnv(stub, { GATEWAY_URL: stub.url });
    const { code, printed } = await runMain(['status'], env);
    assert.ok(printed.includes(`problem: the Privy wallet was not checked: there is no ${path.join(env.PRIVY_KEYS_DIR, 'admin.key')}: run wallet-admin keys first`), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('setup refuses a key file others can read, and changes nothing', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const env = stubEnv(stub);
    await runMain(['keys'], env);
    chmodSync(path.join(env.PRIVY_KEYS_DIR, 'admin.key'), 0o644);
    await assert.rejects(runMain(['setup'], env), /admin\.key can be read by others: chmod 600 /);
    assert.equal(stub.api.writes().length, 0);
  } finally {
    stub.close();
  }
});

test('balance works for a stack that pins no escrow contract; setup does not', async () => {
  const unpinned = testWalletAdmin({ depositPins: undefined });
  const stub = await statusStub({ privy: true });
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await unpinned.main(['balance'], stubEnv(stub)), 0);
    const env = stubEnv(stub);
    await unpinned.main(['keys'], env);
    await assert.rejects(unpinned.main(['setup'], env), /the stack pins no escrow contract, reserver and releaser for eip155:42161/);
    assert.equal(stub.api.writes().length, 0);
  } finally {
    console.log = log;
    stub.close();
  }
});

test('approve through the shell is signed with the wallet admin\'s key from PRIVY_KEYS_DIR', async () => {
  const stub = await statusStub({ privy: true, allowance: 0n });
  try {
    const { env } = await setUpThroughMain(stub);
    // The stub's allowance stays 0, so the report after the approve still flags it: only the send is checked.
    const { printed } = await runMain(['approve', '--amount', '1000000'], env);
    assert.match(printed[0], /^approve sent: /);
    assert.deepEqual(stub.api.rpcs.map((c) => c.signer), [stub.api.state.wallets['wallet-1'].owner_id]);
  } finally {
    stub.close();
  }
});

// From 1 USDC to 2 USDC, so the wallet's report after the approve is healthy and only the receipt decides
// the exit code.
const approveReceipt = [
  ['mined', { blockNumber: '0x10', status: '0x1' }, 0, /^approve mined in block 16$/],
  ['reverted', { blockNumber: '0x10', status: '0x0' }, 1, /^problem: the approve reverted in block 16: the allowance did not change; check the wallet with status before sending again$/],
  ['not mined', null, 1, /^problem: the approve was not mined within 0\.002 s: check it with status before sending again$/],
];
for (const [name, receipt, exit, line] of approveReceipt) {
  test(`approve through the shell ${name} exits ${exit}`, async () => {
    const stub = await statusStub({ privy: true, receipt });
    try {
      const { env } = await setUpThroughMain(stub);
      const { code, printed } = await runMain(['approve', '--amount', '2000000'], env, { reads: 2, everyMs: 1 });
      assert.match(printed[0], /^approve sent: /);
      assert.ok(printed.some((p) => line.test(p)), printed.join('\n'));
      assert.equal(code, exit, printed.join('\n'));
      if (exit) assert.ok(!printed.includes('ok'), printed.join('\n'));
    } finally {
      stub.close();
    }
  });
}

test('approve --amount 0 through the shell revokes the allowance, signed with the wallet admin\'s key', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env } = await setUpThroughMain(stub);
    const { printed } = await runMain(['approve', '--amount', '0'], env, { reads: 2, everyMs: 1 });
    assert.match(printed[0], /^approve sent: /);
    assert.deepEqual(stub.api.rpcs.map(approvedAmount), [0n]);
    assert.deepEqual(stub.api.rpcs.map((c) => c.signer), [stub.api.state.wallets['wallet-1'].owner_id]);
  } finally {
    stub.close();
  }
});

// Failed Privy calls in setup name the call.
const setupKeys = () => {
  const env = { PRIVY_KEYS_DIR: path.join(mkdtempSync(path.join(tmpdir(), 'wallet-admin-keys-')), 'privy') };
  createKeyFiles(env.PRIVY_KEYS_DIR);
  return readKeyFiles(env.PRIVY_KEYS_DIR);
};
const ownerlessApi = () => fakePrivyApi({ wallet: { ...PRIVY_WALLET, id: 'wallet-1' }, policies: { [OLD_POLICY.id]: OLD_POLICY } });

test('a hung create in setup says which Privy call got no answer', { timeout: 5000 }, async () => {
  const api = ownerlessApi();
  const fetch = (url, init) => (init?.method === 'POST' ? hangs(url, init) : api.fetch(url, init));
  await assert.rejects(setUpWallet({ privy: { ...privyOpts(fetch), timeoutMs: 50 }, payer: WALLET, keys: setupKeys() }), /no answer from Privy for the create of the key quorum "Atum demo wallet admin" within 0\.05 s: re-run/);
});

test('a refused wallet read keeps Privy\'s error code', async () => {
  const fetch = async () => json(404, { error: 'Invalid wallet id', code: 'invalid_data' });
  await assert.rejects(setUpWallet({ privy: privyOpts(fetch), payer: WALLET, keys: setupKeys() }), /Privy refused the wallet read \(404 invalid_data: Invalid wallet id\)/);
});

test('setup leaves the wallet as it was when Privy refuses a create', async () => {
  const api = ownerlessApi();
  const fetch = (url, init) => (init?.method === 'POST' && url.endsWith('/v1/policies') ? json(400, { error: 'Invalid policy', code: 'invalid_data' }) : api.fetch(url, init));
  await assert.rejects(setUpWallet({ privy: privyOpts(fetch), payer: WALLET, keys: setupKeys() }), /Privy refused the create of the agent's policy \(400 invalid_data: Invalid policy\)/);
  assert.deepEqual(api.state.wallets['wallet-1'], { ...PRIVY_WALLET, id: 'wallet-1' });
});

// keys: the wallet admin's and the agent's authorization keys, made once.
const keysEnv = () => ({ PRIVY_KEYS_DIR: path.join(mkdtempSync(path.join(tmpdir(), 'wallet-admin-keys-')), 'privy') });
const keyFile = (env, name) => path.join(env.PRIVY_KEYS_DIR, name);

test('keys makes two different P-256 keys only their owner can read, and prints only their public keys', async () => {
  const env = keysEnv();
  const { code, printed } = await runMain(['keys'], env);
  assert.equal(code, 0);
  assert.equal(statSync(env.PRIVY_KEYS_DIR).mode & 0o777, 0o700);
  const keys = ['admin.key', 'agent.key'].map((name) => {
    assert.equal(statSync(keyFile(env, name)).mode & 0o777, 0o600, name);
    const text = readFileSync(keyFile(env, name), 'utf8');
    assert.ok(!printed.join('\n').includes(text.trim().replace('wallet-auth:', '')), `${name}'s private key was printed`);
    return publicKeyOf(authorizationKey(text));
  });
  assert.notEqual(keys[0], keys[1]);
  assert.equal(printed[0], `the wallet admin's key: ${keyFile(env, 'admin.key')} (public key ${keys[0]})`);
  assert.equal(printed[1], `the agent's key: ${keyFile(env, 'agent.key')} (public key ${keys[1]})`);
  assert.match(printed[2], /^back up .*admin\.key: once it owns the Privy wallet, only it can change the wallet or its policies$/);
});

test('keys needs no wallet or Privy settings', async () => {
  const { code } = await runMain(['keys'], keysEnv());
  assert.equal(code, 0);
});

test('keys never replaces a key, and writes nothing when either is there', async () => {
  const env = keysEnv();
  await runMain(['keys'], env);
  const before = ['admin.key', 'agent.key'].map((name) => readFileSync(keyFile(env, name), 'utf8'));
  await assert.rejects(runMain(['keys'], env), /refusing to replace .*admin\.key and .*agent\.key/);
  assert.deepEqual(['admin.key', 'agent.key'].map((name) => readFileSync(keyFile(env, name), 'utf8')), before);

  const onlyAgent = keysEnv();
  mkdirSync(onlyAgent.PRIVY_KEYS_DIR);
  writeFileSync(keyFile(onlyAgent, 'agent.key'), 'kept\n');
  await assert.rejects(runMain(['keys'], onlyAgent), /refusing to replace .*agent\.key: a key Privy already knows can't be made again/);
  assert.equal(existsSync(keyFile(onlyAgent, 'admin.key')), false);
  assert.equal(readFileSync(keyFile(onlyAgent, 'agent.key'), 'utf8'), 'kept\n');
});

// An agent that runs elsewhere (Muse) makes its own key there, and the wallet admin's laptop makes only its own.
for (const [role, other] of [['agent', 'admin'], ['admin', 'agent']]) {
  test(`keys --only ${role} makes only ${role}.key, only its owner can read it, and prints only its public key`, async () => {
    const env = keysEnv();
    const { code, printed } = await runMain(['keys', '--only', role], env);
    assert.equal(code, 0);
    assert.equal(existsSync(keyFile(env, `${other}.key`)), false);
    assert.equal(statSync(env.PRIVY_KEYS_DIR).mode & 0o777, 0o700);
    assert.equal(statSync(keyFile(env, `${role}.key`)).mode & 0o777, 0o600);
    const text = readFileSync(keyFile(env, `${role}.key`), 'utf8');
    const publicKey = publicKeyOf(authorizationKey(text));
    assert.ok(!printed.join('\n').includes(text.trim().replace('wallet-auth:', '')), 'the private key was printed');
    const who = role === 'admin' ? "the wallet admin's key" : "the agent's key";
    assert.equal(printed[0], `${who}: ${keyFile(env, `${role}.key`)} (public key ${publicKey})`);
    assert.equal(printed.length, 2, printed.join('\n'));
    if (role === 'agent') assert.equal(printed[1], 'give the wallet admin only that public key: setup and status take it as PRIVY_AGENT_PUBLIC_KEY');
  });
}

test('keys --only agent never replaces agent.key, and leaves admin.key alone either way', async () => {
  const env = keysEnv();
  await runMain(['keys', '--only', 'admin'], env);
  const admin = readFileSync(keyFile(env, 'admin.key'), 'utf8');
  await runMain(['keys', '--only', 'agent'], env);
  const agent = readFileSync(keyFile(env, 'agent.key'), 'utf8');
  await assert.rejects(runMain(['keys', '--only', 'agent'], env), /^Error: refusing to replace .*agent\.key: /);
  assert.equal(readFileSync(keyFile(env, 'agent.key'), 'utf8'), agent);
  assert.equal(readFileSync(keyFile(env, 'admin.key'), 'utf8'), admin);
});

// The agent made its key where it runs (Muse): the laptop has only admin.key, and the agent's public key as a setting.
async function agentElsewhere(stub, over = {}) {
  const agentEnv = keysEnv();
  const made = await runMain(['keys', '--only', 'agent'], agentEnv);
  const publicKey = made.printed[0].match(/\(public key (\S+)\)$/)[1];
  const env = stubEnv(stub, { GATEWAY_URL: stub.url, PRIVY_AGENT_PUBLIC_KEY: publicKey, ...over });
  await runMain(['keys', '--only', 'admin'], env);
  return { env, agentEnv, publicKey };
}
const signerKeys = (stub) => stub.api.state.wallets['wallet-1'].additional_signers.map((s) => stub.api.state.quorums[s.signer_id].authorization_keys.map((k) => k.public_key));

test('setup and status take the agent\'s public key from PRIVY_AGENT_PUBLIC_KEY, with no agent.key on the laptop', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env, publicKey } = await agentElsewhere(stub);
    env.PRIVY_AGENT_PUBLIC_KEY = ` ${publicKey}\n`;
    const { code, printed } = await runMain(['setup'], env);
    assert.equal(code, 0);
    assert.match(printed[0], /^the Privy wallet is set up: owned by the wallet admin's key/);
    assert.deepEqual(signerKeys(stub), [[publicKey]]);
    assert.equal(existsSync(keyFile(env, 'agent.key')), false);

    const status = await runMain(['status'], env);
    assert.equal(status.printed.at(-1), 'ok', status.printed.join('\n'));
    assert.equal(status.code, 0);
  } finally {
    stub.close();
  }
});

test('PRIVY_AGENT_PUBLIC_KEY wins over an agent.key on the laptop', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const other = newAuthorizationKey().publicKey;
    const { env } = await setUpThroughMain(stub, { PRIVY_AGENT_PUBLIC_KEY: other });
    assert.ok(existsSync(keyFile(env, 'agent.key')));
    assert.deepEqual(signerKeys(stub), [[other]]);
  } finally {
    stub.close();
  }
});

test('status names PRIVY_AGENT_PUBLIC_KEY when the wallet\'s signer is another key', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env } = await agentElsewhere(stub);
    await runMain(['setup'], env);
    const { code, printed } = await runMain(['status'], { ...env, PRIVY_AGENT_PUBLIC_KEY: newAuthorizationKey().publicKey });
    assert.ok(printed.some((line) => /^problem: the Privy wallet's additional signer \S+ is not the agent's key \(PRIVY_AGENT_PUBLIC_KEY\) alone: /.test(line)), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('setup refuses a PRIVY_AGENT_PUBLIC_KEY that is not a P-256 public key, never echoes it, and changes nothing', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env, agentEnv } = await agentElsewhere(stub);
    const privateKey = readFileSync(keyFile(agentEnv, 'agent.key'), 'utf8');
    const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    for (const [given, said] of [
      [privateKey, /^Error: PRIVY_AGENT_PUBLIC_KEY: it is not a base64 SPKI public key, as wallet-admin keys prints it$/],
      ['not a key', /^Error: PRIVY_AGENT_PUBLIC_KEY: it is not a base64 SPKI public key, as wallet-admin keys prints it$/],
      [k1, /^Error: PRIVY_AGENT_PUBLIC_KEY: it is not a P-256 key$/],
    ]) {
      await assert.rejects(runMain(['setup'], { ...env, PRIVY_AGENT_PUBLIC_KEY: given }), said);
    }
    assert.equal(stub.api.writes().length, 0);
  } finally {
    stub.close();
  }
});

// A leaked agent key is replaced: setup with the new public key makes it the wallet's one signer.
test('setup with a new agent public key replaces the old agent key as the wallet\'s one signer', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { env, publicKey: old } = await agentElsewhere(stub);
    await runMain(['setup'], env);
    const next = newAuthorizationKey().publicKey;
    const rotated = { ...env, PRIVY_AGENT_PUBLIC_KEY: next };
    assert.equal((await runMain(['status'], rotated)).code, 1);

    const { code, printed } = await runMain(['setup'], rotated);
    assert.equal(code, 0);
    assert.match(printed[0], /^the Privy wallet is set up: /);
    assert.deepEqual(signerKeys(stub), [[next]]);
    assert.ok(!signerKeys(stub).flat().includes(old));
    const status = await runMain(['status'], rotated);
    assert.equal(status.printed.at(-1), 'ok', status.printed.join('\n'));
  } finally {
    stub.close();
  }
});

test('approve needs only admin.key on the laptop', async () => {
  const stub = await statusStub({ privy: true, allowance: 0n });
  try {
    const { env } = await agentElsewhere(stub);
    await runMain(['setup'], env);
    const { printed } = await runMain(['approve', '--amount', '1000000'], { ...env, PRIVY_AGENT_PUBLIC_KEY: undefined });
    assert.match(printed[0], /^approve sent: /);
    assert.deepEqual(stub.api.rpcs.map((c) => c.signer), [stub.api.state.wallets['wallet-1'].owner_id]);
  } finally {
    stub.close();
  }
});

test('keys --only takes admin or agent, and --only goes with keys only, writing nothing', async () => {
  const env = keysEnv();
  await assert.rejects(runMain(['keys', '--only', 'both'], env), /^Error: keys --only takes admin or agent$/);
  await assert.rejects(runMain(['keys', '--only', 'toString'], env), /^Error: keys --only takes admin or agent$/);
  await assert.rejects(runMain(['balance', '--only', 'agent'], env), /^Error: --only goes with keys only$/);
  assert.equal(existsSync(env.PRIVY_KEYS_DIR), false);
});
